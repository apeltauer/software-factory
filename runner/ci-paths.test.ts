// Tests für die Pfadsperren (Arbeitspaket 6): T-33. Reine Funktionen, kein Git.
// Ausführen: node --test runner/ci-paths.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { ALWAYS_DENIED, checkChanges, matchesGlob, parseRawDiffZ, pathProblem, type RawChange } from "./ci-paths.ts";

const SHA = "a".repeat(40), SHA2 = "b".repeat(40);
const ch = (status: string, oldMode: string, newMode: string, path: string): RawChange => ({ status, oldMode, newMode, path });
const add = (path: string, mode = "100644") => ch("A", "000000", mode, path);
const mod = (path: string) => ch("M", "100644", "100644", path);
const del = (path: string) => ch("D", "100644", "000000", path);
const policy = { denylist: [".github/**", ".factory/**", "CODEOWNERS"], testPathGlobs: ["**/*.test.ts", "test/**"] };
const codes = (c: RawChange[]) => checkChanges(c, policy).map((v) => v.code);
const raw = (...e: [string, string, string, string, string, string][]) => e.map(([o, n, a, b, s, p]) => `:${o} ${n} ${a} ${b} ${s}\0${p}\0`).join("");

test("T-33 parseRawDiffZ: gültige Ausgabe, Sonderzeichen im Pfad bleiben erhalten", () => {
  assert.deepEqual(parseRawDiffZ(""), []);
  const out = raw(["100644", "100644", SHA, SHA2, "M", "src/a.ts"], ["000000", "100644", "0".repeat(40), SHA2, "A", "dir/na\nme äö.ts"]);
  assert.deepEqual(parseRawDiffZ(out), [ch("M", "100644", "100644", "src/a.ts"), ch("A", "000000", "100644", "dir/na\nme äö.ts")]);
});

test("T-33 parseRawDiffZ: kaputte Ausgabe wirft (wird fail-closed behandelt)", () => {
  const good = raw(["100644", "100644", SHA, SHA2, "M", "a"]);
  assert.throws(() => parseRawDiffZ(good.slice(0, -1)));            // nicht mit NUL abgeschlossen
  assert.throws(() => parseRawDiffZ(good + "x\0"));                  // ungerade Felder
  assert.throws(() => parseRawDiffZ(":zzz\0a\0"));                   // ungültiger Eintrag
  assert.throws(() => parseRawDiffZ(`:100644 100644 abc def M\0a\0`)); // abgekürzte SHAs
  assert.throws(() => parseRawDiffZ(":100644 100644 " + SHA + " " + SHA2 + " Mx\0a\0"));
});

test("T-33 pathProblem: unsichere Pfade", () => {
  for (const p of ["", "a\0b", "a\\b", "/abs", "a//b", "a/", "./a", "a/./b", "../a", "a/../b", ".git/config", "src/.GIT/x", ".git./x", ".git /x", "C:foo", "a\u0001b", "a\u007fb"]) {
    assert.ok(pathProblem(p), `Pfad ${JSON.stringify(p)} muss ein Problem sein`);
  }
  for (const p of ["src/a.ts", ".github/workflows/ci.yml", ".gitignore", "a b/c.ts", "äö/x"]) assert.equal(pathProblem(p), null, p);
});

test("T-33 Globs: ** , *, ?, Groß-/Kleinschreibung und Unicode-Normalisierung", () => {
  assert.ok(matchesGlob("a.test.ts", "**/*.test.ts"));
  assert.ok(matchesGlob("x/y/a.test.ts", "**/*.test.ts"));
  assert.ok(!matchesGlob("a.test.tsx", "**/*.test.ts"));
  assert.ok(matchesGlob(".github/workflows/ci.yml", ".github/**"));
  assert.ok(!matchesGlob(".githubx/a", ".github/**"));
  assert.ok(!matchesGlob("x/.github/a", ".github/**"));
  assert.ok(matchesGlob(".GitHub/Workflows/X.yml", ".github/**"));
  assert.ok(matchesGlob("CODEOWNERS", "CODEOWNERS"));
  assert.ok(!matchesGlob("docs/CODEOWNERS", "CODEOWNERS"));
  assert.ok(matchesGlob("a/b", "a/?"));
  assert.ok(!matchesGlob("a/bc", "a/?"));
  assert.ok(matchesGlob("a/x.y", "a/*.y"));
  assert.ok(!matchesGlob("a/b/x.y", "a/*.y"));
  assert.ok(matchesGlob("caf\u00e9/x", "cafe\u0301/x".normalize("NFC")));
  assert.ok(matchesGlob("cafe\u0301/x", "caf\u00e9/x"));
  assert.ok(matchesGlob("a.b", "a.b") && !matchesGlob("axb", "a.b")); // Punkt ist kein Joker
});

