// E-2.2 bis E-2.10: Runner-Zustand, gehärtetes Lesen, Drain, Zuordnung und Lebenszyklus.
// Alle Prüfungen laufen offline (kein Docker, kein GitHub, kein Netz).

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION, EventWriter, MAX_SOURCE_LINE_BYTES, contentId, mapBatch, readSource, freshMapper, freshState,
  saveState, loadState, ulid, writeIdleAlive, schemaToken,
} from "./live-events.ts";
import { LiveRun, attachRunId } from "./live-run.ts";
import { idleHeartbeat, type Config } from "./main.ts";
import { corpusRoot, goldenRunId, loadManifest, readJsonlRaw } from "./live-corpus.ts";

type Run = { dir: string; job: string; live: string; state: string; clock: { now: Date; tick: () => Date } };

function setup(): Run {
  const dir = mkdtempSync(join(tmpdir(), "live-engine-"));
  const job = join(dir, "job");
  const live = join(dir, "live");
  const state = join(dir, "live-state");
  mkdirSync(job, { recursive: true });
  const clock = {
    now: new Date("2026-12-09T12:00:00.000Z"),
    tick: () => clock.now,
  };
  return { dir, job, live, state, clock };
}

function runFor(r: Run, opts: Partial<ConstructorParameters<typeof LiveRun>[0]> = {}): LiveRun {
  return new LiveRun({
    jobDir: r.job, liveDir: r.live, stateDir: r.state,
    clock: r.clock.tick,
    header: {
      run_id: "01JXRN00000000000000000001", stream_id: "01JXST00000000000000000001",
      repo: "example-org/example-repo", issue: 1, phase: "build", mode: "new",
      workflow: "pocock", model_configured: "example-model-1",
    },
    ...opts,
  });
}

/** Liest eine Quelle über mehrere Takte, bis sie erschöpft ist. */
function readAll(path: string, st: ReturnType<typeof freshState>, opts: Parameters<typeof readSource>[2] = {}, calls = 100) {
  const records: ReturnType<typeof readSource>["records"] = [];
  const rejections: ReturnType<typeof readSource>["rejections"] = [];
  for (let i = 0; i < calls; i++) {
    const res = readSource(path, st, opts);
    records.push(...res.records);
    rejections.push(...res.rejections);
    if (res.eof) break;
  }
  return { records, rejections };
}

const INIT = JSON.stringify({ type: "system", subtype: "init", model: "example-model-1", claude_code_version: "1.0.0-example", session_id: "session-0001", uuid: "u1", written_at: "2026-12-09T12:00:00.000Z" });
const ASSISTANT = JSON.stringify({
  type: "assistant", uuid: "u2", session_id: "session-0001", timestamp: "2026-12-09T12:00:01.000Z",
  message: { id: "msg_1", model: "example-model-1", provider: "example-provider", role: "assistant", type: "message", usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: "EXAMPLE answer" }] },
  parent_tool_use_id: null,
});
const TOOL_RESULT = JSON.stringify({
  type: "user", uuid: "u3", session_id: "session-0001", timestamp: "2026-12-09T12:00:02.000Z",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", is_error: false, content: "EXAMPLE stored tool output\n" }] },
  parent_tool_use_id: null,
});

test("Lebenszyklus: run.started genau einmal, run.finished genau einmal, runId additiv", () => {
  const r = setup();
  const run = runFor(r);
  run.start();
  run.pump();
  run.finish({ exitCode: 0, status: "approved", ended: true });
  run.finish({ exitCode: 0, status: "approved", ended: true }); // idempotent
  const events = run.readEvents();
  assert.equal(events.filter((e) => e.type === "run.started").length, 1);
  assert.equal(events.filter((e) => e.type === "run.finished").length, 1);
  const started = events.find((e) => e.type === "run.started")!;
  assert.deepEqual(started.payload, { workflow: "pocock", model_configured: "example-model-1" });
  assert.equal(started.v, CONTRACT_VERSION);
  const finished = events.find((e) => e.type === "run.finished")!;
  assert.deepEqual(finished.payload, { lifecycle: "finished", exit_code: 0, result: "approved", result_provenance: "agent_status_file" });
  // Additiv: bestehende Felder unverändert, `runId` nur ergänzt.
  assert.deepEqual(attachRunId({ repo: "a/b", issue: 1 }, "R"), { repo: "a/b", issue: 1, runId: "R" });
  assert.deepEqual(attachRunId({ repo: "a/b" }, null), { repo: "a/b" });
  rmSync(r.dir, { recursive: true, force: true });
});

