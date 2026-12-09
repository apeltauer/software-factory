// Automatische CI-Selbstkorrektur: Prüfung des Git-Bundles des Agenten (Arbeitspaket 6, Abschnitt 8.3 Schritte 3 und 4, S-04, S-05).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// Der Host behandelt das Bundle als NICHT vertrauenswürdig. Geprüft wird in einem frischen Bare-Klon, den der Host selbst aus einem
// eigenen, vom Agenten nie beschreibbaren Repository anlegt (`trustedRepo`, enthält `base_sha`):
//   1. Das Bundle wird symlink-sicher als normale Datei gelesen (Größenlimit) und in ein eigenes Verzeichnis kopiert.
//   2. `git bundle verify`, genau ein Kopf, daraus die Kandidaten-SHA (nie aus einer Datei des Agenten).
//   3. `git fetch` aus dem Bundle mit `fsckObjects`, danach `git fsck --strict`.
//   4. Kandidat ist ein Nachfahre von `base_sha`, mindestens ein und höchstens `maxCommitsPerAttempt` neue Commits, keine Merge-Commits.
//   5. Pfadregeln über `git diff --raw -z --no-renames` (ci-paths.ts).
// Nie wird `git` im Job-Verzeichnis des Agenten ausgeführt, nie dessen Konfiguration oder Hooks gelesen. Jede Abweichung, jeder Fehler und
// jedes Zeitlimit verwirft das Ergebnis (fail-closed).

import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { CheckFailed, failClosed, gitMust, makeGitRunner, type GitRunner, type Verdict } from "./ci-git.ts";
import { checkChanges, parseRawDiffZ, type PathPolicy, type RawChange } from "./ci-paths.ts";

const SHA_RE = /^[0-9a-f]{40}$/;

export type BundleCheckInput = {
  /** Bundle des Agenten (liegt im Job-Verzeichnis, wird nur als Datei gelesen) */
  bundlePath: string;
  /** Verzeichnis, in das der Agent schreiben konnte; das vertrauenswürdige Repository darf nicht darin liegen */
  agentDir: string;
  /** Vom Host angelegtes Repository (Bare-Klon oder Cache), das `baseSha` enthält und dem Agenten nie zugänglich war */
  trustedRepo: string;
  baseSha: string;
  maxBundleBytes: number;
  maxCommitsPerAttempt: number;
  policy: PathPolicy;
  /** Arbeitsverzeichnis für den Prüf-Klon, Standard: Systemtemp */
  workRoot?: string;
  git?: GitRunner;
  timeoutMs?: number;
};

export type BundleOk = {
  ok: true;
  candidate: string;
  baseSha: string;
  commits: number;
  changes: RawChange[];
  bundleBytes: number;
  /** Frischer Bare-Klon mit dem Kandidaten (für Pre-Push-Prüfung und Push); der Aufrufer ruft `dispose` auf */
  cloneDir: string;
  dispose: () => void;
};

export type BundleVerdict = BundleOk | Extract<Verdict<object>, { ok: false }>;

/** Liest eine normale Datei ohne Symlinks zu folgen, mit Größenlimit. Wirft `CheckFailed`. */
export function readRegularFile(path: string, maxBytes: number, code: string): Buffer {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) { throw new CheckFailed(code, `Datei nicht lesbar (Symlink, fehlt oder gesperrt): ${(e as NodeJS.ErrnoException).code ?? String(e)}`); }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new CheckFailed(code, "keine normale Datei");
    if (st.size > maxBytes) throw new CheckFailed(`${code}-too-large`, `Datei ist ${st.size} Bytes groß, erlaubt sind ${maxBytes}`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off !== st.size) throw new CheckFailed(code, "Datei hat sich beim Lesen geändert");
    return buf;
  } finally { closeSync(fd); }
}

const isInside = (child: string, parent: string) => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && rel !== "..");
};

