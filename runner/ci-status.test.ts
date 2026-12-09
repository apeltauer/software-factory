// Tests für die CI-Selbstkorrektur, Arbeitspaket 3: Auswertung von `ci-required` (T-02).
// Ausführen: node --test runner/ci-status.test.ts   (braucht kein GitHub, kein Docker)

import { test } from "node:test";
import assert from "node:assert/strict";
import { CI_REQUIRED_CHECK, evaluateCiRequired, parseActionsUrl } from "./ci-status.ts";

const H = "a".repeat(40);
const OTHER = "b".repeat(40);
const URL1 = "https://github.com/apeltauer/software-factory-management/actions/runs/48282193065/job/1";

const cr = (over: Record<string, unknown> = {}) => ({
  id: 100, name: "ci-required", status: "completed", conclusion: "success", started_at: "2026-12-09T10:00:00Z",
  head_sha: H, app: { slug: "github-actions" }, details_url: URL1, ...over,
});
const state = (runs: unknown, head = H) => evaluateCiRequired(runs, head).state;

// ---------- T-02: Abbildung der Check-Zustände (Tabelle 6.2) ----------

test("T-02 laufende oder wartende Läufe ⇒ waiting", () => {
  for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) {
    assert.equal(state([cr({ status, conclusion: null })]), "waiting", status);
  }
});

test("T-02 success ⇒ green", () => {
  const r = evaluateCiRequired([cr()], H);
  assert.equal(r.state, "green");
  assert.deepEqual(r.run, { id: 100, status: "completed", conclusion: "success", detailsUrl: URL1 });
});

test("T-02 nur failure ⇒ red; timed_out von ci-required löst keinen Fix aus (ignore)", () => {
  assert.equal(state([cr({ conclusion: "failure" })]), "red");
  const t = evaluateCiRequired([cr({ conclusion: "timed_out" })], H);
  assert.equal(t.state, "ignore");
  assert.match(t.reason, /timed_out/);
});

test("T-02 cancelled, skipped, neutral, stale, action_required ⇒ ignore", () => {
  for (const conclusion of ["cancelled", "skipped", "neutral", "stale", "action_required"]) {
    assert.equal(state([cr({ conclusion })]), "ignore", conclusion);
  }
});

test("T-02 nicht vorhanden ⇒ waiting (GitHub legt den Check erst beim Start des Workflows an)", () => {
  assert.equal(state([]), "waiting");
  assert.equal(state([cr({ name: "backend" }), cr({ name: "frontend" })]), "waiting");
  assert.equal(evaluateCiRequired([], H).run, null);
});

test("T-02 nicht lesbar ⇒ unknown, nie green und nie red (fail-closed)", () => {
  for (const bad of [null, undefined, {}, "ci-required", 42, true]) assert.equal(state(bad), "unknown", JSON.stringify(bad));
  assert.equal(state([cr({ status: "completed", conclusion: null })]), "unknown");
  assert.equal(state([cr({ conclusion: "startup_failure" })]), "unknown");
  assert.equal(state([cr({ conclusion: "SUCCESS" })]), "unknown"); // keine stillschweigende Normalisierung
  assert.equal(state([cr({ status: "banana", conclusion: null })]), "unknown");
  assert.equal(state([cr({ status: undefined })]), "unknown");
  assert.equal(state([cr({ status: 5 })]), "unknown");
});

test("T-02 ungültige Head-SHA ⇒ unknown", () => {
  for (const head of ["abc1234", "A".repeat(40), "a".repeat(39), "a".repeat(41), "", undefined as unknown as string, null as unknown as string, 5 as unknown as string]) {
    assert.equal(evaluateCiRequired([cr()], head).state, "unknown", String(head));
  }
});

test("T-02 nur Checks von GitHub Actions zählen; gleichnamige Checks anderer Apps nie", () => {
  assert.equal(state([cr({ app: { slug: "evil-app" } })]), "waiting");
  assert.equal(state([cr({ app: null })]), "waiting");
  assert.equal(state([cr({ app: undefined })]), "waiting");
  assert.equal(state([cr({ app: { slug: 5 } })]), "waiting");
  // ein gefälschtes grünes ci-required ändert ein echtes rotes nicht
  assert.equal(state([cr({ id: 1, app: { slug: "evil-app" }, conclusion: "success" }), cr({ id: 2, conclusion: "failure" })]), "red");
  assert.equal(state([cr({ id: 9, app: { slug: "evil-app" }, conclusion: "success", started_at: "2026-12-09T12:00:00Z" }), cr({ id: 2, conclusion: "failure" })]), "red");
});

