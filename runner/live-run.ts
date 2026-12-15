// Live-Monitoring: Lauf-Steuerung (Tail-Schleife, Drain, Lebenszyklus).
// Getrennt vom `tick` des Runners: die Beobachtung blockiert keine GitHub-Aufrufe und beendet den Runner nie.

import {
  closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, readSync,
} from "node:fs";
import { join } from "node:path";
import {
  ContentStore, DEFAULT_DRAIN_MS, DEFAULT_TICK_MS, SOURCE_ALIVE_MS,
  type BlockClass, type Clock, type ContentBudget, type ContentKind, type ContentObject, type EventDraft, type IdGen, type MapContext,
  type MapperState, type ReadResult, type RunHeader, type RunState,
  defaultBudget, decideContent, freshMapper, freshState, loadState, mapBatch, parseSourceLine,
  readSource, rejectedDraft, saveState, sharedEventWriter, sourceTime, ulid,
} from "./live-events.ts";

export type LiveRunOptions = {
  /** Job-Verzeichnis (enthält claude.jsonl, status.json, factory-events.jsonl). */
  jobDir: string;
  /** `<dataDir>/live`. */
  liveDir: string;
  /** `<dataDir>/live-state`. */
  stateDir: string;
  header: RunHeader;
  clock?: Clock;
  eventId?: IdGen;
  /** Erzeuger für `run_id`/`stream_id`, falls nicht im Header gesetzt. */
  ulid?: IdGen;
  knownSecrets?: string[];
  stage1Enabled?: boolean;
  maxContentBytes?: number;
  previewBytes?: number;
  runContentLimit?: number;
  initialStoredBytes?: number;
  tickMs?: number;
  drainMs?: number;
  log?: (event: string, data?: Record<string, unknown>) => void;
};

type Timer = ReturnType<typeof setInterval>;

/**
 * Ein laufender Run aus Sicht der Engine: Ereignisschreiber, Zustand, Tail-Schleife, Drain.
 * Alle Fehler der Beobachtung werden abgefangen; der Run selbst läuft unverändert weiter.
 */
export class LiveRun {
  readonly header: RunHeader;
  readonly writer: EventWriter;
  private readonly opts: LiveRunOptions;
  private readonly clock: Clock;
  private readonly contentStore: ContentStore;
  private readonly stateDir: string;
  private readonly jobDir: string;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly contentStoreBudget: ContentBudget;
  private state: RunState;
  private mapper: MapperState;
  private ctx: MapContext;
  private tailTimer: Timer | null = null;
  private started = false;
  private finished = false;
  private aliveCounter = 0;
  private lastGap: string | null = null;

  constructor(opts: LiveRunOptions) {
    this.opts = opts;
    this.jobDir = opts.jobDir;
    this.stateDir = opts.stateDir;
    this.log = opts.log ?? (() => {});
    this.clock = opts.clock ?? (() => new Date());
    this.header = opts.header;
    this.contentStoreBudget = defaultBudget({
      maxBytes: opts.maxContentBytes, previewBytes: opts.previewBytes, runLimit: opts.runContentLimit,
      storedBytes: opts.initialStoredBytes ?? 0,
    });
    this.contentStore = new ContentStore(opts.liveDir);
    this.writer = sharedEventWriter({
      liveDir: opts.liveDir, header: this.header, clock: this.clock,
      eventId: opts.eventId ?? (() => ulid()),
    });
    this.state = loadState(this.stateDir, opts.header.run_id) ?? freshState(opts.header.run_id);
    this.state.mode = this.header.mode;
    this.state.bytes_stored = opts.initialStoredBytes ?? this.state.bytes_stored ?? 0;
    this.mapper = freshMapper();
    this.mapper.invocation_no = this.state.invocation_no ?? 0;
    this.mapper.message_usage = this.state.message_usage ?? {};
    this.mapper.open_tools = this.state.open_tools ?? {};
    this.ctx = {
      run_id: this.header.run_id, phase: this.header.phase, mode: this.header.mode,
      model_configured: this.header.model_configured, workflow: this.header.workflow,
      budget: this.contentStoreBudget, knownSecrets: opts.knownSecrets ?? [],
      putContent: (sourceKey, index, kind, text, blockHint) => this.putContent(sourceKey, index, kind, text, blockHint),
    };
  }

