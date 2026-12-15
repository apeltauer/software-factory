// Live-Monitoring, Engine-Seite (Spezifikation L9, Abschnitt 6 und 12; Ereignisvertrag v1.0).
//
// Dieses Modul schreibt den versionierten Ereignisstrom unter `<dataDir>/live/` und hält den
// Runner-Zustand (Offset, Epoche, Aufrufnummer) außerhalb von `live/` unter `<dataDir>/live-state/`.
// Es liest nur: `claude.jsonl`, `status.json` und `factory-events.jsonl` im Job-Verzeichnis.
//
// Der Vertrag liegt byte-gleich unter `docs/contracts/live-events/v1/` (aus dem
// Management-Repository übernommen). Er ist die Prüfgrundlage; hier steht nur die Engine.

import {
  closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, statSync, writeSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

// ---------- Konstanten des Vertrags ----------

export const CONTRACT_VERSION = "1.0";
export const MAX_EVENT_BYTES = 8192;
export const MAX_SOURCE_LINE_BYTES = 4 * 1024 * 1024;
export const SEGMENT_MAX_BYTES = 16 * 1024 * 1024;
export const SEGMENT_MAX_MS = 60 * 60 * 1000;
export const DEFAULT_CONTENT_MAX_BYTES = 1024 * 1024;
export const DEFAULT_PREVIEW_BYTES = 2048;
export const DEFAULT_RUN_CONTENT_LIMIT = 50 * 1024 * 1024;
export const DEFAULT_DRAIN_MS = 10_000;
export const DEFAULT_TICK_MS = 2_000;
export const SOURCE_ALIVE_MS = 60_000;

// ---------- Typen ----------

export type ContentKind =
  | "prompt" | "message_text" | "tool_input" | "tool_description" | "tool_output"
  | "error_text" | "ticket_title" | "task_description" | "task_summary";
export type BlockClass = "secret_pattern" | "path_rule" | "env_dump" | "uncertain";
export type ContentState = "stored" | "truncated" | "blocked" | "omitted";

export type ContentObject = {
  content_id: string;
  kind: ContentKind;
  bytes_original: number;
  bytes_stored: number;
  state: ContentState;
  block_class?: BlockClass;
  preview?: string;
};

export type EventDraft = {
  type: string;
  provenance: "runner" | "agent_stream" | "management";
  source_key: string;
  payload: Record<string, unknown>;
  content?: ContentObject;
  late?: boolean;
  synthetic?: boolean;
  is_error?: boolean;
  error_class?: string;
  error_type?: string;
  invocation_no?: number;
  session_id?: string;
  agent_instance_id?: string;
  occurred_at?: string;
  /** Stream-weites Ereignis ohne Run-Bezug (`source.alive`, `segment.closed`): keine Run-Felder. */
  streamWide?: boolean;
  /** Run-Kontext je Ereignis; nötig, wenn mehrere Läufe einen Stream teilen. */
  repo?: string;
  issue?: number;
  phase?: string;
  mode?: string;
  run_id?: string;
};

export type Event = EventDraft & {
  v: string;
  event_id: string;
  stream_id: string;
  seq: number;
  observed_at: string;
  late: boolean;
  synthetic: boolean;
  is_error: boolean;
  repo?: string;
  issue?: number;
  phase?: string;
  mode?: string;
  run_id?: string;
};

export type RunHeader = {
  run_id: string;
  stream_id: string;
  repo: string;
  issue: number;
  phase: string;
  mode: string;
  workflow: string;
  model_configured: string;
  late?: boolean;
};

export type IdGen = () => string;
export type Clock = () => Date;

// ---------- ULID (einspeisbar für Tests) ----------

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** ULID aus Zeit und 80 Zufallsbits. Für Tests wird stattdessen ein eingespeister Erzeuger verwendet. */
export function ulid(now: Date = new Date(), random: (n: number) => Buffer = randomBytes): string {
  let time = now.getTime();
  const timeChars = new Array<string>(10);
  for (let i = 9; i >= 0; i--) { timeChars[i] = CROCKFORD[time % 32]; time = Math.floor(time / 32); }
  // 80 Zufallsbits ergeben genau 16 Zeichen zu je 5 Bit (nicht 10: ein Byte liefert keine 5 Bit allein).
  const buf = random(10);
  let rand = "";
  let acc = 0;
  let bits = 0;
  for (const byte of buf) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; rand += CROCKFORD[(acc >> bits) & 31]; }
    acc &= (1 << bits) - 1;
  }
  return timeChars.join("") + rand;
}

/** Deterministischer ULID-artiger Wert für Tests: 26 Zeichen Crockford-Base32. */
export function fixedId(prefix: string, n: number): string {
  const body = `${prefix}${n.toString().padStart(4, "0")}`.toUpperCase().replace(/[^0-9A-HJKMNP-TV-Z]/g, "0");
  return (body + "0".repeat(26)).slice(0, 26);
}

// ---------- Zeit ----------

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** Wandelt einen Quellzeitstempel nur dann, wenn er eindeutig RFC 3339 ist. Sonst `undefined` (nie schätzen). */
export function sourceTime(value: unknown): string | undefined {
  if (typeof value !== "string" || !RFC3339.test(value)) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

export function iso(now: Date): string { return now.toISOString(); }

// ---------- Inhaltskanal ----------

/** Deterministische `content_id`: SHA-256 über den vollständigen `source_key`, „:“ und den Elementindex. */
export function contentId(sourceKey: string, index: number): string {
  return createHash("sha256").update(`${sourceKey}:${index}`).digest("hex").slice(0, 32);
}

const SECRET_PATTERNS: RegExp[] = [
  /sk-or-[A-Za-z0-9_-]{6,}/,                         // OpenRouter
  /sk-[A-Za-z0-9_-]{8,}/,                            // weitere sk-… (nicht sk-ant wird separat erfasst)
  /sk-ant-[A-Za-z0-9_-]{8,}/,                        // Anthropic
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/,                   // GitHub-Token
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,              // Bearer
  /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/, // JWT
  /\bhttps?:\/\/[^\s/@:]+:[^\s/@]+@/i,               // URL-Zugangsdaten
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,              // PEM
  /\bAKIA[0-9A-Z]{12,}\b/,                           // AWS
  /\b(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|API_KEY)\s*=\s*\S{4,}/i,
  /"(?:token|secret|password|api_key|apikey)"\s*:\s*"[^"]{4,}"/i,
];