/** Prüft das Bundle. Wirft nie; jedes Problem ist `ok: false` mit Grund (`check`, `no-commit`). */
export function verifyBundle(input: BundleCheckInput): BundleVerdict {
  let tmp: string | null = null;
  const cleanup = () => { if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } tmp = null; } };
  const verdict = failClosed<Omit<BundleOk, "ok">>((): BundleVerdict => {
    const i = input;
    // ---- Eingaben ----
    if (!SHA_RE.test(String(i.baseSha))) throw new CheckFailed("invalid-input", "base_sha ist keine vollständige SHA");
    for (const [k, v] of [["maxBundleBytes", i.maxBundleBytes], ["maxCommitsPerAttempt", i.maxCommitsPerAttempt]] as const) {
      if (!Number.isInteger(v) || v <= 0) throw new CheckFailed("invalid-input", `${k} ist ungültig`);
    }
    for (const [k, v] of [["bundlePath", i.bundlePath], ["agentDir", i.agentDir], ["trustedRepo", i.trustedRepo]] as const) {
      if (typeof v !== "string" || v === "" || !v.startsWith("/")) throw new CheckFailed("invalid-input", `${k} muss ein absoluter Pfad sein`);
    }
    // Das vertrauenswürdige Repository liegt nie im Verzeichnis des Agenten (auch nicht über Symlinks); das Bundle schon.
    let agentReal: string, trustedReal: string;
    try { agentReal = realpathSync(i.agentDir); trustedReal = realpathSync(i.trustedRepo); }
    catch { throw new CheckFailed("invalid-input", "agentDir oder trustedRepo nicht lesbar"); }
    if (isInside(trustedReal, agentReal) || isInside(agentReal, trustedReal)) throw new CheckFailed("agent-dir-overlap", "trustedRepo und agentDir überschneiden sich");
    if (!isInside(resolve(i.bundlePath), resolve(i.agentDir))) throw new CheckFailed("invalid-input", "bundlePath liegt nicht im agentDir");
    try { if (!isInside(realpathSync(dirname(i.bundlePath)), agentReal)) throw new Error("außerhalb"); }
    catch { throw new CheckFailed("invalid-input", "das Verzeichnis des Bundles führt per Symlink aus dem agentDir heraus"); }

    // ---- Eigenes Arbeitsverzeichnis, Bundle symlink-sicher kopieren ----
    tmp = mkdtempSync(join(i.workRoot ?? tmpdir(), "sf-bundle-"));
    const home = join(tmp, "home"); mkdirSync(home);
    const git = i.git ?? makeGitRunner(home, { timeoutMs: i.timeoutMs ?? 60_000 });
    const data = readRegularFile(i.bundlePath, i.maxBundleBytes, "bundle-unreadable");
    if (data.length === 0) throw new CheckFailed("bundle-unreadable", "Bundle ist leer");
    const bundle = join(tmp, "candidate.bundle");
    writeFileSync(bundle, data, { mode: 0o600 });

    // ---- Frischer Bare-Klon aus dem vertrauenswürdigen Repository (ohne Templates, ohne Hardlinks) ----
    const clone = join(tmp, "verify.git");
    gitMust(git, ["clone", "--bare", "--no-hardlinks", "--quiet", "--template=", trustedReal, clone], "clone-failed", { cwd: tmp });
    gitMust(git, ["cat-file", "-e", `${i.baseSha}^{commit}`], "base-missing", { cwd: clone });

    // ---- Bundle prüfen ----
    gitMust(git, ["bundle", "verify", bundle], "bundle-verify-failed", { cwd: clone });
    const heads = gitMust(git, ["bundle", "list-heads", bundle], "bundle-heads-failed", { cwd: clone }).split("\n").filter(Boolean);
    const parsed = heads.map((l) => l.match(/^([0-9a-f]{40}) (HEAD|refs\/heads\/[A-Za-z0-9._\/-]+)$/));
    if (parsed.length === 0 || parsed.some((m) => !m)) throw new CheckFailed("heads-invalid", "Bundle enthält unerwartete Referenzen");
    const shas = new Set(parsed.map((m) => m![1]));
    if (shas.size !== 1) throw new CheckFailed("heads-invalid", "Bundle enthält mehrere verschiedene Köpfe");
    const candidate = parsed[0]![1];
    const refName = parsed[0]![2];

    // ---- Objekte übernehmen, mit Objektprüfung (transfer/fetch.fsckObjects steht in SAFE_GIT_CONFIG) und danach streng prüfen ----
    gitMust(git, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", bundle, `${refName}:refs/candidate/head`], "fetch-failed", { cwd: clone });
    gitMust(git, ["fsck", "--strict", "--no-dangling", "--no-progress"], "fsck-failed", { cwd: clone });
    const resolved = gitMust(git, ["rev-parse", "--verify", "refs/candidate/head^{commit}"], "candidate-invalid", { cwd: clone }).trim();
    if (resolved !== candidate || !SHA_RE.test(resolved)) throw new CheckFailed("candidate-invalid", "Kopf des Bundles ist kein Commit mit der erwarteten SHA");

    // ---- Beziehung zur Basis ----
    if (candidate === i.baseSha) throw new CheckFailed("no-commit", "das Bundle enthält keinen neuen Commit", "no-commit");
    const anc = git(["merge-base", "--is-ancestor", i.baseSha, candidate], { cwd: clone });
    if (!anc || anc.error) throw new CheckFailed("ancestor-check-failed", "Vorfahren-Prüfung nicht möglich");
    if (anc.status === 1) throw new CheckFailed("not-descendant", "der Kandidat ist kein Nachfahre von base_sha");
    if (anc.status !== 0) throw new CheckFailed("ancestor-check-failed", `Vorfahren-Prüfung endete mit ${anc.status}`);
    const count = Number(gitMust(git, ["rev-list", "--count", `${i.baseSha}..${candidate}`], "rev-list-failed", { cwd: clone }).trim());
    if (!Number.isInteger(count) || count < 0) throw new CheckFailed("rev-list-failed", "Commit-Anzahl nicht lesbar");
    if (count === 0) throw new CheckFailed("no-commit", "das Bundle enthält keinen neuen Commit", "no-commit");
    if (count > i.maxCommitsPerAttempt) throw new CheckFailed("too-many-commits", `${count} Commits, erlaubt sind ${i.maxCommitsPerAttempt}`);
    const merges = gitMust(git, ["rev-list", "--min-parents=2", `${i.baseSha}..${candidate}`], "rev-list-failed", { cwd: clone }).trim();
    if (merges !== "") throw new CheckFailed("merge-commit", "der Bundle-Verlauf enthält Merge-Commits");

    // ---- Pfadregeln ----
    const raw = gitMust(git, ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", "--no-ext-diff", "--no-textconv", i.baseSha, candidate], "diff-failed", { cwd: clone });
    const changes = parseRawDiffZ(raw);
    if (changes.length === 0) throw new CheckFailed("no-changes", "die neuen Commits ändern keine Datei", "no-commit");
    const violations = checkChanges(changes, i.policy);
    if (violations.length > 0) {
      const v = violations[0];
      throw new CheckFailed("path-violation", `${violations.length} Pfadverstoß(e), erster: ${v.code} ${JSON.stringify(v.path.slice(0, 120))} (${v.detail})`, "check", { violations });
    }
    const keep = tmp;
    tmp = null; // der Aufrufer räumt über dispose auf
    return {
      ok: true, candidate, baseSha: i.baseSha, commits: count, changes, bundleBytes: data.length, cloneDir: clone,
      dispose: () => { try { rmSync(keep, { recursive: true, force: true }); } catch { /* best effort */ } },
    };
  });
  if (!verdict.ok) {
    cleanup();
    return verdict;
  }
  return verdict as BundleOk;
}