  get runId() { return this.header.run_id; }
  get streamId() { return this.header.stream_id; }
  get runState(): RunState { return this.state; }

  private putContent(sourceKey: string, index: number, kind: ContentKind, text: string, blockHint?: BlockClass): ContentObject {
    const decision = decideContent({
      sourceKey, index, kind, text, blockHint,
      budget: { ...this.contentStoreBudget, storedBytes: this.state.bytes_stored },
      knownSecrets: this.opts.knownSecrets ?? [],
      stage1Enabled: this.opts.stage1Enabled,
    });
    if (decision.store !== null) {
      this.contentStore.write(decision.content.content_id, decision.store);
      this.state.bytes_stored += decision.content.bytes_stored;
    }
    return decision.content;
  }

  private emit(drafts: EventDraft[], observedAt: Date) {
    for (const draft of drafts) {
      // Run-Kontext je Ereignis, damit mehrere Läufe denselben Stream teilen können.
      this.writer.write({
        repo: this.header.repo, issue: this.header.issue, phase: this.header.phase,
        mode: this.header.mode, run_id: this.header.run_id, ...draft,
      }, observedAt);
      this.state.seq = this.writer.seqNo;
    }
  }

  /** Schreibt `run.started` genau einmal und startet die Tail-Schleife. */
  start(now: Date = this.clock()) {
    if (this.started) return;
    this.started = true;
    this.emit([{
      type: "run.started", provenance: "runner", source_key: `${this.header.run_id}:r:run.started`,
      payload: { workflow: this.header.workflow, model_configured: this.header.model_configured },
    }], now);
    this.save();
  }

  startTail() {
    if (this.tailTimer) return;
    this.tailTimer = setInterval(() => {
      try { this.pump(); } catch (e) { this.log("live:pump-error", { error: String(e) }); }
    }, this.opts.tickMs ?? DEFAULT_TICK_MS);
    // Der Timer darf den Prozess nicht am Leben halten (wichtig für `--once` und Tests).
    (this.tailTimer as unknown as { unref?: () => void }).unref?.();
  }

  stopTail() {
    if (this.tailTimer) { clearInterval(this.tailTimer); this.tailTimer = null; }
  }

  private save() { try { saveState(this.stateDir, this.state); } catch (e) { this.log("live:state-error", { error: String(e) }); } }

  /**
   * Ein Takt: liest neue Zeilen der drei Quellen, ordnet sie zu und schreibt die Ereignisse.
   * Liefert die Anzahl verarbeiteter Quellzeilen. Wirft nie.
   */
  pump(now: Date = this.clock(), late = this.header.late ?? false): number {
    let processed = 0;
    try { processed += this.pumpClaude(now, late); } catch (e) { this.log("live:claude-error", { error: String(e) }); }
    try { this.pumpStatus(now); } catch (e) { this.log("live:status-error", { error: String(e) }); }
    try { processed += this.pumpFactoryEvents(now, late); } catch (e) { this.log("live:factory-error", { error: String(e) }); }
    try { this.maybeAlive(now); } catch (e) { this.log("live:alive-error", { error: String(e) }); }
    this.save();
    return processed;
  }

  private sourcePath(name: string) { return join(this.jobDir, name); }

  private gap(reason: string, now: Date, linesSkipped?: number) {
    if (this.lastGap === reason) return;
    this.lastGap = reason;
    this.emit([{
      type: "source.gap", provenance: "runner", source_key: `${this.header.run_id}:r:source.gap:${reason}`,
      payload: { reason, ...(linesSkipped !== undefined ? { lines_skipped: linesSkipped } : {}) },
    }], now);
  }

