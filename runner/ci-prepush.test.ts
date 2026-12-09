// Tests für die Prüfung vor dem Push und den Push (Arbeitspaket 6): T-36.
// Mocked GitHub (`gh`), echte temporäre Git-Repositories, gepusht wird ausschließlich in ein lokales Bare-Repository.
// Ausführen: node --test runner/ci-prepush.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { verifyBundle, type BundleOk } from "./ci-bundle.ts";
import { assertNoForcePush, buildPushArgs, fetchRemoteHead, GITHUB_URL_RE, prePushCheck, pushFastForward, verifyRemoteHead } from "./ci-prepush.ts";
import { makeGitRunner } from "./ci-git.ts";
import { bundleOf, commitFile, git, POLICY, withWorld, withWorldAsync, type World } from "./ci-fixture.ts";
import type { CiGh } from "./ci-review.ts";

const REPO = "owner/repo", ISSUE = 7;

type Pr = Record<string, unknown>;
const goodPr = (head: string, over: Pr = {}): Pr => ({
  number: 12, url: "https://github.com/owner/repo/pull/12", isDraft: false, headRefOid: head, headRefName: `factory/${ISSUE}`, state: "OPEN", isCrossRepository: false, ...over,
});
function mockGh(o: { prs?: unknown; ref?: string | Error; prError?: Error; calls?: string[][] }): CiGh {
  return async (args) => {
    o.calls?.push(args);
    if (args[0] === "pr" && args[1] === "list") {
      if (o.prError) throw o.prError;
      return typeof o.prs === "string" ? o.prs : JSON.stringify("prs" in o ? o.prs : []);
    }
    if (args[0] === "api" && /\/git\/ref\/heads\/factory\/\d+$/.test(args[1])) {
      if (o.ref instanceof Error) throw o.ref;
      return `${o.ref ?? ""}\n`;
    }
    throw new Error(`unerwarteter gh-Aufruf: ${args.join(" ")}`);
  };
}

function prepared(w: World): BundleOk {
  commitFile(w.agent, "src/a.ts", "export const a = 2;\n");
  bundleOf(w);
  const v = verifyBundle({
    bundlePath: join(w.agentDir, "out.bundle"), agentDir: w.agentDir, trustedRepo: w.trusted, baseSha: w.base, maxBundleBytes: 1e6,
    maxCommitsPerAttempt: 5, policy: POLICY, workRoot: w.tmp,
  });
  assert.equal(v.ok, true);
  return v as BundleOk;
}
const run = (w: World, b: BundleOk, gh: CiGh, over: Record<string, unknown> = {}) =>
  prePushCheck({ repo: REPO, issue: ISSUE, baseSha: w.base, candidate: b.candidate, cloneDir: b.cloneDir, gh, git: makeGitRunner(w.tmp), timeoutMs: 2000, ...over } as Parameters<typeof prePushCheck>[0]);
const rejected = (v: Awaited<ReturnType<typeof run>>) => { assert.equal(v.ok, false, "erwartet: verworfen"); return v as Extract<typeof v, { ok: false }>; };

test("T-36 alles in Ordnung: PR offen, kein Draft, Head unverändert, Fast-Forward", async () => withWorldAsync(async (w) => {
  const b = prepared(w);
  const calls: string[][] = [];
  const v = await run(w, b, mockGh({ prs: [goodPr(w.base)], ref: w.base, calls }));
  assert.equal(v.ok, true);
  assert.equal((v as { remoteHead: string }).remoteHead, w.base);
  // nur lesende Abfragen
  for (const c of calls) assert.ok(c[0] === "pr" && c[1] === "list" || c[0] === "api" && !c.includes("--method") && !c.includes("-X"), c.join(" "));
  b.dispose();
}));