test("Lebenszyklus: run.aborted und run.lost in den jeweiligen Pfaden", () => {
  for (const kind of ["aborted", "lost"] as const) {
    const r = setup();
    const run = runFor(r);
    run.start();
    if (kind === "aborted") run.abort("timeout"); else run.lost("container_missing");
    const e = run.readEvents().find((x) => x.type === `run.${kind}`)!;
    assert.ok(e, `run.${kind} fehlt`);
    assert.deepEqual(e.payload, kind === "aborted" ? { reason: "timeout" } : { reason: "container_missing" });
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test("Zuordnung: init/Aufruf, Nachricht und Tool-Ergebnis; Inhalt liegt als Datei vor", () => {
  const r = setup();
  writeFileSync(join(r.job, "claude.jsonl"), [INIT, ASSISTANT, TOOL_RESULT].join("\n") + "\n");
  const run = runFor(r);
  run.start();
  run.pump();
  const events = run.readEvents();
  assert.equal(events.filter((e) => e.type === "invocation.started").length, 1);
  const msg = events.find((e) => e.type === "agent.message")!;
  assert.equal(msg.agent_instance_id, "main");
  assert.equal((msg.payload as Record<string, unknown>).usage_state, "reported");
  const result = events.find((e) => e.type === "agent.tool_result")!;
  const content = result.content as Record<string, unknown>;
  assert.equal(content.state, "stored");
  assert.equal(content.bytes_original, 27);
  assert.equal(content.content_id, contentId(String(result.source_key), 0));
  assert.ok(existsSync(join(r.live, "content", `${content.content_id}.txt`)));
  rmSync(r.dir, { recursive: true, force: true });
});

const HARMLESS = "harmless sample output";

function toolUseLine(id: string, name: string, input: Record<string, unknown>): string {
  return JSON.stringify({
    type: "assistant", uuid: "u2", session_id: "session-0001", timestamp: "2026-12-09T12:00:01.000Z",
    message: {
      id: "msg_1", model: "example-model-1", role: "assistant", type: "message", usage: { input_tokens: 10, output_tokens: 5 },
      content: [{ type: "tool_use", id, name, input }],
    },
    parent_tool_use_id: null,
  });
}

function toolResultLine(id: string, content: string): string {
  return JSON.stringify({
    type: "user", uuid: "u3", session_id: "session-0001", timestamp: "2026-12-09T12:00:02.000Z",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: false, content }] },
    parent_tool_use_id: null,
  });
}

/** Ein Paar aus Werkzeugaufruf und -ergebnis durch einen echten Lauf schicken und das Ergebnis liefern. */
function pairedResult(r: Run, toolUse: string, result: string): { content: Record<string, unknown>; run: LiveRun } {
  writeFileSync(join(r.job, "claude.jsonl"), [INIT, toolUse, result].join("\n") + "\n");
  const run = runFor(r);
  run.start();
  run.pump();
  return { content: run.readEvents().find((e) => e.type === "agent.tool_result")!.content as Record<string, unknown>, run };
}

