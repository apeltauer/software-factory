// Automatische CI-Selbstkorrektur: Budget Ledger des Hosts (Arbeitspaket 5, Abschnitt 7.2, L-09 bis L-13, S-13).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// Das Ledger ist eine append-only Datei (`ci-fix-ledger.jsonl`, eine JSON-Zeile je Ereignis) und die Quelle der Wahrheit für das
// Task-Budget. Nur der Runner schreibt. Der Container sieht die Datei nie.
//
// Grundsätze:
//  - Reservieren und Schreiben geschehen in EINER synchronen Funktion ohne `await`. Parallele Aufrufer im selben Prozess
//    werden dadurch nacheinander bedient, und keiner sieht einen Rest, den ein anderer schon vergeben hat.
//  - Das Flag `--max-budget-usd` ist `min(Run-Budget, Rest)`. Die Höhe der Reservierung steht im Ledger. Abgerechnet wird
//    immer gegen diesen Betrag, nie gegen eine Angabe des Aufrufers oder des Agenten.
//  - Kostenangaben aus Agentendateien sind unvertrauenswürdig (L-11): jede Auffälligkeit ⇒ volles Flag, sonst mindestens
//    `minRunBudgetUsd`. Fehlt eine Angabe, gilt das als Auffälligkeit.
//  - Fail-closed: Ein unlesbares oder widersprüchliches Ledger vergibt kein Budget mehr.
//  - Eine offene Reservierung ohne `settle` (Runner-Absturz, verlorener Container) zählt voll weiter.
//
// Reines Modul: Dateizugriff nur über `LedgerIO`, keine Bun-APIs.

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export type RunKind = "attempt" | "followup";

export type LedgerEntry =
  | { type: "reserve"; t: string; id: string; repo: string; issue: number; amountUsd: number; kind: RunKind }
  | { type: "settle"; t: string; id: string; amountUsd: number; basis: SettleBasis; reasons: string[] };

export type SettleBasis = "full" | "reported" | "minimum" | "lost";

/** Zugriff auf die Ledger-Datei. `append` ist synchron und dauerhaft (fsync); `read` liefert `null`, wenn die Datei fehlt. */
export type LedgerIO = {
  read(): string | null;
  append(line: string): void;
  /**
   * Führt `fn` unter einer Sperre aus, die auch andere PROZESSE aussperrt (Host-Lock). Ohne Sperre (`undefined`) gilt nur die
   * Unteilbarkeit innerhalb eines Prozesses. Kann die Sperre nicht erlangt werden, wirft `lock` (fail-closed).
   */
  lock?<T>(fn: () => T): T;
};

const withLock = <T>(io: LedgerIO, fn: () => T): T => (io.lock ? io.lock(fn) : fn());

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

export type LockOptions = {
  /** wie lange auf eine fremde Sperre gewartet wird, danach scheitert der Aufruf (Standard 10 s) */
  timeoutMs?: number;
  /** eine Sperre eines toten Prozesses wird erst nach dieser Zeit übernommen (Standard 10 s) */
  staleMs?: number;
};

/**
 * Sperrdatei `<ledger>.lock`, exklusiv angelegt (`O_EXCL`), mit der PID des Halters. Eine Sperre, deren Halter nicht mehr lebt und die
 * älter als `staleMs` ist, wird übernommen. Verbleibendes Restrisiko: Zwei Prozesse übernehmen gleichzeitig dieselbe tote Sperre
 * (setzt einen abgestürzten Halter voraus); das Ledger bleibt dabei fail-closed gegen Doppelvergabe nur im Normalbetrieb.
 */
function fileLock(lockPath: string, opts: LockOptions) {
  const timeoutMs = opts.timeoutMs ?? 10_000, staleMs = opts.staleMs ?? 10_000;
  let held = false;
  return <T>(fn: () => T): T => {
    if (held) return fn(); // wiederholter Aufruf innerhalb derselben Sperre
    mkdirSync(dirname(lockPath), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try { writeSync(fd, String(process.pid)); fsyncSync(fd); } finally { closeSync(fd); }
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        try {
          const age = Date.now() - statSync(lockPath).mtimeMs;
          const owner = Number(readFileSync(lockPath, "utf8").trim());
          if (age > staleMs && (!Number.isInteger(owner) || owner <= 0 || !pidAlive(owner))) { unlinkSync(lockPath); continue; }
        } catch { /* Sperre verschwand zwischenzeitlich: erneut versuchen */ }
        if (Date.now() >= deadline) throw new Error("Ledger-Sperre nicht erhältlich (Zeitüberschreitung)");
        sleepSync(5);
      }
    }
    held = true;
    try { return fn(); } finally { held = false; try { unlinkSync(lockPath); } catch { /* bereits entfernt */ } }
  };
}

