// Automatische CI-Selbstkorrektur: Nachweis der Abnahme-SHA (Arbeitspaket 7, Abschnitt 8.5, S-16, T-54, T-57).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// Eine vom Agenten geschriebene Ergebnisdatei ist nie ein Nachweis. Dieses Modul prüft, was der HOST beobachtet:
//  - die erste `SF-ATTEST start head=<H> tree=<T>`-Zeile der Container-Logs (spätere, eingefügte Zeilen zählen nicht),
//  - den Zustand von `.git` nach dem Lauf (HEAD und Ref gleich H, keine Symlinks, kein `git` im Job-Verzeichnis).
// Alle Funktionen sind fail-closed: Jede Abweichung ist ein Verstoß, nie eine Freigabe.

import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { CheckFailed } from "./ci-git.ts";
import { readRegularFile } from "./ci-bundle.ts";

const SHA_RE = /^[0-9a-f]{40}$/;
const ATTEST_LINE = /^SF-ATTEST start head=([0-9a-f]{40}) tree=([0-9a-f]{40})$/;

/**
 * Die Attestierung muss die ERSTE nicht leere Zeile der Logs sein (der Entrypoint gibt sie vor dem `claude`-Aufruf aus). Alles, was später
 * kommt, auch eine formal gültige Zeile, kann vom Agenten stammen und zählt nie. Ist die erste Zeile etwas anderes, gibt es keine Attestierung.
 */
export function parseAttest(logs: string | null | undefined): { head: string; tree: string } | null {
  if (typeof logs !== "string") return null;
  for (const raw of logs.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "") continue;
    const m = line.match(ATTEST_LINE);
    return m ? { head: m[1], tree: m[2] } : null;
  }
  return null;
}

export type AttestCheck = { ok: true } | { ok: false; code: string; detail: string };

/** Vergleicht die Start-Attestierung mit den Werten des Host-Klons (Nachweis 2) */
export function checkAttest(logs: string | null | undefined, expect: { head: string; tree: string }): AttestCheck {
  if (!SHA_RE.test(String(expect.head)) || !SHA_RE.test(String(expect.tree))) return { ok: false, code: "invalid-input", detail: "erwartete Werte ungültig" };
  const a = parseAttest(logs);
  if (!a) return { ok: false, code: "attest-missing", detail: "keine gültige erste SF-ATTEST-Zeile" };
  if (a.head !== expect.head) return { ok: false, code: "attest-head", detail: "Head der Attestierung weicht vom Host-Klon ab" };
  if (a.tree !== expect.tree) return { ok: false, code: "attest-tree", detail: "Tree der Attestierung weicht vom Host-Klon ab" };
  return { ok: true };
}

const MAX_GIT_ENTRIES = 200_000;

/** Liest eine Datei in `.git` symlink-sicher und prüft, dass auch das Verzeichnis nicht aus `.git` herausführt */
function gitFile(gitDir: string, rel: string, max = 64 * 1024): string {
  const path = join(gitDir, rel);
  const realGit = realpathSync(gitDir);
  const dirReal = realpathSync(join(path, ".."));
  const r = relative(realGit, dirReal);
  if (r.startsWith("..") || r.startsWith(sep)) throw new CheckFailed("git-state", `${rel} liegt außerhalb von .git`);
  return readRegularFile(path, max, "git-state").toString("utf8");
}

/**
 * Nachlauf-Prüfung (Nachweis 4): `.git` ist ein echtes Verzeichnis ohne Symlinks, `.git/HEAD` und die referenzierte Ref lösen zu `expectedHead` auf.
 * Kein `git` im Job-Verzeichnis: Die Dateien werden direkt gelesen. Wirft `CheckFailed("git-state"|…)`.
 */
export function checkGitStateAfterRun(jobDir: string, expectedHead: string): void {
  if (!SHA_RE.test(String(expectedHead))) throw new CheckFailed("invalid-input", "erwarteter Head ungültig");
  const gitDir = join(jobDir, ".git");
  let st;
  try { st = lstatSync(gitDir); } catch { throw new CheckFailed("git-state", ".git fehlt"); }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new CheckFailed("git-state", ".git ist kein echtes Verzeichnis");

  // keine Symlinks irgendwo in .git
  let count = 0;
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (++count > MAX_GIT_ENTRIES) throw new CheckFailed("git-state", ".git ist unplausibel groß");
      if (e.isSymbolicLink()) throw new CheckFailed("git-state", `Symlink in .git: ${e.name.slice(0, 60)}`);
      if (e.isDirectory()) walk(join(dir, e.name));
    }
  };
  walk(gitDir);

  const head = gitFile(gitDir, "HEAD").trim();
  let resolved: string;
  if (SHA_RE.test(head)) resolved = head;
  else {
    const m = head.match(/^ref: (refs\/heads\/[A-Za-z0-9._\/-]+)$/);
    if (!m || m[1].includes("..")) throw new CheckFailed("git-state", "HEAD hat ein unerwartetes Format");
    let found: string | null = null;
    try { found = gitFile(gitDir, m[1]).trim(); } catch { found = null; }
    if (found === null) {
      // gepackte Refs
      let packed = "";
      try { packed = gitFile(gitDir, "packed-refs", 8 * 1024 * 1024); } catch { packed = ""; }
      for (const l of packed.split("\n")) {
        const mm = l.match(/^([0-9a-f]{40}) (.+)$/);
        if (mm && mm[2] === m[1]) found = mm[1];
      }
    }
    if (found === null || !SHA_RE.test(found)) throw new CheckFailed("git-state", "Ref von HEAD nicht lesbar");
    resolved = found;
  }
  if (resolved !== expectedHead) throw new CheckFailed("git-state", "HEAD oder Ref weicht nach dem Lauf von H ab");
}
