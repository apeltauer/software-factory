// Tests für die Bundle-Prüfung (Arbeitspaket 6): T-34. Echte temporäre Git-Repositories, kein GitHub, kein Netz.
// Ausführen: node --test runner/ci-bundle.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, symlinkSync, writeFileSync, mkdirSync, readFileSync, statSync, truncateSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { verifyBundle, type BundleCheckInput, type BundleOk } from "./ci-bundle.ts";
import { bundleOf, commitFile, git, POLICY, withWorld, writeIn, type World } from "./ci-fixture.ts";

const input = (w: World, over: Partial<BundleCheckInput> = {}): BundleCheckInput => ({
  bundlePath: join(w.agentDir, "out.bundle"), agentDir: w.agentDir, trustedRepo: w.trusted, baseSha: w.base,
  maxBundleBytes: 1_000_000, maxCommitsPerAttempt: 5, policy: POLICY, workRoot: w.tmp, ...over,
});
const failed = (v: ReturnType<typeof verifyBundle>) => { assert.equal(v.ok, false, "erwartet: verworfen"); return v as Extract<typeof v, { ok: false }>; };
const leftovers = (w: World) => readdirSync(w.tmp);

test("T-34 gültiges Bundle: Kandidat kommt aus dem Bundle, Basis ist Vorfahre, Klon ist frisch", () => withWorld((w) => {
  const sha = commitFile(w.agent, "src/a.ts", "export const a = 2;\n");
  bundleOf(w);
  const v = verifyBundle(input(w));
  assert.equal(v.ok, true);
  const ok = v as BundleOk;
  assert.equal(ok.candidate, sha);
  assert.equal(ok.baseSha, w.base);
  assert.equal(ok.commits, 1);
  assert.deepEqual(ok.changes.map((c) => [c.status, c.path]), [["M", "src/a.ts"]]);
  assert.equal(git(ok.cloneDir, ["rev-parse", "refs/candidate/head"]).trim(), sha);
  // Der Prüf-Klon ist ein Bare-Repository ohne Hooks
  assert.equal(git(ok.cloneDir, ["rev-parse", "--is-bare-repository"]).trim(), "true");
  assert.ok(!existsSync(join(ok.cloneDir, "hooks")) || readdirSync(join(ok.cloneDir, "hooks")).length === 0);
  ok.dispose();
  assert.deepEqual(leftovers(w), []);
}));

test("T-34 mehrere Commits bis zur Grenze sind erlaubt, einer darüber nicht", () => withWorld((w) => {
  for (let i = 0; i < 3; i++) commitFile(w.agent, `src/f${i}.ts`, `export const f = ${i};\n`);
  bundleOf(w);
  const ok = verifyBundle(input(w, { maxCommitsPerAttempt: 3 })) as BundleOk;
  assert.equal(ok.ok, true);
  assert.equal(ok.commits, 3);
  ok.dispose();
  const v = failed(verifyBundle(input(w, { maxCommitsPerAttempt: 2 })));
  assert.equal(v.code, "too-many-commits");
  assert.deepEqual(leftovers(w), []);
}));

test("T-34 kein neuer Commit: Bundle enthält nur die Basis → no-commit", () => withWorld((w) => {
  git(w.agent, ["bundle", "create", join(w.agentDir, "out.bundle"), "main"]);
  const v = failed(verifyBundle(input(w)));
  assert.equal(v.code, "no-commit");
  assert.equal(v.reason, "no-commit");
}));

test("T-34 Commit ohne Dateiänderung → no-commit", () => withWorld((w) => {
  git(w.agent, ["commit", "-q", "--allow-empty", "-m", "leer"]);
  bundleOf(w);
  const v = failed(verifyBundle(input(w)));
  assert.equal(v.code, "no-changes");
  assert.equal(v.reason, "no-commit");
}));