  private pumpClaude(now: Date, late: boolean): number {
    const res = readSource(this.sourcePath("claude.jsonl"), this.state);
    // Auch nach einer Kürzung/Rotation weiterlesen; der Gap ist ein Hinweis, kein Halt.
    if (res.gap) this.gap(res.gap, now); else this.lastGap = null;
    return this.consumeClaude(res, now, late);
  }

  private consumeClaude(res: ReadResult, now: Date, late: boolean): number {
    const lines: { line: number; obj: unknown }[] = [];
    let processed = 0;
    const flush = () => {
      if (lines.length === 0) return;
      const drafts = mapBatch(this.mapper, lines, { run_id: this.header.run_id, epoch: this.state.epoch, ctx: this.ctx, late });
      // Die letzte Quellzeile eines Takts bestimmt `observed_at`; alle Zeilen eines Takts teilen sie.
      this.emit(drafts, now);
      lines.length = 0;
    };
    for (const rec of res.records) {
      const parsed = parseSourceLine(rec.raw);
      if ("reason" in parsed) {
        flush();
        this.emit([rejectedDraft(`${this.header.run_id}:s:${this.state.epoch}:${rec.line}`, parsed.reason, late)], now);
      } else {
        lines.push({ line: rec.line, obj: parsed.obj });
      }
      processed += 1;
    }
    for (const rej of res.rejections) {
      flush();
      this.emit([{
        type: "event.rejected", provenance: "runner",
        source_key: `${this.header.run_id}:s:${this.state.epoch}:${rej.line}`,
        payload: { reason_code: "line_too_large", line_from: rej.line, line_to: rej.line, bytes: rej.bytes }, late,
      }], now);
    }
    flush();
    this.state.invocation_no = this.mapper.invocation_no;
    this.state.message_usage = this.mapper.message_usage;
    // Offene Werkzeugaufrufe gehören zum Zustand: ein Ergebnis nach einem Neustart wird weiter gesperrt.
    this.state.open_tools = this.mapper.open_tools;
    return processed;
  }

  private pumpStatus(now: Date) {
    const raw = readSmallFile(this.sourcePath("status.json"), 64 * 1024);
    if (raw === null) return;
    let status: unknown;
    try { status = JSON.parse(raw); } catch { return; }
    if (!status || typeof status !== "object") return;
    const step = (status as { step?: unknown }).step;
    if (typeof step !== "string" || step.length === 0) return;
    if (this.state.last_step === step) return;
    const previous = this.state.last_step;
    this.state.step_counter += 1;
    this.state.last_step = step;
    this.emit([{
      type: "step.changed", provenance: "agent_stream",
      source_key: `${this.header.run_id}:t:${this.state.step_counter}`,
      invocation_no: this.mapper.invocation_no || 1,
      agent_instance_id: "unattributed",
      payload: { step, previous_step: previous },
    }], now);
  }

