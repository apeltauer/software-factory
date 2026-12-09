// Automatische CI-Selbstkorrektur: Pfadsperren für Änderungen des Agenten (Arbeitspaket 6, Abschnitt 8.3 Schritt 4, S-06).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// Reine Funktionen ohne I/O. Eingabe ist die Ausgabe von `git diff --raw -z --no-renames --no-abbrev <base> <candidate>`:
// Mit `--no-renames` ist eine Umbenennung eine Löschung plus eine Neuanlage, beide Seiten werden geprüft.
//
// Fail-closed: Alles, was nicht eindeutig lesbar ist (kaputte Ausgabe, unbekannter Status, seltsame Pfade), ist ein Verstoß.
// Pfade werden normalisiert (Unicode NFC) und ohne Beachtung der Groß- und Kleinschreibung verglichen.

export type RawChange = {
  /** Status laut git: A, M, D, T (Typwechsel); mit `--no-renames` nie R oder C */
  status: string;
  oldMode: string;
  newMode: string;
  path: string;
};

export type PathViolationCode =
  | "bad-path" | "denied-path" | "symlink" | "submodule" | "bad-mode" | "test-deleted" | "bad-status";

export type PathViolation = { code: PathViolationCode; path: string; detail: string };

export type PathPolicy = {
  /** Sperrliste als Globs (`**`, `*`, `?`); die eingebaute Liste aus `CI_FIX_PATH_DENYLIST` plus Erweiterungen */
  denylist: readonly string[];
  /** Globs der Testdateien: Löschen oder Umbenennen ist verboten */
  testPathGlobs: readonly string[];
};

// ---------- Ausgabe von git lesen ----------

const MODE_RE = /^[0-7]{6}$/;
const SHA_ANY = /^[0-9a-f]{40,64}$/;

/**
 * Liest `git diff --raw -z --no-renames --no-abbrev`. Format je Eintrag: `:<oldmode> <newmode> <oldsha> <newsha> <status>\0<pfad>\0`.
 * Wirft bei jeder Abweichung (der Aufrufer behandelt das fail-closed).
 */
export function parseRawDiffZ(out: string): RawChange[] {
  if (out === "") return [];
  const parts = out.split("\0");
  if (parts[parts.length - 1] !== "") throw new Error("diff --raw -z: Ausgabe nicht mit NUL abgeschlossen");
  parts.pop();
  if (parts.length % 2 !== 0) throw new Error("diff --raw -z: ungerade Anzahl Felder");
  const changes: RawChange[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const m = parts[i].match(/^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])$/);
    if (!m || !SHA_ANY.test(m[3]) || !SHA_ANY.test(m[4])) throw new Error(`diff --raw -z: ungültiger Eintrag ${JSON.stringify(parts[i].slice(0, 80))}`);
    changes.push({ status: m[5], oldMode: m[1], newMode: m[2], path: parts[i + 1] });
  }
  return changes;
}

// ---------- Pfade und Globs ----------

/** Normalisierte Form für Vergleiche: NFC, klein geschrieben */
export const foldPath = (p: string) => p.normalize("NFC").toLowerCase();

/** Gibt einen Grund zurück, wenn der Pfad nicht sicher ist, sonst `null` */
export function pathProblem(path: string): string | null {
  if (typeof path !== "string" || path === "") return "leerer Pfad";
  if (path.includes("\0")) return "NUL im Pfad";
  if (path.includes("\\")) return "Backslash im Pfad";
  if (path.startsWith("/")) return "absoluter Pfad";
  if (/[\u0000-\u001f\u007f]/.test(path)) return "Steuerzeichen im Pfad";
  const parts = path.split("/");
  if (parts.some((s) => s === "")) return "leeres Pfadsegment";
  if (parts.some((s) => s === "." || s === "..")) return "Pfadsegment . oder ..";
  // Windows und macOS kürzen oder falten manche Namen auf `.git`
  if (parts.some((s) => foldPath(s).replace(/[. ]+$/, "") === ".git")) return "Pfad innerhalb von .git";
  if (/^[a-z]:/i.test(path)) return "Laufwerksangabe im Pfad";
  return null;
}