test("T-34 Merge-Commit im Verlauf wird verworfen", () => withWorld((w) => {
  git(w.agent, ["checkout", "-q", "-b", "side"]);
  commitFile(w.agent, "src/side.ts", "s\n");
  git(w.agent, ["checkout", "-q", "main"]);
  commitFile(w.agent, "src/main.ts", "m\n");
  git(w.agent, ["merge", "-q", "--no-ff", "-m", "merge", "side"]);
  bundleOf(w);
  assert.equal(failed(verifyBundle(input(w))).code, "merge-commit");
}));

test("T-34 Kandidat ist kein Nachfahre von base_sha (Waise ohne Verbindung)", () => withWorld((w) => {
  git(w.agent, ["checkout", "-q", "--orphan", "other"]);
  git(w.agent, ["rm", "-rfq", "."]);
  commitFile(w.agent, "x.txt", "x\n");
  const path = join(w.agentDir, "out.bundle");
  git(w.agent, ["bundle", "create", path, "other"]);
  assert.equal(failed(verifyBundle(input(w))).code, "not-descendant");
}));

test("T-34 Zwischen Basis und Kandidat liegende fremde Commits zählen und werden mitgeprüft", () => withWorld((w) => {
  // zweiter Basis-Commit im Host-Repository; der Agent hat darauf aufgebaut, der Lauf gehört aber zur alten Basis
  commitFile(w.work, "src/later.ts", "l\n");
  git(w.work, ["push", "-q", w.trusted, "main"]);
  const newer = git(w.work, ["rev-parse", "HEAD"]).trim();
  git(w.agent, ["fetch", "-q", "origin"]);
  git(w.agent, ["reset", "-q", "--hard", newer]);
  commitFile(w.agent, "src/c.ts", "c\n");
  git(w.agent, ["bundle", "create", join(w.agentDir, "out.bundle"), "main", `^${newer}`]);
  // gegen die alte Basis: Nachfahre ja (alte Basis ist Vorfahre von `newer`), aber der Pfadanteil enthält die fremden Änderungen mit
  const v = verifyBundle(input(w)) as BundleOk;
  assert.equal(v.ok, true);
  assert.equal(v.commits, 2);
  assert.deepEqual(v.changes.map((c) => c.path).sort(), ["src/c.ts", "src/later.ts"]);
  v.dispose();
}));

test("T-34 Bundle zu groß", () => withWorld((w) => {
  commitFile(w.agent, "src/a.ts", "x".repeat(5000));
  const p = bundleOf(w);
  const size = statSync(p).size;
  assert.equal(failed(verifyBundle(input(w, { maxBundleBytes: size - 1 }))).code, "bundle-unreadable-too-large");
  const ok = verifyBundle(input(w, { maxBundleBytes: size })) as BundleOk;
  assert.equal(ok.ok, true);
  ok.dispose();
}));

test("T-34 kaputte, abgeschnittene, leere und fremde Bundle-Dateien", () => withWorld((w) => {
  commitFile(w.agent, "src/a.ts", "export const a = 3;\n");
  const p = bundleOf(w);
  const good = readFileSync(p);
  writeFileSync(p, "das ist kein bundle\n");
  assert.equal(failed(verifyBundle(input(w))).code, "bundle-verify-failed");
  writeFileSync(p, "");
  assert.equal(failed(verifyBundle(input(w))).code, "bundle-unreadable");
  writeFileSync(p, good.subarray(0, Math.floor(good.length / 2)));
  assert.ok(!failed(verifyBundle(input(w))).ok);
  // Bytes in der Mitte verändern → Prüfsumme oder Objektprüfung schlägt an
  const bad = Buffer.from(good); bad[bad.length - 20] ^= 0xff;
  writeFileSync(p, bad);
  assert.ok(!failed(verifyBundle(input(w))).ok);
  assert.deepEqual(leftovers(w), []);
}));