  private pumpFactoryEvents(now: Date, late: boolean): number {
    const res = readSource(this.sourcePath("factory-events.jsonl"), this.state, {
      offsetField: "factory_offset", lineField: "factory_line", epochField: "factory_epoch",
      inodeField: "factory_inode", maxLineBytes: 4096,
    });
    // Fehlt die Datei, entsteht nichts („nicht gemeldet“); kein Gap dafür.
    if (res.gap) return 0;
    let processed = 0;
    for (const rec of res.records) {
      const key = `${this.header.run_id}:f:${this.state.factory_epoch}:${rec.line}`;
      const parsed = parseSourceLine(rec.raw);
      if ("reason" in parsed) {
        this.emit([rejectedDraft(key, parsed.reason, late)], now);
        processed += 1;
        continue;
      }
      const mapped = mapFactoryEvent(parsed.obj as Record<string, unknown>, key, this.mapper.invocation_no || 1);
      if ("reject" in mapped) {
        // Falsches Schema wird gezählt, ohne Originalinhalt; die Engine setzt nur ihre drei Codes.
        this.emit([rejectedDraft(key, mapped.reject, late)], now);
      } else if (mapped.draft) {
        this.emit([{ ...mapped.draft, ...(late ? { late } : {}) }], now);
      }
      processed += 1;
    }
    for (const rej of res.rejections) {
      this.emit([{
        type: "event.rejected", provenance: "runner",
        source_key: `${this.header.run_id}:f:${this.state.factory_epoch}:${rej.line}`,
        payload: { reason_code: "line_too_large", line_from: rej.line, line_to: rej.line, bytes: rej.bytes }, late,
      }], now);
    }
    return processed;
  }

  private maybeAlive(now: Date) {
    if (this.aliveCounter === 0) {
      this.aliveCounter = now.getTime();
      return;
    }
    if (now.getTime() - this.aliveCounter < SOURCE_ALIVE_MS) return;
    this.aliveCounter = now.getTime();
    this.emit([{
      type: "source.alive", provenance: "runner", streamWide: true,
      source_key: `${this.header.stream_id}:${this.writer.seqNo + 1}`, payload: {},
    }], now);
  }

  /**
   * Drain: liest ab dem gespeicherten Offset bis zum Dateiende. Bei Zeitüberschreitung
   * entsteht `source.gap(drain_timeout)`; der Aufruf blockiert nie über das Limit hinaus.
   */
  drain(timeoutMs: number = this.opts.drainMs ?? DEFAULT_DRAIN_MS, now: Date = this.clock(), late = false): void {
    const deadline = now.getTime() + Math.max(0, timeoutMs);
    const cursorPos = (key: string) => this.state.read_cursor?.[key]?.pos ?? 0;
    for (let i = 0; i < 10_000; i++) {
      if (this.clock().getTime() > deadline) {
        this.gap("drain_timeout", now);
        return;
      }
      const before = this.state.offset;
      const beforeFactory = this.state.factory_offset;
      const beforeClaude = cursorPos("offset");
      const beforeFactoryCursor = cursorPos("factory_offset");
      // `late` gilt nur für Nachholen nach einem Runner-Ausfall, nicht für den normalen Abschluss.
      this.pump(now, late);
      // Fortschritt heißt: eine Zeile ist fertig (Offset) oder eine angefangene Zeile wurde
      // weiter gelesen (Cursor). Ein langer Datensatz wird so über mehrere Takte nachgeholt.
      const exhausted = this.state.offset === before && this.state.factory_offset === beforeFactory
        && cursorPos("offset") === beforeClaude && cursorPos("factory_offset") === beforeFactoryCursor;
      if (exhausted) return;
    }
    this.gap("drain_timeout", now);
  }

  /** Ende eines Laufs: drainen, `run.finished` schreiben, Tail-Schleife beenden. */
  finish(opts: { exitCode: number | null; status?: string | null; ended: boolean; now?: Date }): void {
    if (this.finished) return;
    this.finished = true;
    const now = opts.now ?? this.clock();
    try { this.drain(undefined, now); } catch (e) { this.log("live:drain-error", { error: String(e) }); }
    this.stopTail();
    const result = typeof opts.status === "string" ? opts.status : null;
    const lifecycle = opts.ended ? "finished" : "failed";
    const draft: EventDraft = {
      type: "run.finished", provenance: "runner", source_key: `${this.header.run_id}:r:run.finished`,
      is_error: !opts.ended,
      ...(!opts.ended ? { error_class: classifyError(opts.exitCode) } : {}),
      payload: {
        lifecycle, exit_code: opts.exitCode,
        result, result_provenance: result !== null ? "agent_status_file" : "runner",
      },
    };
    this.emit([draft], now);
    this.save();
  }