const PATH_RULE = /(?:^|[\\/\s"'`])(?:[\w.-]*\.env[\w.-]*|[\w.-]*\.pem|id_[\w.-]*|credentials[\w.-]*|\.npmrc|\.netrc)(?:$|[\s"'`:,])/i;

/** Befehl, der die Umgebung ausliest (`env`, `printenv`), auch über einen Pfad wie `/usr/bin/env`. */
const ENV_DUMP_COMMAND = /(?:^|[\s;&|()"'`/])(?:printenv|env)(?=$|[\s;&|()"'`/])/i;

/** Sieht der Text wie ein Umgebungs-Dump aus? (mindestens zwei KEY=VALUE-Zeilen) */
function looksLikeEnvDump(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return false;
  const assignments = lines.filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=\S+$/.test(l.trim()));
  return assignments.length >= 2;
}

/** Enthält der Text Zeichen, die nicht sicher als reiner Text gelten? Dann sperren (Unsicherheit). */
function looksUncertain(text: string): boolean {
  // NUL/Steuerzeichen außer Tab, LF, CR oder lange Folgen von Symbolzeichen sind kein belastbarer Freitext.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) return true;
  return /[~^]{3,}/.test(text);
}

export type Stage1Result = { blocked: false } | { blocked: true; block_class: BlockClass };

/**
 * Stufe-1-Bereinigung: bei Treffer oder Unsicherheit wird der Inhalt vollständig gesperrt.
 * Die Muster sind linear (keine Rückverweise, kein Backtracking).
 */
export function stage1(text: string, knownSecrets: string[] = [], sourceKey?: string): Stage1Result {
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 8 && text.includes(secret)) return { blocked: true, block_class: "secret_pattern" };
  }
  if (SECRET_PATTERNS.some((re) => re.test(text))) return { blocked: true, block_class: "secret_pattern" };
  if (PATH_RULE.test(text) || (sourceKey && PATH_RULE.test(sourceKey))) return { blocked: true, block_class: "path_rule" };
  if (looksLikeEnvDump(text)) return { blocked: true, block_class: "env_dump" };
  if (looksUncertain(text)) return { blocked: true, block_class: "uncertain" };
  return { blocked: false };
}

/**
 * Blockklasse, die ein Werkzeugaufruf für sein Ergebnis erzwingt: Ein `Read` auf eine gesperrte Datei
 * oder ein Befehl mit solchem Pfad sperrt das Ergebnis auch dann, wenn dessen Text harmlos aussieht.
 * Bewertet wird nur die Eingabe des Aufrufs; gespeichert wird daraus nie Inhalt, nur die Klasse.
 */
function toolGuardClass(input: unknown): BlockClass | undefined {
  if (!isObj(input) || Object.keys(input).length === 0) return undefined;
  const command = typeof input.command === "string" ? input.command : "";
  if (command && ENV_DUMP_COMMAND.test(command)) return "env_dump";
  if (PATH_RULE.test(JSON.stringify(input))) return "path_rule";
  return undefined;
}

export type ContentBudget = { maxBytes: number; previewBytes: number; storedBytes: number; runLimit: number };

export function defaultBudget(over: Partial<ContentBudget> = {}): ContentBudget {
  return {
    maxBytes: over.maxBytes ?? DEFAULT_CONTENT_MAX_BYTES,
    previewBytes: over.previewBytes ?? DEFAULT_PREVIEW_BYTES,
    storedBytes: over.storedBytes ?? 0,
    runLimit: over.runLimit ?? DEFAULT_RUN_CONTENT_LIMIT,
  };
}

const byteLen = (s: string) => Buffer.byteLength(s, "utf8");

/** Schneidet einen UTF-8-Text so, dass höchstens `limit` Bytes entstehen (ohne Zeichen zu zerreißen). */
function headBytes(text: string, limit: number): string {
  if (byteLen(text) <= limit) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (byteLen(text.slice(0, mid)) <= limit) lo = mid; else hi = mid - 1;
  }
  return text.slice(0, lo);
}

function tailBytes(text: string, limit: number): string {
  if (byteLen(text) <= limit) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (byteLen(text.slice(text.length - mid)) <= limit) lo = mid; else hi = mid - 1;
  }
  return text.slice(text.length - lo);
}

/** Vorschau: Anfang, bei `tool_output` das Ende; höchstens `previewBytes`. */
export function previewOf(text: string, kind: ContentKind, limit: number): string {
  return kind === "tool_output" ? tailBytes(text, limit) : headBytes(text, limit);
}

export type ContentDecision = {
  content: ContentObject;
  /** Der zu schreibende Inhalt (null bei blocked/omitted). */
  store: string | null;
};

/**
 * Baut eine `content`-Entscheidung. Reihenfolge: Sperre (Stufe 1) → Run-Grenze → Kürzung → Speichern.
 * Der Aufrufer schreibt die Datei vor der Ereigniszeile (siehe `ContentStore.write`).
 */
export function decideContent(opts: {
  sourceKey: string;
  index: number;
  kind: ContentKind;
  text: string;
  budget: ContentBudget;
  knownSecrets?: string[];
  stage1Enabled?: boolean;
  /** Blockklasse, die der zugehörige Werkzeugaufruf erzwingt (Pfadsperre, Umgebungs-Dump). */
  blockHint?: BlockClass;
}): ContentDecision {
  const { sourceKey, index, kind, text, budget } = opts;
  const original = byteLen(text);
  const id = contentId(sourceKey, index);
  const base = { content_id: id, kind, bytes_original: original } as const;

  if (opts.stage1Enabled !== false) {
    const s = stage1(text, opts.knownSecrets ?? [], sourceKey);
    if (s.blocked) {
      return { content: { ...base, bytes_stored: 0, state: "blocked", block_class: s.block_class }, store: null };
    }
    if (opts.blockHint) {
      return { content: { ...base, bytes_stored: 0, state: "blocked", block_class: opts.blockHint }, store: null };
    }
  }
  if (budget.storedBytes + original > budget.runLimit) {
    return { content: { ...base, bytes_stored: 0, state: "omitted" }, store: null };
  }
  if (original > budget.maxBytes) {
    const head = headBytes(text, budget.previewBytes);
    const tail = tailBytes(text, budget.previewBytes);
    const stored = headBytes(head + tail, Math.min(budget.previewBytes * 2, budget.maxBytes));
    // Gekürzte Inhalte zeigen Anfang und Ende mit sichtbarem Kürzungsmarker.
    const half = Math.floor(budget.previewBytes / 2);
    const preview = `${headBytes(text, half)}\n\n...\n${tailBytes(text, half)}`;
    return {
      content: { ...base, bytes_stored: byteLen(stored), state: "truncated", preview: headBytes(preview, budget.previewBytes) },
      store: stored,
    };
  }
  return {
    content: { ...base, bytes_stored: original, state: "stored", preview: previewOf(text, kind, budget.previewBytes) },
    store: text,
  };
}