test("T-36 PR geschlossen, fehlt, Draft, fremd, mehrdeutig oder falscher Branch", async () => withWorldAsync(async (w) => {
  const b = prepared(w);
  const cases: [string, unknown, string][] = [
    ["kein PR", [], "pr-closed"],
    ["geschlossen", [goodPr(w.base, { state: "CLOSED" })], "pr-closed"],
    ["gemergt", [goodPr(w.base, { state: "MERGED" })], "pr-closed"],
    ["falscher Branch", [goodPr(w.base, { headRefName: "factory/8" })], "pr-closed"],
    ["Branch main", [goodPr(w.base, { headRefName: "main" })], "pr-closed"],
    ["Draft", [goodPr(w.base, { isDraft: true })], "pr-draft"],
    ["Draft unbekannt", [goodPr(w.base, { isDraft: undefined })], "pr-draft"],
    ["Fork", [goodPr(w.base, { isCrossRepository: true })], "pr-foreign"],
    ["Fork unbekannt", [goodPr(w.base, { isCrossRepository: undefined })], "pr-foreign"],
    ["zwei PRs", [goodPr(w.base), goodPr(w.base, { number: 13 })], "pr-ambiguous"],
    ["Head verschoben laut PR", [goodPr("c".repeat(40))], "head-moved"],
    ["PR ohne Head", [goodPr(w.base, { headRefOid: undefined })], "api-error"],
    ["PR ohne Nummer", [goodPr(w.base, { number: "12" })], "api-error"],
    ["Antwort ist kein Array", { number: 1 }, "api-error"],
    ["Antwort ist null", null, "api-error"],
  ];
  for (const [name, prs, code] of cases) {
    const v = rejected(await run(w, b, mockGh({ prs, ref: w.base })));
    assert.equal(v.code, code, name);
  }
  b.dispose();
}));

test("T-36 Remote-Head laut Ref-API verschoben oder nicht lesbar → verworfen, stale nur bei Verschiebung", async () => withWorldAsync(async (w) => {
  const b = prepared(w);
  const moved = rejected(await run(w, b, mockGh({ prs: [goodPr(w.base)], ref: "d".repeat(40) })));
  assert.equal(moved.code, "head-moved");
  assert.equal(moved.reason, "stale");
  for (const ref of ["", "garbage", "abc123", "A".repeat(40), `${w.base} extra`, new Error("HTTP 502")]) {
    const v = rejected(await run(w, b, mockGh({ prs: [goodPr(w.base)], ref })));
    assert.equal(v.code, "api-error", String(ref));
    assert.equal(v.reason, "check");
  }
  b.dispose();
}));

test("T-36 GitHub-Fehler, kaputtes JSON und Zeitüberschreitung → verworfen (fail-closed)", async () => withWorldAsync(async (w) => {
  const b = prepared(w);
  assert.equal(rejected(await run(w, b, mockGh({ prError: new Error("HTTP 403 rate limit") }))).code, "api-error");
  assert.equal(rejected(await run(w, b, mockGh({ prs: "<html>" }))).code, "api-error");
  assert.equal(rejected(await run(w, b, mockGh({ prs: "" }))).code, "api-error");
  const hang: CiGh = () => new Promise<string>(() => { /* nie */ });
  const v = rejected(await run(w, b, hang, { timeoutMs: 50 }));
  assert.equal(v.code, "timeout");
  const throwing: CiGh = () => { throw new Error("sync"); };
  assert.equal(rejected(await run(w, b, throwing)).ok, false);
  b.dispose();
}));

test("T-36 kein Fast-Forward: der Remote-Head ist kein Vorfahre des Kandidaten", async () => withWorldAsync(async (w) => {
  // Fremder Commit im Host-Repository, nicht in der Historie des Kandidaten
  git(w.work, ["checkout", "-q", "-b", "side"]);
  const side = commitFile(w.work, "src/side.ts", "s\n");
  git(w.work, ["push", "-q", w.trusted, "side"]);
  const b = prepared(w);
  const v = rejected(await run(w, b, mockGh({ prs: [goodPr(side)], ref: side }), { baseSha: side }));
  assert.equal(v.code, "not-fast-forward");
  b.dispose();
}));

test("T-36 Kandidat gleich Basis und ungültige Eingaben", async () => withWorldAsync(async (w) => {
  const b = prepared(w);
  const gh = mockGh({ prs: [goodPr(w.base)], ref: w.base });
  assert.equal(rejected(await run(w, b, gh, { candidate: w.base })).reason, "no-commit");
  for (const over of [{ candidate: "abc" }, { baseSha: "xyz" }, { issue: 0 }, { issue: 1.5 }, { issue: -3 }, { repo: "../x" }, { repo: "owner/repo/../x" }, { repo: "a b/c" }, { repo: "" }]) {
    assert.equal(rejected(await run(w, b, gh, over)).code, "invalid-input", JSON.stringify(over));
  }
  b.dispose();
}));

