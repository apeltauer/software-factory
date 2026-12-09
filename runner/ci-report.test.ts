// Tests für die strenge Validierung der Ergebnis- und Berichtsdateien (Arbeitspaket 6): T-37.
// Ausführen: node --test runner/ci-report.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPORT_LIMITS, REPORT_MAX_BYTES, readReport, validateReport } from "./ci-report.ts";
import { CheckFailed } from "./ci-git.ts";

const SHA = "a".repeat(40);
const base = (over: Record<string, unknown> = {}) => ({ version: 1, phase: "build", state: "built", ...over });
const bad = (raw: unknown, phase: "build" | "accept" = "build", code?: string) =>
  assert.throws(() => validateReport(raw, phase, SHA), (e: unknown) => e instanceof CheckFailed && (code === undefined || e.code === code), JSON.stringify(raw)?.slice(0, 100));

test("T-37 gültige Berichte je Phase und Zustand", () => {
  assert.deepEqual(validateReport(base(), "build", SHA), { phase: "build", state: "built", summary: "", findings: [] });
  assert.equal(validateReport(base({ state: "failed", summary: "kaputt", findings: ["a", "b"], sha: SHA }), "build", SHA).findings.length, 2);
  for (const state of ["accepted", "rework", "unresolved", "failed"]) assert.equal(validateReport(base({ phase: "accept", state }), "accept", SHA).state, state);
  assert.equal(validateReport(base({ summary: "ä".repeat(REPORT_LIMITS.summaryChars) }), "build", SHA).summary.length, REPORT_LIMITS.summaryChars);
});

test("T-37 Zustand muss zur Phase passen", () => {
  bad(base({ state: "accepted" }), "build");
  bad(base({ state: "rework" }), "build");
  bad(base({ phase: "accept", state: "built" }), "accept");
  bad(base({ state: "done" }));
  bad(base({ state: "" }));
  bad(base({ state: 1 }));
  bad(base({ state: undefined }));
  bad(base({ state: ["built"] }));
  bad(base({ state: "BUILT" }));
});

test("T-37 Phase und Version müssen stimmen", () => {
  bad(base({ phase: "accept" }), "build");
  bad(base({ phase: "build" }), "accept");
  bad(base({ phase: undefined }));
  bad(base({ version: 2 }));
  bad(base({ version: "1" }));
  bad(base({ version: undefined }));
  assert.throws(() => validateReport(base(), "other" as never, SHA));
  assert.throws(() => validateReport(base(), "build", "abc"));
});

test("T-37 Rückfrage ist ein eigener Abbruchgrund", () => {
  assert.throws(() => validateReport(base({ state: "question" }), "build", SHA), (e: unknown) => e instanceof CheckFailed && e.reason === "question");
  assert.throws(() => validateReport(base({ phase: "accept", state: "question" }), "accept", SHA), (e: unknown) => e instanceof CheckFailed && e.reason === "question");
});

test("T-37 unbekannte Felder werden abgelehnt, auch __proto__ und constructor", () => {
  bad(base({ extra: 1 }), "build", "schema");
  bad(base({ approve: true }));
  bad(base({ token: "x" }));
  bad(base({ Summary: "x" }));
  bad(JSON.parse('{"version":1,"phase":"build","state":"built","__proto__":{"x":1}}'));
  bad(JSON.parse('{"version":1,"phase":"build","state":"built","constructor":{}}'));
});

test("T-37 Form: kein Objekt, Array, null, Zahl, Text", () => {
  for (const v of [null, undefined, [], [base()], 1, "x", true, () => 1]) bad(v);
});

test("T-37 SHA im Bericht: nur Konsistenzprüfung, nie Übernahme", () => {
  bad(base({ sha: "b".repeat(40) }), "build", "sha-mismatch");
  bad(base({ sha: SHA.toUpperCase() }), "build", "schema");
  bad(base({ sha: "abc" }), "build", "schema");
  bad(base({ sha: 1 }));
  bad(base({ sha: null }));
  const r = validateReport(base({ sha: SHA }), "build", SHA) as Record<string, unknown>;
  assert.ok(!("sha" in r));
});

test("T-37 PR-URL und Schritt des Agenten werden nie übernommen", () => {
  const r = validateReport(base({ pr: "https://evil.example/x", step: "push" }), "build", SHA) as Record<string, unknown>;
  assert.ok(!("pr" in r) && !("step" in r));
  assert.ok(!JSON.stringify(r).includes("evil"));
  bad(base({ pr: 5 }));
  bad(base({ pr: "x".repeat(REPORT_LIMITS.ignoredChars + 1) }));
  bad(base({ step: { a: 1 } }));
});

