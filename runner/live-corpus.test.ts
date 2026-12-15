// E-2.1: Der E-1-Ereignisvertrag liegt byte-gleich im Fork und ist prüfbar.
// Der Korpus (docs/contracts/live-events/v1/) ist die verbindliche Prüfgrundlage für alle E-2-Tickets.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  comparePair, corpusRoot, expectedContentId, fileExists, loadManifest, normalize,
  pairCases, readJsonlRaw, runPair, subset,
} from "./live-corpus.ts";
import { MAX_EVENT_BYTES, MAX_SOURCE_LINE_BYTES } from "./live-events.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const corpus = corpusRoot(join(root, "docs", "contracts", "live-events", "v1"));

test("Manifest: jeder Fall vorhanden, IDs eindeutig, jede Datei lesbar", () => {
  const manifest = loadManifest(corpus);
  const ids = new Set<string>();
  for (const c of manifest.cases) {
    assert.ok(!ids.has(c.id), `doppelte Fall-ID: ${c.id}`);
    ids.add(c.id);
    assert.ok(fileExists(corpus, c.file), `fehlende Datei: ${c.file}`);
    if (c.source) assert.ok(fileExists(corpus, c.source), `fehlende Quelle: ${c.source}`);
  }
  // Jeder Typ des Katalogs hat mindestens einen gültigen Writer-Fall.
  const types = new Set(manifest.cases.filter((c) => c.expect === "valid").map((c) =>
    c.id.startsWith("type_") ? c.id.slice(5) : c.id.replace("_", ".")));
  for (const required of [
    "run.started", "run.finished", "run.aborted", "run.lost", "invocation.started", "invocation.result",
    "step.changed", "workflow.tickets_created", "ticket.started", "ticket.finished",
    "agent.prompt", "agent.message", "agent.tool_use", "agent.tool_result", "agent.thinking",
    "subagent.started", "subagent.progress", "subagent.finished", "stream.other",
    "error.rate_limit", "error.usage_limit", "error.timeout", "error.connection", "error.agent_aborted",
    "source.gap", "event.rejected", "source.alive", "segment.closed",
  ]) {
    assert.ok(types.has(required), `Pflichtfall für Typ fehlt: ${required}`);
  }
});