// ---------- Ereignisschreiber ----------

export type WriterOptions = {
  liveDir: string;
  header: RunHeader;
  clock?: Clock;
  eventId?: IdGen;
  now?: Date;
};

/** Schreibt Metadaten-Ereignisse als JSON-Zeilen in Segmente. `seq` ist je Stream lückenlos. */
export class EventWriter {
  readonly header: RunHeader;
  private readonly clock: Clock;
  private readonly nextId: IdGen;
  private seq = 0;
  private segment = 1;
  private segmentBytes = 0;
  private segmentStarted: number;
  private streamDir: string;

  constructor(opts: WriterOptions) {
    this.header = opts.header;
    this.clock = opts.clock ?? (() => new Date());
    this.nextId = opts.eventId ?? (() => ulid());
    this.segmentStarted = (opts.now ?? this.clock()).getTime();
    this.streamDir = join(opts.liveDir, "events", opts.header.stream_id);
    mkdirSync(this.streamDir, { recursive: true, mode: 0o750 });
    this.segmentBytes = this.size(1);
  }

  private segmentPath(segment: number) { return join(this.streamDir, `${String(segment).padStart(8, "0")}.jsonl`); }

  private size(segment: number): number {
    try { return statSync(this.segmentPath(segment)).size; } catch { return 0; }
  }

  /** Die nächste Ereigniszeile. `observedAt` gilt für alle Zeilen eines Takts. */
  write(draft: EventDraft, observedAt: Date): Event {
    // Zuerst abschließen: `segment.closed` gehört in das alte Segment und bekommt die kleinere `seq`.
    // So bleibt `seq` auch über Segmente hinweg in Lesereihenfolge lückenlos aufsteigend.
    this.maybeRotate(observedAt);
    const event: Event = {
      v: CONTRACT_VERSION,
      event_id: this.nextId(),
      stream_id: this.header.stream_id,
      seq: ++this.seq,
      observed_at: iso(observedAt),
      ...this.runFields(draft),
      payload: draft.payload,
    };
    // Run- und Stream-Felder in vertraglicher Reihenfolge; optionale Felder nur wenn gesetzt.
    const line = JSON.stringify(event) + "\n";
    if (Buffer.byteLength(line) > MAX_EVENT_BYTES) throw new Error("Ereigniszeile überschreitet 8 KB");
    const fd = openSync(this.segmentPath(this.segment), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o640);
    try { writeSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
    this.segmentBytes += Buffer.byteLength(line);
    return event;
  }

  private runFields(draft: EventDraft): Omit<Event, "v" | "event_id" | "stream_id" | "seq" | "observed_at" | "payload"> {
    const h = this.header;
    const e: Record<string, unknown> = {
      type: draft.type,
      provenance: draft.provenance,
      source_key: draft.source_key,
      late: draft.late ?? h.late ?? false,
      synthetic: draft.synthetic ?? false,
      is_error: draft.is_error ?? false,
    };
    if (draft.occurred_at) e.occurred_at = draft.occurred_at;
    if (draft.streamWide) return e as never;
    const repo = draft.repo ?? h.repo;
    const issue = draft.issue ?? h.issue;
    const phase = draft.phase ?? h.phase;
    const mode = draft.mode ?? h.mode;
    const runId = draft.run_id ?? h.run_id;
    if (repo) e.repo = repo;
    if (issue) e.issue = issue;
    if (phase) e.phase = phase;
    if (mode) e.mode = mode;
    if (runId) e.run_id = runId;
    if (draft.invocation_no !== undefined) e.invocation_no = draft.invocation_no;
    if (draft.session_id !== undefined) e.session_id = draft.session_id;
    if (draft.agent_instance_id !== undefined) e.agent_instance_id = draft.agent_instance_id;
    if (draft.error_class) e.error_class = draft.error_class;
    if (draft.error_type) e.error_type = draft.error_type;
    if (draft.content) e.content = draft.content;
    return e as never;
  }

  private maybeRotate(now: Date) {
    const expired = now.getTime() - this.segmentStarted >= SEGMENT_MAX_MS;
    const full = this.segmentBytes >= SEGMENT_MAX_BYTES;
    if (!expired && !full) return;
    this.closeSegment(now);
    this.segment += 1;
    this.segmentBytes = 0;
    this.segmentStarted = now.getTime();
  }

  private closeSegment(now: Date) {
    // `segment.closed` wird nicht gespeichert, sondern markiert nur den Abschluss des Segments.
    const draft: EventDraft = {
      type: "segment.closed", provenance: "runner", streamWide: true,
      source_key: `${this.header.stream_id}:${this.seq + 1}`,
      payload: { segment: String(this.segment).padStart(8, "0") },
    };
    const event: Event = {
      v: CONTRACT_VERSION, event_id: this.nextId(), stream_id: this.header.stream_id, seq: ++this.seq,
      observed_at: iso(now), ...this.runFields({ ...draft, invocation_no: undefined }), payload: draft.payload,
    };
    const line = JSON.stringify(event) + "\n";
    if (Buffer.byteLength(line) <= MAX_EVENT_BYTES) {
      const fd = openSync(this.segmentPath(this.segment), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o640);
      try { writeSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
    }
  }

  get seqNo() { return this.seq; }
}

const sharedWriters = new Map<string, EventWriter>();

/**
 * Ein Ereignisschreiber je `(liveDir, stream_id)`. Ein `stream_id` entsteht je Runner-Start;
 * mehrere gleichzeitig laufende Läufe teilen ihm und damit die lückenlose `seq`.
 */
export function sharedEventWriter(opts: WriterOptions): EventWriter {
  const key = `${opts.liveDir}\u0000${opts.header.stream_id}`;
  let writer = sharedWriters.get(key);
  if (!writer) { writer = new EventWriter(opts); sharedWriters.set(key, writer); }
  return writer;
}

/**
 * Herzschlag ohne Lauf: ein stream-weites `source.alive` in denselben Strom (gleiche `seq`) wie die Läufe.
 * Ohne ihn meldet das Management im Leerlauf "Engine-Daten veraltet", weil `source.alive` sonst nur
 * aus der Tail-Schleife eines laufenden Auftrags kommt (Spec 6.6: drei verpasste `source.alive`).
 * Stream-weite Ereignisse tragen keine Run-Felder; der Kopf ist deshalb nur der Platzhalter für den Stream.
 */
export function writeIdleAlive(opts: { liveDir: string; streamId: string; clock?: Clock; eventId?: IdGen }, now?: Date): Event {
  const clock = opts.clock ?? (() => new Date());
  const writer = sharedEventWriter({
    liveDir: opts.liveDir, clock, eventId: opts.eventId,
    header: { run_id: "", stream_id: opts.streamId, repo: "", issue: 0, phase: "", mode: "", workflow: "", model_configured: "" },
  });
  return writer.write({
    type: "source.alive", provenance: "runner", streamWide: true,
    source_key: `${opts.streamId}:${writer.seqNo + 1}`, payload: {},
  }, now ?? clock());
}

// ---------- Inhaltsdateien ----------

/** Schreibt Inhaltsdateien vollständig (temporär + Rename + fsync) vor der Ereigniszeile. */
export class ContentStore {
  readonly dir: string;
  constructor(liveDir: string) { this.dir = join(liveDir, "content"); mkdirSync(this.dir, { recursive: true, mode: 0o750 }); }

  write(id: string, text: string) {
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("ungültige content_id");
    const target = join(this.dir, `${id}.txt`);
    const tmp = join(this.dir, `.${id}.${process.pid}.tmp`);
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o640);
    try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, target);
  }
}