const regexCache = new Map<string, RegExp>();

/** Glob → RegExp. `**` = beliebig viele Segmente, `**\/` = null oder mehr Verzeichnisse, `*` und `?` bleiben im Segment. */
export function globToRegExp(glob: string): RegExp {
  const cached = regexCache.get(glob);
  if (cached) return cached;
  let re = "";
  const g = foldPath(glob);
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[\\^$.|+()[\]{}]/g, "\\$&");
  }
  const rx = new RegExp(`^${re}$`);
  regexCache.set(glob, rx);
  return rx;
}

export const matchesGlob = (path: string, glob: string) => globToRegExp(glob).test(foldPath(path));
export const matchesAny = (path: string, globs: readonly string[]) => globs.some((g) => matchesGlob(path, g));

/**
 * Zusätzlich zur Sperrliste aus der Spezifikation gesperrt, auf jeder Ebene: Git-Metadaten, die Verhalten von Git oder von
 * Hosts ändern (`.gitattributes`, `.gitmodules`) und Dateien, die Prüfpflichten festlegen. Die Liste der Spezifikation nennt
 * `.gitmodules` und `.gitattributes` nur im Wurzelverzeichnis; verschachtelte Dateien sind hier ebenfalls gesperrt (strenger).
 */
export const ALWAYS_DENIED: readonly string[] = ["**/.gitattributes", "**/.gitmodules", "**/CODEOWNERS"];

// ---------- Prüfung ----------

const REGULAR_MODES = new Set(["100644", "100755"]);

/**
 * Prüft die Änderungen gegen die Pfadregeln (S-06). Rückgabe: alle Verstöße (leer = erlaubt).
 *  - gesperrte Pfade (auf alter und neuer Seite), unsichere Pfade, `.git` in Pfaden;
 *  - neue Symlinks (120000) und Submodule (160000), auch als Typwechsel;
 *  - Löschung (auch als Teil einer Umbenennung) von Testdateien;
 *  - unbekannte Status und Modi.
 */
export function checkChanges(changes: readonly RawChange[], policy: PathPolicy): PathViolation[] {
  const v: PathViolation[] = [];
  const denied = [...policy.denylist, ...ALWAYS_DENIED];
  for (const c of changes) {
    const bad = pathProblem(c.path);
    if (bad) { v.push({ code: "bad-path", path: c.path, detail: bad }); continue; }
    if (!["A", "M", "D", "T"].includes(c.status)) { v.push({ code: "bad-status", path: c.path, detail: `Status ${c.status}` }); continue; }
    if (!MODE_RE.test(c.oldMode) || !MODE_RE.test(c.newMode)) { v.push({ code: "bad-mode", path: c.path, detail: "ungültiger Modus" }); continue; }

    if (matchesAny(c.path, denied)) v.push({ code: "denied-path", path: c.path, detail: "gesperrter Pfad" });
    if (c.status !== "D") {
      if (c.newMode === "120000") v.push({ code: "symlink", path: c.path, detail: "Symlink" });
      else if (c.newMode === "160000") v.push({ code: "submodule", path: c.path, detail: "Submodul" });
      else if (!REGULAR_MODES.has(c.newMode)) v.push({ code: "bad-mode", path: c.path, detail: `Modus ${c.newMode}` });
    }
    // Ein Symlink oder Submodul, das ersetzt oder entfernt wird, ist selbst unkritisch; entscheidend ist die neue Seite.
    if (c.status === "D" && matchesAny(c.path, policy.testPathGlobs)) v.push({ code: "test-deleted", path: c.path, detail: "Testdatei gelöscht oder umbenannt" });
    // Typwechsel einer Testdatei zu etwas anderem als einer Datei: wie Löschung
    if (c.status === "T" && matchesAny(c.path, policy.testPathGlobs) && !REGULAR_MODES.has(c.newMode)) v.push({ code: "test-deleted", path: c.path, detail: "Testdatei ersetzt" });
  }
  return v;
}