test("T-33 erlaubte Änderungen ergeben keine Verstöße", () => {
  assert.deepEqual(codes([mod("src/a.ts"), add("src/new.ts"), add("scripts/run.sh", "100755"), mod("test/a.test.ts"), add("test/new.test.ts"), del("src/old.ts")]), []);
  assert.deepEqual(codes([]), []);
});

test("T-33 gesperrte Pfade: .github, .factory, CODEOWNERS, .gitmodules, .gitattributes (auch verschachtelt, auch Groß-/Kleinschreibung)", () => {
  for (const p of [".github/workflows/ci.yml", ".GITHUB/x", ".factory/config.json", "CODEOWNERS", "docs/CODEOWNERS", ".gitmodules", "sub/.gitmodules", ".gitattributes", "a/b/.GitAttributes"]) {
    assert.ok(codes([mod(p)]).includes("denied-path"), p);
    assert.ok(codes([add(p)]).includes("denied-path"), `neu: ${p}`);
    assert.ok(codes([del(p)]).includes("denied-path"), `gelöscht: ${p}`);
  }
  assert.ok(ALWAYS_DENIED.includes("**/.gitmodules"));
});

test("T-33 die eingebaute Sperre gilt auch bei leerer Konfiguration", () => {
  const v = checkChanges([mod(".gitmodules"), mod("x/CODEOWNERS")], { denylist: [], testPathGlobs: [] });
  assert.equal(v.length, 2);
});

test("T-33 Symlinks und Submodule, neu oder als Typwechsel", () => {
  assert.deepEqual(codes([add("src/link", "120000")]), ["symlink"]);
  assert.deepEqual(codes([ch("T", "100644", "120000", "src/a.ts")]), ["symlink"]);
  assert.deepEqual(codes([mod("x"), ch("M", "120000", "120000", "src/link")]), ["symlink"]);
  assert.deepEqual(codes([add("vendor/lib", "160000")]), ["submodule"]);
  assert.deepEqual(codes([ch("T", "100644", "160000", "src/a.ts")]), ["submodule"]);
  // ein Symlink, der entfernt wird, ist kein Verstoß
  assert.deepEqual(codes([ch("D", "120000", "000000", "src/link")]), []);
  // ein Symlink auf einen gesperrten Pfad hat zwei Verstöße
  assert.deepEqual(codes([add(".github/x", "120000")]).sort(), ["denied-path", "symlink"]);
});

test("T-33 gelöschte oder umbenannte Testdateien", () => {
  assert.deepEqual(codes([del("test/a.test.ts")]), ["test-deleted"]);
  assert.deepEqual(codes([del("src/b.test.ts")]), ["test-deleted"]);
  // Umbenennung = Löschung + Neuanlage (git diff --no-renames)
  assert.deepEqual(codes([del("src/b.test.ts"), add("src/c.test.ts")]), ["test-deleted"]);
  assert.deepEqual(codes([del("test/Deep/x.ts")]), ["test-deleted"]);
  // Testdatei durch Symlink ersetzt
  assert.deepEqual(codes([ch("T", "100644", "120000", "src/b.test.ts")]).sort(), ["symlink", "test-deleted"]);
  // Ändern oder Hinzufügen bleibt erlaubt
  assert.deepEqual(codes([mod("src/b.test.ts"), add("test/z.ts")]), []);
});

test("T-33 unbekannte Status, Modi und unsichere Pfade sind Verstöße (fail-closed)", () => {
  assert.deepEqual(codes([ch("R", "100644", "100644", "a")]), ["bad-status"]);
  assert.deepEqual(codes([ch("U", "100644", "100644", "a")]), ["bad-status"]);
  assert.deepEqual(codes([ch("M", "10064", "100644", "a")]), ["bad-mode"]);
  assert.deepEqual(codes([ch("M", "100644", "100664", "a")]), ["bad-mode"]);
  assert.deepEqual(codes([mod("a/../b")]), ["bad-path"]);
  assert.deepEqual(codes([mod(".git/hooks/post-commit")]), ["bad-path"]);
  assert.deepEqual(codes([mod("")]), ["bad-path"]);
});

test("T-33 alle Verstöße werden gemeldet, nicht nur der erste", () => {
  const v = checkChanges([mod(".github/a"), add("l", "120000"), del("test/a.test.ts")], policy);
  assert.deepEqual(v.map((x) => x.code), ["denied-path", "symlink", "test-deleted"]);
  assert.deepEqual(v.map((x) => x.path), [".github/a", "l", "test/a.test.ts"]);
});
