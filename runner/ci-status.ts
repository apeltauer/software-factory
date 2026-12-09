// Automatische CI-Selbstkorrektur: Auswertung des Checks `ci-required` (Arbeitspaket 3, Abschnitt 6.2, F-03).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// Reine Funktion ohne I/O: Sie bekommt die bereits geladene Antwort der Check-Runs-API und liefert einen
// der fünf Zustände aus Tabelle 6.2. Das Laden selbst (gh api, mit dem Token des Runners, ADR 0012) folgt später.
// Fail-closed: Alles, was nicht eindeutig lesbar ist, ergibt `unknown` und nie `green` oder `red` (F-11).

import type { CiState } from "./ci-fix.ts";

/** Name des Pflicht-Checks (Aggregat-Job aus `ci.yml` des Management-Repos) */
export const CI_REQUIRED_CHECK = "ci-required";
/** Nur Checks dieser GitHub-App zählen, wie in `factory-chain.yml` (`app.slug == "github-actions"`) */
export const CI_REQUIRED_APP = "github-actions";

export type CiCheckResult = {
  state: CiState;
  /** Kurzer Grund für Log und Tests */
  reason: string;
  /** Der ausgewertete Check-Run, `null` wenn keiner gefunden wurde oder die Antwort unlesbar war */
  run: { id: number | null; status: string | null; conclusion: string | null; detailsUrl: string | null } | null;
};

const SHA_RE = /^[0-9a-f]{40}$/;
const WAITING = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
const IGNORED = new Set(["cancelled", "skipped", "neutral", "stale", "action_required"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

const unknown = (reason: string, run: CiCheckResult["run"] = null): CiCheckResult => ({ state: "unknown", reason, run });

/**
 * Wertet die Check-Runs eines Commits aus. `checkRuns` ist das Feld `check_runs` der API-Antwort
 * (`GET /repos/{owner}/{repo}/commits/{sha}/check-runs`), `head` die vollständige SHA H.
 *
 * - Maßgeblich ist der Check `ci-required` der App `github-actions`. Gleichnamige Checks anderer Apps
 *   zählen nie (sie wären fälschbar).
 * - Mehrere Läufe desselben Checks: der neueste zählt (`started_at`, dann `id`). Lässt sich der neueste nicht
 *   sicher bestimmen, ist das Ergebnis `unknown`.
 * - Check-Runs, die ausdrücklich zu einer anderen SHA gehören, werden übergangen.
 * - Kein Check vorhanden: `waiting` (GitHub legt ihn erst an, wenn der Workflow startet).
 */
export function evaluateCiRequired(checkRuns: unknown, head: string): CiCheckResult {
  if (typeof head !== "string" || !SHA_RE.test(head)) return unknown("Head-SHA ungültig");
  if (!Array.isArray(checkRuns)) return unknown("Antwort der Check-Runs ist keine Liste");

  const candidates = checkRuns.filter((c): c is Record<string, unknown> =>
    isObj(c) && c.name === CI_REQUIRED_CHECK
    && isObj(c.app) && c.app.slug === CI_REQUIRED_APP
    && !(typeof c.head_sha === "string" && c.head_sha !== head));
  if (candidates.length === 0) return { state: "waiting", reason: "Check ci-required (github-actions) nicht vorhanden", run: null };

  const keyOf = (c: Record<string, unknown>) => {
    const started = typeof c.started_at === "string" ? Date.parse(c.started_at) : NaN;
    const id = num(c.id);
    return { started: Number.isFinite(started) ? started : null, id };
  };
  let newest = candidates[0];
  if (candidates.length > 1) {
    const keys = candidates.map(keyOf);
    if (keys.some((k) => k.started === null || k.id === null)) return unknown("mehrere ci-required-Läufe, der neueste ist nicht bestimmbar");
    let best = 0;
    for (let i = 1; i < candidates.length; i++) {
      const a = keys[i], b = keys[best];
      if (a.started! > b.started! || (a.started === b.started && a.id! > b.id!)) best = i;
    }
    newest = candidates[best];
  }

  const status = str(newest.status), conclusion = str(newest.conclusion);
  const run = { id: num(newest.id), status, conclusion, detailsUrl: str(newest.details_url) };
  if (status === null) return unknown("status fehlt", run);
  if (WAITING.has(status)) return { state: "waiting", reason: `ci-required ${status}`, run };
  if (status !== "completed") return unknown(`unbekannter status "${status}"`, run);
  switch (conclusion) {
    case "success": return { state: "green", reason: "ci-required success", run };
    // Nur `failure` löst einen automatischen Fix aus. Ein Zeitlimit des Aggregat-Jobs sagt nichts über einen Codefehler
    // und wird wie ein überholter Lauf ignoriert (Entscheidung zu Arbeitspaket 5). Seine Job-Logs bleiben auswertbar.
    case "failure": return { state: "red", reason: "ci-required failure", run };
    case "timed_out": return { state: "ignore", reason: "ci-required timed_out löst keinen Fix aus", run };
    default:
      if (conclusion !== null && IGNORED.has(conclusion)) return { state: "ignore", reason: `ci-required ${conclusion}`, run };
      return unknown(`unbekannte conclusion ${JSON.stringify(conclusion)}`, run);
  }
}

/** Repository und Lauf aus der Detail-URL eines Check-Runs: `https://github.com/<owner>/<repo>/actions/runs/<run>[/job/<job>]`. */
export function parseActionsUrl(url: string | null | undefined): { owner: string; repo: string; runId: string; jobId: string | null } | null {
  if (typeof url !== "string") return null;
  const m = url.match(/^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/actions\/runs\/([1-9][0-9]{0,19})(?:\/job\/([1-9][0-9]{0,19}))?$/);
  return m ? { owner: m[1], repo: m[2], runId: m[3], jobId: m[4] ?? null } : null;
}