test("Quell↔Golden-Paare: gültiges JSON, lückenlose seq, Quellzeilen im Bereich, content_id deterministisch", () => {
  const manifest = loadManifest(corpus);
  const forbidden = [
    "cwd", "original_cwd", "memory_paths", "messaging_socket_path", "tools", "mcp_servers", "slash_commands",
    "skills", "agents", "plugins", "additional_directories", "capabilities", "terminal_slash_commands",
    "apiKeySource", "permissionMode", "wire_ingest_context", "wire_tool_inputs", "tool_use_result",
    "output_file", "signature", "patch", "tasks",
  ];
  for (const c of pairCases(manifest)) {
    const sourceLines = readJsonlRaw(join(corpus, c.source!));
    const goldens = readJsonlRaw(join(corpus, c.file)).map((l) => JSON.parse(l) as Record<string, unknown>);
    let expectedSeq = 1;
    for (const e of goldens) {
      assert.equal(e.seq, expectedSeq, `${c.id}: seq nicht lückenlos`);
      expectedSeq += 1;
      const key = String(e.source_key);
      const m = key.match(/^([^:]+):s:(\d+):(\d+)(?:#\d+)?$/);
      if (m) assert.ok(Number(m[3]) >= 1 && Number(m[3]) <= sourceLines.length, `${c.id}: source_key außerhalb der Quelle: ${key}`);
      const content = e.content as Record<string, unknown> | undefined;
      if (content) {
        const cid = String(content.content_id);
        assert.match(cid, /^[0-9a-f]{32}$/, `${c.id}: content_id keine 32 Hexzeichen`);
        const candidates = [0, 1, 2, 3].map((i) => expectedContentId(key, i));
        assert.ok(candidates.includes(cid), `${c.id}: content_id nicht aus source_key und Index abgeleitet`);
      }
      for (const field of forbidden) assert.ok(!(field in e), `${c.id}: verbotenes Feld ${field}`);
      assert.ok(Buffer.byteLength(JSON.stringify(e)) <= MAX_EVENT_BYTES, `${c.id}: Ereignis über 8 KB`);
    }
    for (const raw of sourceLines) {
      assert.ok(Buffer.byteLength(raw) <= MAX_SOURCE_LINE_BYTES, `${c.id}: Quellzeile über 4 MB`);
    }
  }
});

test("Inhaltsdateien: gespeichert/gekürzt vorhanden und größenrichtig, gesperrt/ausgelassen ohne Datei", () => {
  const manifest = loadManifest(corpus);
  for (const c of pairCases(manifest)) {
    for (const raw of readJsonlRaw(join(corpus, c.file))) {
      const e = JSON.parse(raw) as { content?: Record<string, unknown> };
      if (!e.content) continue;
      const id = String(e.content.content_id);
      const path = join(corpus, "content", `${id}.txt`);
      const state = e.content.state;
      if (state === "stored" || state === "truncated") {
        assert.ok(fileExists(corpus, "content", `${id}.txt`), `${c.id}: Inhaltsdatei fehlt: ${id}`);
        assert.equal(statSync(path).size, e.content.bytes_stored, `${c.id}: bytes_stored passt nicht zur Datei`);
        assert.ok(!("block_class" in e.content), `${c.id}: block_class bei ${String(state)}`);
      } else {
        assert.ok(!fileExists(corpus, "content", `${id}.txt`), `${c.id}: Datei für ${String(state)} vorhanden`);
        assert.equal(e.content.bytes_stored, 0, `${c.id}: bytes_stored bei ${String(state)} nicht 0`);
        assert.ok(!("preview" in e.content), `${c.id}: preview bei ${String(state)}`);
      }
    }
  }
});

test("Zuordnung: jedes Golden-Ereignis wird aus der Quelle gedeckt (bekannte Fixture-Abweichungen benannt)", () => {
  const manifest = loadManifest(corpus);
  const pairs = pairCases(manifest);
  assert.ok(pairs.length >= 60, `zu wenige Paare: ${pairs.length}`);
  const failures: string[] = [];
  for (const c of pairs) {
    const f = comparePair(corpus, c);
    if (f.length) failures.push(`${c.id}: ${f.join("; ")}`);
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

test("Demo: ein Korpusfall läuft durch das Gerüst und normalisiert deterministisch", () => {
  const manifest = loadManifest(corpus);
  const c = manifest.cases.find((x) => x.id === "message_blocks_text_thinking_tool_use")!;
  const run = runPair(corpus, c, { runId: "01JXRN00000000000000000096" });
  assert.ok(run.events.some((e) => e.type === "agent.message"));
  assert.ok(run.events.some((e) => e.type === "agent.tool_use"));
  // Zwei Läufe mit denselben Laufzeitwerten ergeben dieselben `source_key`s und `content_id`s.
  const again = runPair(corpus, c, { runId: "01JXRN00000000000000000096" });
  assert.deepEqual(run.events.map((e) => [e.source_key, e.content?.content_id]), again.events.map((e) => [e.source_key, e.content?.content_id]));
  // Der Normalisierer entfernt die Laufzeitwerte.
  const n = normalize({ event_id: "a", stream_id: "b", seq: 1, observed_at: "x", run_id: "r", type: "t" });
  assert.deepEqual(n, { type: "t" });
});

test("Teilfeld-Vergleich: Zusatzfelder erlaubt, fehlende Werte nicht", () => {
  assert.equal(subset({ a: 1 }, { a: 1, b: 2 }), null);
  assert.match(subset({ a: 1 }, { a: 2 }) ?? "", /a/);
  assert.match(subset({ a: { b: 1 } }, { a: 3 }) ?? "", /erwartet Objekt/);
});
