// Automatische CI-Selbstkorrektur: Anschluss an den Zweig `review` von `tickRepo` (Arbeitspaket 4, Stufen off und dry-run).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// Dieses Modul hat keine eigene Anbindung an `gh`, Docker oder das Dateisystem: Alles Äußere kommt über `CiReviewDeps`
// herein. So laufen die Integrationstests gegen ein gemocktes GitHub, und der Runner (main.ts) reicht nur seine
// eigenen Funktionen durch.
//
// Zusagen dieses Pakets (Stufe `dry-run`):
//  - kein Agent, kein Container, kein CI-Rerun, kein Commit, kein Push, keine Label-Änderung, kein Zähler, keine Buchung;
//  - einzige Schreibaktion: ein Issue-Kommentar `review:notice` mit `software-factory-ci:dry:<aktion>:<H>`, einmal je Aktion und H;
//  - Hinweise der Stufe `on` (`waiting`, `ready`, `exhausted`, `apiwarn`) werden nur ins Log geschrieben (T-03: Dry-Run erzeugt
//    nur `notice(dry:…)`);
//  - bei `off` (und bei `on`, das erst ein späteres Paket umsetzt) wird nichts gelesen und nichts geschrieben.

import { decideCiAction, type CiAction, type CiDecisionInput, type CiFixSettings, type CiNoticeKind, type CiState } from "./ci-fix.ts";
import { prepareCiLogs, type CiJobLog, type PreparedCiLogs } from "./ci-logs.ts";
import {
  chainEndHumanOpen, deriveCiMarkerState, formatCiMarker, type CiComment, type CiDryAction, type CiMarkerState, type CommentRoles,
} from "./ci-markers.ts";
import { CI_REQUIRED_CHECK, evaluateCiRequired, parseActionsUrl } from "./ci-status.ts";

const SHA_RE = /^[0-9a-f]{40}$/;

/** Anzahl aufeinanderfolgender Fehlticks, ab der `apiwarn` fällig wäre (F-11) */
export const CI_APIWARN_AFTER_TICKS = 10;
/** Pause bei Rate-Limit, wenn der Reset-Zeitpunkt nicht lesbar ist */
const RATE_LIMIT_FALLBACK_MS = 5 * 60_000;
const RATE_LIMIT_MAX_MS = 60 * 60_000;

export type CiGh = (args: string[], input?: string) => Promise<string>;

export type CiReviewDeps = {
  /** Aufruf der GitHub CLI mit dem Token des Runners; wirft bei Fehlern */
  gh: CiGh;
  log: (event: string, data?: Record<string, unknown>) => void;
  now: () => number;
  /** Schreibt einen Issue-Kommentar mit Standardmarker `<!-- software-factory:<stage> -->` (wie `comment` in main.ts) */
  postComment: (repo: string, issue: number, stage: string, text: string) => Promise<void>;
  roles: CommentRoles;
  /** Bekannte eigene Tokenwerte, die nie in Logtext vorkommen dürfen */
  knownSecrets: () => readonly string[];
  /** `redact` des Runners */
  redact: (text: string) => string;
  /** Nur für die Stufe `on` (ci-live.ts). Ohne diese Abhängigkeit bleibt `on` ohne Wirkung (`not-implemented`). */
  live?: CiLive;
};

/** Die Aktionen der Stufe `on`, die `ci-live.ts` ausführt. Schmaler Typ, damit `ci-review.ts` nichts von Docker oder Git weiß. */
export type CiLive = {
  /** Läuft für dieses Issue gerade eine geschützte Kette in diesem Prozess? */
  active(repo: string, issue: number): boolean;
  /** Rest laut Ledger (L-10). Wirft, wenn das Ledger nicht lesbar ist (fail-closed). */
  restBudgetUsd(repo: string, issue: number, settings: CiFixSettings): number;
  rerun(req: { repo: string; issue: number; head: string; runId: string }): Promise<{ outcome: string }>;
  notice(req: { repo: string; issue: number; head: string; kind: CiNoticeKind | "apiwarn"; settings: CiFixSettings }): Promise<{ posted: boolean; reason?: string }>;
  startFix(req: { repo: string; issue: number; pr: PrInfo; logs: PreparedCiLogs; settings: CiFixSettings }): Promise<{ started: boolean; reason?: string }>;
};