test("T-36 Ancestor-Prüfung nicht möglich (git-Fehler, unbekannte Objekte) → verworfen", async () => withWorldAsync(async (w) => {
  const b = prepared(w);
  const gh = mockGh({ prs: [goodPr(w.base)], ref: w.base });
  const broken = (r: { status: number | null; stdout: string; stderr: string; error?: Error } | null | undefined) =>
    run(w, b, gh, { git: (() => r) as unknown as ReturnType<typeof makeGitRunner> });
  assert.equal(rejected(await broken({ status: 128, stdout: "", stderr: "fatal" })).code, "ancestor-check-failed");
  assert.equal(rejected(await broken({ status: null, stdout: "", stderr: "", error: new Error("ETIMEDOUT") })).code, "ancestor-check-failed");
  assert.equal(rejected(await broken(null)).code, "ancestor-check-failed");
  assert.equal(rejected(await broken(undefined)).code, "ancestor-check-failed");
  assert.equal(rejected(await run(w, b, gh, { git: () => { throw new Error("kaputt"); } })).code, "exception");
  b.dispose();
}));

test("T-36 buildPushArgs: genau ein Refspec <sha>:refs/heads/factory/<n>, nie Force, nie Löschen", () => {
  const sha = "a".repeat(40);
  const url = "https://github.com/owner/repo.git";
  assert.deepEqual(buildPushArgs({ remoteUrl: url, candidate: sha, issue: 7 }), ["push", "--porcelain", "--no-follow-tags", url, `${sha}:refs/heads/factory/7`]);
  for (const bad of [
    { remoteUrl: url, candidate: "main", issue: 7 }, { remoteUrl: url, candidate: sha.toUpperCase(), issue: 7 }, { remoteUrl: url, candidate: `+${sha}`, issue: 7 },
    { remoteUrl: url, candidate: sha, issue: 0 }, { remoteUrl: url, candidate: sha, issue: 1.2 }, { remoteUrl: url, candidate: sha, issue: Number.NaN },
    { remoteUrl: "--receive-pack=evil", candidate: sha, issue: 7 }, { remoteUrl: "-f", candidate: sha, issue: 7 },
    { remoteUrl: "http://github.com/o/r.git", candidate: sha, issue: 7 }, { remoteUrl: "ssh://git@github.com/o/r.git", candidate: sha, issue: 7 },
    { remoteUrl: "https://evil.example/o/r.git", candidate: sha, issue: 7 }, { remoteUrl: "https://github.com.evil.example/o/r.git", candidate: sha, issue: 7 },
    { remoteUrl: "https://github.com/o/r.git extra", candidate: sha, issue: 7 }, { remoteUrl: "ext::sh -c evil", candidate: sha, issue: 7 },
    { remoteUrl: "/etc", candidate: sha, issue: 7 }, { remoteUrl: "https://github.com/o/..", candidate: sha, issue: 7 },
  ]) assert.throws(() => buildPushArgs(bad as Parameters<typeof buildPushArgs>[0]), () => true, JSON.stringify(bad));
  assert.ok(GITHUB_URL_RE.test(url) && !GITHUB_URL_RE.test("https://github.com/o"));
});

test("T-36 assertNoForcePush lehnt Force, Löschen, Mirror, mehrere und fremde Refspecs ab", () => {
  const sha = "b".repeat(40), spec = `${sha}:refs/heads/factory/7`, url = "https://github.com/o/r.git";
  assertNoForcePush(["push", url, spec]);
  for (const args of [
    ["push", "-f", url, spec], ["push", "--force", url, spec], ["push", "--force-with-lease", url, spec], ["push", "--force-with-lease=refs/heads/x:abc", url, spec],
    ["push", "--mirror", url], ["push", "--delete", url, spec], ["push", "-d", url, spec], ["push", "--all", url], ["push", "--tags", url, spec],
    ["push", "--no-verify", url, spec], ["push", "-o", "ci.skip", url, spec], ["push", "--receive-pack=x", url, spec], ["push", "--atomic", url, spec],
    ["push", url, `+${spec}`], ["push", url, `:refs/heads/factory/7`], ["push", url, `${sha}:refs/heads/main`], ["push", url, `${sha}:refs/tags/v1`],
    ["push", url, spec, `${sha}:refs/heads/factory/8`], ["push", url], ["push", url, "main"], ["fetch", url, spec], [],
  ]) assert.throws(() => assertNoForcePush(args), () => true, args.join(" "));
});

function remoteWith(w: World, base: string): string {
  const remote = join(w.root, "remote.git");
  git(w.root, ["clone", "-q", "--bare", w.trusted, remote]);
  git(remote, ["branch", `factory/${ISSUE}`, base]);
  return remote;
}
const LOCAL = /^\/[A-Za-z0-9._\/-]+\/remote\.git$/;

