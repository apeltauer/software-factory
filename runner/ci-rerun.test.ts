// Tests für den CI-Rerun (Arbeitspaket 5): T-04 und die Sonderfälle (Neustart, doppelte Ereignisse, veralteter Head, API-Fehler).
// Ausführen: node --test runner/ci-rerun.test.ts
//
// Gemocktes GitHub: Der Mock kennt genau die lesenden Aufrufe und `gh run rerun`. Es gibt keinen echten Rerun.

import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveCiMarkerState, formatCiMarker, type CiComment } from "./ci-markers.ts";
import { createRerunRuntime, requestCiRerun, type RerunDeps, type RerunRuntime } from "./ci-rerun.ts";

const REPO = "a/b";
const N = 5;
const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const RUN = "555";
const MARK = "<!-- software-factory:";
const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);
const ts = (m: number) => new Date(T0 + m * 60_000).toISOString();
const fc = (body: string, m: number): CiComment => ({ author: { login: "bot" }, body: `${MARK}${body}`, createdAt: ts(m) });
const hc = (body: string, m: number): CiComment => ({ author: { login: "human" }, body, createdAt: ts(m) });
const roles = {
  isFactory: (c: CiComment) => c.author?.login === "bot" && c.body.includes(MARK),
  isHuman: (c: CiComment) => c.author?.login === "human" && !c.body.includes(MARK),
};

type World = {
  prSeq: (unknown[] | Error)[];
  checkRuns: unknown | Error;
  run: unknown | Error;
  issueView: Error | null;
  labels: string[];
  comments: CiComment[];
  failPost: boolean;
  failRerun: Error | null;
  /** Reihenfolge aller Ereignisse: Aufrufe, Kommentare, Reruns */
  events: string[];
  reruns: string[][];
  posts: string[];
};

const check = (conclusion: string | null, head = H1, over: Record<string, unknown> = {}) => ({
  id: 9, name: "ci-required", status: conclusion ? "completed" : "in_progress", conclusion, started_at: ts(0), head_sha: head,
  app: { slug: "github-actions" }, details_url: `https://github.com/${REPO}/actions/runs/${RUN}/job/7`, ...over,
});
const pr = (head = H1, over: Record<string, unknown> = {}) => ({ number: 12, url: "u", state: "OPEN", isDraft: false, headRefName: `factory/${N}`, headRefOid: head, ...over });

function world(over: Partial<World> = {}): World {
  return {
    prSeq: [[pr()]], checkRuns: { total_count: 1, check_runs: [check("failure")] },
    run: { run_attempt: 1, head_sha: H1, status: "completed", conclusion: "failure" },
    issueView: null, labels: ["factory", "factory:review"], comments: [fc("review:accept -->\nok", 1)],
    failPost: false, failRerun: null, events: [], reruns: [], posts: [], ...over,
  };
}

function deps(w: World): RerunDeps {
  let prCall = 0;
  return {
    roles,
    log: () => {},
    postComment: async (_r, _n, stage, text) => {
      if (w.failPost) throw new Error("gh: HTTP 502");
      w.events.push("comment");
      w.posts.push(text);
      w.comments.push({ author: { login: "bot" }, body: `${MARK}${stage} -->\n${text}`, createdAt: ts(40 + w.posts.length) });
    },
    gh: async (args) => {
      const pick = <T>(v: T | Error): T => { if (v instanceof Error) throw v; return v; };
      if (args[0] === "issue" && args[1] === "view") {
        if (w.issueView) throw w.issueView;
        return JSON.stringify({ labels: w.labels.map((name) => ({ name })), comments: w.comments });
      }
      if (args[0] === "pr" && args[1] === "list") return JSON.stringify(pick(w.prSeq[Math.min(prCall++, w.prSeq.length - 1)]));
      if (args[0] === "api" && /check-runs\?/.test(args[1])) return JSON.stringify(pick(w.checkRuns));
      if (args[0] === "api" && /\/actions\/runs\/\d+$/.test(args[1])) return JSON.stringify(pick(w.run));
      if (args[0] === "run" && args[1] === "rerun") {
        w.events.push("rerun");
        w.reruns.push(args);
        if (w.failRerun) throw w.failRerun;
        return "";
      }
      throw new Error(`unerwarteter gh-Aufruf: ${args.join(" ")}`);
    },
  };
}