/** Flüchtiger Zustand im Speicher des Runners (F-16, F-11). Ein Neustart setzt ihn zurück; Dauerhaftes steht in Markern. */
export type CiRuntime = {
  firstSeen: Map<string, number>;
  posted: Set<string>;
  failStreak: Map<string, number>;
  rateLimitedUntil: Map<string, number>;
  lastDecision: Map<string, string>;
  warned: Set<string>;
};
export const createCiRuntime = (): CiRuntime => ({
  firstSeen: new Map(), posted: new Set(), failStreak: new Map(), rateLimitedUntil: new Map(), lastDecision: new Map(), warned: new Set(),
});

export type CiReviewInput = {
  repo: string;
  issue: { number: number; comments: readonly CiComment[] };
  settings: CiFixSettings;
  /** Es ist ein Agent-Platz frei (Zeile 5 der Tabelle 6.3) */
  slotFree: boolean;
};

export type CiReviewOutcome =
  | { outcome: "off" }
  | { outcome: "not-implemented"; mode: string }
  | { outcome: "paused"; until: number }
  | { outcome: "human-open" }
  | { outcome: "blocked" }
  | { outcome: "no-pr"; reason: string }
  | { outcome: "unknown"; reason: string }
  | { outcome: "decided"; action: CiAction; ci: CiState; head: string; notice?: "posted" | "skipped"; skipReason?: string;
      /** Stufe on: eine geschützte Kette wurde gestartet (der Aufrufer belegt einen Platz) bzw. der Rerun-Ausgang */
      started?: boolean; rerun?: string };

// ---------- Hilfen ----------

