// Tests für fail-closed (Arbeitspaket 6): T-38. Jede Prüfung verwirft bei Ausnahme, leerem Ergebnis, Zeitüberschreitung und Müll.
// Ausführen: node --test runner/ci-failclosed.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CheckFailed, failClosed, failClosedAsync, gitMust, gitOk, makeGitRunner, safeGitEnv, SAFE_GIT_CONFIG, type GitRunner } from "./ci-git.ts";
import { verifyBundle, type BundleCheckInput } from "./ci-bundle.ts";
import { prePushCheck } from "./ci-prepush.ts";
import { checkChanges, parseRawDiffZ } from "./ci-paths.ts";
import { readReport } from "./ci-report.ts";
import { bundleOf, commitFile, POLICY, withWorld, withWorldAsync, type World } from "./ci-fixture.ts";

const SHA = "a".repeat(40);

test("T-38 failClosed: Ausnahme, null, undefined, Müll und ok ohne Boolean verwerfen", () => {
  assert.equal(failClosed(() => { throw new Error("x"); }).ok, false);
  assert.equal(failClosed(() => null).ok, false);
  assert.equal(failClosed(() => undefined).ok, false);
  for (const junk of [1, "ok", [], { ok: "yes" }, { ok: 1 }, {}, { success: true }]) assert.equal(failClosed(() => junk as never).ok, false, JSON.stringify(junk));
  assert.equal((failClosed(() => { throw new Error("x"); }) as { code: string }).code, "exception");
  assert.equal((failClosed(() => null) as { code: string }).code, "no-result");
  assert.deepEqual(failClosed(() => ({ ok: true as const, x: 1 })), { ok: true, x: 1 });
  const v = failClosed(() => { throw new CheckFailed("c", "d", "stale", { k: 1 }); }) as Extract<ReturnType<typeof failClosed>, { ok: false }>;
  assert.deepEqual([v.code, v.reason, v.detail, v.extra], ["c", "stale", "d", { k: 1 }]);
});

test("T-38 failClosedAsync: Ausnahme, Ablehnung, null, Müll, Zeitüberschreitung", async () => {
  assert.equal((await failClosedAsync(async () => { throw new Error("x"); }, 1000)).ok, false);
  assert.equal((await failClosedAsync(() => Promise.reject("text"), 1000)).ok, false);
  assert.equal((await failClosedAsync(async () => null, 1000)).ok, false);
  assert.equal((await failClosedAsync(async () => ({ ok: "true" }) as never, 1000)).ok, false);
  const t = await failClosedAsync(() => new Promise<never>(() => { /* nie */ }), 30);
  assert.equal(t.ok, false);
  assert.equal((t as { code: string }).code, "timeout");
  assert.equal((await failClosedAsync(async () => ({ ok: true as const }), 1000)).ok, true);
});

test("T-38 gitOk und gitMust: nur Exit 0 ohne Fehler zählt", () => {
  assert.equal(gitOk({ status: 0, stdout: "", stderr: "" }), true);
  for (const r of [null, undefined, { status: 1, stdout: "", stderr: "" }, { status: null, stdout: "", stderr: "" }, { status: 0, stdout: "", stderr: "", error: new Error("x") }, { status: 0, stdout: undefined as unknown as string, stderr: "" }]) {
    assert.equal(gitOk(r), false, JSON.stringify(r));
  }
  const must = (r: unknown) => () => gitMust((() => r) as unknown as GitRunner, ["status"], "code");
  assert.equal(must({ status: 0, stdout: "ok", stderr: "" })(), "ok");
  for (const r of [null, undefined, { status: 2, stdout: "", stderr: "fatal" }, { status: null, stdout: "", stderr: "" }, { status: 0, stdout: "", stderr: "", error: Object.assign(new Error("t"), { code: "ETIMEDOUT" }) }]) {
    assert.throws(must(r), (e: unknown) => e instanceof CheckFailed && e.code === "code");
  }
  assert.throws(() => gitMust(() => { throw new Error("spawn"); }, ["x"], "code"), (e: unknown) => e instanceof CheckFailed && e.code === "code");
});

test("T-38 git läuft mit festem Satz sicherer Einstellungen und frischer Umgebung", () => {
  const cfg = SAFE_GIT_CONFIG.join(" ");
  for (const s of ["core.hooksPath=/dev/null", "core.fsmonitor=false", "transfer.fsckObjects=true", "fetch.fsckObjects=true", "credential.helper="]) assert.ok(cfg.includes(s), s);
  const env = safeGitEnv("/home/x", { A: "1" });
  assert.equal(env.HOME, "/home/x");
  assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_ALLOW_PROTOCOL, "file");
  assert.equal(env.A, "1");
  // Geheimnisse und Git-Variablen des Elternprozesses werden nie vererbt
  process.env.GH_TOKEN = "geheim"; process.env.GIT_DIR = "/boese"; process.env.GIT_SSH_COMMAND = "boese";
  try {
    const e2 = safeGitEnv("/h");
    assert.ok(!("GH_TOKEN" in e2) && !("GIT_DIR" in e2) && !("GIT_SSH_COMMAND" in e2));
  } finally { delete process.env.GH_TOKEN; delete process.env.GIT_DIR; delete process.env.GIT_SSH_COMMAND; }
});