// ---------- Runner-Zustand (außerhalb von live/) ----------

/**
 * Transienter Lesefortschritt innerhalb einer angefangenen Zeile. Er lebt nur im Prozess
 * (nie in der Zustandsdatei) und erlaubt es, je Takt höchstens `maxBytes` zu lesen, ohne
 * eine längere Zeile am Offset festzuhalten.
 */
export type ReadCursor = {
  /** Datei-Offset, an dem die aktuelle, noch nicht beendete Zeile beginnt. */
  base: number;
  /** Datei-Offset, bis zu dem bereits gelesen wurde. */
  pos: number;
  /** Gelesene Teilstücke der aktuellen Zeile (nur im Speicher). */
  parts: Buffer[];
  /** Gesamtlänge von `parts`. */
  len: number;
  /** Zu lange Zeile: Bytes werden bis zum Zeilenende verworfen. */
  skipping: boolean;
  skipBytes: number;
  skipLine: number;
};

export type RunState = {
  run_id: string;
  /** Run-Metadatum aus dem Header; der Zustand beschreibt den Lauf auch ohne den Ereignisstrom. */
  mode: string;
  offset: number;
  line: number;
  epoch: number;
  inode: number | null;
  invocation_no: number;
  step_counter: number;
  last_step: string | null;
  factory_offset: number;
  factory_line: number;
  factory_epoch: number;
  factory_inode: number | null;
  bytes_stored: number;
  segment: number;
  seq: number;
  open_tools: Record<string, BlockClass>;
  message_usage: Record<string, Record<string, number | null>>;
  /** Je Quelle (`offset`/`factory_offset`) der Fortschritt einer angefangenen Zeile. */
  read_cursor?: Record<string, ReadCursor>;
};

export function freshState(runId: string): RunState {
  return {
    run_id: runId, mode: "", offset: 0, line: 0, epoch: 1, inode: null, invocation_no: 0, step_counter: 0, last_step: null,
    factory_offset: 0, factory_line: 0, factory_epoch: 1, factory_inode: null, bytes_stored: 0,
    segment: 1, seq: 0, open_tools: {}, message_usage: {}, read_cursor: {},
  };
}

