// Automatische CI-Selbstkorrektur: Entschärfung von Agententext in Kommentaren und Logs (Arbeitspaket 6, S-09, S-12, T-41, T-42).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// Ein Agent darf über Text, den der Host in Kommentare oder Logs übernimmt, nie
//  - einen Marker einschleusen (`<!-- software-factory:… -->`, `<!-- software-factory-ci:… -->`),
//  - HTML-Kommentare, Verarbeitungsanweisungen oder CDATA öffnen oder schließen,
//  - Personen oder Teams erwähnen (`@name`),
//  - den umgebenden Codeblock verlassen,
//  - eine Log-Zeile oder JSON-Zeile des Runners fälschen.
// Agententext steht deshalb in einem Codeblock mit längenbegrenzter Zusammenfassung; jeder Kommentar, den der Host schreibt, beginnt mit
// seinem eigenen Standardmarker (S-12, T-18).

import { formatCiMarker, type CiMarker } from "./ci-markers.ts";

export const SANITIZE_DEFAULTS = { maxChars: 1500, maxLines: 40 } as const;

const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const ZWSP = "\u200b";

/**
 * Macht Text für Kommentare unschädlich. Entfernt Steuerzeichen und unsichtbare Umlenkzeichen, neutralisiert HTML-Kommentare
 * (`<!`, `<?`, `-->`, `--!>`, `]]>`), Marker-Namen und Erwähnungen. Die Länge ist begrenzt.
 */
export function sanitizeText(input: unknown, opts: { maxChars?: number; maxLines?: number } = {}): string {
  const maxChars = opts.maxChars ?? SANITIZE_DEFAULTS.maxChars, maxLines = opts.maxLines ?? SANITIZE_DEFAULTS.maxLines;
  let t = typeof input === "string" ? input : input === null || input === undefined ? "" : String(input);
  t = t.replace(/\r\n?/g, "\n").replace(ANSI, "").replace(INVISIBLE, "").replace(CONTROL, "");
  // HTML-Kommentare, Verarbeitungsanweisungen, CDATA und alternative Kommentar-Enden
  t = t.replace(/<(?=[!?])/g, "&lt;").replace(/--!?>/g, "--&gt;").replace(/\]\]>/g, "]]&gt;");
  // Fehlerhaftes `<!--` mit Zwischenräumen oder Umbruch ist nach dem ersten Schritt kein Kommentar mehr; der Marker-Name wird zusätzlich gebrochen
  t = t.replace(/software-factory(-ci)?:/gi, (m) => `${m.slice(0, 8)}${ZWSP}${m.slice(8)}`);
  // Erwähnungen: Benutzer, Organisationen und Teams
  t = t.replace(/@(?=[A-Za-z0-9_-])/g, `@${ZWSP}`);
  // Kürzen: erst Zeilen, dann Zeichen
  let cut = false;
  let lines = t.split("\n");
  if (lines.length > maxLines) { lines = lines.slice(0, maxLines); cut = true; }
  t = lines.join("\n");
  if (t.length > maxChars) { t = t.slice(0, maxChars); cut = true; }
  // nicht mitten in einem Ersatzpaar enden
  if (/[\ud800-\udbff]$/.test(t)) t = t.slice(0, -1);
  return cut ? `${t}\n[…gekürzt]` : t;
}

/** Länge des längsten Backtick- oder Tilde-Laufs in einem Text */
const longestRun = (t: string, ch: string) => Math.max(0, ...(t.match(new RegExp(`\\${ch}+`, "g")) ?? []).map((m) => m.length));

/** Agententext als Codeblock. Der Zaun ist länger als jeder Lauf von Backticks im Text, der Block kann nicht verlassen werden. */
export function agentTextBlock(input: unknown, opts: { maxChars?: number; maxLines?: number } = {}): string {
  const body = sanitizeText(input, opts);
  const fence = "`".repeat(Math.max(3, longestRun(body, "`") + 1));
  return `${fence}text\n${body}\n${fence}`;
}

export type HostComment = {
  /** Standardmarker ohne Klammern, zum Beispiel `review:notice` oder `working:build` */
  stage: string;
  /** CI-Marker des Kommentars; ohne Standardmarker nie allein (S-12) */
  ciMarkers?: readonly CiMarker[];
  /** Überschrift und Text des Hosts, vertrauenswürdig (nicht vom Agenten) */
  heading: string;
  text?: string;
  /** Text des Agenten, wird entschärft und in einen Codeblock gesetzt */
  agentText?: unknown;
};

const STAGE_RE = /^[a-z]+(?::[a-z]+)?$/;

/**
 * Baut den Text eines Host-Kommentars. Das Ergebnis beginnt mit dem Standardmarker, danach folgen die CI-Marker, dann nur noch Text,
 * der keinen weiteren Marker enthalten kann. Der Aufrufer reicht ihn an `comment()` weiter, das den Standardmarker voranstellt:
 * `hostCommentBody` liefert deshalb den Teil NACH dem Standardmarker, `hostComment` den vollständigen Kommentar (für Tests und Prüfung).
 */
export function hostCommentBody(c: HostComment): string {
  if (!STAGE_RE.test(c.stage)) throw new Error("hostComment: ungültiger Standardmarker");
  for (const t of [c.heading, c.text ?? ""]) if (/<!|<\?|-->/.test(t)) throw new Error("hostComment: Text des Hosts enthält Markerzeichen, Agententext gehört in agentText");
  const parts: string[] = [];
  for (const m of c.ciMarkers ?? []) parts.push(formatCiMarker(m));
  parts.push(c.heading);
  if (c.text) parts.push("", c.text);
  if (c.agentText !== undefined && c.agentText !== null && String(c.agentText) !== "") parts.push("", agentTextBlock(c.agentText));
  return parts.join("\n");
}

export const hostComment = (c: HostComment): string => `<!-- software-factory:${c.stage} -->\n${hostCommentBody(c)}`;

/** Eine Zeile für Logs des Runners: keine Zeilenumbrüche, keine Steuerzeichen, begrenzt, mit `redact` des Runners */
export function sanitizeForLog(input: unknown, opts: { maxChars?: number; redact?: (t: string) => string } = {}): string {
  let t = typeof input === "string" ? input : input === null || input === undefined ? "" : String(input);
  if (opts.redact) t = opts.redact(t);
  t = t.replace(ANSI, "").replace(INVISIBLE, "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s{2,}/g, " ").trim();
  const max = opts.maxChars ?? 300;
  return t.length > max ? `${t.slice(0, max)}…` : t;
}
