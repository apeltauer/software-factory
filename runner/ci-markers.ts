// Automatische CI-Selbstkorrektur: CI-Marker, abgeleitete Zähler und Kettenende-Regel (Arbeitspaket 2).
// Spezifikation: Abschnitte 6.6, 6.10, Anhang B (Management-Repo, Issue #71).
//
// Reines Modul ohne I/O. Es importiert nichts aus main.ts: Die Rollen "Kommentar der Factory" und
// "menschlicher Kommentar" kommen als Funktionen herein (in main.ts: isFactoryComment bzw. isTrusted
// und kein Marker). Die bestehende Marker-Grammatik und ihre Parser (`lastFactoryMarker`,
// `reworksSinceApproval`, `humanCommentsSinceFactory`) bleiben unverändert (F-13, U-02).

export type CiComment = { author: { login: string } | null; body: string; createdAt: string };

/** Wer einen Kommentar geschrieben hat, aus Sicht der Factory. Kommt von außen (main.ts). */
export type CommentRoles = {
  /** Kommentar der Factory: Login der Factory und Standardmarker `<!-- software-factory:` */
  isFactory: (c: CiComment) => boolean;
  /** Kommentar eines berechtigten Menschen, ohne Standardmarker */
  isHuman: (c: CiComment) => boolean;
};

// ---------- Marker-Grammatik (Anhang B) ----------

export const CI_ABORT_REASONS = [
  "stale", "push", "check", "schema", "timeout", "lost", "question", "failed", "no-commit", "budget", "attest",
] as const;
export type CiAbortReason = (typeof CI_ABORT_REASONS)[number];
export const CI_EXHAUST_SCOPES = ["cycle", "issue", "budget"] as const;
export type CiExhaustScope = (typeof CI_EXHAUST_SCOPES)[number];
export const CI_DRY_ACTIONS = ["rerun", "start-ci-fix", "params-missing"] as const;
export type CiDryAction = (typeof CI_DRY_ACTIONS)[number];

export type CiMarker =
  | { kind: "fix"; n: number; sha: string }
  | { kind: "rerun"; sha: string; runId: string; runAttempt: number }
  | { kind: "accepted" | "returned" | "unresolved" | "ready" | "waiting"; sha: string }
  | { kind: "exhausted"; scope: CiExhaustScope }
  | { kind: "aborted"; reason: CiAbortReason; sha: string }
  | { kind: "apiwarn"; n: number }
  | { kind: "dry"; action: CiDryAction; sha: string };

/** Standardmarker der Factory (`<!-- software-factory:… -->`). Genau die Grammatik von `lastFactoryMarker`. */
const STD_RE = /<!-- software-factory:(\w+)(?::(\w+))? -->/;
/** CI-Marker: feste Schreibweise, nur Kleinbuchstaben, Ziffern, `:` und `-` in der Nutzlast. */
const CI_RE = /<!-- software-factory-ci:([a-z0-9:-]{1,200}) -->/g;
const SHA_RE = /^[0-9a-f]{40}$/;
const UINT_RE = /^[1-9][0-9]{0,8}$/;
const RUN_ID_RE = /^[1-9][0-9]{0,19}$/;
const has = <T extends string>(list: readonly T[], v: string): v is T => (list as readonly string[]).includes(v);

/** Wertet die Nutzlast eines CI-Markers streng aus. Unbekanntes, Unvollständiges oder Überlanges ergibt `null`. */
function parsePayload(payload: string): CiMarker | null {
  const p = payload.split(":");
  const kind = p[0];
  switch (kind) {
    case "fix":
      return p.length === 3 && UINT_RE.test(p[1]) && SHA_RE.test(p[2]) ? { kind, n: Number(p[1]), sha: p[2] } : null;
    case "rerun":
      return p.length === 4 && SHA_RE.test(p[1]) && RUN_ID_RE.test(p[2]) && UINT_RE.test(p[3])
        ? { kind, sha: p[1], runId: p[2], runAttempt: Number(p[3]) } : null;
    case "accepted": case "returned": case "unresolved": case "ready": case "waiting":
      return p.length === 2 && SHA_RE.test(p[1]) ? { kind, sha: p[1] } : null;
    case "exhausted":
      return p.length === 2 && has(CI_EXHAUST_SCOPES, p[1]) ? { kind, scope: p[1] } : null;
    case "aborted":
      return p.length === 3 && has(CI_ABORT_REASONS, p[1]) && SHA_RE.test(p[2]) ? { kind, reason: p[1], sha: p[2] } : null;
    case "apiwarn":
      return p.length === 2 && UINT_RE.test(p[1]) ? { kind, n: Number(p[1]) } : null;
    case "dry":
      return p.length === 3 && has(CI_DRY_ACTIONS, p[1]) && SHA_RE.test(p[2]) ? { kind, action: p[1], sha: p[2] } : null;
    default:
      return null;
  }
}