test("T-02 nur der Name ci-required zählt, genau geschrieben", () => {
  for (const name of ["CI-Required", "ci-required ", "ci_required", "ci-required-2", " ci-required"]) {
    assert.equal(state([cr({ name })]), "waiting", name);
  }
  assert.equal(CI_REQUIRED_CHECK, "ci-required");
});

test("T-02 Check-Runs einer anderen SHA werden übergangen; ohne head_sha zählt der Check", () => {
  assert.equal(state([cr({ head_sha: OTHER })]), "waiting");
  assert.equal(state([cr({ head_sha: OTHER, conclusion: "failure" })]), "waiting");
  assert.equal(state([cr({ head_sha: undefined })]), "green");
  assert.equal(state([cr({ head_sha: OTHER, conclusion: "success" }), cr({ id: 2, conclusion: "failure" })]), "red");
});

test("T-02 mehrere Läufe: der neueste zählt (started_at, dann id)", () => {
  const old = cr({ id: 1, conclusion: "failure", started_at: "2026-12-09T10:00:00Z" });
  const newer = cr({ id: 2, conclusion: "success", started_at: "2026-12-09T10:05:00Z" });
  assert.equal(state([old, newer]), "green");
  assert.equal(state([newer, old]), "green"); // Reihenfolge der Liste egal
  const oldOk = cr({ id: 1, conclusion: "success", started_at: "2026-12-09T10:00:00Z" });
  const newFail = cr({ id: 2, conclusion: "failure", started_at: "2026-12-09T10:05:00Z" });
  assert.equal(state([oldOk, newFail]), "red");
  // gleicher Start: die höhere id gewinnt
  const a = cr({ id: 7, conclusion: "failure" }), b = cr({ id: 8, conclusion: "success" });
  assert.equal(state([a, b]), "green");
  assert.equal(state([b, a]), "green");
  // der Rerun läuft gerade und ersetzt das alte Rot
  assert.equal(state([old, cr({ id: 3, status: "in_progress", conclusion: null, started_at: "2026-12-09T10:10:00Z" })]), "waiting");
});

test("T-02 mehrere Läufe ohne bestimmbaren neuesten ⇒ unknown", () => {
  assert.equal(state([cr({ id: 1 }), cr({ id: 2, started_at: undefined })]), "unknown");
  assert.equal(state([cr({ id: 1 }), cr({ id: 2, started_at: "gestern" })]), "unknown");
  assert.equal(state([cr({ id: 1 }), cr({ id: undefined })]), "unknown");
  assert.equal(state([cr({ id: 1 }), cr({ id: "2" })]), "unknown");
});

test("T-02 Listeneinträge, die keine Objekte sind, werden übergangen", () => {
  assert.equal(state([null, 5, "x", [], cr()]), "green");
  assert.equal(state([null, 5, "x"]), "waiting");
});

test("T-02 reine Funktion: die Eingabe bleibt unverändert", () => {
  const input = [cr({ id: 1, conclusion: "failure" }), cr({ id: 2, started_at: "2026-12-09T11:00:00Z" })];
  const snapshot = JSON.stringify(input);
  evaluateCiRequired(input, H);
  assert.equal(JSON.stringify(input), snapshot);
});

// ---------- Detail-URL eines Check-Runs ----------

test("parseActionsUrl liest Repository, Lauf und Job; alles andere ergibt null", () => {
  assert.deepEqual(parseActionsUrl(URL1), { owner: "apeltauer", repo: "software-factory-management", runId: "48282193065", jobId: "1" });
  assert.deepEqual(parseActionsUrl("https://github.com/o/r/actions/runs/5"), { owner: "o", repo: "r", runId: "5", jobId: null });
  for (const bad of [
    "http://github.com/o/r/actions/runs/5", "https://evil.example/o/r/actions/runs/5", "https://github.com/o/r/actions/runs/0",
    "https://github.com/o/r/actions/runs/05", "https://github.com/o/r/actions/runs/5/job/x", "https://github.com/o/r/actions/runs/5/",
    "https://github.com/o/r/actions/runs/5?x=1", "https://github.com/o/actions/runs/5", "https://github.com/o/r/pull/5",
    "https://github.com/o/r/actions/runs/5/job/1/extra", "", null, undefined,
  ]) assert.equal(parseActionsUrl(bad as string), null, String(bad));
});