  /** Abbruchpfad (Zeitlimit, vom Runner gestoppt, Shutdown, Limit). */
  abort(reason: "timeout" | "stopped_by_runner" | "shutdown" | "limit", now: Date = this.clock()): void {
    if (this.finished) return;
    this.finished = true;
    try { this.drain(undefined, now); } catch { /* nie den Runner kippen */ }
    this.stopTail();
    this.emit([{
      type: "run.aborted", provenance: "runner", source_key: `${this.header.run_id}:r:run.aborted`,
      payload: { reason },
    }], now);
    this.save();
  }

  /** Verlorener Lauf (Container fehlt, Zustand inkonsistent). */
  lost(reason: "container_missing" | "state_inconsistent", now: Date = this.clock()): void {
    if (this.finished) return;
    this.finished = true;
    this.stopTail();
    this.emit([{
      type: "run.lost", provenance: "runner", source_key: `${this.header.run_id}:r:run.lost`,
      payload: { reason },
    }], now);
    this.save();
  }

  /** Alle bisher geschriebenen Ereignisse (nur für Tests): liest die aktuellen Segmente. */
  readEvents(): Record<string, unknown>[] {
    const dir = join(this.opts.liveDir, "events", this.header.stream_id);
    let files: string[] = [];
    try { files = readdirSync(dir).filter((f) => /^\d{8}\.jsonl$/.test(f)).sort(); } catch { return []; }
    const out: Record<string, unknown>[] = [];
    for (const f of files) {
      for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
        if (!line) continue;
        try { out.push(JSON.parse(line)); } catch { /* unvollständige letzte Zeile */ }
      }
    }
    return out;
  }
}

/** Fügt `runId` additiv zu einem Datensatz hinzu; bestehende Felder bleiben unverändert. */
export function attachRunId<T extends Record<string, unknown>>(record: T, runId: string | null | undefined): T {
  return runId ? { ...record, runId } : record;
}

function classifyError(exitCode: number | null): string {
  if (exitCode === null) return "unclassified";
  if (exitCode === 137 || exitCode === 124) return "resource_limit";
  if (exitCode === 0) return "unclassified";
  return "code";
}

function readSmallFile(path: string, maxBytes: number): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) { const n = readSync(fd, buf, off, len - off, off); if (n <= 0) break; off += n; }
    return buf.subarray(0, off).toString("utf8");
  } finally { closeSync(fd); }
}

function mapFactoryEvent(ev: Record<string, unknown>, key: string, invocationNo: number): { draft: EventDraft | null } | { reject: string } {
  const base = {
    provenance: "agent_stream" as const, invocation_no: invocationNo,
    agent_instance_id: "unattributed", occurred_at: sourceTime(ev.written_at),
  };
  if (ev.kind === "tickets_created") {
    if (!Array.isArray(ev.tickets)) return { reject: "invalid_json" };
    const tickets = ev.tickets
      .filter((t) => t && typeof t === "object")
      .slice(0, 100)
      .map((t) => ({ number: (t as { number?: unknown }).number, title: String((t as { title?: unknown }).title ?? "").slice(0, 120) }))
      .filter((t) => typeof t.number === "number" && t.number >= 1);
    return { draft: { ...base, type: "workflow.tickets_created", source_key: key, payload: { tickets } } as EventDraft };
  }
  if (ev.kind === "ticket_started" || ev.kind === "ticket_finished") {
    if (typeof ev.ticket_number !== "number") return { reject: "invalid_json" };
    return {
      draft: {
        ...base, type: ev.kind === "ticket_started" ? "ticket.started" : "ticket.finished",
        source_key: key, payload: { ticket_number: ev.ticket_number },
      } as EventDraft,
    };
  }
  // Unbekannte Art: als ungültige Zeile zählen, nicht stillschweigend verwerfen.
  return { reject: "invalid_json" };
}