/** Schreibt den Zustand atomar per Rename. Der Zustand wird erst nach dauerhaftem Ereignis fortgeschrieben. */
export function saveState(dir: string, state: RunState) {
  mkdirSync(dir, { recursive: true, mode: 0o750 });
  const target = join(dir, `${state.run_id}.json`);
  const tmp = join(dir, `.${state.run_id}.${process.pid}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o640);
  // Der Lesecursor ist nur ein Laufzeit-Puffer; persistiert werden Offset/Epoche/Zeilennummer.
  try { writeSync(fd, JSON.stringify({ ...state, read_cursor: undefined })); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, target);
}

export function loadState(dir: string, runId: string): RunState | null {
  try { return JSON.parse(requireRead(join(dir, `${runId}.json`))) as RunState; } catch { return null; }
}

function requireRead(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("keine normale Datei");
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) { const n = readSync(fd, buf, off, st.size - off, off); if (n <= 0) break; off += n; }
    return buf.subarray(0, off).toString("utf8");
  } finally { closeSync(fd); }
}

// ---------- Härtetes Lesen ----------

export type SourceRecord = { line: number; raw: string; bytes: number };
export type SourceRejection = { line: number; reason: "line_too_large"; bytes: number };
export type ReadResult = {
  records: SourceRecord[];
  rejections: SourceRejection[];
  gap?: "not_regular_file" | "truncated" | "rotated" | "size_limit";
  state: RunState;
  eof: boolean;
};

export type ReadOptions = {
  maxBytes?: number;
  maxLineBytes?: number;
  offsetField?: "offset" | "factory_offset";
  lineField?: "line" | "factory_line";
  epochField?: "epoch" | "factory_epoch";
  inodeField?: "inode" | "factory_inode";
};

/**
 * Liest neue vollständige Zeilen einer Quelle ab dem gespeicherten Offset.
 * - `O_NOFOLLOW`, nur reguläre Dateien, non-blocking, begrenzte Arbeit je Takt.
 * - Kürzung oder Inode-Wechsel erhöhen die Epoche; die Zeilennummer beginnt neu.
 * - Eine Zeile über dem Limit wird als `line_too_large` gemeldet und übersprungen.
 */
export function readSource(path: string, state: RunState, opts: ReadOptions = {}): ReadResult {
  const offF = opts.offsetField ?? "offset";
  const lineF = opts.lineField ?? "line";
  const epochF = opts.epochField ?? "epoch";
  const inodeF = opts.inodeField ?? "inode";
  const maxBytes = opts.maxBytes ?? 1024 * 1024;
  const maxLine = opts.maxLineBytes ?? MAX_SOURCE_LINE_BYTES;
  const result: ReadResult = { records: [], rejections: [], state, eof: true };

  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) {
    // Noch nie gesehen und noch nicht angelegt: Der Runner löscht `claude.jsonl` vor dem Containerstart, der Entrypoint legt sie
    // wenige Sekunden später an. Das ist der Normalfall am Laufanfang, keine Lücke. Eine Datei, die es schon gab und die verschwand,
    // ein Symlink (ELOOP) oder fehlende Rechte bleiben ein `source.gap(not_regular_file)`.
    const neverSeen = state[inodeF] === null || state[inodeF] === undefined;
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT" && neverSeen) { result.eof = true; return result; }
    result.gap = "not_regular_file"; result.eof = true; return result;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) { result.gap = "not_regular_file"; return result; }
    const inode = Number(st.ino);
    if (state[inodeF] !== null && state[inodeF] !== inode) {
      state[epochF] = (state[epochF] as number) + 1; state[offF] = 0; state[lineF] = 0; result.gap = "rotated";
      if (state.read_cursor) delete state.read_cursor[offF];
    } else if (st.size < (state[offF] as number)) {
      state[epochF] = (state[epochF] as number) + 1; state[offF] = 0; state[lineF] = 0; result.gap = "truncated";
      if (state.read_cursor) delete state.read_cursor[offF];
    }
    state[inodeF] = inode;

    const startOffset = state[offF] as number;
    if (startOffset >= st.size) { result.eof = true; return result; }

    // Je Takt höchstens `maxBytes` lesen. Eine angefangene Zeile wird über Takte hinweg
    // fortgesetzt (transienter Cursor, nicht persistiert), damit eine längere Zeile weder das
    // Lesebudget sprengt noch den Offset dauerhaft festhält.
    const cursors = (state.read_cursor ??= {});
    let cursor = cursors[offF];
    if (!cursor || cursor.base !== startOffset || cursor.pos < startOffset || cursor.pos > st.size) {
      cursor = { base: startOffset, pos: startOffset, parts: [], len: 0, skipping: false, skipBytes: 0, skipLine: 0 };
      cursors[offF] = cursor;
    }

    const emitLine = (buf: Buffer) => {
      const lineNo = (state[lineF] as number) + 1;
      state[lineF] = lineNo;
      if (buf.length > maxLine) result.rejections.push({ line: lineNo, reason: "line_too_large", bytes: buf.length });
      else result.records.push({ line: lineNo, raw: buf.toString("utf8"), bytes: buf.length });
    };
    // Eine Zeile ist beendet; ihre Bytes gehören nicht mehr zum Cursor. `pos` bleibt stehen.
    const finishLine = (base: number) => {
      cursor!.base = base; cursor!.parts = []; cursor!.len = 0;
      cursor!.skipping = false; cursor!.skipBytes = 0; cursor!.skipLine = 0;
    };

    let readBytes = 0;
    while (cursor.pos < st.size && readBytes < maxBytes) {
      const want = Math.min(maxBytes - readBytes, st.size - cursor.pos);
      if (want <= 0) break;
      const buf = Buffer.alloc(want);
      let got = 0;
      while (got < want) { const n = readSync(fd, buf, got, want - got, cursor.pos + got); if (n <= 0) break; got += n; }
      if (got === 0) break;
      const chunk = buf.subarray(0, got);
      const chunkStart = cursor.pos;
      cursor.pos += got;
      readBytes += got;

      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl === -1) break;
        if (cursor.skipping) {
          cursor.skipBytes += nl - start;
          state[lineF] = cursor.skipLine;
          result.rejections.push({ line: cursor.skipLine, reason: "line_too_large", bytes: cursor.skipBytes });
          state[offF] = chunkStart + nl + 1;
          start = nl + 1;
          finishLine(state[offF] as number);
          continue;
        }
        const segment = chunk.subarray(start, nl);
        if (cursor.len > 0) {
          cursor.parts.push(segment);
          emitLine(Buffer.concat(cursor.parts, cursor.len + segment.length));
        } else {
          emitLine(segment);
        }
        state[offF] = chunkStart + nl + 1; // erst hinter einer vollständigen Zeile
        start = nl + 1;
        finishLine(state[offF] as number);
      }

      if (start < chunk.length) {
        const rest = chunk.subarray(start);
        if (cursor.skipping) {
          cursor.skipBytes += rest.length;
        } else if (cursor.len + rest.length > maxLine) {
          // Zeile über dem Limit ohne Zeilenende in Sicht: Bytes verwerfen, einmal melden.
          cursor.skipping = true;
          cursor.skipLine = (state[lineF] as number) + 1;
          cursor.skipBytes = cursor.len + rest.length;
          cursor.parts = [];
          cursor.len = 0;
        } else {
          cursor.parts.push(rest);
          cursor.len += rest.length;
        }
      }
    }

    // Eine zu lange Zeile, die am Dateiende ohne Zeilenende endet, ist trotzdem zu melden.
    if (cursor.skipping && cursor.pos >= st.size && (state[offF] as number) < st.size) {
      state[lineF] = cursor.skipLine;
      result.rejections.push({ line: cursor.skipLine, reason: "line_too_large", bytes: cursor.skipBytes });
      state[offF] = st.size;
      finishLine(st.size);
    }

    // Eine angefangene, noch nicht beendete Zeile bleibt unverarbeitet: der Offset steht
    // weiterhin auf ihrem Anfang, der nächste Takt setzt am Cursor fort.
    result.eof = (state[offF] as number) >= st.size;
    return result;
  } catch {
    result.gap = result.gap ?? "size_limit";
    return result;
  } finally { closeSync(fd); }
}

// ---------- Zuordnung der Quellzeilen ----------

const USAGE_KEYS = [
  "input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens",
  "ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens", "reasoning_tokens", "thinking_tokens",
  "total_tokens", "web_search_requests", "web_fetch_requests",
] as const;

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;
}

/** Allowlist der Nutzung: nur numerische Schlüssel, verschachtelte Cache-Felder flach. */
export function usageRaw(usage: unknown): Record<string, number | null> | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const out: Record<string, number | null> = {};
  const flat: Record<string, unknown> = { ...u };
  for (const [k, v] of Object.entries(u)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) flat[k2] = v2;
    }
  }
  for (const key of USAGE_KEYS) if (key in flat) out[key] = numOrNull(flat[key]);
  return Object.keys(out).length > 0 ? out : undefined;
}

function usageState(raw: Record<string, number | null> | undefined): "reported" | "partial" | "missing" {
  if (!raw) return "missing";
  const inp = raw.input_tokens;
  const out = raw.output_tokens;
  const inpMissing = inp === undefined || inp === null || inp === 0;
  const outMissing = out === undefined || out === null || out === 0;
  if (inpMissing && outMissing) return "missing";
  const missing = Object.values(raw).some((v) => v === null);
  return missing ? "partial" : "reported";
}

function agentInstance(ev: Record<string, unknown>, kind: "line" | "task" | "other"): string {
  if (kind === "task") {
    const id = typeof ev.tool_use_id === "string" ? ev.tool_use_id : typeof ev.parent_tool_use_id === "string" ? ev.parent_tool_use_id : undefined;
    return id ? `tool:${id}` : "unattributed";
  }
  if (Object.prototype.hasOwnProperty.call(ev, "parent_tool_use_id") && ev.parent_tool_use_id === null) return "main";
  if (typeof ev.agent_id === "string" && ev.agent_id) return `agent:${ev.agent_id}`;
  if (kind === "other" && typeof ev.parent_tool_use_id === "string" && ev.parent_tool_use_id) return `tool:${ev.parent_tool_use_id}`;
  return "unattributed";
}

function blockType(block: unknown): "text" | "thinking" | "tool_use" | "other" {
  if (block && typeof block === "object") {
    const t = (block as { type?: unknown }).type;
    if (t === "text" || t === "thinking" || t === "tool_use") return t;
  }
  return "other";
}

export type MapContext = {
  run_id: string;
  phase: string;
  mode: string;
  model_configured: string;
  workflow: string;
  budget: ContentBudget;
  knownSecrets: string[];
  /** Inhalt ablegen und die content-Struktur zurückgeben (Datei vor Ereigniszeile). */
  putContent: (sourceKey: string, index: number, kind: ContentKind, text: string, blockHint?: BlockClass) => ContentObject;
};

/** Obergrenze offener Werkzeugaufrufe im Zustand; ein Ergebnis, das nie kommt, wächst nicht unbegrenzt. */
const MAX_OPEN_TOOLS = 512;

export type MapperState = {
  invocation_no: number;
  session_id?: string;
  no_init: boolean;
  message_usage: Record<string, Record<string, number | null>>;
  /** Offene Werkzeugaufrufe: `tool_use_id` → Blockklasse für das Ergebnis (nur die Klasse, nie die Eingabe). */
  open_tools: Record<string, BlockClass>;
};

/** Merkt die Blockklasse eines Aufrufs bis zu seinem Ergebnis; die älteste Angabe weicht bei Überlauf. */
function rememberTool(mapper: MapperState, toolUseId: string, guard: BlockClass | undefined) {
  if (!guard) return;
  mapper.open_tools[toolUseId] = guard;
  const ids = Object.keys(mapper.open_tools);
  if (ids.length > MAX_OPEN_TOOLS) delete mapper.open_tools[ids[0]];
}

export function freshMapper(): MapperState {
  return { invocation_no: 0, no_init: false, message_usage: {}, open_tools: {} };
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** `source_key` eines Ereignisses innerhalb einer Quellzeile; bei mehreren Blöcken mit Blockindex. */
function blockKey(sourceKey: string, index: number, multipleBlocks = true): string {
  return multipleBlocks ? `${sourceKey}#${index}` : sourceKey;
}

/**
 * Schema-Token `^[a-z_]{1,40}$` für `subtype`, `terminal_reason` und `stop_reason`. Die Quelle darf mehr (die synthetische
 * Zeile des Entrypoints heißt `factory-total`); der Vertrag verlangt nur Kleinbuchstaben und Unterstrich. Fremde Zeichen
 * werden zu `_`, Unbrauchbares ergibt `undefined`. Gültige Werte bleiben unverändert.
 */
export function schemaToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const token = value.toLowerCase().replace(/[^a-z_]+/g, "_").slice(0, 40);
  return /^[a-z_]{1,40}$/.test(token) && /[a-z]/.test(token) ? token : undefined;
}