/** Alle gültigen CI-Marker im Text, in Reihenfolge. Ungültige werden einzeln übergangen. Höchstens 16 je Text. */
export function parseCiMarkers(body: string): CiMarker[] {
  const out: CiMarker[] = [];
  for (const m of body.matchAll(CI_RE)) {
    const marker = parsePayload(m[1]);
    if (marker) out.push(marker);
    if (out.length >= 16) break;
  }
  return out;
}

/**
 * CI-Marker eines Kommentars, aber nur aus Kommentaren der Factory (F-13). Ein Marker in einem
 * menschlichen oder fremden Kommentar zählt nie.
 */
export function ciMarkersOf(c: CiComment, roles: CommentRoles): CiMarker[] {
  return roles.isFactory(c) ? parseCiMarkers(c.body) : [];
}

/** Status und Phase des Standardmarkers eines einzelnen Kommentars, mit der Grammatik von `lastFactoryMarker`. */
export function standardMarkerOf(body: string): { status: string; phase?: string } | null {
  const m = body.match(STD_RE);
  return m ? { status: m[1], phase: m[2] } : null;
}

/** Schreibt einen CI-Marker. Gegenstück zu `parseCiMarkers`; wirft bei ungültigen Feldern. */
export function formatCiMarker(m: CiMarker): string {
  const parts: (string | number)[] = (() => {
    switch (m.kind) {
      case "fix": return [m.kind, m.n, m.sha];
      case "rerun": return [m.kind, m.sha, m.runId, m.runAttempt];
      case "exhausted": return [m.kind, m.scope];
      case "aborted": return [m.kind, m.reason, m.sha];
      case "apiwarn": return [m.kind, m.n];
      case "dry": return [m.kind, m.action, m.sha];
      default: return [m.kind, m.sha];
    }
  })();
  const text = `<!-- software-factory-ci:${parts.join(":")} -->`;
  const back = parseCiMarkers(text);
  if (back.length !== 1 || JSON.stringify(back[0]) !== JSON.stringify(m)) throw new Error(`Ungültiger CI-Marker: ${JSON.stringify(m)}`);
  return text;
}

// ---------- Abgeleitete Zähler und Sperren (6.10) ----------

export type CiVerdict = "accepted" | "returned" | "unresolved";

export type CiMarkerState = {
  /**
   * Versuche des laufenden Zyklus: verschiedene Ordnungszahlen `n`, deren erster `fix`-Marker nach dem letzten
   * menschlichen Kommentar steht. Ein Kommentar zählt höchstens einen Versuch (den ersten `fix`-Marker), und ein
   * erneut geschriebener Start-Kommentar mit derselben Ordnungszahl zählt nie ein zweites Mal.
   */
  attemptsInCycle: number;
  /** alle verschiedenen Ordnungszahlen `n` des Tasks, lebenslang (gleiche Regel wie oben) */
  attemptsInIssue: number;
  /** Ordnungszahl für den nächsten Start-Marker: größte bisherige `n` plus 1 */
  nextFixOrdinal: number;
  /**
   * Der neueste Versuch, dem noch kein `accepted`, `unresolved` oder `aborted` folgt. Nach einem Runner-Neustart
   * ohne laufenden Container ist das ein verlorener Versuch (F-18), nie ein Anlass für einen zweiten Start.
   * `returned` beendet ihn nicht: Danach folgt der Rework derselben Kette.
   */
  openAttempt: { n: number; sha: string } | null;
  /** `exhausted` oder `aborted` steht nach dem letzten menschlichen Kommentar */
  blockedByMarker: boolean;
  blockedBy: Extract<CiMarker, { kind: "exhausted" | "aborted" }> | null;
  /** Für H: Rerun bereits durchgeführt (6.4) und zuletzt gemerkter Lauf */
  rerunDoneForHead: boolean;
  lastRerunForHead: { runId: string; runAttempt: number } | null;
  waitNoticeSent: boolean;
  readyNoticeSent: boolean;
  /** Einmal je Aktion und H: "rerun", "start-ci-fix", "params-missing" (F-15) */
  dryNoticesSent: string[];
  /** Letztes Abnahme-Urteil des Hosts für H, `null` ohne Urteil */
  verdictForHead: CiVerdict | null;
  /** Abnahme-bestanden(H): das letzte Urteil des Hosts für H ist `accepted` (der Host schreibt es nur mit Nachweis S-16) */
  acceptancePassedForHead: boolean;
  /** Anzahl `apiwarn`-Marker seit dem letzten menschlichen Kommentar */
  apiwarnsInCycle: number;
};

/**
 * Leitet alle Zähler und Hinweise aus den Kommentaren ab (nichts wird gespeichert, F-13).
 * `head` ist die vollständige SHA H; ohne `head` bleiben die auf H bezogenen Felder leer.
 * Die Reihenfolge der Kommentare ist die vom GitHub gelieferte (älteste zuerst), wie bei den bestehenden Parsern.
 */