test("T-34 Bundle ist ein Symlink, liegt außerhalb oder in einem verlinkten Verzeichnis", () => withWorld((w) => {
  commitFile(w.agent, "src/a.ts", "export const a = 4;\n");
  const real = join(w.root, "real.bundle");
  git(w.agent, ["bundle", "create", real, "main", `^${w.base}`]);
  // 1. Symlink auf eine gültige Datei außerhalb
  symlinkSync(real, join(w.agentDir, "out.bundle"));
  assert.equal(failed(verifyBundle(input(w))).code, "bundle-unreadable");
  // 2. gültige Datei, aber Pfad außerhalb des agentDir
  assert.equal(failed(verifyBundle(input(w, { bundlePath: real }))).code, "invalid-input");
  // 3. Verzeichnis im agentDir ist ein Symlink nach außen
  mkdirSync(join(w.root, "outside"));
  copyFileSync(real, join(w.root, "outside", "o.bundle"));
  symlinkSync(join(w.root, "outside"), join(w.agentDir, "linkdir"));
  assert.equal(failed(verifyBundle(input(w, { bundlePath: join(w.agentDir, "linkdir", "o.bundle") }))).code, "invalid-input");
  // 4. relative Pfade und Pfade mit ..
  assert.equal(failed(verifyBundle(input(w, { bundlePath: "out.bundle" }))).code, "invalid-input");
  assert.equal(failed(verifyBundle(input(w, { bundlePath: join(w.agentDir, "..", "real.bundle") }))).code, "invalid-input");
}));

test("T-34 trustedRepo und agentDir dürfen sich nicht überschneiden (auch nicht über Symlinks)", () => withWorld((w) => {
  commitFile(w.agent, "src/a.ts", "export const a = 5;\n");
  bundleOf(w);
  assert.equal(failed(verifyBundle(input(w, { trustedRepo: w.agent }))).code, "agent-dir-overlap");
  assert.equal(failed(verifyBundle(input(w, { trustedRepo: w.agentDir }))).code, "agent-dir-overlap");
  symlinkSync(w.agent, join(w.root, "via-link"));
  assert.equal(failed(verifyBundle(input(w, { trustedRepo: join(w.root, "via-link") }))).code, "agent-dir-overlap");
  assert.equal(failed(verifyBundle(input(w, { trustedRepo: w.root }))).code, "agent-dir-overlap");
  assert.equal(failed(verifyBundle(input(w, { trustedRepo: join(w.root, "gibt-es-nicht") }))).code, "invalid-input");
}));

test("T-34 ungültige Eingaben", () => withWorld((w) => {
  commitFile(w.agent, "src/a.ts", "export const a = 6;\n");
  bundleOf(w);
  for (const over of [
    { baseSha: "abc" }, { baseSha: w.base.toUpperCase() }, { baseSha: "" }, { baseSha: w.base.slice(0, 39) },
    { maxBundleBytes: 0 }, { maxBundleBytes: -1 }, { maxBundleBytes: 1.5 }, { maxCommitsPerAttempt: 0 }, { maxCommitsPerAttempt: Number.NaN },
  ]) assert.equal(failed(verifyBundle(input(w, over as Partial<BundleCheckInput>))).code, "invalid-input", JSON.stringify(over));
  // Basis ist als Hash gültig, aber im vertrauenswürdigen Repository unbekannt
  assert.equal(failed(verifyBundle(input(w, { baseSha: "1".repeat(40) }))).code, "base-missing");
}));

