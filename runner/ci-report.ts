// Automatische CI-Selbstkorrektur: strikte Validierung der Ergebnis- und Berichtsdateien (Arbeitspaket 6, S-08, S-16 Nachweis 6, T-37, T-39).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// Der Agent schreibt in geschützten Läufen nur Dateien. Der Host liest sie symlink-sicher mit Größenlimit und prüft sie gegen ein
// festes Schema: feste Felder, unbekannte Felder werden abgelehnt, Textlängen sind begrenzt, der Zustand muss zur Phase passen.
// Die PR-URL kennt der Runner; ein vom Agenten gelieferter Wert wird ignoriert und nie ausgegeben. Eine SHA im Bericht dient nur als
// Konsistenzprüfung (sie muss die Host-SHA sein), der Host übernimmt sie nie.
//
// Dateiformat `result.json` (Version 1), das `factory-report` im Dateimodus schreiben muss:
//   { "version": 1, "phase": "build"|"accept", "state": <siehe unten>, "sha"?: "<40 Hex>", "summary"?: text, "findings"?: [text],
//     "pr"?: text (wird ignoriert), "step"?: text (wird ignoriert) }
// Zustände: Bau `built` | `failed`; Abnahme `accepted` | `rework` | `unresolved` | `failed`. `question` ist ein Abbruch (`aborted:question`).

import { CheckFailed, failClosed, type Verdict } from "./ci-git.ts";
import { readRegularFile } from "./ci-bundle.ts";

export const REPORT_MAX_BYTES = 64 * 1024;
export const REPORT_LIMITS = { summaryChars: 2000, findings: 20, findingChars: 500, ignoredChars: 300 } as const;

export type ReportPhase = "build" | "accept";
export type ReportState = "built" | "failed" | "accepted" | "rework" | "unresolved";

const STATES: Record<ReportPhase, readonly ReportState[]> = {
  build: ["built", "failed"],
  accept: ["accepted", "rework", "unresolved", "failed"],
};
const ALLOWED_KEYS = new Set(["version", "phase", "state", "sha", "summary", "findings", "pr", "step"]);
const SHA_RE = /^[0-9a-f]{40}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type ValidReport = {
  phase: ReportPhase;
  state: ReportState;
  summary: string;
  findings: string[];
};

/** Text ohne Steuerzeichen (außer Zeilenumbruch und Tab), ohne NUL, innerhalb der Länge */
function text(v: unknown, max: number, field: string): string {
  if (typeof v !== "string") throw new CheckFailed("schema", `${field}: kein Text`, "schema");
  if (v.length > max) throw new CheckFailed("schema", `${field}: länger als ${max} Zeichen`, "schema");
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) throw new CheckFailed("schema", `${field}: enthält Steuerzeichen`, "schema");
  return v;
}

/**
 * Validiert ein bereits geparstes Objekt. `expectedPhase` und `hostSha` kommen vom Host. Wirft `CheckFailed` (Grund `schema`, bei
 * `question` Grund `question`).
 */
export function validateReport(raw: unknown, expectedPhase: ReportPhase, hostSha: string): ValidReport {
  if (!SHA_RE.test(String(hostSha))) throw new CheckFailed("invalid-input", "Host-SHA ungültig", "check");
  if (expectedPhase !== "build" && expectedPhase !== "accept") throw new CheckFailed("invalid-input", "Phase ungültig", "check");
  if (!isObj(raw)) throw new CheckFailed("schema", "Bericht ist kein Objekt", "schema");
  for (const k of Object.keys(raw)) if (!ALLOWED_KEYS.has(k)) throw new CheckFailed("schema", `unbekanntes Feld ${JSON.stringify(k.slice(0, 40))}`, "schema");
  if (raw.version !== 1) throw new CheckFailed("schema", "version muss 1 sein", "schema");
  if (raw.phase !== expectedPhase) throw new CheckFailed("schema", "phase passt nicht zum Lauf", "schema");
  if (raw.state === "question") throw new CheckFailed("question", "Rückfrage ist in der Guarded Chain nicht vorgesehen", "question");
  if (typeof raw.state !== "string" || !(STATES[expectedPhase] as readonly string[]).includes(raw.state)) throw new CheckFailed("schema", "state passt nicht zur Phase", "schema");
  if (raw.sha !== undefined) {
    if (typeof raw.sha !== "string" || !SHA_RE.test(raw.sha)) throw new CheckFailed("schema", "sha ist keine vollständige SHA", "schema");
    if (raw.sha !== hostSha) throw new CheckFailed("sha-mismatch", "sha im Bericht weicht von der Host-SHA ab", "schema");
  }
  const summary = raw.summary === undefined ? "" : text(raw.summary, REPORT_LIMITS.summaryChars, "summary");
  let findings: string[] = [];
  if (raw.findings !== undefined) {
    if (!Array.isArray(raw.findings) || raw.findings.length > REPORT_LIMITS.findings) throw new CheckFailed("schema", "findings: keine Liste oder zu lang", "schema");
    findings = raw.findings.map((f, i) => text(f, REPORT_LIMITS.findingChars, `findings[${i}]`));
  }
  // `pr` und `step` sind erlaubt (Altlast des Berichtsformats), werden aber nur auf Typ und Länge geprüft und nie übernommen
  for (const k of ["pr", "step"] as const) if (raw[k] !== undefined) text(raw[k], REPORT_LIMITS.ignoredChars, k);
  return { phase: expectedPhase, state: raw.state as ReportState, summary, findings };
}

/** Liest und validiert die Berichtsdatei. Fail-closed: kein Symlink, keine Pipe, nicht zu groß, gültiges JSON, gültiges Schema. */
export function readReport(path: string, expectedPhase: ReportPhase, hostSha: string): Verdict<{ report: ValidReport }> {
  return failClosed<{ report: ValidReport }>(() => {
    const buf = readRegularFile(path, REPORT_MAX_BYTES, "report-unreadable");
    let raw: unknown;
    try { raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf)); }
    catch { throw new CheckFailed("schema", "Bericht ist kein gültiges UTF-8-JSON", "schema"); }
    return { ok: true, report: validateReport(raw, expectedPhase, hostSha) };
  });
}
