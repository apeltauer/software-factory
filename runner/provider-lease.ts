// Provider-Auswahl vom Management abholen (Software Factory Management, ADR 0026, Vertrag V-1 bis V-6).
//
// Die Engine fragt vor dem Start eines Runs `GET <URL>/internal/factory/provider/current` ab und bekommt genau ein
// Profil: Art, Modell und die Umgebungsvariablen des Zugangs. Das Ergebnis gilt nur für diesen einen Run.
//
// Sicherheitsregeln (verbindlich, getestet):
//  - Ohne Dienst-Token tut dieses Modul nichts (V-6): die Engine verhält sich wie bisher.
//  - Jede Abweichung der Antwort ist ein Rückfall auf `secrets.env`/`config.json` (V-3), nie ein Abbruch.
//  - Antwort, Dienst-Token und Schlüssel werden nie geloggt, nie auf die Platte geschrieben und nie in Fehlertexte kopiert.
//  - Es sind nur die Umgebungsvariablen erlaubt, die zur Art gehören; alles andere macht die Antwort ungültig.
//  - Das Modell hat eine enge Zeichenmenge (wie `SAFE_VALUE` in ci-docker.ts), damit es nie als Argument missbraucht wird.

export type ProviderKind = "subscription" | "anthropic_api" | "openrouter";

export type Lease = {
  kind: ProviderKind;
  model: string;
  /** Nur die zur Art gehörenden Variablen: Name → Wert. Die Werte sind Geheimnisse (außer ANTHROPIC_BASE_URL). */
  env: Record<string, string>;
  /** Version der Auswahl im Management (für `provider.applied`). */
  version: number;
  profile: { id: number; name: string } | null;
};

/** Ergebnis einer Abfrage. `fallback` enthält nur einen festen Grundcode, nie Inhalte der Antwort. */
export type LeaseResult = { lease: Lease } | { fallback: FallbackReason };

export type FallbackReason =
  | "no_selection"        // 204: Das Management hat nichts Gültiges (kein Profil, Zugang aus, Schlüssel fehlt)
  | "unauthorized"        // 401: Dienst-Token falsch
  | "rate_limited"        // 429
  | "http_error"          // anderer Status
  | "timeout"
  | "unreachable"
  | "invalid_response";   // Antwort entspricht nicht dem Vertrag

const NAMES: Record<ProviderKind, readonly string[]> = {
  subscription: ["CLAUDE_CODE_OAUTH_TOKEN"],
  anthropic_api: ["ANTHROPIC_API_KEY"],
  openrouter: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"],
};
const SECRET_NAME: Record<ProviderKind, string> = {
  subscription: "CLAUDE_CODE_OAUTH_TOKEN",
  anthropic_api: "ANTHROPIC_API_KEY",
  openrouter: "ANTHROPIC_AUTH_TOKEN",
};

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const VALUE_MAX = 4096;
const BASE_URL = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~/-]*)?$/;

const isKind = (k: unknown): k is ProviderKind => k === "subscription" || k === "anthropic_api" || k === "openrouter";
const plain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// Werte dürfen keine Steuerzeichen und kein Leerzeichen enthalten (kein Einschleusen weiterer Argumente oder Zeilen).
const safeValue = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= VALUE_MAX && !/[\s\u0000-\u001f\u007f]/.test(v);