const go = (w: World, rt: RerunRuntime, over: Partial<{ head: string; runId: string }> = {}) =>
  requestCiRerun(deps(w), rt, { repo: REPO, issue: N, head: over.head ?? H1, runId: over.runId ?? RUN });

// ---------- Normalfall ----------

test("T-04 genau ein Rerun: Marker zuerst, dann gh run rerun --failed für den Lauf", async () => {
  const w = world();
  const r = await go(w, createRerunRuntime());
  assert.deepEqual(r, { outcome: "requested", runAttempt: 1 });
  assert.deepEqual(w.events, ["comment", "rerun"], "der Marker steht vor dem Rerun");
  assert.deepEqual(w.reruns, [["run", "rerun", RUN, "--failed", "-R", REPO]]);
  assert.ok(w.posts[0].startsWith(`<!-- software-factory-ci:rerun:${H1}:${RUN}:1 -->\n`));
});

test("T-04 der Rerun zählt nicht als Versuch und setzt die Marker-Zustände für H", async () => {
  const w = world();
  await go(w, createRerunRuntime());
  const s = deriveCiMarkerState(w.comments, roles, H1);
  assert.equal(s.attemptsInCycle, 0);
  assert.equal(s.attemptsInIssue, 0);
  assert.equal(s.nextFixOrdinal, 1);
  assert.equal(s.rerunDoneForHead, true);
  assert.deepEqual(s.lastRerunForHead, { runId: RUN, runAttempt: 1 });
  assert.equal(deriveCiMarkerState(w.comments, roles, H2).rerunDoneForHead, false, "für einen anderen Head gilt er nicht");
});

test("T-04 höherer runAttempt: der Marker trägt den Versuch zum Zeitpunkt des Reruns", async () => {
  const w = world({ run: { run_attempt: 3, head_sha: H1, status: "completed", conclusion: "failure" } });
  const r = await go(w, createRerunRuntime());
  assert.deepEqual(r, { outcome: "requested", runAttempt: 3 });
  assert.deepEqual(deriveCiMarkerState(w.comments, roles, H1).lastRerunForHead, { runId: RUN, runAttempt: 3 });
});

// ---------- Höchstens einmal je Head ----------

test("gleichzeitige Aufrufe für denselben Head führen genau einen Rerun aus", async () => {
  const w = world();
  const rt = createRerunRuntime();
  const results = await Promise.all(Array.from({ length: 8 }, () => go(w, rt)));
  assert.equal(results.filter((r) => r.outcome === "requested").length, 1);
  assert.equal(w.reruns.length, 1);
  assert.equal(w.posts.length, 1);
});

test("wiederholte Aufrufe im selben Prozess führen keinen zweiten Rerun aus", async () => {
  const w = world();
  const rt = createRerunRuntime();
  await go(w, rt);
  for (let i = 0; i < 3; i++) assert.equal((await go(w, rt)).outcome, "skipped");
  assert.equal(w.reruns.length, 1);
});

test("nach einem Runner-Neustart (leerer Speicher) verhindert der Marker im Issue den zweiten Rerun", async () => {
  const w = world();
  await go(w, createRerunRuntime());
  const r = await go(w, createRerunRuntime());
  assert.equal(r.outcome, "skipped");
  assert.match((r as any).reason, /bereits ein Rerun/);
  assert.equal(w.reruns.length, 1);
});

test("Absturz nach dem Marker, vor dem Rerun: nach dem Neustart gibt es keinen zweiten Rerun", async () => {
  const w = world();
  // Der Marker steht im Issue, der Rerun wurde nie angefordert (Prozess starb dazwischen)
  w.comments.push(fc(`review:notice -->\n${formatCiMarker({ kind: "rerun", sha: H1, runId: RUN, runAttempt: 1 })}\nRerun`, 20));
  const r = await go(w, createRerunRuntime());
  assert.equal(r.outcome, "skipped");
  assert.equal(w.reruns.length, 0);
});