/**
 * Ordnet eine Quellzeile (bereits JSON) den Vertrags-Ereignissen zu. Gibt die Ereignisse in
 * Dateireihenfolge zurück. Unbekannte Zeilentypen erzeugen nichts (nichts erfinden).
 */
export function mapLine(mapper: MapperState, ev: Obj, sourceKey: string, ctx: MapContext): EventDraft[] {
  const out: EventDraft[] = [];
  const type = typeof ev.type === "string" ? ev.type : "";
  const subtype = typeof ev.subtype === "string" ? ev.subtype : "";
  const session = typeof ev.session_id === "string" ? ev.session_id : mapper.session_id;
  const occurred = sourceTime(ev.timestamp) ?? sourceTime(ev.written_at);

  const ensureInvocation = (noInit: boolean) => {
    if (mapper.invocation_no > 0) return;
    mapper.invocation_no = 1;
    mapper.no_init = noInit;
    mapper.session_id = session;
    out.push({
      type: "invocation.started", provenance: "agent_stream", source_key: sourceKey,
      invocation_no: mapper.invocation_no, ...(session ? { session_id: session } : {}),
      agent_instance_id: "unattributed", occurred_at: occurred,
      payload: { model_configured: ctx.model_configured, ...(noInit ? { no_init: true } : {}) },
    });
  };

  const base = (extra: Partial<EventDraft> = {}): Partial<EventDraft> => ({
    provenance: "agent_stream", invocation_no: mapper.invocation_no,
    ...(session ? { session_id: session } : {}), occurred_at: occurred, ...extra,
  });

  if (type === "system" && subtype === "init") {
    mapper.invocation_no += 1;
    mapper.session_id = session;
    mapper.no_init = false;
    out.push({
      type: "invocation.started", provenance: "agent_stream", source_key: sourceKey,
      invocation_no: mapper.invocation_no, ...(session ? { session_id: session } : {}),
      agent_instance_id: "unattributed", occurred_at: occurred,
      payload: {
        model_configured: ctx.model_configured,
        ...(typeof ev.model === "string" ? { model_reported: ev.model } : {}),
        ...(typeof ev.claude_code_version === "string" ? { claude_code_version: ev.claude_code_version } : {}),
        no_init: false,
      },
    });
    return out;
  }

  if (type === "assistant") {
    ensureInvocation(true);
    const message = isObj(ev.message) ? ev.message : {};
    const content = Array.isArray(message.content) ? message.content : [];
    const block = content[0];
    const bt = blockType(block);
    const messageId = typeof message.id === "string" ? message.id : undefined;
    const model = typeof message.model === "string" ? message.model : undefined;
    const raw = usageRaw(message.usage);
    if (messageId) {
      if (raw) mapper.message_usage[`${mapper.invocation_no}:${messageId}`] = raw;
      // Die Anfrage zählt je (invocation, message_id) einmal; die letzte Zeile gewinnt.
    }
    const contentObj = bt === "text" && isObj(block) && typeof block.text === "string"
      ? ctx.putContent(sourceKey, 0, "message_text", block.text)
      : undefined;
    out.push({
      ...base({ agent_instance_id: agentInstance(ev, "line") }),
      type: "agent.message", source_key: sourceKey,
      payload: {
        ...(messageId ? { message_id: messageId } : {}),
        ...(typeof ev.request_id === "string" ? { request_id: ev.request_id } : {}),
        ...(model ? { model } : {}),
        ...(typeof message.provider === "string" ? { provider_reported: message.provider } : {}),
        block_type: bt,
        stop_reason: schemaToken(message.stop_reason) ?? null,
        usage_state: usageState(raw),
        ...(raw ? { usage_raw: raw } : {}),
        ...(typeof ev.turn_no === "number" ? { turn_no: ev.turn_no } : {}),
      },
      ...(contentObj ? { content: contentObj } : {}),
    } as EventDraft);
    if (bt === "tool_use" && isObj(block)) {
      const input = block.input;
      const inputText = isObj(input) && Object.keys(input).length > 0 ? JSON.stringify(input) : null;
      // Bis zum Ergebnis merken, ob der Aufruf sein Ergebnis sperrt (Pfadsperre, Umgebungs-Dump).
      if (typeof block.id === "string") rememberTool(mapper, block.id, toolGuardClass(input));
      out.push({
        ...base({ agent_instance_id: agentInstance(ev, "line") }),
        type: "agent.tool_use", source_key: blockKey(sourceKey, 1),
        payload: {
          ...(typeof block.id === "string" ? { tool_use_id: block.id } : {}),
          ...(typeof block.name === "string" ? { tool_name: block.name } : {}),
          ...(messageId ? { message_id: messageId } : {}),
        },
        ...(inputText ? { content: ctx.putContent(blockKey(sourceKey, 1), 0, "tool_input", inputText) } : {}),
      } as EventDraft);
    } else if (bt === "thinking" && isObj(block)) {
      out.push({
        ...base({ agent_instance_id: agentInstance(ev, "line") }),
        type: "agent.thinking", source_key: blockKey(sourceKey, 1),
        payload: {
          ...(typeof block.thinking_duration_ms === "number" ? { duration_ms: block.thinking_duration_ms } : {}),
          ...(messageId ? { message_id: messageId } : {}),
        },
      } as EventDraft);
    }
    return out;
  }

  if (type === "user") {
    ensureInvocation(true);
    const message = isObj(ev.message) ? ev.message : {};
    const content = Array.isArray(message.content) ? message.content : [];
    // Bei mehreren Blöcken einer Zeile trägt jedes Ereignis seinen Blockindex, damit
    // `source_key` je Ereignis eindeutig bleibt (Vertrag §11.4).
    const hasMultipleBlocks = content.length > 1;
    content.forEach((block, index) => {
      if (!isObj(block)) return;
      if (block.type === "text" && typeof block.text === "string") {
        const key = blockKey(sourceKey, index, hasMultipleBlocks);
        out.push({
          ...base({ agent_instance_id: agentInstance(ev, "line") }),
          type: "agent.prompt", source_key: key,
          payload: {
            ...(typeof ev.uuid === "string" ? { source_uuid: ev.uuid } : {}),
            ...(typeof ev.isSynthetic === "boolean" ? { is_synthetic: ev.isSynthetic } : {}),
          },
          content: ctx.putContent(key, index, "prompt", block.text),
        } as EventDraft);
      } else if (block.type === "tool_result") {
        const text = typeof block.content === "string"
          ? block.content
          : Array.isArray(block.content)
            ? block.content.filter((b) => isObj(b) && typeof (b as Obj).text === "string").map((b) => String((b as Obj).text)).join("\n")
            : "";
        const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
        // Die Sperre des Aufrufs gilt für sein Ergebnis: der Pfad steht im Aufruf, nicht im Ergebnistext.
        const blockHint = toolUseId ? mapper.open_tools[toolUseId] : undefined;
        if (toolUseId) delete mapper.open_tools[toolUseId];
        const key = blockKey(sourceKey, index, hasMultipleBlocks);
        const contentObj = text.length > 0
          ? ctx.putContent(key, index, "tool_output", text, blockHint)
          : undefined;
        out.push({
          ...base({ agent_instance_id: agentInstance(ev, "line") }),
          type: "agent.tool_result", source_key: key,
          payload: {
            ...(typeof block.tool_use_id === "string" ? { tool_use_id: block.tool_use_id } : {}),
            is_error: typeof block.is_error === "boolean" ? block.is_error : null,
            ...(contentObj ? { output_bytes: Buffer.byteLength(text, "utf8") } : {}),
            ...(typeof block.permission_decision === "string" ? { permission_decision: block.permission_decision } : {}),
          },
          ...(contentObj ? { content: contentObj } : {}),
        } as EventDraft);
      }
    });
    return out;
  }

  if (type === "system" && subtype === "thinking_tokens") {
    ensureInvocation(true);
    out.push({
      ...base({ agent_instance_id: "unattributed" }),
      type: "agent.thinking", source_key: sourceKey,
      payload: {
        ...(typeof ev.estimated_tokens === "number" ? { estimated_tokens: ev.estimated_tokens } : {}),
        ...(typeof ev.estimated_tokens_delta === "number" ? { estimated_tokens_delta: ev.estimated_tokens_delta } : {}),
        lines_coalesced: 1,
      },
    } as EventDraft);
    return out;
  }

  if (type === "system" && (subtype === "task_started" || subtype === "task_progress" || subtype === "task_notification")) {
    ensureInvocation(true);
    const usage = isObj(ev.usage) ? ev.usage : undefined;
    const usageObj = usage ? {
      duration_ms: numOrNull(usage.duration_ms), tool_uses: numOrNull(usage.tool_uses), total_tokens: numOrNull(usage.total_tokens),
    } : undefined;
    if (subtype === "task_started") {
      const description = typeof ev.prompt === "string" ? ev.prompt : typeof ev.description === "string" ? ev.description : null;
      out.push({
        ...base({ agent_instance_id: agentInstance(ev, "task") }),
        type: "subagent.started", source_key: sourceKey,
        payload: {
          ...(typeof ev.task_id === "string" ? { task_id: ev.task_id } : {}),
          ...(typeof ev.tool_use_id === "string" ? { tool_use_id: ev.tool_use_id } : {}),
          ...(typeof ev.task_type === "string" ? { task_type: ev.task_type } : {}),
          ...(typeof ev.subagent_type === "string" ? { subagent_type: ev.subagent_type } : {}),
          ...(typeof ev.is_backgrounded === "boolean" ? { is_backgrounded: ev.is_backgrounded } : {}),
          ...(typeof ev.spawn_depth === "number" ? { spawn_depth: ev.spawn_depth } : {}),
        },
        ...(description ? { content: ctx.putContent(sourceKey, 0, "task_description", description) } : {}),
      } as EventDraft);
    } else if (subtype === "task_progress") {
      out.push({
        ...base({ agent_instance_id: agentInstance(ev, "task") }),
        type: "subagent.progress", source_key: sourceKey,
        payload: {
          ...(typeof ev.task_id === "string" ? { task_id: ev.task_id } : {}),
          ...(typeof ev.tool_use_id === "string" ? { tool_use_id: ev.tool_use_id } : {}),
          ...(typeof ev.last_tool_name === "string" ? { last_tool_name: ev.last_tool_name } : {}),
          ...(usageObj ? { usage: usageObj } : {}),
        },
      } as EventDraft);
    } else {
      const summary = typeof ev.summary === "string" ? ev.summary : null;
      out.push({
        ...base({ agent_instance_id: agentInstance(ev, "task") }),
        type: "subagent.finished", source_key: sourceKey,
        payload: {
          ...(typeof ev.task_id === "string" ? { task_id: ev.task_id } : {}),
          ...(typeof ev.tool_use_id === "string" ? { tool_use_id: ev.tool_use_id } : {}),
          status: typeof ev.status === "string" ? ev.status : "completed",
          ...(typeof ev.duration_ms === "number" ? { duration_ms: ev.duration_ms } : {}),
          ...(usageObj ? { usage: usageObj } : {}),
        },
        ...(summary ? { content: ctx.putContent(sourceKey, 0, "task_summary", summary) } : {}),
      } as EventDraft);
    }
    return out;
  }

  const otherSubtype = type === "system"
    ? ["task_updated", "background_tasks_changed", "vcs_state_changed", "code_change_published"].includes(subtype) ? subtype : ""
    : type === "tool_progress" || type === "rate_limit_event" ? type : "";
  if (otherSubtype) {
    ensureInvocation(true);
    out.push({
      ...base({ agent_instance_id: agentInstance(ev, "other") }),
      type: "stream.other", source_key: sourceKey, payload: { subtype: otherSubtype },
    } as EventDraft);
    return out;
  }

  if (type === "result") {
    ensureInvocation(true);
    const synthetic = subtype === "factory-total";
    const aggregate: Record<string, number | null> = {};
    for (const [k, v] of Object.entries(mapper.message_usage)) {
      if (!k.startsWith(`${mapper.invocation_no}:`)) continue;
      for (const [key, val] of Object.entries(v)) {
        if (val === null) { aggregate[key] = aggregate[key] ?? null; continue; }
        aggregate[key] = (aggregate[key] ?? 0) + val;
      }
    }
    const raw = usageRaw(ev.usage) ?? (Object.keys(aggregate).length ? aggregate : undefined);
    const modelUsage = isObj(ev.modelUsage) ? ev.modelUsage : undefined;
    const modelUsageList = modelUsage && Object.keys(modelUsage).length
      ? Object.entries(modelUsage).slice(0, 8).map(([model, v]) => ({
        model, provider_reported: isObj(v) && typeof v.provider === "string" ? v.provider : null,
        usage_raw: usageRaw(isObj(v) ? v.usage : undefined) ?? {},
        cost_usd_control: isObj(v) && typeof v.costUSD === "number" ? v.costUSD : null,
      }))
      : undefined;
    out.push({
      ...base({ agent_instance_id: "unattributed", is_error: ev.is_error === true, synthetic }),
      type: "invocation.result", source_key: sourceKey,
      payload: {
        subtype: schemaToken(ev.subtype) ?? "unknown",
        ...(ev.terminal_reason === null || schemaToken(ev.terminal_reason) ? { terminal_reason: ev.terminal_reason === null ? null : schemaToken(ev.terminal_reason) } : {}),
        ...(ev.stop_reason === null || schemaToken(ev.stop_reason) ? { stop_reason: ev.stop_reason === null ? null : schemaToken(ev.stop_reason) } : {}),
        is_error: ev.is_error === true,
        ...(typeof ev.num_turns === "number" || ev.num_turns === null ? { num_turns: ev.num_turns } : {}),
        ...(typeof ev.duration_ms === "number" || ev.duration_ms === null ? { duration_ms: ev.duration_ms } : {}),
        ...(typeof ev.duration_api_ms === "number" || ev.duration_api_ms === null ? { duration_api_ms: ev.duration_api_ms } : {}),
        ...(typeof ev.total_cost_usd === "number" || ev.total_cost_usd === null ? { total_cost_usd: ev.total_cost_usd } : {}),
        ...(raw ? { usage_raw: raw } : {}),
        ...(modelUsageList ? { model_usage: modelUsageList } : {}),
        synthetic,
      },
    } as EventDraft);
    return out;
  }

  return out;
}