test("Stufe-1-Pfadsperre: Ergebnis eines Read auf eine gesperrte Datei wird vollständig gesperrt", () => {
  for (const path of ["/work/repo/.env", "/work/repo/.envrc", "/work/repo/id_custom", "/work/repo/credentials-1.json", "/work/repo/deploy/key.pem", "/work/repo/.npmrc"]) {
    const r = setup();
    // Der Pfad steht nur im zugehörigen tool_use; der Ergebnistext selbst sieht harmlos aus.
    const { content, run } = pairedResult(r, toolUseLine("call_read", "Read", { file_path: path }), toolResultLine("call_read", HARMLESS));
    assert.equal(content.state, "blocked", `${path}: nicht gesperrt`);
    assert.equal(content.block_class, "path_rule", `${path}: falsche Klasse`);
    assert.equal(content.bytes_stored, 0, `${path}: Bytes gespeichert`);
    assert.equal(content.preview, undefined, `${path}: Vorschau gespeichert`);
    assert.ok(!existsSync(join(r.live, "content", `${content.content_id}.txt`)), `${path}: Datei geschrieben`);
    // Die Eingabe des Aufrufs ist nirgends Rohinhalt: der Zustand trägt nur die Blockklasse.
    const state = readFileSync(join(r.state, `${run.runId}.json`), "utf8");
    assert.ok(!state.includes(path) && !state.includes(HARMLESS), `${path}: Rohinhalt im Zustand`);
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test("Stufe-1-Pfadsperre: Ergebnis eines Umgebungs-Dumps ist als env_dump gesperrt", () => {
  for (const command of ["printenv", "/usr/bin/env", "env | sort", "ENV"]) {
    const r = setup();
    const { content } = pairedResult(r, toolUseLine("call_env", "Bash", { command }), toolResultLine("call_env", "HOME=/root"));
    assert.equal(content.state, "blocked", `${command}: nicht gesperrt`);
    assert.equal(content.block_class, "env_dump", `${command}: falsche Klasse`);
    assert.equal(content.bytes_stored, 0);
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test("Stufe-1-Pfadsperre greift nicht auf harmlose Aufrufe über", () => {
  const cases: [string, string, Record<string, unknown>][] = [
    ["Read", "call_ok1", { file_path: "/work/repo/src/main.ts" }],
    ["Grep", "call_ok2", { pattern: "env" }],
    ["Bash", "call_ok3", { command: "npm test" }],
  ];
  for (const [name, id, input] of cases) {
    const r = setup();
    const { content } = pairedResult(r, toolUseLine(id, name, input), toolResultLine(id, HARMLESS));
    assert.equal(content.state, "stored", `${name} ${JSON.stringify(input)}: zu Unrecht gesperrt`);
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test("Zustand: Run-Metadaten (mode) liegen außerhalb live/ und überstehen das Speichern", () => {
  const r = setup();
  const run = runFor(r);
  run.start();
  run.pump();
  assert.equal(run.runState.mode, "new");
  const saved = JSON.parse(readFileSync(join(r.state, `${run.runId}.json`), "utf8")) as Record<string, unknown>;
  assert.equal(saved.mode, "new");
  assert.ok(!existsSync(join(r.live, `${run.runId}.json`)), "Zustand liegt in live/");
  rmSync(r.dir, { recursive: true, force: true });
});

test("Ohne init: Aufruf 1 mit no_init", () => {
  const r = setup();
  writeFileSync(join(r.job, "claude.jsonl"), ASSISTANT + "\n");
  const run = runFor(r);
  run.start();
  run.pump();
  const started = run.readEvents().find((e) => e.type === "invocation.started")!;
  assert.equal((started.payload as Record<string, unknown>).no_init, true);
  rmSync(r.dir, { recursive: true, force: true });
});

test("Zustand: Offset/Epoche überstehen einen Neustart; Wiederholung ergibt denselben source_key", () => {
  const r = setup();
  writeFileSync(join(r.job, "claude.jsonl"), [INIT, ASSISTANT].join("\n") + "\n");
  const first = runFor(r);
  first.start();
  first.pump();
  const before = first.readEvents().filter((e) => e.type === "invocation.started" || e.type === "agent.message");
  const saved = first.runState;
  // Absturz vor dem Zustandsschreiben simulieren: Offset zurück auf 0.
  saveState(r.state, { ...saved, offset: 0, line: 0, invocation_no: 0, message_usage: {} });
  const again = runFor(r, { liveDir: join(r.dir, "live2") });
  again.pump();
  const after = again.readEvents().filter((e) => e.type === "invocation.started" || e.type === "agent.message");
  assert.deepEqual(after.map((e) => e.source_key), before.map((e) => e.source_key));
  assert.deepEqual(after.map((e) => e.content?.content_id), before.map((e) => e.content?.content_id));
  rmSync(r.dir, { recursive: true, force: true });
});

test("Kürzung: Epoche steigt, Zeilennummer beginnt neu, source.gap(truncated)", () => {
  const r = setup();
  writeFileSync(join(r.job, "claude.jsonl"), [INIT, ASSISTANT].join("\n") + "\n");
  const run = runFor(r);
  run.start();
  run.pump();
  assert.equal(run.runState.epoch, 1);
  writeFileSync(join(r.job, "claude.jsonl"), INIT + "\n");
  run.pump();
  assert.equal(run.runState.epoch, 2);
  const events = run.readEvents();
  assert.ok(events.some((e) => e.type === "source.gap" && (e.payload as Record<string, unknown>).reason === "truncated"));
  const started = events.filter((e) => e.type === "invocation.started").at(-1)!;
  assert.match(String(started.source_key), /:s:2:1$/);
  rmSync(r.dir, { recursive: true, force: true });
});

test("Gehärtetes Lesen: Symlink ergibt source.gap(not_regular_file), ohne zu lesen", () => {
  const r = setup();
  const real = join(r.dir, "real.jsonl");
  writeFileSync(real, INIT + "\n");
  symlinkSync(real, join(r.job, "claude.jsonl"));
  const run = runFor(r);
  run.start();
  run.pump();
  assert.ok(run.readEvents().some((e) => e.type === "source.gap" && (e.payload as Record<string, unknown>).reason === "not_regular_file"));
  assert.equal(run.readEvents().filter((e) => e.type === "agent.message").length, 0);
  rmSync(r.dir, { recursive: true, force: true });
});

test("Große Quellzeile: event.rejected(line_too_large), folgende Zeilen werden gelesen", () => {
  const r = setup();
  const st = freshState("01JXRN00000000000000000001");
  const big = "x".repeat(100);
  writeFileSync(join(r.job, "source.jsonl"), `${big}\n{"type":"assistant"}\n`);
  const res = readSource(join(r.job, "source.jsonl"), st, { maxLineBytes: 50 });
  assert.equal(res.rejections.length, 1);
  assert.equal(res.rejections[0].reason, "line_too_large");
  assert.equal(res.records.length, 1);
  assert.equal(res.records[0].line, 2);
  rmSync(r.dir, { recursive: true, force: true });
});

test("Drain: restliche Zeilen vor dem Ende verarbeitet; Zeitüberschreitung ergibt source.gap(drain_timeout)", () => {
  const r = setup();
  const run = runFor(r);
  run.start();
  run.pump();
  writeFileSync(join(r.job, "claude.jsonl"), [INIT, ASSISTANT].join("\n") + "\n");
  run.finish({ exitCode: 0, status: "approved", ended: true });
  const events = run.readEvents();
  assert.ok(events.some((e) => e.type === "agent.message"), "Drain hat die letzte Zeile nicht verarbeitet");
  assert.ok(events.some((e) => e.type === "run.finished"));
  // Negatives Limit erzwingt die Zeitüberschreitung deterministisch.
  const r2 = setup();
  const run2 = runFor(r2);
  run2.start();
  // Die Uhr steht 2026; das explizite Startjahr 1970 erzwingt die Überschreitung deterministisch.
  run2.drain(10, new Date(0));
  assert.ok(run2.readEvents().some((e) => e.type === "source.gap" && (e.payload as Record<string, unknown>).reason === "drain_timeout"));
  rmSync(r.dir, { recursive: true, force: true });
  rmSync(r2.dir, { recursive: true, force: true });
});

test("step.changed nur bei Änderung; fehlt step, entsteht nichts", () => {
  const r = setup();
  const run = runFor(r);
  run.start();
  run.pump();
  assert.equal(run.readEvents().filter((e) => e.type === "step.changed").length, 0);
  writeFileSync(join(r.job, "status.json"), JSON.stringify({ status: "working", step: "architecture" }));
  run.pump();
  writeFileSync(join(r.job, "status.json"), JSON.stringify({ status: "working", step: "architecture" }));
  run.pump();
  writeFileSync(join(r.job, "status.json"), JSON.stringify({ status: "working", step: "implementing" }));
  run.pump();
  const steps = run.readEvents().filter((e) => e.type === "step.changed");
  assert.equal(steps.length, 2);
  assert.deepEqual(steps[1].payload, { step: "implementing", previous_step: "architecture" });
  assert.equal(steps[0].provenance, "agent_stream");
  rmSync(r.dir, { recursive: true, force: true });
});

test("factory-events.jsonl: gültige Zeilen ergeben Ereignisse, eine ungültige blockiert nicht", () => {
  const r = setup();
  const lines = [
    JSON.stringify({ kind: "tickets_created", written_at: "2026-12-09T12:00:00.000Z", tickets: [{ number: 61, title: "Titel" }] }),
    "kein json",
    JSON.stringify({ kind: "ticket_started", written_at: "2026-12-09T12:00:01.000Z", ticket_number: 61 }),
    JSON.stringify({ kind: "ticket_finished", written_at: "2026-12-09T12:00:02.000Z", ticket_number: 61 }),
  ];
  writeFileSync(join(r.job, "factory-events.jsonl"), lines.join("\n") + "\n");
  const run = runFor(r);
  run.start();
  run.pump();
  const events = run.readEvents();
  assert.ok(events.some((e) => e.type === "workflow.tickets_created"));
  assert.ok(events.some((e) => e.type === "ticket.started"));
  assert.ok(events.some((e) => e.type === "ticket.finished"));
  assert.ok(events.some((e) => e.type === "event.rejected" && (e.payload as Record<string, unknown>).reason_code === "invalid_json"));
  rmSync(r.dir, { recursive: true, force: true });
});

test("Segmentwechsel: seq bleibt in Lesereihenfolge fortlaufend", () => {
  const r = setup();
  let id = 0;
  const writer = new EventWriter({
    liveDir: r.live,
    header: {
      run_id: "01JXRN00000000000000000001", stream_id: "01JXST00000000000000000001",
      repo: "example-org/example-repo", issue: 1, phase: "build", mode: "new",
      workflow: "pocock", model_configured: "example-model-1",
    },
    clock: r.clock.tick,
    eventId: () => `01JXEV${String(++id).padStart(20, "0")}`,
  });
  const draft = (n: number) => ({ type: "agent.message", provenance: "agent_stream" as const, source_key: `k${n}`, payload: { n } });
  for (let n = 1; n <= 3; n++) writer.write(draft(n), r.clock.now);
  // Genau eine Stunde später wird das Segment abgeschlossen; das auslösende Ereignis gehört ins neue.
  r.clock.now = new Date(r.clock.now.getTime() + 61 * 60 * 1000);
  for (let n = 4; n <= 5; n++) writer.write(draft(n), r.clock.now);

  const dir = join(r.live, "events", "01JXST00000000000000000001");
  const files = readdirSync(dir).filter((f) => /^\d{8}\.jsonl$/.test(f)).sort();
  assert.equal(files.length, 2);
  const events = files.flatMap((f) =>
    readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>));
  // Ein Leser, der Segmente der Reihe nach liest, sieht eine lückenlose, aufsteigende seq.
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1));
  assert.equal(events[3].type, "segment.closed");
  assert.equal((events[3].payload as Record<string, unknown>).segment, "00000001");
  assert.equal(events[4].type, "agent.message");
  rmSync(r.dir, { recursive: true, force: true });
});

test("source.alive ist stream-weit ohne Run-Bezug", () => {
  const r = setup();
  const run = runFor(r);
  run.start();
  run.pump();
  r.clock.now = new Date(r.clock.now.getTime() + 61_000);
  run.pump();
  const alive = run.readEvents().find((e) => e.type === "source.alive")!;
  assert.ok(alive, "source.alive fehlt");
  assert.equal(alive.run_id, undefined);
  assert.deepEqual(alive.payload, {});
  rmSync(r.dir, { recursive: true, force: true });
});

test("Fehlerklasse: fehlgeschlagener Lauf trägt is_error und error_class", () => {
  const r = setup();
  const run = runFor(r);
  run.start();
  run.finish({ exitCode: 137, status: null, ended: false });
  const finished = run.readEvents().find((e) => e.type === "run.finished")!;
  assert.equal(finished.is_error, true);
  assert.equal(finished.error_class, "resource_limit");
  assert.equal((finished.payload as Record<string, unknown>).lifecycle, "failed");
  rmSync(r.dir, { recursive: true, force: true });
});

test("End-to-End: simulierte Läufe erzeugen lückenlose seq und genau einen Lebenszyklus", () => {
  const manifest = loadManifest(corpusRoot());
  const corpus = corpusRoot();
  const cases = ["run_single_invocation", "run_pocock_three_invocations", "result_absent_running", "message_blocks_text_thinking_tool_use"];
  for (const id of cases) {
    const c = manifest.cases.find((x) => x.id === id)!;
    const r = setup();
    const source = readJsonlRaw(join(corpus, c.source!)).join("\n") + "\n";
    writeFileSync(join(r.job, "claude.jsonl"), source);
    const runId = goldenRunId(corpus, c);
    const run = new LiveRun({
      jobDir: r.job, liveDir: r.live, stateDir: r.state, clock: r.clock.tick,
      header: {
        run_id: runId, stream_id: "01JXST00000000000000000001", repo: "example-org/example-repo",
        issue: 1, phase: "build", mode: "new", workflow: "pocock", model_configured: "example-model-1",
      },
    });
    run.start();
    run.pump();
    run.finish({ exitCode: 0, status: id === "result_absent_running" ? "working" : "approved", ended: true });
    const events = run.readEvents();
    assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1), `${id}: seq nicht lückenlos`);
    assert.equal(events.filter((e) => e.type === "run.started").length, 1, `${id}: run.started`);
    assert.equal(events.filter((e) => e.type === "run.finished").length, 1, `${id}: run.finished`);
    const keys = events.map((e) => e.source_key);
    assert.equal(new Set(keys).size, keys.length, `${id}: source_key nicht eindeutig`);
    assert.ok(events.some((e) => e.type === "invocation.started"), `${id}: invocation fehlt`);
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test("Zuordnung ist deterministisch (mapBatch) und kennt das Zeilenlimit", () => {
  const ctx = {
    run_id: "R", phase: "build", mode: "new", model_configured: "m", workflow: "pocock",
    budget: { maxBytes: 1024, previewBytes: 128, storedBytes: 0, runLimit: 1024 },
    knownSecrets: [], putContent: () => ({ content_id: "0".repeat(32), kind: "prompt" as const, bytes_original: 0, bytes_stored: 0, state: "stored" as const }),
  };
  const mapper = freshMapper();
  const a = mapBatch(mapper, [{ line: 1, obj: JSON.parse(ASSISTANT) }], { run_id: "R", epoch: 1, ctx });
  const mapper2 = freshMapper();
  const b = mapBatch(mapper2, [{ line: 1, obj: JSON.parse(ASSISTANT) }], { run_id: "R", epoch: 1, ctx });
  assert.deepEqual(a.map((e) => e.source_key), b.map((e) => e.source_key));
  assert.ok(MAX_SOURCE_LINE_BYTES >= 4 * 1024 * 1024);
  assert.ok(loadState(join(tmpdir(), "does-not-exist"), "x") === null);
});

// ---------- Befund B-3: Zeilen, die das 1-MB-Lesefenster überschreiten ----------

test("Lesefenster: eine Zeile über 1 MB wird vollständig gelesen, die Folgezeile erscheint", () => {
  const oneMiB = 1024 * 1024;
  for (const size of [oneMiB, 2 * oneMiB]) {
    const r = setup();
    const st = freshState("01JXRN00000000000000000001");
    const path = join(r.job, "source.jsonl");
    writeFileSync(path, `${"a".repeat(size)}\n{"ok":1}\n`);
    const { records, rejections } = readAll(path, st);
    assert.equal(records.length, 2, `${size}: Folgezeile fehlt`);
    assert.equal(records[0].line, 1);
    assert.equal(records[0].bytes, size);
    assert.equal(records[1].line, 2);
    assert.equal(records[1].raw, '{"ok":1}');
    assert.equal(rejections.length, 0);
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test("Lesefenster: eine Zeile über dem 4-MB-Limit ergibt genau ein line_too_large, die Folgezeile wird gelesen", () => {
  const size = 5 * 1024 * 1024;
  const r = setup();
  const st = freshState("01JXRN00000000000000000001");
  const path = join(r.job, "source.jsonl");
  writeFileSync(path, `${"a".repeat(size)}\n{"ok":1}\n`);
  const { records, rejections } = readAll(path, st);
  assert.equal(rejections.length, 1);
  assert.equal(rejections[0].line, 1);
  assert.equal(rejections[0].reason, "line_too_large");
  assert.equal(rejections[0].bytes, size);
  assert.equal(records.length, 1);
  assert.equal(records[0].line, 2);
  assert.equal(records[0].raw, '{"ok":1}');
  rmSync(r.dir, { recursive: true, force: true });
});

test("Lesefenster: je Takt höchstens maxBytes, eine lange Zeile wird über mehrere Takte komplettiert", () => {
  const r = setup();
  const st = freshState("01JXRN00000000000000000001");
  const path = join(r.job, "source.jsonl");
  writeFileSync(path, `${"a".repeat(4096)}\n{"ok":1}\n`);
  const first = readSource(path, st, { maxBytes: 1024 });
  assert.equal(first.records.length, 0, "erster Takt hat die ganze Zeile gelesen");
  assert.equal(first.eof, false);
  const rest = readAll(path, st, { maxBytes: 1024 });
  assert.equal(rest.records.length, 2);
  assert.equal(rest.records[0].bytes, 4096);
  assert.equal(rest.records[1].raw, '{"ok":1}');
  rmSync(r.dir, { recursive: true, force: true });
});

test("Rotation mit angefangener Zeile: der Lesecursor wird verworfen (keine alten Bytes)", () => {
  const r = setup();
  const st = freshState("01JXRN00000000000000000001");
  const path = join(r.job, "source.jsonl");
  // 1 MiB angefangene Zeile ohne Zeilenende; der Cursor hält die Teilstücke.
  writeFileSync(path, "a".repeat(1024 * 1024));
  readSource(path, st);
  // Neue Datei (neuer Inode) mit anderem Inhalt; ohne Cursor-Reset entstünde ein Mix.
  const replacement = join(r.job, "replacement.jsonl");
  writeFileSync(replacement, `${"b".repeat(2 * 1024 * 1024)}\n{"ok":1}\n`);
  renameSync(replacement, path);
  const { records } = readAll(path, st);
  assert.equal(records.length, 2);
  assert.equal(records[0].bytes, 2 * 1024 * 1024);
  assert.ok(!records[0].raw.includes("a"), "alter Zeileninhalt ist in die neue Datei geraten");
  assert.equal(records[1].raw, '{"ok":1}');
  rmSync(r.dir, { recursive: true, force: true });
});

test("Lesefenster: eine 2-MB-Zeile blockiert im echten Pump weder Folgezeile noch Drain", () => {
  const big = JSON.stringify({
    type: "assistant", uuid: "u2", session_id: "session-0001", timestamp: "2026-12-09T12:00:01.000Z",
    message: {
      id: "msg_big", model: "example-model-1", provider: "example-provider", role: "assistant", type: "message",
      usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }],
    },
    parent_tool_use_id: null,
  });
  const r = setup();
  const run = runFor(r);
  run.start();
  run.pump();
  writeFileSync(join(r.job, "claude.jsonl"), [INIT, big, ASSISTANT].join("\n") + "\n");
  run.finish({ exitCode: 0, status: "approved", ended: true });
  const messages = run.readEvents().filter((e) => e.type === "agent.message");
  assert.equal(messages.length, 2, "Folgezeile nach der 2-MB-Zeile fehlt");
  assert.equal(run.runState.line, 3);
  rmSync(r.dir, { recursive: true, force: true });
});

// ---------- Befund B-4: eindeutige source_keys bei mehreren Blöcken einer user-Zeile ----------

function mixedUserLine(blocks: unknown[]): string {
  return JSON.stringify({
    type: "user", uuid: "u4", session_id: "session-0001", timestamp: "2026-12-09T12:00:02.000Z",
    message: { role: "user", content: blocks }, parent_tool_use_id: null,
  });
}

test("Mehrblock-Zeile: Text und tool_result derselben user-Zeile haben verschiedene source_keys", () => {
  const r = setup();
  const use = toolUseLine("call_mixed", "Read", { file_path: "/work/repo/src/main.ts" });
  const mixed = mixedUserLine([
    { type: "text", text: "Bitte prüfen" },
    { type: "tool_result", tool_use_id: "call_mixed", is_error: false, content: "ok" },
  ]);
  writeFileSync(join(r.job, "claude.jsonl"), [INIT, use, mixed].join("\n") + "\n");
  const run = runFor(r);
  run.start();
  run.pump();
  const events = run.readEvents();
  const prompt = events.find((e) => e.type === "agent.prompt")!;
  const result = events.find((e) => e.type === "agent.tool_result")!;
  assert.ok(prompt, "agent.prompt fehlt");
  assert.ok(result, "agent.tool_result fehlt");
  assert.notEqual(prompt.source_key, result.source_key);
  const keys = events.map((e) => e.source_key);
  assert.equal(new Set(keys).size, keys.length, "source_key nicht eindeutig");
  rmSync(r.dir, { recursive: true, force: true });
});

test("Mehrblock-Zeile: mehrere Textblöcke einer user-Zeile haben verschiedene source_keys", () => {
  const r = setup();
  const mixed = mixedUserLine([
    { type: "text", text: "Erster Teil" },
    { type: "text", text: "Zweiter Teil" },
  ]);
  writeFileSync(join(r.job, "claude.jsonl"), [INIT, mixed].join("\n") + "\n");
  const run = runFor(r);
  run.start();
  run.pump();
  const prompts = run.readEvents().filter((e) => e.type === "agent.prompt");
  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[0].source_key, prompts[1].source_key);
  rmSync(r.dir, { recursive: true, force: true });
});


// ---------- ulid(): genau 26 Zeichen nach dem Vertrag (stream_id, run_id, event_id) ----------
// Die Tests nutzten bisher fixedId() mit 26 Zeichen; die echte ulid() lieferte nur 20 und wurde vom Importer verworfen.

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

test("ulid(): 26 Zeichen im Crockford-Alphabet, so wie Vertrag und Importer es verlangen", () => {
  for (let i = 0; i < 2000; i++) assert.match(ulid(), ULID_PATTERN);
  assert.equal(new Set(Array.from({ length: 500 }, () => ulid())).size, 500, "keine Doppelten");
});

test("ulid(): Zeit vorn (sortierbar), Zufall hinten, Randwerte der 80 Bits", () => {
  const at = new Date("2026-12-09T12:00:00.000Z");
  assert.equal(ulid(at, () => Buffer.alloc(10, 0x00)).slice(10), "0".repeat(16));
  assert.equal(ulid(at, () => Buffer.alloc(10, 0xff)).slice(10), "Z".repeat(16));
  assert.match(ulid(at, () => Buffer.alloc(10, 0xff)), ULID_PATTERN);
  const later = new Date(at.getTime() + 1000);
  assert.ok(ulid(at) < ulid(later), "spätere Zeit sortiert hinten");
  assert.equal(ulid(at, () => Buffer.alloc(10, 0xff)).slice(0, 10), ulid(at, () => Buffer.alloc(10, 0)).slice(0, 10), "gleiche Zeit, gleicher Präfix");
});

// ---------- Herzschlag im Leerlauf: stream-weites source.alive auch ohne laufenden Auftrag ----------

test("writeIdleAlive: stream-weit ohne Run-Felder, teilt Strom und seq mit den Läufen", () => {
  const r = setup();
  const streamId = "01JXST00000000000000000001";
  const first = writeIdleAlive({ liveDir: r.live, streamId, clock: r.clock.tick });
  assert.equal(first.type, "source.alive");
  assert.equal(first.provenance, "runner");
  assert.equal(first.seq, 1);
  for (const feld of ["run_id", "repo", "issue", "phase", "mode"]) assert.equal(feld in first, false, `kein ${feld} am stream-weiten Ereignis`);
  assert.deepEqual(first.payload, {});
  assert.equal(first.source_key, `${streamId}:1`);

  // Ein Lauf im selben Strom bekommt die nächste seq und trägt seine eigenen Run-Felder (nicht die des Platzhalters).
  const run = runFor(r);
  run.start();
  const started = run.readEvents().find((e) => e.type === "run.started")!;
  assert.equal(started.seq, 2);
  assert.equal(started.run_id, "01JXRN00000000000000000001");
  assert.equal(started.repo, "example-org/example-repo");
  assert.equal(started.issue, 1);

  const again = writeIdleAlive({ liveDir: r.live, streamId, clock: r.clock.tick });
  assert.equal(again.seq, 3);
  assert.deepEqual(run.readEvents().map((e) => e.seq), [1, 2, 3], "seq lückenlos in Lesereihenfolge");
  rmSync(r.dir, { recursive: true, force: true });
});

test("idleHeartbeat: nur mit live.enabled und ohne aktiven Lauf; ein Strom, lückenlose seq", () => {
  const r = setup();
  const an = { dataDir: r.dir, live: { enabled: true } } as unknown as Config;
  const aus = { dataDir: r.dir, live: { enabled: false } } as unknown as Config;
  const ohne = { dataDir: r.dir } as unknown as Config;

  assert.equal(idleHeartbeat(aus, 0), false);
  assert.equal(idleHeartbeat(ohne, 0), false);
  assert.equal(existsSync(join(r.dir, "live")), false, "ausgeschaltet schreibt nichts");

  assert.equal(idleHeartbeat(an, 1), false, "ein laufender Auftrag sendet sein eigenes source.alive");
  assert.equal(existsSync(join(r.dir, "live")), false);

  assert.equal(idleHeartbeat(an, 0, r.clock.now), true);
  assert.equal(idleHeartbeat(an, 0, new Date(r.clock.now.getTime() + 60_000)), true);
  const streams = readdirSync(join(r.dir, "live", "events"));
  assert.equal(streams.length, 1, "genau ein Strom je Runner-Start");
  assert.match(streams[0], /^[0-9A-HJKMNP-TV-Z]{26}$/, "stream_id ist eine gültige ULID");
  const lines = readFileSync(join(r.dir, "live", "events", streams[0], "00000001.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((e) => [e.type, e.seq]), [["source.alive", 1], ["source.alive", 2]]);
  assert.equal(lines[0].observed_at, "2026-12-09T12:00:00.000Z");
  assert.equal(lines[1].observed_at, "2026-12-09T12:01:00.000Z");

  // Ein Schreibfehler stört den Runner nie: das Ziel ist ein Dateipfad statt eines Verzeichnisses.
  const kaputt = { dataDir: join(r.dir, "live", "events", streams[0], "00000001.jsonl"), live: { enabled: true } } as unknown as Config;
  assert.equal(idleHeartbeat(kaputt, 0), false);
  rmSync(r.dir, { recursive: true, force: true });
});

// ---------- subtype, terminal_reason, stop_reason: nur ^[a-z_]{1,40}$ (A3: factory-total wurde abgelehnt) ----------

test("schemaToken: gültige Werte bleiben, fremde Zeichen werden zu _, Unbrauchbares entfällt", () => {
  for (const ok of ["success", "end_turn", "tool_use", "max_turns", "a"]) assert.equal(schemaToken(ok), ok);
  assert.equal(schemaToken("factory-total"), "factory_total");
  assert.equal(schemaToken("Error During Execution"), "error_during_execution");
  assert.equal(schemaToken("A".repeat(60)), "a".repeat(40));
  for (const nein of ["", "123", "---", 5, null, undefined, {}]) assert.equal(schemaToken(nein as unknown), undefined, String(nein));
  assert.match(schemaToken("a-b.c d")!, /^[a-z_]{1,40}$/);
});

test("Ergebniszeile factory-total: subtype wird factory_total, bleibt synthetisch und passt auf das Schema-Muster", () => {
  const r = setup();
  const factoryTotal = JSON.stringify({
    type: "result", subtype: "factory-total", is_error: false, num_turns: 3, duration_ms: 1500, total_cost_usd: 0.5,
    terminal_reason: "max-turns", stop_reason: "End-Turn", result: "EXAMPLE",
  });
  writeFileSync(join(r.job, "claude.jsonl"), [INIT, ASSISTANT, factoryTotal].join("\n") + "\n");
  const run = runFor(r);
  run.start();
  run.pump();
  const result = run.readEvents().find((e) => e.type === "invocation.result")!;
  const payload = result.payload as Record<string, unknown>;
  assert.equal(payload.subtype, "factory_total");
  assert.equal(payload.terminal_reason, "max_turns");
  assert.equal(payload.stop_reason, "end_turn");
  assert.equal(payload.synthetic, true);
  assert.equal(result.synthetic, true);
  for (const f of ["subtype", "terminal_reason", "stop_reason"]) assert.match(String(payload[f]), /^[a-z_]{1,40}$/, f);
  assert.equal(run.readEvents().some((e) => e.type === "event.rejected"), false);
  rmSync(r.dir, { recursive: true, force: true });
});

test("Ergebniszeile ohne brauchbaren subtype: unknown statt eines ungültigen Ereignisses; null bleibt null", () => {
  const r = setup();
  const line = JSON.stringify({ type: "result", subtype: "123", is_error: false, terminal_reason: null, stop_reason: null, result: "EXAMPLE" });
  writeFileSync(join(r.job, "claude.jsonl"), [INIT, line].join("\n") + "\n");
  const run = runFor(r);
  run.start();
  run.pump();
  const payload = run.readEvents().find((e) => e.type === "invocation.result")!.payload as Record<string, unknown>;
  assert.equal(payload.subtype, "unknown");
  assert.equal(payload.terminal_reason, null);
  assert.equal(payload.stop_reason, null);
  assert.equal(payload.synthetic, false);
  rmSync(r.dir, { recursive: true, force: true });
});

// ---------- Laufanfang: claude.jsonl existiert noch nicht (der Runner löscht sie vor dem Containerstart) ----------

test("Laufanfang: fehlende Quelle ist keine Lücke; sobald der Container sie anlegt, wird normal gelesen", () => {
  const r = setup();
  const run = runFor(r);
  run.start();
  run.pump();
  run.pump();
  assert.equal(run.readEvents().some((e) => e.type === "source.gap"), false, "noch nicht angelegt: keine Lücke");

  writeFileSync(join(r.job, "claude.jsonl"), [INIT, ASSISTANT].join("\n") + "\n");
  run.pump();
  const events = run.readEvents();
  assert.ok(events.some((e) => e.type === "invocation.started"), "danach wird gelesen");
  assert.ok(events.some((e) => e.type === "agent.message"));
  assert.equal(events.some((e) => e.type === "source.gap"), false);
  rmSync(r.dir, { recursive: true, force: true });
});

test("Quelle verschwindet nach dem ersten Lesen: das bleibt source.gap(not_regular_file)", () => {
  const r = setup();
  writeFileSync(join(r.job, "claude.jsonl"), INIT + "\n");
  const run = runFor(r);
  run.start();
  run.pump();
  rmSync(join(r.job, "claude.jsonl"));
  run.pump();
  assert.ok(run.readEvents().some((e) => e.type === "source.gap" && (e.payload as Record<string, unknown>).reason === "not_regular_file"));
  rmSync(r.dir, { recursive: true, force: true });
});