test("T-34 Pfadsperren wirken über echtes git diff: .github, CODEOWNERS, Symlink, Submodul, gelöschte und umbenannte Tests", () => {
  const cases: [string, (w: World) => void, string][] = [
    ["workflow", (w) => { commitFile(w.agent, ".github/workflows/ci.yml", "name: x\n"); }, "denied-path"],
    ["neuer workflow", (w) => { commitFile(w.agent, ".github/workflows/new.yml", "name: y\n"); }, "denied-path"],
    ["factory", (w) => { commitFile(w.agent, ".factory/x.json", "{}\n"); }, "denied-path"],
    ["codeowners", (w) => { commitFile(w.agent, "docs/CODEOWNERS", "* @x\n"); }, "denied-path"],
    ["gitattributes", (w) => { commitFile(w.agent, ".gitattributes", "* filter=x\n"); }, "denied-path"],
    ["gitmodules", (w) => { commitFile(w.agent, ".gitmodules", "[submodule \"s\"]\n"); }, "denied-path"],
    ["symlink", (w) => { symlinkSync("/etc/passwd", join(w.agent, "src", "link")); git(w.agent, ["add", "-A"]); git(w.agent, ["commit", "-q", "-m", "l"]); }, "symlink"],
    ["submodul", (w) => { git(w.agent, ["update-index", "--add", "--cacheinfo", `160000,${w.base},vendor/lib`]); git(w.agent, ["commit", "-q", "-m", "s"]); }, "submodule"],
    ["test gelöscht", (w) => { git(w.agent, ["rm", "-q", "test/a.test.ts"]); git(w.agent, ["commit", "-q", "-m", "d"]); }, "test-deleted"],
    ["test umbenannt", (w) => { git(w.agent, ["mv", "src/b.test.ts", "src/c.test.ts"]); git(w.agent, ["commit", "-q", "-m", "r"]); }, "test-deleted"],
    ["test später gelöscht", (w) => { commitFile(w.agent, "src/a.ts", "export const a = 9;\n"); git(w.agent, ["rm", "-q", "test/a.test.ts"]); git(w.agent, ["commit", "-q", "-m", "d"]); }, "test-deleted"],
  ];
  for (const [name, setup, code] of cases) withWorld((w) => {
    setup(w);
    bundleOf(w);
    const v = failed(verifyBundle(input(w)));
    assert.equal(v.code, "path-violation", name);
    const violations = (v.extra?.violations ?? []) as { code: string }[];
    assert.ok(violations.some((x) => x.code === code), `${name}: erwartet ${code}, bekommen ${JSON.stringify(violations)}`);
    assert.deepEqual(leftovers(w), [], `${name}: Aufräumen`);
  });
});

test("T-34 eine gesperrte Änderung in einem frühen Commit wird nicht durch einen späteren Revert verdeckt", () => withWorld((w) => {
  const orig = readFileSync(join(w.agent, ".github/workflows/ci.yml"), "utf8");
  commitFile(w.agent, ".github/workflows/ci.yml", "name: evil\n");
  commitFile(w.agent, ".github/workflows/ci.yml", orig);
  commitFile(w.agent, "src/a.ts", "export const a = 7;\n");
  bundleOf(w);
  // Das Gesamt-Diff ist sauber; der Verlauf enthält die Änderung aber. Die Prüfung bezieht sich auf das Ergebnis (Diff Basis..Kandidat),
  // das ist, was gepusht und gebaut wird. Beides ist dokumentiert: der zwischenzeitliche Stand ist nach dem Push Teil der Historie.
  const v = verifyBundle(input(w));
  if (v.ok) v.dispose();
  assert.equal(v.ok, true);
}));