test("T-37 Textgrenzen und Steuerzeichen", () => {
  bad(base({ summary: "x".repeat(REPORT_LIMITS.summaryChars + 1) }));
  bad(base({ summary: 5 }));
  bad(base({ summary: null }));
  bad(base({ summary: "a\u0000b" }));
  bad(base({ summary: "a\u001b[31mb" }));
  bad(base({ summary: "a\u007fb" }));
  assert.equal(validateReport(base({ summary: "zeile1\n\tzeile2" }), "build", SHA).summary, "zeile1\n\tzeile2");
  bad(base({ findings: "text" }));
  bad(base({ findings: {} }));
  bad(base({ findings: [1] }));
  bad(base({ findings: [null] }));
  bad(base({ findings: Array.from({ length: REPORT_LIMITS.findings + 1 }, () => "x") }));
  bad(base({ findings: ["x".repeat(REPORT_LIMITS.findingChars + 1)] }));
  bad(base({ findings: ["ok", "a\u0000"] }));
  assert.equal(validateReport(base({ findings: Array.from({ length: REPORT_LIMITS.findings }, () => "x") }), "build", SHA).findings.length, REPORT_LIMITS.findings);
});

// ---------- Dateien ----------

function withDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "sf-report-"));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const put = (dir: string, content: string | Buffer, name = "result.json") => { const p = join(dir, name); writeFileSync(p, content); return p; };
const fails = (v: ReturnType<typeof readReport>) => { assert.equal(v.ok, false); return v as Extract<typeof v, { ok: false }>; };

test("T-37 readReport: gültige Datei", () => withDir((dir) => {
  const v = readReport(put(dir, JSON.stringify(base({ summary: "fertig" }))), "build", SHA);
  assert.equal(v.ok, true);
  assert.equal((v as { report: { summary: string } }).report.summary, "fertig");
}));

test("T-37 readReport: fehlend, Verzeichnis, Symlink, FIFO, zu groß, leer", () => withDir((dir) => {
  assert.equal(fails(readReport(join(dir, "fehlt.json"), "build", SHA)).code, "report-unreadable");
  mkdirSync(join(dir, "d"));
  assert.equal(fails(readReport(join(dir, "d"), "build", SHA)).code, "report-unreadable");
  const real = put(dir, JSON.stringify(base()), "real.json");
  symlinkSync(real, join(dir, "link.json"));
  assert.equal(fails(readReport(join(dir, "link.json"), "build", SHA)).code, "report-unreadable");
  const fifo = join(dir, "fifo.json");
  if (spawnSync("mkfifo", [fifo]).status === 0) assert.equal(fails(readReport(fifo, "build", SHA)).code, "report-unreadable");
  const big = put(dir, JSON.stringify(base({ summary: "x".repeat(10) })) + " ".repeat(REPORT_MAX_BYTES), "big.json");
  assert.equal(fails(readReport(big, "build", SHA)).code, "report-unreadable-too-large");
  assert.equal(fails(readReport(put(dir, "", "empty.json"), "build", SHA)).code, "schema");
}));

test("T-37 readReport: kein JSON, ungültiges UTF-8, Schema verletzt", () => withDir((dir) => {
  for (const [name, content] of [["a", "{"], ["b", "nope"], ["c", "[]"], ["d", "null"], ["e", Buffer.from([0x7b, 0xff, 0xfe, 0x7d])], ["f", JSON.stringify(base({ extra: 1 }))], ["g", "{\"version\":1,\"phase\":\"build\",\"state\":\"built\"} garbage"]] as const) {
    const v = fails(readReport(put(dir, content as string | Buffer, name), "build", SHA));
    assert.equal(v.reason, "schema", name);
  }
}));

test("T-37 readReport: Rückfrage und SHA-Abweichung behalten ihren Grund", () => withDir((dir) => {
  assert.equal(fails(readReport(put(dir, JSON.stringify(base({ state: "question" }))), "build", SHA)).reason, "question");
  assert.equal(fails(readReport(put(dir, JSON.stringify(base({ sha: "c".repeat(40) })), "x.json"), "build", SHA)).code, "sha-mismatch");
}));
