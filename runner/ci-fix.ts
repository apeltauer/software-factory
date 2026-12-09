// Automatische CI-Selbstkorrektur: reine Entscheidungslogik und Konfiguration (Arbeitspaket 1).
// Spezifikation: docs/specs/automatische-ci-selbstkorrektur.md im Management-Repo (Issue #71).
//
// Dieses Modul hat bewusst KEINE Seiteneffekte: kein I/O, kein GitHub, kein Docker, keine Bun-APIs.
// Es ist noch nicht an `tickRepo` angeschlossen. Solange es dort nicht aufgerufen wird, verhalten sich
// alle Modi der Factory unverändert (U-01, U-03).

// ---------- Konfiguration (Abschnitt 6.1, Anhang A) ----------

export type CiFixMode = "off" | "dry-run" | "on";
const MODES: readonly string[] = ["off", "dry-run", "on"];

/** Rohform in `/etc/software-factory/config.json` unter `ciFix`. Je Repository überschreibbar über `repos`. */
export type CiFixRawConfig = {
  mode?: CiFixMode;
  maxAttemptsPerCycle?: number;
  maxAttemptsPerIssue?: number;
  runBudgetUsd?: number;
  issueBudgetUsd?: number;
  /** Pflicht für `on`, kein Standardwert (F-01.1) */
  minRunBudgetUsd?: number;
  timeoutMinutes?: number;
  turnTarget?: number;
  ciWaitMinutes?: number;
  logMaxJobs?: number;
  logMaxLinesPerJob?: number;
  logMaxBytes?: number;
  /** Pflicht für `on`, kein Standardwert (F-01.1) */
  maxBundleBytes?: number;
  /** Pflicht für `on`, kein Standardwert (F-01.1) */
  maxCommitsPerAttempt?: number;
  testPathGlobs?: string[];
  /** Erweitert die eingebaute Sperrliste, verkleinert sie nie */
  pathDenylist?: string[];
  /** Überschreibungen je Repository ("owner/name") */
  repos?: Record<string, Omit<CiFixRawConfig, "repos">>;
};

export type CiFixSettings = {
  /** Wirksame Stufe. `on` ohne gültige Pflichtparameter wird zu `off` (F-01.1). */
  mode: CiFixMode;
  /** Stufe, wie sie konfiguriert war */
  requestedMode: CiFixMode;
  /** Alle drei Pflichtparameter vorhanden und gültig (F-01.3) */
  paramsValid: boolean;
  maxAttemptsPerCycle: number;
  maxAttemptsPerIssue: number;
  runBudgetUsd: number;
  issueBudgetUsd: number;
  minRunBudgetUsd?: number;
  timeoutMinutes: number;
  turnTarget: number;
  ciWaitMinutes: number;
  logMaxJobs: number;
  logMaxLinesPerJob: number;
  logMaxBytes: number;
  maxBundleBytes?: number;
  maxCommitsPerAttempt?: number;
  testPathGlobs: string[];
  pathDenylist: string[];
};

export const CI_FIX_DEFAULTS = {
  mode: "off" as CiFixMode,
  maxAttemptsPerCycle: 2,
  maxAttemptsPerIssue: 6,
  runBudgetUsd: 100,
  issueBudgetUsd: 300,
  timeoutMinutes: 45,
  turnTarget: 400,
  ciWaitMinutes: 30,
  logMaxJobs: 3,
  logMaxLinesPerJob: 200,
  logMaxBytes: 30720,
  testPathGlobs: [
    "**/test_*.py", "**/*_test.py", "**/tests/**", "**/*.test.*", "**/*.spec.*", "**/*_test.dart", "test/**",
  ],
};

/** Eingebaute Pfadsperre (Abschnitt 8.3, S-06). Eine Konfiguration kann sie nur erweitern. */
export const CI_FIX_PATH_DENYLIST: readonly string[] = [
  ".github/**", ".factory/**", "**/CODEOWNERS", ".gitmodules", ".gitattributes", "features/*/spec.md",
];

