// Tests für den Nachweis der Abnahme-SHA (Arbeitspaket 7): T-54, T-57. Echte temporäre Git-Repositories.
// Ausführen: node --test runner/ci-attest.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkAttest, checkGitStateAfterRun, parseAttest } from "./ci-attest.ts";
import { CheckFailed } from "./ci-git.ts";
import { commitFile, git, withWorld } from "./ci-fixture.ts";

const H = "a".repeat(40), T = "b".repeat(40);
const line = (h = H, t = T) => `SF-ATTEST start head=${h} tree=${t}`;

test("T-54 parseAttest: nur die erste Zeile der Logs zählt", () => {
  assert.deepEqual(parseAttest(`${line()}\nweiter\n`), { head: H, tree: T });
  assert.deepEqual(parseAttest(`\n\n${line()}\n${line("c".repeat(40))}\n`), { head: H, tree: T });
  // eine spät ausgegebene Zeile ist keine Attestierung, auch wenn sie formal gültig ist
  assert.equal(parseAttest(`vorher\n${line()}\n`), null);
  assert.deepEqual(parseAttest(`${line()}\r\n`), { head: H, tree: T });
  // erste Zeile ungültig, spätere gültig ⇒ keine Attestierung
  assert.equal(parseAttest(`SF-ATTEST start head=zzz tree=${T}\n${line()}\n`), null);
  assert.equal(parseAttest(`SF-ATTEST start head=${H} tree=${T} extra\n${line()}`), null);
  assert.equal(parseAttest(`  ${line()}`), null);
  assert.equal(parseAttest(`xSF-ATTEST start head=${H} tree=${T}`), null);
  for (const v of [null, undefined, "", "nichts", 5 as never]) assert.equal(parseAttest(v), null);
  assert.equal(parseAttest(line(H.toUpperCase())), null);
});

test("T-54 checkAttest vergleicht Head und Tree mit dem Host-Klon", () => {
  assert.deepEqual(checkAttest(line(), { head: H, tree: T }), { ok: true });
  assert.equal((checkAttest(line("c".repeat(40)), { head: H, tree: T }) as { code: string }).code, "attest-head");
  assert.equal((checkAttest(line(H, "c".repeat(40)), { head: H, tree: T }) as { code: string }).code, "attest-tree");
  assert.equal((checkAttest("nichts", { head: H, tree: T }) as { code: string }).code, "attest-missing");
  assert.equal(checkAttest(line(), { head: "x", tree: T }).ok, false);
});

const fails = (fn: () => void) => assert.throws(fn, (e: unknown) => e instanceof CheckFailed);

test("T-57 checkGitStateAfterRun: Head und Ref gleich H", () => withWorld((w) => {
  const head = git(w.agent, ["rev-parse", "HEAD"]).trim();
  checkGitStateAfterRun(w.agent, head); // Branch main
  git(w.agent, ["checkout", "-q", "--detach", head]);
  checkGitStateAfterRun(w.agent, head);
  fails(() => checkGitStateAfterRun(w.agent, "f".repeat(40)));
  fails(() => checkGitStateAfterRun(w.agent, "abc"));
  commitFile(w.agent, "src/a.ts", "neu\n");
  fails(() => checkGitStateAfterRun(w.agent, head));
}));

test("T-57 gepackte Refs werden gelesen, kaputte Formate verworfen", () => withWorld((w) => {
  const head = git(w.agent, ["rev-parse", "HEAD"]).trim();
  git(w.agent, ["pack-refs", "--all"]);
  rmSync(join(w.agent, ".git", "refs", "heads", "main"), { force: true });
  checkGitStateAfterRun(w.agent, head);
  for (const bad of ["ref: refs/heads/../../x\n", "ref: nicht-refs/x\n", "müll\n", ""]) {
    writeFileSync(join(w.agent, ".git", "HEAD"), bad);
    fails(() => checkGitStateAfterRun(w.agent, head));
  }
  writeFileSync(join(w.agent, ".git", "HEAD"), "ref: refs/heads/gibt-es-nicht\n");
  fails(() => checkGitStateAfterRun(w.agent, head));
}));

test("T-57 Symlink in .git, .git als Symlink, fehlendes .git, HEAD als Symlink", () => withWorld((w) => {
  const head = git(w.agent, ["rev-parse", "HEAD"]).trim();
  symlinkSync("/etc", join(w.agent, ".git", "boese"));
  fails(() => checkGitStateAfterRun(w.agent, head));
  rmSync(join(w.agent, ".git", "boese"));
  checkGitStateAfterRun(w.agent, head);
  const copy = join(w.root, "kopie"); mkdirSync(copy);
  symlinkSync(join(w.agent, ".git"), join(copy, ".git"));
  fails(() => checkGitStateAfterRun(copy, head));
  fails(() => checkGitStateAfterRun(join(w.root, "leer"), head));
  writeFileSync(join(w.root, "ziel"), `${head}\n`);
  rmSync(join(w.agent, ".git", "HEAD")); symlinkSync(join(w.root, "ziel"), join(w.agent, ".git", "HEAD"));
  fails(() => checkGitStateAfterRun(w.agent, head));
}));