test("T-36 Push in ein lokales Bare-Repository: Fast-Forward gelingt, Remote-Head wird nachgeprüft", async () => withWorldAsync(async (w) => {
  const b = prepared(w);
  const remote = remoteWith(w, w.base);
  const r = pushFastForward(makeGitRunner(w.tmp), { cloneDir: b.cloneDir, remoteUrl: remote, candidate: b.candidate, issue: ISSUE, allowedUrl: LOCAL });
  assert.deepEqual(r, { ok: true });
  assert.equal(git(remote, ["rev-parse", `refs/heads/factory/${ISSUE}`]).trim(), b.candidate);
  assert.equal(git(remote, ["for-each-ref", "--format=%(refname)"]).split("\n").filter((x) => x.startsWith("refs/tags")).length, 0);
  assert.equal((await verifyRemoteHead(mockGh({ ref: b.candidate }), { repo: REPO, issue: ISSUE, candidate: b.candidate })).ok, true);
  b.dispose();
}));

test("T-36 inzwischen verschobener Remote-Branch: der Push wird als Nicht-Fast-Forward abgelehnt, nichts wird überschrieben", async () => withWorldAsync(async (w) => {
  const b = prepared(w);
  const remote = remoteWith(w, w.base);
  // ein Mensch pusht in der Zwischenzeit auf factory/7
  const human = join(w.root, "human");
  git(w.root, ["clone", "-q", remote, human]);
  git(human, ["checkout", "-q", `factory/${ISSUE}`]);
  const humanSha = commitFile(human, "docs/human.md", "mensch\n");
  git(human, ["push", "-q", "origin", `factory/${ISSUE}`]);
  const r = pushFastForward(makeGitRunner(w.tmp), { cloneDir: b.cloneDir, remoteUrl: remote, candidate: b.candidate, issue: ISSUE, allowedUrl: LOCAL });
  assert.equal(r.ok, false);
  assert.equal((r as { code: string }).code, "push-rejected");
  assert.equal(git(remote, ["rev-parse", `refs/heads/factory/${ISSUE}`]).trim(), humanSha, "der Commit des Menschen muss erhalten bleiben");
  // die Nachprüfung erkennt, dass der Kandidat nicht der Remote-Head ist
  const v = await verifyRemoteHead(mockGh({ ref: humanSha }), { repo: REPO, issue: ISSUE, candidate: b.candidate });
  assert.equal(v.ok, false);
  assert.equal((v as { code: string }).code, "push-mismatch");
  b.dispose();
}));

test("T-36 pushFastForward: ungültige Eingaben, nicht erlaubte URL, fehlender Remote, git-Fehler, Ausnahme", () => withWorld((w) => {
  const b = prepared(w);
  const g = makeGitRunner(w.tmp);
  const base = { cloneDir: b.cloneDir, remoteUrl: join(w.root, "remote.git"), candidate: b.candidate, issue: ISSUE, allowedUrl: LOCAL };
  // nicht erlaubte URL (Standard: nur github.com über HTTPS)
  assert.equal(pushFastForward(g, { ...base, allowedUrl: undefined }).ok, false);
  assert.equal((pushFastForward(g, { ...base, candidate: "main" }) as { code: string }).code, "invalid-push");
  // Remote existiert nicht
  assert.equal((pushFastForward(g, base) as { code: string }).code, "push-rejected");
  assert.equal((pushFastForward(() => ({ status: null, stdout: "", stderr: "", error: new Error("ETIMEDOUT") }), base) as { code: string }).code, "push-failed");
  assert.equal((pushFastForward((() => null) as never, base) as { code: string }).code, "push-failed");
  assert.equal((pushFastForward(() => { throw new Error("x"); }, base) as { code: string }).code, "exception");
  b.dispose();
}));

test("T-36 fetchRemoteHead: nur eine vollständige SHA ist gültig", async () => {
  assert.equal(await fetchRemoteHead(mockGh({ ref: "e".repeat(40) }), REPO, ISSUE), "e".repeat(40));
  for (const ref of ["", "x", "e".repeat(39), "e".repeat(41), "E".repeat(40), new Error("boom")]) {
    await assert.rejects(fetchRemoteHead(mockGh({ ref }), REPO, ISSUE), () => true, String(ref));
  }
});