/** Fasst aufeinanderfolgende `system/thinking_tokens`-Zeilen zu einem Ereignis zusammen. */
export function mapBatch(
  mapper: MapperState, lines: { line: number; obj: unknown }[], opts: {
    run_id: string; epoch: number; ctx: MapContext; late?: boolean;
  },
): EventDraft[] {
  const out: EventDraft[] = [];
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i];
    const obj = cur.obj;
    const key = `${opts.run_id}:s:${opts.epoch}:${cur.line}`;
    if (isObj(obj) && obj.type === "system" && obj.subtype === "thinking_tokens") {
      let j = i;
      let tokens = 0;
      let delta = 0;
      let count = 0;
      while (j < lines.length && isObj(lines[j].obj) && (lines[j].obj as Obj).type === "system" && (lines[j].obj as Obj).subtype === "thinking_tokens") {
        const t = lines[j].obj as Obj;
        tokens = typeof t.estimated_tokens === "number" ? t.estimated_tokens : tokens;
        delta += typeof t.estimated_tokens_delta === "number" ? t.estimated_tokens_delta : 0;
        count++;
        j++;
      }
      const drafts = mapLine(mapper, obj, key, opts.ctx);
      for (const d of drafts) {
        d.payload = { ...d.payload, estimated_tokens: tokens, estimated_tokens_delta: delta, lines_coalesced: count };
        if (opts.late) d.late = true;
        out.push(d);
      }
      i = j - 1;
      continue;
    }
    if (!isObj(obj)) {
      out.push(rejectedDraft(key, "not_an_object", opts.late));
      continue;
    }
    for (const d of mapLine(mapper, obj, key, opts.ctx)) {
      if (opts.late) d.late = true;
      out.push(d);
    }
  }
  return out;
}

export function rejectedDraft(sourceKey: string, reason: string, late = false): EventDraft {
  return {
    type: "event.rejected", provenance: "runner", source_key: sourceKey,
    payload: { reason_code: reason }, late,
  };
}

/** Parst eine Rohzeile; liefert den Grund, wenn sie kein brauchbares Objekt ist. */
export function parseSourceLine(raw: string): { obj: unknown } | { reason: "invalid_json" | "not_an_object" } {
  if (raw.trim().length === 0) return { reason: "invalid_json" };
  try {
    const obj = JSON.parse(raw);
    return isObj(obj) ? { obj } : { reason: "not_an_object" };
  } catch { return { reason: "invalid_json" }; }
}