/** Datei-Implementierung: Anhängen mit `fsync` je Zeile (L-09). Nicht lesbar ⇒ wirft, der Aufrufer behandelt das fail-closed. */
export function fileLedgerIO(path: string, lockOptions: LockOptions = {}): LedgerIO {
  return {
    lock: fileLock(`${path}.lock`, lockOptions),
    read() {
      try { return readFileSync(path, "utf8"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
    },
    append(line) {
      mkdirSync(dirname(path), { recursive: true });
      const fd = openSync(path, "a", 0o600);
      try { writeSync(fd, line.endsWith("\n") ? line : `${line}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    },
  };
}

// ---------- Einlesen ----------

const ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const money = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

export type ParsedLedger = { ok: true; entries: LedgerEntry[] } | { ok: false; error: string };

/**
 * Liest das Ledger streng. Eine ungültige Zeile, ein doppelt vergebener Reservierungs-Id, ein `settle` ohne Reservierung
 * oder ein `settle` vor seiner Reservierung machen das ganze Ledger ungültig (fail-closed). Ein zweites `settle` für denselben
 * Id wird ignoriert, das erste gilt.
 */
export function parseLedger(text: string | null): ParsedLedger {
  if (text === null || text === "") return { ok: true, entries: [] };
  const entries: LedgerEntry[] = [];
  const reserved = new Set<string>();
  const settled = new Set<string>();
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (let i = 0; i < lines.length; i++) {
    const where = `Zeile ${i + 1}`;
    let v: unknown;
    try { v = JSON.parse(lines[i]); } catch { return { ok: false, error: `${where}: kein JSON` }; }
    if (!isObj(v) || typeof v.t !== "string" || typeof v.id !== "string" || !ID_RE.test(v.id)) return { ok: false, error: `${where}: ungültiger Eintrag` };
    if (v.type === "reserve") {
      if (typeof v.repo !== "string" || v.repo === "" || !Number.isInteger(v.issue) || (v.issue as number) <= 0 || !money(v.amountUsd)
        || (v.kind !== "attempt" && v.kind !== "followup")) return { ok: false, error: `${where}: ungültige Reservierung` };
      if (reserved.has(v.id)) return { ok: false, error: `${where}: Id ${v.id} doppelt reserviert` };
      reserved.add(v.id);
      entries.push({ type: "reserve", t: v.t, id: v.id, repo: v.repo, issue: v.issue as number, amountUsd: v.amountUsd, kind: v.kind });
    } else if (v.type === "settle") {
      if (!money(v.amountUsd) || !["full", "reported", "minimum", "lost"].includes(String(v.basis)) || !Array.isArray(v.reasons)
        || !v.reasons.every((r) => typeof r === "string")) return { ok: false, error: `${where}: ungültige Abrechnung` };
      if (!reserved.has(v.id)) return { ok: false, error: `${where}: Abrechnung ohne Reservierung (${v.id})` };
      if (settled.has(v.id)) continue; // erstes settle gilt
      settled.add(v.id);
      entries.push({ type: "settle", t: v.t, id: v.id, amountUsd: v.amountUsd, basis: v.basis as SettleBasis, reasons: v.reasons as string[] });
    } else return { ok: false, error: `${where}: unbekannter Typ` };
  }
  return { ok: true, entries };
}

export type TaskLedger = {
  /** Summe aller Abrechnungen des Tasks */
  settledUsd: number;
  /** Summe aller offenen Reservierungen des Tasks (zählt voll) */
  openUsd: number;
  openIds: string[];
  runs: number;
};

export function taskLedger(entries: readonly LedgerEntry[], repo: string, issue: number): TaskLedger {
  const mine = new Map<string, number>(); // Id → reservierter Betrag
  for (const e of entries) if (e.type === "reserve" && e.repo === repo && e.issue === issue) mine.set(e.id, e.amountUsd);
  const settled = new Map<string, number>();
  for (const e of entries) if (e.type === "settle" && mine.has(e.id) && !settled.has(e.id)) settled.set(e.id, e.amountUsd);
  let settledUsd = 0, openUsd = 0;
  const openIds: string[] = [];
  for (const [id, amount] of mine) {
    if (settled.has(id)) settledUsd += settled.get(id)!;
    else { openUsd += amount; openIds.push(id); }
  }
  return { settledUsd, openUsd, openIds, runs: mine.size };
}

/** Rest laut Ledger: Task-Budget minus Abrechnungen minus offene Reservierungen (L-10). Kann negativ sein. */
export const restBudgetUsd = (taskBudgetUsd: number, t: TaskLedger) => taskBudgetUsd - t.settledUsd - t.openUsd;

// ---------- Reservieren (L-10) ----------

export type ReserveRequest = {
  /** eindeutige Id dieses Laufs; wird auch als Container-Label `sf.run` geführt */
  id: string;
  repo: string;
  issue: number;
  /** `attempt` (Build der Kette) braucht Rest ≥ 2 × Minimum, `followup` (Abnahme, Rework) Rest ≥ Minimum */
  kind: RunKind;
  runBudgetUsd: number;
  taskBudgetUsd: number;
  minRunBudgetUsd: number;
  now?: () => Date;
};

export type ReserveResult =
  | { ok: true; flagUsd: number; restBeforeUsd: number }
  | { ok: false; reason: "invalid" | "ledger-unreadable" | "duplicate-id" | "budget"; restUsd?: number; detail?: string };

const pos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const cents = (v: number) => Math.floor(v * 100 + 1e-9) / 100;

/**
 * Reserviert Budget für einen Lauf. Lesen, Prüfen und Schreiben passieren ohne `await` und damit unteilbar innerhalb des
 * Prozesses. Das zurückgegebene `flagUsd` ist der Wert für `--max-budget-usd`. Ohne `ok: true` darf kein Lauf starten.
 */
export function reserveRun(io: LedgerIO, req: ReserveRequest): ReserveResult {
  try { return withLock(io, () => reserveLocked(io, req)); }
  catch (e) { return { ok: false, reason: "ledger-unreadable", detail: String(e) }; }
}

function reserveLocked(io: LedgerIO, req: ReserveRequest): ReserveResult {
  if (!ID_RE.test(String(req.id)) || typeof req.repo !== "string" || req.repo === "" || !Number.isInteger(req.issue) || req.issue <= 0
    || (req.kind !== "attempt" && req.kind !== "followup") || !pos(req.runBudgetUsd) || !pos(req.taskBudgetUsd) || !pos(req.minRunBudgetUsd)) {
    return { ok: false, reason: "invalid" };
  }
  let parsed: ParsedLedger;
  try { parsed = parseLedger(io.read()); } catch (e) { return { ok: false, reason: "ledger-unreadable", detail: String(e) }; }
  if (!parsed.ok) return { ok: false, reason: "ledger-unreadable", detail: parsed.error };
  if (parsed.entries.some((e) => e.type === "reserve" && e.id === req.id)) return { ok: false, reason: "duplicate-id" };

  const rest = restBudgetUsd(req.taskBudgetUsd, taskLedger(parsed.entries, req.repo, req.issue));
  const needed = req.kind === "attempt" ? 2 * req.minRunBudgetUsd : req.minRunBudgetUsd;
  if (rest < needed) return { ok: false, reason: "budget", restUsd: rest };
  const flag = cents(Math.min(req.runBudgetUsd, rest));
  if (flag < req.minRunBudgetUsd) return { ok: false, reason: "budget", restUsd: rest };

  const entry: LedgerEntry = { type: "reserve", t: (req.now?.() ?? new Date()).toISOString(), id: req.id, repo: req.repo, issue: req.issue, amountUsd: flag, kind: req.kind };
  try { io.append(JSON.stringify(entry)); } catch (e) { return { ok: false, reason: "ledger-unreadable", detail: `Schreiben fehlgeschlagen: ${String(e)}` }; }
  return { ok: true, flagUsd: flag, restBeforeUsd: rest };
}

// ---------- Abrechnen (L-11) ----------

/** Auswertung eines Kostenquelle (`claude.jsonl` oder `docker logs`), reine Textauswertung */
export type CostSource = { results: number; costUsd: number | null; subtype: string | null; isError: boolean | null };

export const KNOWN_SUBTYPES: readonly string[] = ["success", "error_max_turns", "error_during_execution", "error_max_budget_usd"];

/** Zählt die `result`-Ereignisse im Text einer Quelle. `null` = Quelle fehlt oder war nicht lesbar. */
export function parseResultEvents(text: string | null | undefined): CostSource | null {
  if (typeof text !== "string") return null;
  let results = 0;
  let cost: number | null = null;
  let costBroken = false;
  let subtype: string | null = null;
  let isError: boolean | null = null;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let v: unknown;
    try { v = JSON.parse(t); } catch { continue; }
    if (!isObj(v) || v.type !== "result") continue;
    results++;
    const c = v.total_cost_usd;
    if (typeof c === "number" && Number.isFinite(c) && c >= 0) cost = cost === null ? c : Math.max(cost, c);
    else costBroken = true;
    subtype = typeof v.subtype === "string" ? v.subtype : null;
    isError = typeof v.is_error === "boolean" ? v.is_error : null;
  }
  return { results, costUsd: costBroken ? null : cost, subtype, isError };
}

export type RunFacts = {
  timedOut?: boolean;
  killed?: boolean;
  crashed?: boolean;
  lost?: boolean;
  schemaViolation?: boolean;
  /** Abnahme: Nachweis S-16 nötig */
  attestationRequired?: boolean;
  attestationOk?: boolean;
};

export type CostAssessment = { amountUsd: number; basis: Exclude<SettleBasis, "lost">; reasons: string[] };

/**
 * Berechnet die Abrechnung eines Laufs (L-11, S-13). Bei jeder Auffälligkeit das volle Flag. Sonst
 * `max(höchster gemeldeter Betrag, minRunBudgetUsd)`; übersteigt der gemeldete Betrag das Flag, gilt er.
 */
export function assessCost(p: { flagUsd: number; minRunBudgetUsd: number; jsonl: CostSource | null; logs: CostSource | null; facts?: RunFacts }): CostAssessment {
  const reasons: string[] = [];
  const f = p.facts ?? {};
  if (f.timedOut) reasons.push("Zeitlimit");
  if (f.killed) reasons.push("Kill");
  if (f.crashed) reasons.push("Absturz");
  if (f.lost) reasons.push("verlorener Container");
  if (f.schemaViolation) reasons.push("Schemaverstoß");
  if (f.attestationRequired && !f.attestationOk) reasons.push("Abnahme-Nachweis fehlt oder widerspricht");

  const sources: [string, CostSource | null][] = [["claude.jsonl", p.jsonl], ["docker logs", p.logs]];
  for (const [name, s] of sources) {
    if (s === null) { reasons.push(`Quelle ${name} fehlt`); continue; }
    if (s.results === 0) reasons.push(`${name}: kein lesbares result-Ereignis`);
    else if (s.results > 1) reasons.push(`${name}: mehr als ein result-Ereignis`);
    if (s.results >= 1 && s.costUsd === null) reasons.push(`${name}: Kostenwert fehlt oder ist ungültig`);
    if (s.results >= 1 && (s.subtype === null || !KNOWN_SUBTYPES.includes(s.subtype))) reasons.push(`${name}: unbekannter Subtyp`);
    if (s.subtype === "success" && s.isError === true) reasons.push(`${name}: widersprüchlicher Subtyp`);
    if (s.subtype !== null && s.subtype.startsWith("error") && s.isError === false) reasons.push(`${name}: widersprüchlicher Subtyp`);
  }
  if (p.jsonl && p.logs && p.jsonl.costUsd !== null && p.logs.costUsd !== null && Math.abs(p.jsonl.costUsd - p.logs.costUsd) > 0.005) reasons.push("Quellen weichen voneinander ab");
  if (p.jsonl && p.logs && p.jsonl.subtype !== p.logs.subtype) reasons.push("Quellen weichen im Subtyp ab");

  if (reasons.length > 0) return { amountUsd: p.flagUsd, basis: "full", reasons };
  const reported = Math.max(p.jsonl!.costUsd!, p.logs!.costUsd!);
  if (reported > p.flagUsd) return { amountUsd: reported, basis: "reported", reasons: ["gemeldeter Betrag übersteigt das Flag"] };
  if (reported <= p.minRunBudgetUsd) return { amountUsd: p.minRunBudgetUsd, basis: "minimum", reasons: ["Untergrenze minRunBudgetUsd"] };
  return { amountUsd: reported, basis: "reported", reasons: [] };
}

export type SettleResult = { ok: true; amountUsd: number; basis: SettleBasis } | { ok: false; reason: "unknown-id" | "already-settled" | "ledger-unreadable"; detail?: string };

function appendSettle(io: LedgerIO, id: string, amountUsd: number, basis: SettleBasis, reasons: string[], now?: () => Date): SettleResult {
  let parsed: ParsedLedger;
  try { parsed = parseLedger(io.read()); } catch (e) { return { ok: false, reason: "ledger-unreadable", detail: String(e) }; }
  if (!parsed.ok) return { ok: false, reason: "ledger-unreadable", detail: parsed.error };
  if (!parsed.entries.some((e) => e.type === "reserve" && e.id === id)) return { ok: false, reason: "unknown-id" };
  if (parsed.entries.some((e) => e.type === "settle" && e.id === id)) return { ok: false, reason: "already-settled" };
  const entry: LedgerEntry = { type: "settle", t: (now?.() ?? new Date()).toISOString(), id, amountUsd, basis, reasons };
  try { io.append(JSON.stringify(entry)); } catch (e) { return { ok: false, reason: "ledger-unreadable", detail: `Schreiben fehlgeschlagen: ${String(e)}` }; }
  return { ok: true, amountUsd, basis };
}

/** Der reservierte Betrag (das Flag) eines Laufs laut Ledger, `null` wenn es ihn nicht gibt */
export function reservedAmount(io: LedgerIO, id: string): number | null {
  let parsed: ParsedLedger;
  try { parsed = parseLedger(io.read()); } catch { return null; }
  if (!parsed.ok) return null;
  const r = parsed.entries.find((e) => e.type === "reserve" && e.id === id);
  return r && r.type === "reserve" ? r.amountUsd : null;
}

/**
 * Rechnet einen beendeten Lauf ab. Das Flag stammt aus dem Ledger, nicht vom Aufrufer. Ein zweiter Aufruf für denselben Lauf
 * (zum Beispiel nach einem Neustart) ändert nichts.
 */
export function settleRun(io: LedgerIO, id: string, evidence: { minRunBudgetUsd: number; jsonl: CostSource | null; logs: CostSource | null; facts?: RunFacts }, now?: () => Date): SettleResult {
  try { return withLock(io, () => settleLocked(io, id, evidence, now)); }
  catch (e) { return { ok: false, reason: "ledger-unreadable", detail: String(e) }; }
}

function settleLocked(io: LedgerIO, id: string, evidence: { minRunBudgetUsd: number; jsonl: CostSource | null; logs: CostSource | null; facts?: RunFacts }, now?: () => Date): SettleResult {
  const flag = reservedAmount(io, id);
  if (flag === null) {
    // Entweder unbekannt oder das Ledger ist unlesbar: appendSettle unterscheidet beides.
    return appendSettle(io, id, 0, "full", ["nicht abrechenbar"], now);
  }
  const a = assessCost({ flagUsd: flag, minRunBudgetUsd: evidence.minRunBudgetUsd, jsonl: evidence.jsonl, logs: evidence.logs, facts: evidence.facts });
  return appendSettle(io, id, a.amountUsd, a.basis, a.reasons, now);
}

// ---------- Neustart und verlorene Läufe (F-18) ----------

/** Alle offenen Reservierungen (ohne `settle`) */
export function openReservations(io: LedgerIO): { ok: true; open: { id: string; repo: string; issue: number; amountUsd: number }[] } | { ok: false; error: string } {
  let parsed: ParsedLedger;
  try { parsed = parseLedger(io.read()); } catch (e) { return { ok: false, error: String(e) }; }
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const done = new Set(parsed.entries.filter((e) => e.type === "settle").map((e) => e.id));
  const open = parsed.entries.flatMap((e) => (e.type === "reserve" && !done.has(e.id) ? [{ id: e.id, repo: e.repo, issue: e.issue, amountUsd: e.amountUsd }] : []));
  return { ok: true, open };
}

/**
 * Nach einem Runner-Neustart: Jede offene Reservierung, zu der es keinen laufenden Container gibt (Label `sf.run`), ist ein
 * verlorener Lauf und wird mit dem vollen Flag abgerechnet. Läuft der Container noch, bleibt die Reservierung offen.
 * Zählt vorher wie nachher voll (L-11); die Abrechnung hält nur fest, dass der Lauf beendet ist.
 */
export function settleLostRuns(io: LedgerIO, liveRunIds: ReadonlySet<string>, now?: () => Date): { settled: string[]; error?: string } {
  try { return withLock(io, () => settleLostLocked(io, liveRunIds, now)); }
  catch (e) { return { settled: [], error: String(e) }; }
}

function settleLostLocked(io: LedgerIO, liveRunIds: ReadonlySet<string>, now?: () => Date): { settled: string[]; error?: string } {
  const open = openReservations(io);
  if (!open.ok) return { settled: [], error: open.error };
  const settled: string[] = [];
  for (const r of open.open) {
    if (liveRunIds.has(r.id)) continue;
    const res = appendSettle(io, r.id, r.amountUsd, "lost", ["verlorener Container"], now);
    if (res.ok) settled.push(r.id);
  }
  return { settled };
}