const KNOWN_KEYS = new Set<string>([
  "mode", "maxAttemptsPerCycle", "maxAttemptsPerIssue", "runBudgetUsd", "issueBudgetUsd", "minRunBudgetUsd",
  "timeoutMinutes", "turnTarget", "ciWaitMinutes", "logMaxJobs", "logMaxLinesPerJob", "logMaxBytes",
  "maxBundleBytes", "maxCommitsPerAttempt", "testPathGlobs", "pathDenylist", "repos",
]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const isPosNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string" && s.length > 0);

/**
 * Wertet die Rohkonfiguration aus und prüft sie (F-01, F-01.1, F-01.3, F-01.4). Wirft nie.
 * - Fehlt ein Pflichtparameter oder ist er ungültig, wird `on` abgelehnt: wirksam ist dann `off`, mit Warnung.
 * - `dry-run` bleibt auch ohne Pflichtparameter erlaubt.
 * - Jeder andere ungültige Wert wird mit Warnung durch den Standard ersetzt; `on` wird dann ebenfalls abgelehnt.
 * - Unbekannter oder fehlender Modus ergibt `off`.
 */
export function resolveCiFixConfig(raw: unknown, repo?: string): { settings: CiFixSettings; warnings: string[] } {
  const warnings: string[] = [];
  const where = repo ? ` (${repo})` : "";
  const warn = (msg: string) => warnings.push(`ciFix${where}: ${msg}`);

  const base: Record<string, unknown> = isObj(raw) ? { ...raw } : {};
  if (raw !== undefined && !isObj(raw)) warn("Konfiguration ist kein Objekt, wird ignoriert");
  const repos = isObj(base.repos) ? base.repos : undefined;
  if (base.repos !== undefined && !repos) warn("`repos` ist kein Objekt, wird ignoriert");
  const override = repo && repos && isObj(repos[repo]) ? (repos[repo] as Record<string, unknown>) : {};
  if (repo && repos && repos[repo] !== undefined && !isObj(repos[repo])) warn("Überschreibung des Repositories ist kein Objekt, wird ignoriert");
  delete base.repos;
  const src: Record<string, unknown> = { ...base, ...override };
  delete src.repos;

  for (const k of Object.keys(src)) if (!KNOWN_KEYS.has(k)) warn(`unbekannter Schlüssel "${k}" wird ignoriert`);

  let invalid = false; // ein ungültiger Wert außerhalb der Pflichtparameter
  const num = <K extends string>(key: K, def: number, check: (v: unknown) => boolean = isPosNum): number => {
    const v = src[key];
    if (v === undefined) return def;
    if (check(v)) return v as number;
    warn(`${key} ist ungültig (${JSON.stringify(v)}), Standard ${def} gilt`);
    invalid = true;
    return def;
  };

  let requested: CiFixMode = "off";
  if (src.mode !== undefined) {
    if (typeof src.mode === "string" && MODES.includes(src.mode)) requested = src.mode as CiFixMode;
    else warn(`mode ist ungültig (${JSON.stringify(src.mode)}), off gilt`);
  }

  const d = CI_FIX_DEFAULTS;
  const s: CiFixSettings = {
    mode: "off", requestedMode: requested, paramsValid: false,
    maxAttemptsPerCycle: num("maxAttemptsPerCycle", d.maxAttemptsPerCycle, isPosInt),
    maxAttemptsPerIssue: num("maxAttemptsPerIssue", d.maxAttemptsPerIssue, isPosInt),
    runBudgetUsd: num("runBudgetUsd", d.runBudgetUsd),
    issueBudgetUsd: num("issueBudgetUsd", d.issueBudgetUsd),
    timeoutMinutes: num("timeoutMinutes", d.timeoutMinutes),
    turnTarget: num("turnTarget", d.turnTarget, isPosInt),
    ciWaitMinutes: num("ciWaitMinutes", d.ciWaitMinutes),
    logMaxJobs: num("logMaxJobs", d.logMaxJobs, isPosInt),
    logMaxLinesPerJob: num("logMaxLinesPerJob", d.logMaxLinesPerJob, isPosInt),
    logMaxBytes: num("logMaxBytes", d.logMaxBytes, isPosInt),
    testPathGlobs: [...d.testPathGlobs],
    pathDenylist: [...CI_FIX_PATH_DENYLIST],
  };

  if (src.testPathGlobs !== undefined) {
    if (isStrList(src.testPathGlobs)) s.testPathGlobs = src.testPathGlobs;
    else { warn("testPathGlobs ist ungültig, Standard gilt"); invalid = true; }
  }
  if (src.pathDenylist !== undefined) {
    if (isStrList(src.pathDenylist)) s.pathDenylist = [...new Set([...CI_FIX_PATH_DENYLIST, ...src.pathDenylist])];
    else { warn("pathDenylist ist ungültig, nur die eingebaute Sperrliste gilt"); invalid = true; }
  }

  // Pflichtparameter: kein Standardwert, keine stillschweigende Ersatzbelegung (F-01.1, F-01.3)
  const problems: string[] = [];
  const min = src.minRunBudgetUsd, bytes = src.maxBundleBytes, commits = src.maxCommitsPerAttempt;
  if (min === undefined) problems.push("minRunBudgetUsd fehlt");
  else if (!isPosNum(min)) problems.push("minRunBudgetUsd muss größer als 0 sein");
  else {
    s.minRunBudgetUsd = min;
    if (min > s.runBudgetUsd) problems.push("minRunBudgetUsd darf runBudgetUsd nicht übersteigen");
    if (2 * min > s.issueBudgetUsd) problems.push("2 × minRunBudgetUsd darf issueBudgetUsd nicht übersteigen");
  }
  if (bytes === undefined) problems.push("maxBundleBytes fehlt");
  else if (!isPosInt(bytes)) problems.push("maxBundleBytes muss eine positive ganze Zahl sein");
  else s.maxBundleBytes = bytes;
  if (commits === undefined) problems.push("maxCommitsPerAttempt fehlt");
  else if (!isPosInt(commits)) problems.push("maxCommitsPerAttempt muss eine positive ganze Zahl sein");
  else s.maxCommitsPerAttempt = commits;
  s.paramsValid = problems.length === 0;

  if (requested === "on") {
    if (!s.paramsValid) warn(`on abgelehnt, Repository bleibt off: ${problems.join("; ")}`);
    else if (invalid) warn("on abgelehnt, Repository bleibt off: die Konfiguration enthält ungültige Werte");
    else s.mode = "on";
  } else {
    s.mode = requested;
    if (requested === "dry-run" && !s.paramsValid) warn(`dry-run ohne gültige Pflichtparameter: ${problems.join("; ")}`);
  }
  return { settings: s, warnings };
}

// ---------- Entscheidungsfunktion (Abschnitt 6.3, F-04) ----------

/** Zustand von `ci-required` auf H, bereits auf die Klassen aus 6.2 abgebildet. `unknown` = API-Fehler (6.8). */
export type CiState = "waiting" | "green" | "red" | "ignore" | "unknown";

export type CiNoticeKind =
  | "waiting" | "ready" | "exhausted:cycle" | "exhausted:issue" | "exhausted:budget"
  | "dry:rerun" | "dry:start-ci-fix" | "dry:params-missing";

export type CiAction =
  | { action: "none"; reason: string }
  | { action: "wait" }
  | { action: "notice"; kind: CiNoticeKind }
  | { action: "rerun" }
  | { action: "start-ci-fix" }
  | { action: "unknown"; reason: string };

export type CiDecisionInput = {
  /** Wirksame Stufe aus `resolveCiFixConfig` */
  mode: CiFixMode;
  paramsValid: boolean;
  /** Task Status laut Label (`review` für `factory:review`), `null` wenn kein Status-Label */
  status: string | null;
  /** Der offene PR mit Head-Branch `factory/<n>`; `null`, wenn es keinen gibt (oder er geschlossen/gemergt ist) */
  pr: { draft: boolean } | null;
  /** Ein menschlicher Kommentar ist offen: Standardregel oder Kettenende-Regel (6.6) */
  humanCommentOpen: boolean;
  containerRunning: boolean;
  slotFree: boolean;
  ci: CiState;
  /** Minuten seit der ersten Beobachtung von H (im Speicher, F-16) */
  ciWaitedMinutes: number;
  waitNoticeSent: boolean;
  readyNoticeSent: boolean;
  /** Abnahme-bestanden(H) nach 5.2 einschließlich Nachweis S-16 */
  acceptancePassedForHead: boolean;
  /** `exhausted`- oder `aborted`-Marker nach dem letzten menschlichen Kommentar */
  blockedByMarker: boolean;
  rerunDoneForHead: boolean;
  /** Ein Rerun für H läuft noch (6.3 Zeile 12) */
  rerunInFlight: boolean;
  attemptsInCycle: number;
  attemptsInIssue: number;
  /** Rest laut Ledger: Task-Budget minus Abrechnungen minus offene Reservierungen */
  restBudgetUsd: number;
  /** Logs der fehlgeschlagenen Jobs sind abrufbar */
  logsAvailable: boolean;
  /** Bereits geschriebene Dry-Run-Hinweise für H: "rerun", "start-ci-fix", "params-missing" (F-15) */
  dryNoticesSent: readonly string[];
  limits: {
    maxAttemptsPerCycle: number;
    maxAttemptsPerIssue: number;
    ciWaitMinutes: number;
    /** `undefined`, solange der Pflichtparameter fehlt */
    minRunBudgetUsd?: number;
  };
};

const none = (reason: string): CiAction => ({ action: "none", reason });

/**
 * Reine Entscheidungsfunktion ohne I/O. Die erste zutreffende Zeile der Prioritätstabelle (6.3) gewinnt.
 * Fail-closed: Ein unlogischer Zustand (`on` ohne gültige Pflichtparameter) führt nie zu einem Start.
 */
export function decideCiAction(i: CiDecisionInput): CiAction {
  // 1
  if (i.mode === "off") return none("off");
  if (i.mode === "on" && (!i.paramsValid || i.limits.minRunBudgetUsd === undefined)) return none("on ohne gültige Pflichtparameter");
  // 2
  if (i.status !== "review") return none("nicht im Status review");
  // 3
  if (!i.pr || i.pr.draft) return none("kein offener Nicht-Draft-PR");
  // 4
  if (i.humanCommentOpen) return none("menschlicher Kommentar offen");
  // 5
  if (i.containerRunning || !i.slotFree) return none("Container läuft oder kein freier Platz");
  // 6
  if (i.ci === "unknown") return { action: "unknown", reason: "CI-Zustand nicht prüfbar" };
  // 7
  if (i.ci === "waiting") {
    if (i.ciWaitedMinutes > i.limits.ciWaitMinutes && !i.waitNoticeSent) return { action: "notice", kind: "waiting" };
    return { action: "wait" };
  }
  // 8
  if (i.ci === "green") {
    if (i.acceptancePassedForHead && !i.readyNoticeSent) return { action: "notice", kind: "ready" };
    return none("CI grün");
  }
  // 9
  if (i.ci === "ignore") return none("CI-Zustand wird ignoriert");
  // Ab hier ist die CI rot.
  // 10
  if (i.blockedByMarker) return none("exhausted oder aborted seit dem letzten menschlichen Kommentar");
  const dry = (key: "rerun" | "start-ci-fix", kind: CiNoticeKind): CiAction =>
    i.dryNoticesSent.includes(key) ? none(`dry-run: ${key} bereits gemeldet`) : { action: "notice", kind };
  // 11
  if (!i.rerunDoneForHead) return i.mode === "dry-run" ? dry("rerun", "dry:rerun") : { action: "rerun" };
  // 12
  if (i.rerunInFlight) return { action: "wait" };
  // 13 braucht minRunBudgetUsd; im dry-run ohne Parameter wird die Zeile nicht ausgewertet (F-01.4)
  const min = i.limits.minRunBudgetUsd;
  if (min === undefined || !i.paramsValid) {
    return i.dryNoticesSent.includes("params-missing")
      ? none("dry-run: Pflichtparameter fehlen, bereits gemeldet")
      : { action: "notice", kind: "dry:params-missing" };
  }
  if (i.attemptsInIssue >= i.limits.maxAttemptsPerIssue) return { action: "notice", kind: "exhausted:issue" };
  if (i.attemptsInCycle >= i.limits.maxAttemptsPerCycle) return { action: "notice", kind: "exhausted:cycle" };
  if (i.restBudgetUsd < 2 * min) return { action: "notice", kind: "exhausted:budget" };
  // 14
  if (!i.logsAvailable) return { action: "unknown", reason: "Logs der fehlgeschlagenen Jobs nicht abrufbar" };
  // 15
  return i.mode === "dry-run" ? dry("start-ci-fix", "dry:start-ci-fix") : { action: "start-ci-fix" };
}