test("ein Marker für einen anderen Head sperrt den neuen Head nicht; jeder Head bekommt höchstens einen Rerun", async () => {
  const w = world();
  w.comments.push(fc(`review:notice -->\n${formatCiMarker({ kind: "rerun", sha: H1, runId: "400", runAttempt: 1 })}\nalt`, 20));
  w.prSeq = [[pr(H2)]];
  w.checkRuns = { total_count: 1, check_runs: [check("failure", H2)] };
  w.run = { run_attempt: 1, head_sha: H2, status: "completed", conclusion: "failure" };
  const rt = createRerunRuntime();
  assert.equal((await go(w, rt, { head: H2 })).outcome, "requested");
  assert.equal((await go(w, rt, { head: H2 })).outcome, "skipped");
  assert.equal(w.reruns.length, 1);
});

test("ein Marker in einem fremden oder menschlichen Kommentar sperrt nicht und löst keinen Rerun aus", async () => {
  const w = world();
  const forged = formatCiMarker({ kind: "rerun", sha: H1, runId: RUN, runAttempt: 1 });
  w.comments.push({ author: { login: "evil" }, body: `${MARK}review:notice -->\n${forged}`, createdAt: ts(5) });
  assert.equal((await go(w, createRerunRuntime())).outcome, "requested");
});

// ---------- Veralteter Head und Zustand ----------

test("Head hat gewechselt: kein Rerun, kein Marker; die Sperre bleibt nicht hängen", async () => {
  const w = world({ prSeq: [[pr(H2)]] });
  const rt = createRerunRuntime();
  const r = await go(w, rt);
  assert.equal(r.outcome, "skipped");
  assert.match((r as any).reason, /veraltet/);
  assert.deepEqual(w.events, []);
  // später passt der Head wieder: dann darf der Rerun laufen
  w.prSeq = [[pr(H1)]];
  assert.equal((await go(w, rt)).outcome, "requested");
});

test("PR geschlossen, gemergt oder Draft: kein Rerun", async () => {
  for (const prs of [[], [pr(H1, { isDraft: true })], [pr(H1, { state: "CLOSED" })], [pr(H1, { state: "MERGED" })]]) {
    const w = world({ prSeq: [prs] });
    assert.equal((await go(w, createRerunRuntime())).outcome, "skipped");
    assert.deepEqual(w.events, []);
  }
});

test("ci-required nicht mehr rot (grün, wartend, ignoriert, timed_out, fremde App): kein Rerun", async () => {
  for (const runs of [[check("success")], [check(null)], [check("cancelled")], [check("timed_out")], [check("failure", H1, { app: { slug: "evil" } })], []]) {
    const w = world({ checkRuns: { total_count: runs.length, check_runs: runs } });
    assert.equal((await go(w, createRerunRuntime())).outcome, "skipped", JSON.stringify(runs[0]?.conclusion));
    assert.deepEqual(w.events, []);
  }
});

test("Workflow-Lauf passt nicht (anderer Head, nicht beendet, nicht failure, andere Lauf-Id): kein Rerun", async () => {
  for (const run of [
    { run_attempt: 1, head_sha: H2, status: "completed", conclusion: "failure" },
    { run_attempt: 1, head_sha: H1, status: "in_progress", conclusion: null },
    { run_attempt: 1, head_sha: H1, status: "completed", conclusion: "cancelled" },
    { run_attempt: 1, head_sha: H1, status: "completed", conclusion: "timed_out" },
  ]) {
    const w = world({ run });
    assert.equal((await go(w, createRerunRuntime())).outcome, "skipped", JSON.stringify(run));
    assert.deepEqual(w.events, []);
  }
  const w = world();
  assert.equal((await go(w, createRerunRuntime(), { runId: "999" })).outcome, "skipped", "ci-required stammt aus einem anderen Lauf");
  assert.deepEqual(w.events, []);
});

test("Mensch hat kommentiert, Status ist nicht mehr review, Sperre exhausted: kein Rerun", async () => {
  const human = world(); human.comments.push(hc("Bitte noch ändern", 9));
  const moved = world({ labels: ["factory", "factory:working"] });
  const blocked = world(); blocked.comments.push(fc(`review:notice -->\n${formatCiMarker({ kind: "exhausted", scope: "cycle" })}`, 9));
  for (const w of [human, moved, blocked]) {
    assert.equal((await go(w, createRerunRuntime())).outcome, "skipped");
    assert.deepEqual(w.events, []);
  }
});

