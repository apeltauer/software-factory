// Prüfgerüst für den E-1-Korpus (`docs/contracts/live-events/v1/`).
//
// Lädt das Manifest, filtert Fälle und schickt Quellzeilen durch die Zuordnung. Laufzeitwerte
// (`event_id`, `stream_id`, `seq`, `observed_at`, `run_id`) werden für Golden-Vergleiche ersetzt.
// Uhr und ID-Erzeuger sind einspeisbar; der Normalisierer macht Vergleiche deterministisch.

import { readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  contentId, decideContent, defaultBudget, freshMapper, mapBatch, parseSourceLine,
  type ContentObject, type ContentKind, type EventDraft, type MapContext, type MapperState,
} from "./live-events.ts";

export type CorpusCase = {
  id: string;
  file: string;
  profile: string;
  expect: string;
  reason_code?: string;
  source?: string;
  synthetic_note?: string;
  observed?: boolean;
  stage1?: string;
  stage2?: string;
};

export type Manifest = { cases: CorpusCase[] };

export function corpusRoot(root = join(process.cwd(), "docs", "contracts", "live-events", "v1")) {
  return join(root, "corpus");
}

export function loadManifest(corpusDir = corpusRoot()): Manifest {
  return JSON.parse(readFileSync(join(corpusDir, "manifest.json"), "utf8")) as Manifest;
}

export function readJsonl(path: string): unknown[] {
  return readFileSync(path, "utf8").split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l));
}

export function readJsonlRaw(path: string): string[] {
  return readFileSync(path, "utf8").split("\n").filter((l) => l.length > 0);
}

/** Fälle nach Profil, Typ oder Quelle filtern. */
export function filterCases(manifest: Manifest, opts: { profile?: string; ids?: string[]; sourceOnly?: boolean } = {}): CorpusCase[] {
  return manifest.cases.filter((c) =>
    (!opts.profile || c.profile === opts.profile) &&
    (!opts.ids || opts.ids.includes(c.id)) &&
    (!opts.sourceOnly || !!c.source));
}

export type PairRun = {
  events: EventDraft[];
  contentFiles: Map<string, string>;
  deviations: { line: number; reason: string }[];
};

export type PairOptions = {
  runId?: string;
  epoch?: number;
  knownSecrets?: string[];
  maxContentBytes?: number;
  previewBytes?: number;
  runLimit?: number;
  initialStoredBytes?: number;
  stage1Enabled?: boolean;
  modelConfigured?: string;
  coalesceThinking?: boolean;
};

/**
 * Schickt die Quellzeilen eines Korpusfalls durch die Zuordnung. Inhalte werden im Speicher
 * gehalten (keine Dateien geschrieben) und über `contentFiles` zurückgegeben.
 */
export function runPair(corpusDir: string, c: CorpusCase, opts: PairOptions = {}): PairRun {
  const runId = opts.runId ?? "01JXRN00000000000000000001";
  const epoch = opts.epoch ?? 1;
  const budget = defaultBudget({
    maxBytes: opts.maxContentBytes ?? 6144, previewBytes: opts.previewBytes ?? 2048,
    runLimit: opts.runLimit ?? 50 * 1024 * 1024, storedBytes: opts.initialStoredBytes ?? 0,
  });
  const contentFiles = new Map<string, string>();
  let stored = budget.storedBytes;
  const putContent = (sourceKey: string, index: number, kind: ContentKind, text: string): ContentObject => {
    const d = decideContent({
      sourceKey, index, kind, text,
      budget: { ...budget, storedBytes: stored },
      knownSecrets: opts.knownSecrets ?? ["EXAMPLE-NOT-A-SECRET"],
      stage1Enabled: opts.stage1Enabled,
    });
    if (d.store !== null) { contentFiles.set(d.content.content_id, d.store); stored += d.content.bytes_stored; }
    return d.content;
  };
  const rawLines = readJsonlRaw(join(corpusDir, c.source!));
  const initModel = rawLines.map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .find((o) => o && o.type === "system" && o.subtype === "init" && typeof o.model === "string")?.model;
  const ctx: MapContext = {
    run_id: runId, phase: "build", mode: "new", model_configured: opts.modelConfigured ?? initModel ?? "example-model-1",
    workflow: "pocock", budget, knownSecrets: opts.knownSecrets ?? ["EXAMPLE-NOT-A-SECRET"], putContent,
  };
  const mapper: MapperState = freshMapper();
  const lines: { line: number; obj: unknown }[] = [];
  const deviations: { line: number; reason: string }[] = [];
  rawLines.forEach((raw, i) => {
    const parsed = parseSourceLine(raw);
    if ("reason" in parsed) deviations.push({ line: i + 1, reason: parsed.reason });
    else lines.push({ line: i + 1, obj: parsed.obj });
  });
  const events = opts.coalesceThinking === false
    ? lines.flatMap((l) => mapBatch(mapper, [l], { run_id: runId, epoch, ctx }))
    : mapBatch(mapper, lines, { run_id: runId, epoch, ctx });
  return { events, contentFiles, deviations };
}