test("T-38 makeGitRunner: Zeitlimit und fehlendes Programm ergeben Fehler im Ergebnis, nie eine Ausnahme", () => withWorld((w) => {
  const run = makeGitRunner(w.tmp, { timeoutMs: 20 });
  const r = run(["hash-object", "--stdin"], { cwd: w.tmp, input: "x" });
  assert.ok(r.status === 0 || r.error);
  const bad = run(["gibt-es-nicht"], { cwd: w.tmp });
  assert.notEqual(bad.status, 0);
  assert.equal(gitOk(bad), false);
}));

const input = (w: World, over: Partial<BundleCheckInput> = {}): BundleCheckInput => ({
  bundlePath: join(w.agentDir, "out.bundle"), agentDir: w.agentDir, trustedRepo: w.trusted, baseSha: w.base,
  maxBundleBytes: 1e6, maxCommitsPerAttempt: 5, policy: POLICY, workRoot: w.tmp, ...over,
});

test("T-38 verifyBundle: git wirft, liefert nichts, null, Zeitlimit oder lauter Exit 0 mit leerer Ausgabe → verworfen, aufgeräumt", () => withWorld((w) => {
  commitFile(w.agent, "src/a.ts", "export const a = 2;\n");
  bundleOf(w);
  const runners: [string, GitRunner][] = [
    ["wirft", () => { throw new Error("spawn"); }],
    ["null", (() => null) as unknown as GitRunner],
    ["undefined", (() => undefined) as unknown as GitRunner],
    ["Zeitlimit", () => ({ status: null, stdout: "", stderr: "", error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) })],
    ["Exit 0, leer", () => ({ status: 0, stdout: "", stderr: "" })],
    ["Exit 0, Müll", () => ({ status: 0, stdout: "\u0000\u0000zzz", stderr: "" })],
    ["Exit 1", () => ({ status: 1, stdout: "", stderr: "x" })],
  ];
  for (const [name, git] of runners) {
    const v = verifyBundle(input(w, { git }));
    assert.equal(v.ok, false, name);
  }
  assert.deepEqual(readdirSync(w.tmp), []);
}));

test("T-38 verifyBundle: kaputte Ausgabe von git diff → verworfen", () => withWorld((w) => {
  commitFile(w.agent, "src/a.ts", "export const a = 3;\n");
  bundleOf(w);
  const real = makeGitRunner(w.tmp);
  for (const garbage of ["", "abc", ":100644 100644 x y M\0a\0", `:100644 100644 ${SHA} ${SHA} M\0`]) {
    const git: GitRunner = (args, opts) => args[0] === "diff" ? { status: 0, stdout: garbage, stderr: "" } : real(args, opts);
    const v = verifyBundle(input(w, { git }));
    assert.equal(v.ok, false, JSON.stringify(garbage));
  }
  assert.deepEqual(readdirSync(w.tmp), []);
}));

test("T-38 Pfadprüfung: kaputte Eingaben verwerfen oder werfen, geben aber nie frei", () => {
  assert.throws(() => parseRawDiffZ("x"));
  assert.throws(() => checkChanges(null as never, POLICY));
  const v = checkChanges([{ status: "M", oldMode: "100644", newMode: "100644", path: undefined as unknown as string }], POLICY);
  assert.equal(v.length, 1);
});

test("T-38 prePushCheck: jeder Fehlerpfad verwirft", async () => withWorldAsync(async (w) => {
  const mk = (gh: unknown) => prePushCheck({ repo: "o/r", issue: 1, baseSha: w.base, candidate: "b".repeat(40), cloneDir: w.trusted, gh: gh as never, git: makeGitRunner(w.tmp), timeoutMs: 50 });
  for (const gh of [async () => undefined, async () => null, async () => 5, async () => { throw new Error("x"); }, () => { throw new Error("y"); }, () => new Promise(() => {}), undefined, null]) {
    assert.equal((await mk(gh)).ok, false);
  }
}));

test("T-38 readReport: Müll, fehlende Datei und Verzeichnis geben nie frei", () => {
  for (const p of ["", "/gibt/es/nicht", "/", "relativ.json", "a\0b"]) assert.equal(readReport(p, "build", SHA).ok, false, p);
  assert.equal(readReport("/tmp", "build", SHA).ok, false);
  assert.equal(readReport("/tmp/x.json", "build", "kaputt").ok, false);
});

test("T-38 Aufräumen: nach jeder Ablehnung bleibt nichts im Arbeitsverzeichnis, nach Erfolg räumt dispose", () => withWorld((w) => {
  commitFile(w.agent, "src/a.ts", "export const a = 4;\n");
  bundleOf(w);
  writeFileSync(join(w.agentDir, "out2.bundle"), "müll");
  assert.equal(verifyBundle(input(w, { bundlePath: join(w.agentDir, "out2.bundle") })).ok, false);
  assert.equal(verifyBundle(input(w, { baseSha: "1".repeat(40) })).ok, false);
  assert.deepEqual(readdirSync(w.tmp), []);
  const ok = verifyBundle(input(w));
  assert.equal(ok.ok, true);
  assert.equal(readdirSync(w.tmp).length, 1);
  if (ok.ok) { ok.dispose(); ok.dispose(); assert.equal(existsSync(ok.cloneDir), false); }
  assert.deepEqual(readdirSync(w.tmp), []);
}));