export function isRateLimitError(e: unknown): boolean {
  const text = String(e);
  return /rate limit|abuse detection|secondary rate|HTTP 429|retry-after/i.test(text);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseJson(text: string, what: string): unknown {
  try { return JSON.parse(text); } catch { throw new Error(`${what}: Antwort ist kein JSON`); }
}

/** Ein ungelesener oder unlesbarer Zustand: wird als `unknown` behandelt (F-11), nie als rot oder grün. */
export class CiUnknown extends Error {}

export type PrInfo = { number: number; url: string; draft: boolean; head: string };

/** Offener PR mit Head-Branch `factory/<n>`. `null`, wenn es keinen offenen gibt. */
export async function fetchOpenPr(deps: Pick<CiReviewDeps, "gh">, repo: string, n: number): Promise<PrInfo | null> {
  const raw = parseJson(await deps.gh(["pr", "list", "-R", repo, "--head", `factory/${n}`, "--state", "open",
    "--json", "number,url,isDraft,headRefOid,headRefName,state"]), "PR-Liste");
  if (!Array.isArray(raw)) throw new CiUnknown("PR-Liste ist keine Liste");
  const open = raw.filter((p): p is Record<string, unknown> => isObj(p) && p.headRefName === `factory/${n}` && p.state === "OPEN");
  if (open.length === 0) return null;
  if (open.length > 1) throw new CiUnknown("mehrere offene PRs für denselben Branch");
  const p = open[0];
  if (typeof p.number !== "number" || typeof p.url !== "string" || typeof p.isDraft !== "boolean" || typeof p.headRefOid !== "string") {
    throw new CiUnknown("PR-Antwort unvollständig");
  }
  if (!SHA_RE.test(p.headRefOid)) throw new CiUnknown("Head-SHA des PR ist ungültig");
  return { number: p.number, url: p.url, draft: p.isDraft, head: p.headRefOid };
}

export async function fetchCheckRuns(deps: CiReviewDeps, repo: string, head: string) {
  const raw = parseJson(await deps.gh(["api", `repos/${repo}/commits/${head}/check-runs?per_page=100`]), "Check-Runs");
  if (!isObj(raw) || !Array.isArray(raw.check_runs)) throw new CiUnknown("Check-Runs: Antwort ohne Liste");
  // Mehr Einträge als geliefert: die Liste ist unvollständig, der neueste Lauf wäre nicht sicher bestimmbar
  if (typeof raw.total_count === "number" && raw.total_count > raw.check_runs.length) throw new CiUnknown("Check-Runs: Liste unvollständig");
  return evaluateCiRequired(raw.check_runs, head);
}

async function fetchRunAttempt(deps: CiReviewDeps, repo: string, runId: string): Promise<number> {
  const raw = parseJson(await deps.gh(["api", `repos/${repo}/actions/runs/${runId}`]), "Workflow-Lauf");
  if (!isObj(raw) || typeof raw.run_attempt !== "number" || !Number.isInteger(raw.run_attempt)) throw new CiUnknown("Workflow-Lauf ohne run_attempt");
  return raw.run_attempt;
}

/** Fehlgeschlagene Jobs des Laufs und ihre Logs (F-06). Der Container hat keinen Zugriff darauf, nur der Runner. */
async function fetchFailedJobLogs(deps: CiReviewDeps, repo: string, runId: string, settings: CiFixSettings): Promise<PreparedCiLogs> {
  const raw = parseJson(await deps.gh(["api", `repos/${repo}/actions/runs/${runId}/jobs?per_page=100&filter=latest`]), "Jobs");
  if (!isObj(raw) || !Array.isArray(raw.jobs)) throw new CiUnknown("Jobs: Antwort ohne Liste");
  if (typeof raw.total_count === "number" && raw.total_count > raw.jobs.length) throw new CiUnknown("Jobs: Liste unvollständig");
 const failedCandidates = raw.jobs
 .filter((j): j is Record<string, unknown> => isObj(j) && (j.conclusion === "failure" || j.conclusion === "timed_out") && typeof j.name === "string")
 .filter((j) => typeof j.id === "number" && Number.isInteger(j.id) && j.id > 0);
 const individualFailures = failedCandidates.filter((j) => j.name !== CI_REQUIRED_CHECK);
 const failed = (individualFailures.length > 0 ? individualFailures : failedCandidates)
 .slice(0, settings.logMaxJobs);
  const jobs: CiJobLog[] = [];
  for (const j of failed) {
    let log: string | null = null;
    try { log = await deps.gh(["api", "--allow-escape-sequences", `repos/${repo}/actions/jobs/${j.id}/logs`]); }
    catch (e) {
      if (isRateLimitError(e)) throw e;
      deps.log("ci:log-fetch-failed", { repo, run: runId, job: j.id, error: deps.redact(String(e)).slice(0, 300) });
    }
    jobs.push({ name: String(j.name), conclusion: String(j.conclusion), log });
  }
  return prepareCiLogs(jobs, {
    maxJobs: settings.logMaxJobs, maxLinesPerJob: settings.logMaxLinesPerJob, maxBytes: settings.logMaxBytes,
    knownSecrets: deps.knownSecrets(), redact: deps.redact,
  });
}

/** Einmalige Log-Zeile je Schlüssel und Inhalt, damit ein 60-Sekunden-Takt das Log nicht füllt */
function logOnChange(deps: CiReviewDeps, rt: CiRuntime, key: string, sig: string, event: string, data: Record<string, unknown>) {
  if (rt.lastDecision.get(key) === sig) return;
  rt.lastDecision.set(key, sig);
  deps.log(event, data);
}

async function pauseOnRateLimit(deps: CiReviewDeps, rt: CiRuntime, repo: string): Promise<number> {
  const now = deps.now();
  let until = now + RATE_LIMIT_FALLBACK_MS;
  try {
    const reset = Number((await deps.gh(["api", "rate_limit", "--jq", ".resources.core.reset"])).trim());
    if (Number.isFinite(reset) && reset > 0) until = reset * 1000;
  } catch { /* Fallback gilt */ }
  until = Math.min(Math.max(until, now + 60_000), now + RATE_LIMIT_MAX_MS);
  rt.rateLimitedUntil.set(repo, until);
  deps.log("ci:rate-limited", { repo, pausedUntil: new Date(until).toISOString() });
  return until;
}

const DRY_KEY: Record<string, CiDryAction> = { "dry:rerun": "rerun", "dry:start-ci-fix": "start-ci-fix", "dry:params-missing": "params-missing" };

function dryText(action: CiDryAction, head: string, p: { attemptsInCycle: number; attemptsInIssue: number; s: CiFixSettings; logs?: PreparedCiLogs }): string {
  const sha = `\`${head.slice(0, 12)}\``;
  const head1 = "### 🧪 CI-Selbstkorrektur (Dry-Run)";
  const tail = "_Dry-Run: Die Factory hat nichts ausgeführt, nichts geändert und nichts gebucht. Dieser Hinweis erscheint nur einmal je Aktion und Commit._";
  switch (action) {
    case "rerun":
      return `${head1}\n\n\`ci-required\` ist auf ${sha} fehlgeschlagen. Mit \`ciFix: on\` würde die Factory jetzt **einmal** die fehlgeschlagenen Jobs des CI-Laufs wiederholen.\n\n${tail}`;
    case "start-ci-fix": {
      const n = p.logs?.jobs.length ?? 0;
      return `${head1}\n\n\`ci-required\` ist auf ${sha} auch nach dem Rerun rot. Mit \`ciFix: on\` würde die Factory jetzt einen Korrektur-Lauf starten `
        + `(Versuch ${p.attemptsInCycle + 1}/${p.s.maxAttemptsPerCycle} im Zyklus, ${p.attemptsInIssue + 1}/${p.s.maxAttemptsPerIssue} im Task). `
        + `Die Logs von ${n} fehlgeschlagenen Job${n === 1 ? "" : "s"} wären abrufbar gewesen.\n\n${tail}`;
    }
    case "params-missing":
      return `${head1}\n\n\`ci-required\` ist auf ${sha} rot, aber für \`ciFix: on\` fehlen Pflichtparameter in der Konfiguration (\`minRunBudgetUsd\`, \`maxBundleBytes\`, \`maxCommitsPerAttempt\`). Ohne sie ließe sich \`on\` nicht aktivieren.\n\n${tail}`;
  }
}

// ---------- Hauptfunktion ----------

/**
 * Wertet für ein Issue im Status `review` die CI aus und schreibt bei `dry-run` höchstens einen einmaligen Hinweis.
 * Wirft nie: Jeder Fehler ergibt `unknown` ohne Zustandsänderung (F-11).
 */
export async function ciReviewStep(deps: CiReviewDeps, rt: CiRuntime, input: CiReviewInput): Promise<CiReviewOutcome> {
  const { repo, issue, settings } = input;
  // 1. Schalter: bei off wird nichts gelesen und nichts geschrieben (F-01). `on` setzt ein späteres Paket um.
  if (settings.mode === "off") return { outcome: "off" };
  const isOn = settings.mode === "on";
  if (settings.mode !== "dry-run" && !(isOn && deps.live)) {
    const key = `${repo}:on-not-implemented`;
    if (!rt.warned.has(key)) { rt.warned.add(key); deps.log("ci:mode-not-implemented", { repo, mode: settings.mode, hint: "Stufe on ist noch nicht umgesetzt, es geschieht nichts" }); }
    return { outcome: "not-implemented", mode: settings.mode };
  }

  const key = `${repo}#${issue.number}`;
  try {
    // 2. Rate-Limit: Polling dieses Repos pausiert bis zum Reset (F-11)
    const pausedUntil = rt.rateLimitedUntil.get(repo);
    if (pausedUntil !== undefined) {
      if (deps.now() < pausedUntil) return { outcome: "paused", until: pausedUntil };
      rt.rateLimitedUntil.delete(repo);
    }

    // 3. Alles, was ohne GitHub-Abfrage entscheidbar ist, zuerst (Zeilen 4 und 10 der Tabelle 6.3)
    const state: CiMarkerState = deriveCiMarkerState(issue.comments, deps.roles);
    const humanOpen = isHumanCommentOpen(issue.comments, deps.roles);
    if (humanOpen) return { outcome: "human-open" };
    if (state.blockedByMarker) return { outcome: "blocked" };

    // 4. Offener PR und aktueller Head H (Zeile 3)
    const pr = await fetchOpenPr(deps, repo, issue.number);
    if (!pr) {
      logOnChange(deps, rt, key, "no-pr", "ci:skip", { repo, issue: issue.number, reason: "kein offener PR mit Branch factory/<n>" });
      return { outcome: "no-pr", reason: "kein offener PR" };
    }
    if (pr.draft) {
      logOnChange(deps, rt, key, `draft:${pr.head}`, "ci:skip", { repo, issue: issue.number, reason: "PR ist Draft", pr: pr.number });
      return { outcome: "no-pr", reason: "Draft" };
    }
    const head = pr.head;
    const ms = deriveCiMarkerState(issue.comments, deps.roles, head);

    // 5. Zustand von ci-required auf H (F-03)
    const check = await fetchCheckRuns(deps, repo, head);
    const ci = check.state;

    // 6. Wartezeit ab erster Beobachtung von H (F-16, im Speicher)
    const waitKey = `${key}@${head}`;
    if (!rt.firstSeen.has(waitKey)) {
      for (const k of [...rt.firstSeen.keys()]) if (k.startsWith(`${key}@`)) rt.firstSeen.delete(k); // alter Head ist veraltet
      rt.firstSeen.set(waitKey, deps.now());
    }
    const waitedMinutes = (deps.now() - (rt.firstSeen.get(waitKey) ?? deps.now())) / 60_000;

    // 7. Läuft ein Rerun für H noch? (Zeile 12) Nur nötig, wenn CI rot ist und ein Rerun-Marker für H existiert.
    let rerunInFlight = false;
    if (ci === "red" && ms.lastRerunForHead) {
      const attempt = await fetchRunAttempt(deps, repo, ms.lastRerunForHead.runId);
      rerunInFlight = attempt <= ms.lastRerunForHead.runAttempt;
    }

    const base: CiDecisionInput = {
      mode: settings.mode, paramsValid: settings.paramsValid, status: "review", pr: { draft: pr.draft },
      humanCommentOpen: false, containerRunning: isOn ? deps.live!.active(repo, issue.number) : false, slotFree: input.slotFree,
      ci, ciWaitedMinutes: waitedMinutes, waitNoticeSent: ms.waitNoticeSent, readyNoticeSent: ms.readyNoticeSent,
      acceptancePassedForHead: ms.acceptancePassedForHead, blockedByMarker: ms.blockedByMarker,
      rerunDoneForHead: ms.rerunDoneForHead, rerunInFlight,
      attemptsInCycle: ms.attemptsInCycle, attemptsInIssue: ms.attemptsInIssue,
      // dry-run: Es wird nichts gebucht, also gilt das volle Task-Budget als Rest. on: Rest laut Ledger (wirft bei unlesbarem Ledger → unknown).
      restBudgetUsd: isOn ? deps.live!.restBudgetUsd(repo, issue.number, settings) : settings.issueBudgetUsd,
      logsAvailable: true, dryNoticesSent: ms.dryNoticesSent,
      limits: {
        maxAttemptsPerCycle: settings.maxAttemptsPerCycle, maxAttemptsPerIssue: settings.maxAttemptsPerIssue,
        ciWaitMinutes: settings.ciWaitMinutes, minRunBudgetUsd: settings.minRunBudgetUsd,
      },
    };

    // 8. Entscheidung. Logs werden nur geholt, wenn die Entscheidung sie braucht (Zeile 14): erst optimistisch entscheiden.
    let action = decideCiAction(base);
    let logs: PreparedCiLogs | undefined;
    if ((action.action === "notice" && action.kind === "dry:start-ci-fix") || (isOn && action.action === "start-ci-fix")) {
      const parsed = parseActionsUrl(check.run?.detailsUrl);
      if (!parsed || `${parsed.owner}/${parsed.repo}`.toLowerCase() !== repo.toLowerCase()) {
        logs = undefined;
      } else {
        logs = await fetchFailedJobLogs(deps, repo, parsed.runId, settings);
      }
      if (!logs?.logsAvailable) action = decideCiAction({ ...base, logsAvailable: false });
    }

    // 9. Ergebnis umsetzen
    rt.failStreak.delete(key);
    const sig = `${head}|${ci}|${JSON.stringify(action)}`;
    logOnChange(deps, rt, key, sig, "ci:decision", {
      repo, issue: issue.number, mode: settings.mode, head, ci, ciReason: check.reason, action: action.action,
      ...(action.action === "notice" ? { kind: action.kind } : {}),
      ...(action.action === "none" || action.action === "unknown" ? { reason: action.reason } : {}),
    });

    if (action.action === "unknown") {
      countFailure(deps, rt, key, repo, issue.number, action.reason, ms, settings);
      return { outcome: "unknown", reason: action.reason };
    }
    if (action.action === "notice") {
      const dry = DRY_KEY[action.kind];
      if (!dry && isOn) {
        const r = await deps.live!.notice({ repo, issue: issue.number, head, kind: action.kind, settings });
        return { outcome: "decided", action, ci, head, notice: r.posted ? "posted" : "skipped", skipReason: r.reason };
      }
      if (!dry) {
        // waiting, ready, exhausted:*: Hinweise der Stufe on. Im Dry-Run nur ins Log (T-03).
        logOnChange(deps, rt, `${key}:notice`, `${head}|${action.kind}`, "ci:notice-suppressed", { repo, issue: issue.number, kind: action.kind, head, mode: "dry-run" });
        return { outcome: "decided", action, ci, head, notice: "skipped", skipReason: "nur in Stufe on" };
      }
      const result = await postDryNotice(deps, rt, { repo, issue: issue.number, head, dry, settings, state: ms, logs });
      return { outcome: "decided", action, ci, head, notice: result.posted ? "posted" : "skipped", skipReason: result.reason };
    }
    if (isOn && action.action === "rerun") {
      const parsed = parseActionsUrl(check.run?.detailsUrl);
      if (!parsed || `${parsed.owner}/${parsed.repo}`.toLowerCase() !== repo.toLowerCase()) return { outcome: "unknown", reason: "Workflow-Lauf von ci-required nicht bestimmbar" };
      const r = await deps.live!.rerun({ repo, issue: issue.number, head, runId: parsed.runId });
      return { outcome: "decided", action, ci, head, rerun: r.outcome };
    }
    if (isOn && action.action === "start-ci-fix") {
      if (!logs?.logsAvailable) return { outcome: "unknown", reason: "Logs der fehlgeschlagenen Jobs nicht abrufbar" };
      const r = await deps.live!.startFix({ repo, issue: issue.number, pr, logs, settings });
      return { outcome: "decided", action, ci, head, started: r.started, ...(r.started ? {} : { skipReason: r.reason }) };
    }
    if (action.action === "rerun" || action.action === "start-ci-fix") {
      // Im Dry-Run unerreichbar (F-15). Fail-closed: nichts tun und laut melden.
      deps.log("ci:invariant", { repo, issue: issue.number, problem: `Aktion ${action.action} im Dry-Run, wird nicht ausgeführt` });
    }
    return { outcome: "decided", action, ci, head };
  } catch (e) {
    return await handleError(deps, rt, key, repo, issue.number, e, settings);
  }
}

/** Standardregel (Antwort nach dem letzten Factory-Kommentar) oder Kettenende-Regel (F-08), wie in 6.6 */
export function isHumanCommentOpen(comments: readonly CiComment[], roles: CommentRoles): boolean {
  let last = -1;
  comments.forEach((c, i) => { if (roles.isFactory(c)) last = i; });
  if (comments.slice(last + 1).some((c) => roles.isHuman(c))) return true;
  return chainEndHumanOpen(comments, roles);
}

function countFailure(deps: CiReviewDeps, rt: CiRuntime, key: string, repo: string, n: number, reason: string, ms: CiMarkerState | null, settings?: CiFixSettings) {
  const streak = (rt.failStreak.get(key) ?? 0) + 1;
  rt.failStreak.set(key, streak);
  deps.log("ci:unknown", { repo, issue: n, reason: deps.redact(reason).slice(0, 300), consecutive: streak });
  if (streak === CI_APIWARN_AFTER_TICKS && (ms?.apiwarnsInCycle ?? 0) === 0) {
    if (deps.live && settings?.mode === "on") {
      // Stufe on: der Hinweis `apiwarn` (F-11), einmal je Zyklus; ein Fehler dabei wird nur geloggt
      void deps.live.notice({ repo, issue: n, head: "", kind: "apiwarn", settings }).catch((e) => deps.log("ci:apiwarn-error", { repo, issue: n, error: deps.redact(String(e)).slice(0, 200) }));
      return;
    }
    // Im Dry-Run nur ins Log; der Kommentar `apiwarn` gehört zur Stufe on (T-03).
    deps.log("ci:apiwarn-suppressed", { repo, issue: n, consecutive: streak, mode: "dry-run" });
  }
}

async function handleError(deps: CiReviewDeps, rt: CiRuntime, key: string, repo: string, n: number, e: unknown, settings?: CiFixSettings): Promise<CiReviewOutcome> {
  const reason = e instanceof CiUnknown ? e.message : String(e);
  if (isRateLimitError(e)) {
    const until = await pauseOnRateLimit(deps, rt, repo);
    countFailure(deps, rt, key, repo, n, "Rate-Limit", null, settings);
    return { outcome: "paused", until };
  }
  countFailure(deps, rt, key, repo, n, reason, null, settings);
  return { outcome: "unknown", reason };
}

async function postDryNotice(
  deps: CiReviewDeps, rt: CiRuntime,
  p: { repo: string; issue: number; head: string; dry: CiDryAction; settings: CiFixSettings; state: CiMarkerState; logs?: PreparedCiLogs },
): Promise<{ posted: boolean; reason?: string }> {
  const postedKey = `${p.repo}#${p.issue}:${p.dry}:${p.head}`;
  if (rt.posted.has(postedKey)) return { posted: false, reason: "bereits geschrieben (Speicher)" };

  // Vor dem Schreiben alles erneut lesen (F-08, F-10): kein Hinweis, wenn ein Mensch kommentiert hat, der PR sich
  // geändert hat oder derselbe Hinweis inzwischen existiert. So verschluckt ein Hinweis keinen Kommentar.
  const fresh = parseJson(await deps.gh(["issue", "view", String(p.issue), "-R", p.repo, "--json", "comments,labels"]), "Issue");
  if (!isObj(fresh) || !Array.isArray(fresh.comments) || !Array.isArray(fresh.labels)) throw new CiUnknown("Issue-Antwort unvollständig");
  const labels = fresh.labels.filter(isObj).map((l) => l.name);
  if (!labels.includes("factory:review")) return skip(deps, p, "Status ist nicht mehr review");
  const comments = fresh.comments as CiComment[];
  if (isHumanCommentOpen(comments, deps.roles)) return skip(deps, p, "menschlicher Kommentar offen");
  const latest = deriveCiMarkerState(comments, deps.roles, p.head);
  if (latest.dryNoticesSent.includes(p.dry)) { rt.posted.add(postedKey); return skip(deps, p, "Hinweis existiert bereits"); }
  if (latest.blockedByMarker) return skip(deps, p, "exhausted oder aborted");
  const pr = await fetchOpenPr(deps, p.repo, p.issue);
  if (!pr || pr.draft) return skip(deps, p, "PR nicht mehr offen oder Draft");
  if (pr.head !== p.head) return skip(deps, p, "Head hat sich geändert (veraltete SHA)");

  const marker = formatCiMarker({ kind: "dry", action: p.dry, sha: p.head });
  const body = `${marker}\n${dryText(p.dry, p.head, { attemptsInCycle: p.state.attemptsInCycle, attemptsInIssue: p.state.attemptsInIssue, s: p.settings, logs: p.logs })}`;
  await deps.postComment(p.repo, p.issue, "review:notice", body);
  rt.posted.add(postedKey);
  deps.log("ci:dry-notice", { repo: p.repo, issue: p.issue, action: p.dry, head: p.head });
  return { posted: true };
}

function skip(deps: CiReviewDeps, p: { repo: string; issue: number; head: string; dry: CiDryAction }, reason: string) {
  deps.log("ci:notice-skipped", { repo: p.repo, issue: p.issue, action: p.dry, head: p.head, reason });
  return { posted: false, reason };
}