// ---------- Normalisierung ----------

/** Ersetzt Laufzeitwerte, die für Golden-Vergleiche irrelevant sind. `occurred_at` gilt als fixturbedingt. */
export function normalize(e: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...e };
  for (const k of ["event_id", "stream_id", "seq", "observed_at", "run_id", "occurred_at"]) delete copy[k];
  return copy;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Prüft, ob `expected` in `actual` enthalten ist (rekursiv). Zusatzfelder sind erlaubt (Fixtures sind fokussiert). */
export function subset(expected: unknown, actual: unknown, path = ""): string | null {
  if (isObj(expected)) {
    if (!isObj(actual)) return `${path || "."}: erwartet Objekt`;
    for (const [k, v] of Object.entries(expected)) {
      const r = subset(v, actual[k], path ? `${path}.${k}` : k);
      if (r) return r;
    }
    return null;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${path}: erwartet Liste`;
    if (actual.length < expected.length) return `${path}: zu kurz (${actual.length} < ${expected.length})`;
    for (let i = 0; i < expected.length; i++) {
      const r = subset(expected[i], actual[i], `${path}[${i}]`);
      if (r) return r;
    }
    return null;
  }
  return Object.is(expected, actual) ? null : `${path}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`;
}

/**
 * Bekannte Unstimmigkeiten des übernommenen Korpus. Sie werden nicht stillschweigend
 * ausgeblendet, sondern hier benannt und im Test einzeln begründet.
 */
export const FIXTURE_QUIRKS: Record<string, string[]> = {
  // Der Korpus trägt `turn_no: 2`, ohne dass die Quelle eine Turn-Angabe enthält (Vertrag: nur ausdrücklich).
  turn_no_explicit: ["payload.turn_no"],
  // Der Korpus trägt `duration_ms: 100`, die Quelle keinen `thinking_duration_ms`-Wert.
  forbidden_source_fields_not_copied: ["payload.duration_ms"],
  // Die Golden-Größe passt nicht zum Quelltext (44 vs. 52 Bytes); der Inhalt ist gesperrt.
  secret_json_form: ["payload.output_bytes", "content.bytes_original"],
};

/** Fälle, die eine eigene Laufumgebung brauchen (Epoche, Run-Grenze, Zusammenfassung). */
export function caseRunOptions(c: CorpusCase): PairOptions {
  if (c.id === "epoch_after_truncate") return { epoch: 2 };
  if (c.id === "content_omitted_run_limit") return { initialStoredBytes: 50 * 1024 * 1024 };
  if (c.id === "thinking_tokens_no_time_no_agent") return { coalesceThinking: false };
  return {};
}

/** Vergleicht einen Golden-`source_key` mit einem erzeugten; `#0` ist im Korpus optional. */
export function sameSourceKey(expected: string, actual: string): boolean {
  return expected === actual || (expected.endsWith("#0") && expected.slice(0, -2) === actual);
}

export function dropQuirk(event: Record<string, unknown>, caseId: string): Record<string, unknown> {
  const quirks = FIXTURE_QUIRKS[caseId] ?? [];
  const copy = JSON.parse(JSON.stringify(event)) as Record<string, unknown>;
  for (const q of quirks) {
    const parts = q.split(".");
    let cur: unknown = copy;
    for (let i = 0; i < parts.length - 1 && isObj(cur); i++) cur = cur[parts[i]];
    if (isObj(cur)) delete cur[parts[parts.length - 1]];
  }
  return copy;
}

/** Ein Korpusfall, der als Paar vorliegt. */
export function pairCases(manifest: Manifest): CorpusCase[] {
  return manifest.cases.filter((c) => !!c.source);
}

export function fileExists(...parts: string[]): boolean {
  return existsSync(join(...parts)) && statSync(join(...parts)).isFile();
}

/** Deterministische `content_id`-Prüfung der E-1-Konsistenz (Abschnitt 16.3 und README, Auslegung A). */
export function expectedContentId(sourceKey: string, index: number): string {
  return contentId(sourceKey, index);
}

/** Der `run_id`, den ein Golden-Fall verwendet. */
export function goldenRunId(corpusDir: string, c: CorpusCase): string {
  const first = JSON.parse(readJsonlRaw(join(corpusDir, c.file))[0]) as { run_id?: string };
  return first.run_id ?? "01JXRN00000000000000000001";
}

/**
 * Vergleicht einen Quell↔Golden-Fall. Erwartet wird, dass jedes Golden-Ereignis der Provenienz
 * `agent_stream` durch ein erzeugtes Ereignis (Typ + `source_key`, normalisierte Laufzeitwerte,
 * Teilfelder) gedeckt ist. Zusatzereignisse sind zulässig, weil die Goldens fokussiert sind.
 * Lebenszyklus-Ereignisse (`run.*`) prüft die Engine-Testdatei, nicht der Quellvergleich.
 */
export function comparePair(corpusDir: string, c: CorpusCase): string[] {
  const goldenRaw = readJsonlRaw(join(corpusDir, c.file)).map((l) => JSON.parse(l) as Record<string, unknown>);
  const runId = goldenRunId(corpusDir, c);
  const run = runPair(corpusDir, c, { ...caseRunOptions(c), runId });
  const defaults = {
    late: false, synthetic: false, is_error: false, repo: "example-org/example-repo", issue: 1,
    phase: "build", mode: "new", v: "1.0", event_id: "x", stream_id: "x", seq: 0, observed_at: "x", run_id: runId,
  };
  const actual = run.events.map((e) => normalize({ ...defaults, ...e }));
  const expected = goldenRaw
    .filter((e) => e.provenance === "agent_stream")
    .map((e) => dropQuirk(normalize(e), c.id));
  const used = new Set<number>();
  const failures: string[] = [];
  const seen = new Set<string>();
  for (const exp of expected) {
    const key = String(exp.source_key);
    if (c.id === "replay_same_source_key") {
      // Der Fall belegt die Wiederholung; der Vergleich prüft das Ereignis einmal.
      const sig = `${String(exp.type)}:${key}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
    }
    let found = -1;
    for (let i = 0; i < actual.length; i++) {
      if (used.has(i)) continue;
      const a = actual[i];
      if (a.type === exp.type && sameSourceKey(key, String(a.source_key))) { found = i; break; }
    }
    if (found < 0) { failures.push(`fehlt: ${String(exp.type)} ${key}`); continue; }
    used.add(found);
    const a = { ...actual[found] };
    const e = { ...exp };
    delete a.source_key; delete e.source_key;
    if (isObj(a.content) && a.content.state === "truncated" && isObj(e.content)) {
      const previewOk = typeof a.content.preview === "string" && a.content.preview.includes("\n\n...\n");
      const ec = { ...e.content } as Record<string, unknown>;
      delete ec.preview;
      const r = subset(ec, a.content, "content");
      if (r) failures.push(`${String(exp.type)} ${key}: ${r}`);
      else if (!previewOk) failures.push(`${String(exp.type)} ${key}: Vorschau ohne Kürzungsmarker`);
      continue;
    }
    const r = subset(e, a);
    if (r) failures.push(`${String(exp.type)} ${key}: ${r}`);
  }
  return failures;
}
