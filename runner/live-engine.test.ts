// E-2.2 bis E-2.10: Runner-Zustand, gehärtetes Lesen, Drain, Zuordnung und Lebenszyklus.
// Alle Prüfungen laufen offline (kein Docker, kein GitHub, kein Netz).

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION, MAX_SOURCE_LINE_BYTES, contentId, mapBatch, readSource, freshMapper, freshState,
  saveState, loadState,
} from "./live-events.ts";
import { LiveRun, attachRunId } from "./live-run.ts";
import { corpusRoot, goldenRunId, loadManifest, readJsonlRaw } from "./live-corpus.ts";
import { readFileSync } from "node:fs";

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