export function deriveCiMarkerState(comments: readonly CiComment[], roles: CommentRoles, head?: string): CiMarkerState {
  let lastHuman = -1;
  comments.forEach((c, i) => { if (roles.isHuman(c)) lastHuman = i; });
  const validHead = head !== undefined && SHA_RE.test(head) ? head : undefined;

  const s: CiMarkerState = {
    attemptsInCycle: 0, attemptsInIssue: 0, nextFixOrdinal: 1, openAttempt: null, blockedByMarker: false, blockedBy: null,
    rerunDoneForHead: false, lastRerunForHead: null, waitNoticeSent: false, readyNoticeSent: false,
    dryNoticesSent: [], verdictForHead: null, acceptancePassedForHead: false, apiwarnsInCycle: 0,
  };
  const dry = new Set<string>();
  // Ordnungszahl → Index des Kommentars, in dem sie zuerst steht. Dublikate (erneut geschriebene Kommentare,
  // etwa nach einem Neustart zwischen Schreiben und Merken) ändern nichts.
  const fixFirst = new Map<number, { index: number; sha: string }>();
  const apiwarnFirst = new Map<number, number>();
  const terminalAt: number[] = []; // Indizes von Kommentaren mit accepted, unresolved oder aborted

  comments.forEach((c, i) => {
    const markers = ciMarkersOf(c, roles);
    if (markers.length === 0) return;
    const inCycle = i > lastHuman;
    const firstFix = markers.find((m): m is Extract<CiMarker, { kind: "fix" }> => m.kind === "fix"); // höchstens ein Versuch je Kommentar
    if (firstFix && !fixFirst.has(firstFix.n)) fixFirst.set(firstFix.n, { index: i, sha: firstFix.sha });
    for (const m of markers) {
      if (m.kind === "accepted" || m.kind === "unresolved" || m.kind === "aborted") terminalAt.push(i);
      if (inCycle && (m.kind === "exhausted" || m.kind === "aborted")) { s.blockedByMarker = true; s.blockedBy = m; }
      if (m.kind === "apiwarn" && !apiwarnFirst.has(m.n)) apiwarnFirst.set(m.n, i);
      if (!validHead) continue;
      if (m.kind === "rerun" && m.sha === validHead) { s.rerunDoneForHead = true; s.lastRerunForHead = { runId: m.runId, runAttempt: m.runAttempt }; }
      else if (m.kind === "waiting" && m.sha === validHead) s.waitNoticeSent = true;
      else if (m.kind === "ready" && m.sha === validHead) s.readyNoticeSent = true;
      else if (m.kind === "dry" && m.sha === validHead) dry.add(m.action);
      else if ((m.kind === "accepted" || m.kind === "returned" || m.kind === "unresolved") && m.sha === validHead) s.verdictForHead = m.kind;
    }
  });
  s.dryNoticesSent = [...dry];
  s.acceptancePassedForHead = s.verdictForHead === "accepted";

  s.attemptsInIssue = fixFirst.size;
  let newest: { n: number; index: number; sha: string } | null = null;
  for (const [n, f] of fixFirst) {
    if (f.index > lastHuman) s.attemptsInCycle++;
    if (n >= s.nextFixOrdinal) s.nextFixOrdinal = n + 1;
    if (newest === null || n > newest.n) newest = { n, index: f.index, sha: f.sha };
  }
  if (newest && !terminalAt.some((t) => t > newest!.index)) s.openAttempt = { n: newest.n, sha: newest.sha };
  for (const i of apiwarnFirst.values()) if (i > lastHuman) s.apiwarnsInCycle++;
  return s;
}

// ---------- Kettenende-Regel (F-08, Regel A) ----------

/** Ist Kommentar `a` neuer als `b`? Zeitstempel zuerst, bei Gleichstand (oder unlesbarem Zeitstempel) die Reihenfolge. */
function newerThan(comments: readonly CiComment[], a: number, b: number): boolean {
  const ta = Date.parse(comments[a].createdAt), tb = Date.parse(comments[b].createdAt);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta > tb;
  return a > b;
}

/**
 * Kettenende-Regel (F-08): Ein menschlicher Kommentar, der neuer ist als der Start-Kommentar der Kette
 * (der neueste Kommentar der Factory mit `fix`-Marker), gilt als offen, bis ein späterer Start-Kommentar
 * (`claimed`) der Factory ihn übernommen hat. Der bestehende Mechanismus sieht nur Kommentare nach dem
 * letzten Kommentar der Factory und würde einen während der Kette geschriebenen Kommentar verlieren.
 * Gilt nur für Ketten, die ein `ci-fix` gestartet hat; ohne `fix`-Marker ist das Ergebnis `false`.
 */
export function chainEndHumanOpen(comments: readonly CiComment[], roles: CommentRoles): boolean {
  let start = -1;
  comments.forEach((c, i) => {
    if (roles.isFactory(c) && ciMarkersOf(c, roles).some((m) => m.kind === "fix")) start = i;
  });
  if (start < 0) return false;
  for (let h = 0; h < comments.length; h++) {
    if (!roles.isHuman(comments[h]) || !newerThan(comments, h, start)) continue;
    const claimed = comments.some((c, k) =>
      roles.isFactory(c) && standardMarkerOf(c.body)?.status === "claimed" && newerThan(comments, k, h));
    if (!claimed) return true;
  }
  return false;
}