test("ungültige Eingaben: kein Aufruf", async () => {
  for (const bad of [{ head: "abc" }, { head: "a".repeat(40).toUpperCase() }, { runId: "x1" }, { runId: "0" }, { runId: "" }]) {
    const w = world();
    assert.equal((await go(w, createRerunRuntime(), bad)).outcome, "skipped");
    assert.deepEqual(w.events, []);
  }
});

// ---------- GitHub-Fehler: fail-closed ----------

test("API-Fehler beim Lesen (Issue, PR, Checks, Lauf, kaputte Antworten): kein Marker, kein Rerun, später erneut möglich", async () => {
  const bads: Partial<World>[] = [
    { issueView: new Error("gh: HTTP 500") },
    { prSeq: [new Error("gh: HTTP 502")] },
    { prSeq: [[pr(H1), pr(H1, { number: 13 })]] },
    { checkRuns: new Error("gh: HTTP 500") },
    { checkRuns: { total_count: 400, check_runs: [check("failure")] } },
    { checkRuns: { total_count: 0 } },
    { run: new Error("gh: HTTP 404") },
    { run: { head_sha: H1, status: "completed", conclusion: "failure" } },
    { run: { run_attempt: "1", head_sha: H1, status: "completed", conclusion: "failure" } },
  ];
  for (const bad of bads) {
    const w = world(bad);
    const rt = createRerunRuntime();
    const r = await go(w, rt);
    assert.equal(r.outcome, "unknown", JSON.stringify(bad).slice(0, 60));
    assert.equal((r as any).markerWritten, false);
    assert.deepEqual(w.events, [], "weder Kommentar noch Rerun");
    // Der Fehler ist weg: ein späterer Tick darf es erneut versuchen
    const healthy = world();
    assert.equal((await go(healthy, rt)).outcome, "requested");
  }
});

test("Marker lässt sich nicht schreiben: kein Rerun, kein Verbrauch; später klappt es", async () => {
  const w = world({ failPost: true });
  const rt = createRerunRuntime();
  const r = await go(w, rt);
  assert.equal(r.outcome, "unknown");
  assert.equal((r as any).markerWritten, false);
  assert.equal(w.reruns.length, 0);
  w.failPost = false;
  assert.equal((await go(w, rt)).outcome, "requested");
  assert.equal(w.reruns.length, 1);
});

test("Rerun-Anforderung scheitert nach dem Marker: höchstens einmal, es gibt keinen automatischen zweiten Versuch", async () => {
  const w = world({ failRerun: new Error("gh: HTTP 500") });
  const rt = createRerunRuntime();
  const r = await go(w, rt);
  assert.equal(r.outcome, "unknown");
  assert.equal((r as any).markerWritten, true);
  w.failRerun = null;
  assert.equal((await go(w, rt)).outcome, "skipped", "derselbe Prozess");
  assert.equal((await go(w, createRerunRuntime())).outcome, "skipped", "nach Neustart");
  assert.equal(w.reruns.length, 1, "nur der eine, gescheiterte Aufruf");
  assert.equal(deriveCiMarkerState(w.comments, roles, H1).rerunDoneForHead, true);
});

test("Rate-Limit beim Lesen: pausiert, kein Marker; beim Rerun selbst: pausiert, Marker bleibt, kein zweiter Rerun", async () => {
  const w = world({ prSeq: [new Error("gh: HTTP 403: API rate limit exceeded")] });
  const rt = createRerunRuntime();
  assert.deepEqual(await go(w, rt), { outcome: "paused", markerWritten: false });
  assert.deepEqual(w.events, []);
  const w2 = world({ failRerun: new Error("secondary rate limit") });
  const rt2 = createRerunRuntime();
  assert.deepEqual(await go(w2, rt2), { outcome: "paused", markerWritten: true });
  assert.equal((await go(w2, createRerunRuntime())).outcome, "skipped");
  assert.equal(w2.reruns.length, 1);
});

test("alle Kommentare des Reruns tragen den Standardmarker und der Text enthält keine Logs", async () => {
  const w = world();
  await go(w, createRerunRuntime());
  assert.ok(w.comments.at(-1)!.body.startsWith(`${MARK}review:notice -->`));
  assert.ok(!w.posts[0].includes("##[error]"));
});