/** Prüft eine 200-Antwort streng gegen den Vertrag. Jede Abweichung ist `invalid_response`. */
export function parseLease(body: unknown): LeaseResult {
  const bad: LeaseResult = { fallback: "invalid_response" };
  if (!plain(body)) return bad;
  const { kind, model, env, version, profile } = body;
  if (!isKind(kind)) return bad;
  if (typeof model !== "string" || !MODEL.test(model)) return bad;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return bad;
  if (!plain(env)) return bad;
  const allowed = NAMES[kind];
  const keys = Object.keys(env);
  // Genau die erlaubten Namen: weder zusätzliche noch fehlende (OpenRouter braucht Schlüssel und Basis-URL).
  if (keys.length !== allowed.length || !keys.every((k) => allowed.includes(k))) return bad;
  const out: Record<string, string> = {};
  for (const k of allowed) {
    const v = env[k];
    if (!safeValue(v)) return bad;
    out[k] = v;
  }
  if (kind === "openrouter" && !BASE_URL.test(out.ANTHROPIC_BASE_URL ?? "")) return bad;
  let prof: Lease["profile"] = null;
  if (profile !== null && profile !== undefined) {
    if (!plain(profile) || typeof profile.id !== "number" || !Number.isInteger(profile.id) || typeof profile.name !== "string" || profile.name.length > 64) return bad;
    prof = { id: profile.id, name: profile.name };
  }
  return { lease: { kind, model, env: out, version, profile: prof } };
}

export type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number; json: () => Promise<unknown> }>;

export type LeaseOptions = {
  /** Basis-URL des internen Lesepfads, ohne Pfad. Standard: `http://127.0.0.1:8001`. */
  url?: string;
  /** Dienst-Token. Fehlt es, wird nichts abgefragt (V-6). */
  token?: string;
  fetchImpl?: FetchLike;
  /** Zeitlimit je Versuch (V-1: höchstens 3 Sekunden). */
  timeoutMs?: number;
  /** Wiederholungen nach dem ersten Versuch (V-1: genau eine). */
  retries?: number;
};

export const DEFAULT_URL = "http://127.0.0.1:8001";
const PATH = "/internal/factory/provider/current";
const MAX_TIMEOUT_MS = 3000;

const realFetch: FetchLike = (url, init) => fetch(url, init) as unknown as ReturnType<FetchLike>;

/**
 * Fragt das aktive Profil ab. Gibt `null` zurück, wenn kein Dienst-Token gesetzt ist (altes Verhalten, kein Ereignis).
 * Wirft nie: Fehler werden zu einem `fallback` mit festem Grundcode.
 */
export async function fetchLease(opts: LeaseOptions): Promise<LeaseResult | null> {
  const token = opts.token?.trim();
  if (!token) return null;
  const base = (opts.url?.trim() || DEFAULT_URL).replace(/\/+$/, "");
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? MAX_TIMEOUT_MS, 1), MAX_TIMEOUT_MS);
  const attempts = 1 + Math.min(Math.max(opts.retries ?? 1, 0), 1);
  const doFetch = opts.fetchImpl ?? realFetch;
  let last: FallbackReason = "unreachable";
  for (let i = 0; i < attempts; i++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await doFetch(base + PATH, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: ctl.signal });
      if (res.status === 200) {
        try { return parseLease(await res.json()); } catch { return { fallback: "invalid_response" }; }
      }
      if (res.status === 204) return { fallback: "no_selection" };
      if (res.status === 401) return { fallback: "unauthorized" };   // ein zweiter Versuch ändert daran nichts
      if (res.status === 429) return { fallback: "rate_limited" };
      last = "http_error";
      if (res.status < 500) return { fallback: last };
    } catch (e) {
      // Nur der Grund, nie die Fehlermeldung (sie könnte die URL oder Header enthalten).
      last = ctl.signal.aborted || (e as { name?: string })?.name === "AbortError" ? "timeout" : "unreachable";
    } finally {
      clearTimeout(timer);
    }
  }
  return { fallback: last };
}

/** Die Namen der Umgebungsvariablen einer Art (für Tests und Dokumentation). */
export const leaseEnvNames = (kind: ProviderKind): readonly string[] => NAMES[kind];
/** Name der Variablen, die das Geheimnis trägt. */
export const leaseSecretName = (kind: ProviderKind): string => SECRET_NAME[kind];
/** Die geheimen Werte eines Profils (ohne die Basis-URL), für die Geheimnis-Filter. */
export const leaseSecrets = (lease: Lease): string[] => Object.entries(lease.env).filter(([k]) => k !== "ANTHROPIC_BASE_URL").map(([, v]) => v);