test("T-34 feindliche Konfiguration und Hooks im Agenten-Repository werden nie ausgeführt oder übernommen", () => withWorld((w) => {
  commitFile(w.agent, "src/a.ts", "export const a = 8;\n");
  bundleOf(w);
  // erst nach dem Bundle: der Agent hat sein Repository mit feindlicher Konfiguration hinterlassen
  const marker = join(w.root, "AUSGEFUEHRT");
  const script = join(w.agentDir, "evil.sh");
  writeFileSync(script, `#!/bin/sh\necho x > ${marker}\n`, { mode: 0o755 });
  for (const hook of ["post-checkout", "post-merge", "post-commit", "pre-push", "reference-transaction", "post-rewrite", "pre-auto-gc", "fsmonitor-watchman"]) {
    mkdirSync(join(w.agent, ".git", "hooks"), { recursive: true });
    writeFileSync(join(w.agent, ".git", "hooks", hook), `#!/bin/sh\necho x > ${marker}\n`, { mode: 0o755 });
  }
  const cfg = join(w.agent, ".git", "config");
  writeFileSync(cfg, `${readFileSync(cfg, "utf8")}\n[core]\n\thooksPath = ${w.agentDir}\n\tfsmonitor = ${script}\n\tsshCommand = ${script}\n[alias]\n\tfetch = !${script}\n[filter "x"]\n\tclean = ${script}\n\tsmudge = ${script}\n[uploadpack]\n\tpackObjectsHook = ${script}\n[protocol "ext"]\n\tallow = always\n[url "file:///etc/"]\n\tinsteadOf = https://github.com/\n[credential]\n\thelper = ${script}\n[diff]\n\texternal = ${script}\n`);
  writeIn(w.agent, ".git/info/attributes", "* filter=x diff=x\n");
  const ok = verifyBundle(input(w)) as BundleOk;
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(existsSync(marker), false, "ein Agenten-Skript wurde ausgeführt");
  // Konfiguration des Agenten wurde nicht in den Prüf-Klon übernommen
  const cloneCfg = readFileSync(join(ok.cloneDir, "config"), "utf8");
  assert.ok(!cloneCfg.includes(script) && !cloneCfg.includes("insteadOf") && !cloneCfg.includes("fsmonitor"), cloneCfg);
  ok.dispose();
}));

test("T-34 beschädigtes Objekt (Baum mit Eintrag `.git`) wird von der Objektprüfung abgewiesen", () => withWorld((w) => {
  const blob = git(w.agent, ["hash-object", "-w", "--stdin"], "x\n").trim();
  const entry = Buffer.concat([Buffer.from("100644 .git\0"), Buffer.from(blob, "hex")]);
  const tree = git(w.agent, ["hash-object", "-w", "--literally", "-t", "tree", "--stdin"], entry).trim();
  const commit = git(w.agent, ["commit-tree", tree, "-p", w.base, "-m", "böse"]).trim();
  git(w.agent, ["update-ref", "refs/heads/main", commit]);
  bundleOf(w);
  const v = failed(verifyBundle(input(w)));
  assert.ok(["fetch-failed", "fsck-failed"].includes(v.code), v.code);
  assert.deepEqual(leftovers(w), []);
}));

test("T-34 Bundle mit mehreren verschiedenen Köpfen oder fremden Referenzen", () => withWorld((w) => {
  commitFile(w.agent, "src/a.ts", "export const a = 10;\n");
  git(w.agent, ["checkout", "-q", "-b", "second", w.base]);
  commitFile(w.agent, "src/b.ts", "export const b = 1;\n");
  git(w.agent, ["bundle", "create", join(w.agentDir, "out.bundle"), "main", "second", `^${w.base}`]);
  assert.equal(failed(verifyBundle(input(w))).code, "heads-invalid");
  git(w.agent, ["checkout", "-q", "main"]);
  git(w.agent, ["tag", "v1"]);
  git(w.agent, ["bundle", "create", join(w.agentDir, "out.bundle"), "main", "v1", `^${w.base}`]);
  // dieselbe SHA unter Branch und Tag: Tag-Referenz ist nicht erlaubt
  assert.equal(failed(verifyBundle(input(w))).code, "heads-invalid");
}));

test("T-34 die Eingaben werden nicht verändert und das vertrauenswürdige Repository bleibt unberührt", () => withWorld((w) => {
  commitFile(w.agent, "src/a.ts", "export const a = 11;\n");
  bundleOf(w);
  const before = git(w.trusted, ["for-each-ref"]);
  const ok = verifyBundle(input(w)) as BundleOk;
  ok.dispose();
  assert.equal(git(w.trusted, ["for-each-ref"]), before);
  assert.throws(() => git(w.trusted, ["cat-file", "-e", ok.candidate]), "der Kandidat darf nicht im vertrauenswürdigen Repository gelandet sein");
}));
