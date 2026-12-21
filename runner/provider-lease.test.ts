// Tests für die Provider-Auswahl vom Management (ADR 0026, Vertrag V-1 bis V-6).
// Ausführen: node --test runner/provider-lease.test.ts   (kein Netz, kein Docker, keine echten Schlüssel)

import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchLease, leaseSecrets, parseLease, type FetchLike, type Lease } from "./provider-lease.ts";
import { acquireLease, agentEnvArgs, launchPlan, redact, type Config } from "./main.ts";
import { buildDockerArgs } from "./ci-docker.ts";

const TOKEN = "dienst-token-nur-fuer-tests-0123456789";
const SUB = { kind: "subscription", model: "opus", version: 3, profile: { id: 7, name: "Claude Opus" }, env: { CLAUDE_CODE_OAUTH_TOKEN: "sub-secret-1" } };
const API = { kind: "anthropic_api", model: "claude-sonnet-4-5", version: 1, profile: null, env: { ANTHROPIC_API_KEY: "api-secret-1" } };
const OR = { kind: "openrouter", model: "deepseek/deepseek-chat-v3.1", version: 2, profile: { id: 1, name: "OR" }, env: { ANTHROPIC_AUTH_TOKEN: "or-secret-1", ANTHROPIC_BASE_URL: "https://openrouter.ai/api" } };

const lease = (r: ReturnType<typeof parseLease>): Lease => { assert.ok("lease" in r, JSON.stringify(r)); return r.lease; };
const reason = (r: ReturnType<typeof parseLease> | null) => { assert.ok(r && "fallback" in r, JSON.stringify(r)); return r.fallback; };
const reply = (status: number, body?: unknown): FetchLike => async () => ({ status, json: async () => body });

// ---------- parseLease ----------

test("parseLease: gültige Antworten aller drei Arten", () => {
  assert.equal(lease(parseLease(SUB)).env.CLAUDE_CODE_OAUTH_TOKEN, "sub-secret-1");
  assert.equal(lease(parseLease(API)).profile, null);
  const o = lease(parseLease(OR));
  assert.equal(o.env.ANTHROPIC_BASE_URL, "https://openrouter.ai/api");
  assert.deepEqual(o.profile, { id: 1, name: "OR" });
});

test("parseLease: jede Abweichung vom Vertrag ist invalid_response", () => {
  const bad: unknown[] = [
    null, "x", [], {},
    { ...SUB, kind: "other" },
    { ...SUB, model: "" }, { ...SUB, model: "opus --privileged" }, { ...SUB, model: "-opus" }, { ...SUB, model: "a".repeat(129) }, { ...SUB, model: 5 },
    { ...SUB, version: 0 }, { ...SUB, version: 1.5 }, { ...SUB, version: "1" },
    { ...SUB, env: {} },
    { ...SUB, env: { ANTHROPIC_API_KEY: "x" } },                                              // falscher Name zur Art
    { ...SUB, env: { CLAUDE_CODE_OAUTH_TOKEN: "x", ANTHROPIC_BASE_URL: "https://a.b" } },      // zusätzlicher Name
    { ...SUB, env: { CLAUDE_CODE_OAUTH_TOKEN: "x", GH_TOKEN: "y" } },
    { ...SUB, env: { CLAUDE_CODE_OAUTH_TOKEN: "" } },
    { ...SUB, env: { CLAUDE_CODE_OAUTH_TOKEN: "a b" } },
    { ...SUB, env: { CLAUDE_CODE_OAUTH_TOKEN: "a\nb" } },
    { ...SUB, env: { CLAUDE_CODE_OAUTH_TOKEN: "a".repeat(4097) } },
    { ...SUB, env: { CLAUDE_CODE_OAUTH_TOKEN: 5 } },
    { ...OR, env: { ANTHROPIC_AUTH_TOKEN: "x" } },                                             // Basis-URL fehlt
    { ...OR, env: { ...OR.env, ANTHROPIC_BASE_URL: "http://openrouter.ai/api" } },             // kein https
    { ...OR, env: { ...OR.env, ANTHROPIC_BASE_URL: "https://x.y/a?b=c" } },
    { ...SUB, profile: { id: "1", name: "x" } }, { ...SUB, profile: { id: 1, name: "x".repeat(65) } }, { ...SUB, profile: [] },
  ];
  for (const b of bad) assert.equal(reason(parseLease(b)), "invalid_response", JSON.stringify(b));
});

test("parseLease: der Fehlergrund enthält nie Werte der Antwort", () => {
  const r = parseLease({ ...SUB, env: { CLAUDE_CODE_OAUTH_TOKEN: "geheim wert" } });
  assert.deepEqual(r, { fallback: "invalid_response" });
});

test("leaseSecrets: Schlüssel ja, Basis-URL nein", () => {
  assert.deepEqual(leaseSecrets(lease(parseLease(OR))), ["or-secret-1"]);
  assert.deepEqual(leaseSecrets(lease(parseLease(SUB))), ["sub-secret-1"]);
});

// ---------- fetchLease ----------

test("fetchLease: ohne Dienst-Token wird nichts abgefragt (V-6)", async () => {
  let calls = 0;
  const f: FetchLike = async () => { calls++; return { status: 200, json: async () => SUB }; };
  assert.equal(await fetchLease({ fetchImpl: f }), null);
  assert.equal(await fetchLease({ token: "   ", fetchImpl: f }), null);
  assert.equal(calls, 0);
});

test("fetchLease: Pfad, Bearer-Token und Standard-URL", async () => {
  let seen: { url: string; auth: string } | null = null;
  const f: FetchLike = async (url, init) => { seen = { url, auth: init.headers.Authorization }; return { status: 200, json: async () => SUB }; };
  const r = await fetchLease({ token: TOKEN, fetchImpl: f });
  assert.equal(lease(r!).kind, "subscription");
  assert.deepEqual(seen, { url: "http://127.0.0.1:8001/internal/factory/provider/current", auth: `Bearer ${TOKEN}` });
  await fetchLease({ token: TOKEN, url: "http://127.0.0.1:9000///", fetchImpl: f });
  assert.equal(seen!.url, "http://127.0.0.1:9000/internal/factory/provider/current");
});

test("fetchLease: Statuscodes werden auf feste Gründe abgebildet", async () => {
  const run = (s: number) => fetchLease({ token: TOKEN, fetchImpl: reply(s, {}) });
  assert.equal(reason(await run(204)), "no_selection");
  assert.equal(reason(await run(401)), "unauthorized");
  assert.equal(reason(await run(429)), "rate_limited");
  assert.equal(reason(await run(404)), "http_error");
  assert.equal(reason(await run(500)), "http_error");
  assert.equal(reason(await run(200)), "invalid_response");
});

test("fetchLease: unlesbare 200-Antwort ist invalid_response", async () => {
  const f: FetchLike = async () => ({ status: 200, json: async () => { throw new Error(`kaputt ${TOKEN}`); } });
  assert.deepEqual(await fetchLease({ token: TOKEN, fetchImpl: f }), { fallback: "invalid_response" });
});

test("fetchLease: genau eine Wiederholung bei 5xx und bei Netzfehlern, keine bei 4xx", async () => {
  const counted = (status: number | Error) => {
    const state = { n: 0 };
    const f: FetchLike = async () => { state.n++; if (status instanceof Error) throw status; return { status, json: async () => ({}) }; };
    return { state, f };
  };
  const a = counted(503); assert.equal(reason(await fetchLease({ token: TOKEN, fetchImpl: a.f })), "http_error"); assert.equal(a.state.n, 2);
  const b = counted(new Error(`ECONNREFUSED ${TOKEN}`)); assert.equal(reason(await fetchLease({ token: TOKEN, fetchImpl: b.f })), "unreachable"); assert.equal(b.state.n, 2);
  const c = counted(404); await fetchLease({ token: TOKEN, fetchImpl: c.f }); assert.equal(c.state.n, 1);
  const d = counted(401); await fetchLease({ token: TOKEN, fetchImpl: d.f }); assert.equal(d.state.n, 1);
  const e = counted(500); await fetchLease({ token: TOKEN, retries: 5, fetchImpl: e.f }); assert.equal(e.state.n, 2);   // höchstens eine
});

test("fetchLease: erster Versuch scheitert, zweiter klappt", async () => {
  let n = 0;
  const f: FetchLike = async () => { n++; if (n === 1) throw new Error("boom"); return { status: 200, json: async () => OR }; };
  assert.equal(lease((await fetchLease({ token: TOKEN, fetchImpl: f }))!).kind, "openrouter");
});

test("fetchLease: Zeitlimit wird durchgesetzt und höchstens 3 Sekunden gewährt", async () => {
  const hang: FetchLike = (_u, init) => new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(Object.assign(new Error("x"), { name: "AbortError" }))));
  const t0 = Date.now();
  assert.equal(reason(await fetchLease({ token: TOKEN, timeoutMs: 20, retries: 0, fetchImpl: hang })), "timeout");
  assert.ok(Date.now() - t0 < 1000);
  // Ein größerer Wert wird auf 3000 ms gedeckelt: geprüft über den gesetzten Timer, ohne zu warten.
  const real = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number) => { delays.push(ms ?? 0); return real(fn, 0); }) as typeof setTimeout;
  try { await fetchLease({ token: TOKEN, timeoutMs: 60000, retries: 0, fetchImpl: reply(204) }); } finally { globalThis.setTimeout = real; }
  assert.deepEqual(delays, [3000]);
});

// ---------- Einbindung in main.ts ----------

const captureLog = async <T>(fn: () => Promise<T>): Promise<{ out: T; lines: string }> => {
  const orig = console.log; const buf: string[] = [];
  console.log = (...a: unknown[]) => { buf.push(a.join(" ")); };
  try { return { out: await fn(), lines: buf.join("\n") }; } finally { console.log = orig; }
};

test("acquireLease: ohne SF_MANAGEMENT_TOKEN null und kein Ereignis", async () => {
  const { out, lines } = await captureLog(() => acquireLease({}, reply(200, SUB)));
  assert.equal(out, null);
  assert.equal(lines, "");
});

test("acquireLease: Rückfall meldet nur den Grund, Erfolg meldet Art/Modell/Version, nie Geheimnisse", async () => {
  const fb = await captureLog(() => acquireLease({ SF_MANAGEMENT_TOKEN: TOKEN }, reply(401)));
  assert.equal(fb.out, null);
  assert.match(fb.lines, /"event":"provider:fallback"/); assert.match(fb.lines, /"reason":"unauthorized"/);
  const ok = await captureLog(() => acquireLease({ SF_MANAGEMENT_TOKEN: TOKEN }, reply(200, OR)));
  assert.equal(ok.out!.kind, "openrouter");
  assert.match(ok.lines, /"event":"provider:applied"/); assert.match(ok.lines, /"model":"deepseek\/deepseek-chat-v3.1"/);
  for (const s of [TOKEN, "or-secret-1", "https://openrouter.ai"]) assert.ok(!ok.lines.includes(s) && !fb.lines.includes(s), s);
});

test("redact: OpenRouter-Schlüssel werden entfernt", () => {
  assert.ok(!redact("key sk-or-v1-abcDEF_123-xyz fertig").includes("sk-or-"));
});

test("agentEnvArgs: Basis-URL ist optional", () => {
  assert.deepEqual(agentEnvArgs({ CLAUDE_CODE_OAUTH_TOKEN: "t" }), ["-e", "CLAUDE_CODE_OAUTH_TOKEN", "-e", "ANTHROPIC_BASE_URL"]);
  assert.deepEqual(agentEnvArgs({ CLAUDE_CODE_OAUTH_TOKEN: "t" }, false), ["-e", "CLAUDE_CODE_OAUTH_TOKEN"]);
});

test("launchPlan mit Profil: Modell und Zugang aus dem Profil, Abo-Token bekommt nie eine Basis-URL; OpenRouter bekommt seine", () => {
  const cfg = { repos: ["a/b"], label: "factory", workflow: "pocock", model: "opus", containerMemory: "3g" } as unknown as Config;
  const iss = { number: 5, title: "T", body: "B", url: "u", labels: [], comments: [] } as never;
  const plan = (l: Lease) => launchPlan({ ...cfg, model: l.model }, "a/b", iss, "build", "new", "a/b", "/var/lib/software-factory/jobs/j", "/var/lib/software-factory/scenarios/j", l.env, "ANTHROPIC_BASE_URL" in l.env ? ["ANTHROPIC_BASE_URL"] : []);
  const sub = plan(lease(parseLease(SUB)));
  const subArgs = buildDockerArgs({ ...sub.input, image: "img" });
  assert.ok(subArgs.includes("CLAUDE_CODE_OAUTH_TOKEN") && !subArgs.includes("ANTHROPIC_BASE_URL"));
  assert.ok(subArgs.includes("MODEL=opus"));
  const orp = buildDockerArgs({ ...plan(lease(parseLease(OR))).input, image: "img" });
  assert.ok(orp.includes("ANTHROPIC_AUTH_TOKEN") && orp.includes("ANTHROPIC_BASE_URL"));
  assert.ok(orp.includes("MODEL=deepseek/deepseek-chat-v3.1"));
  // Werte stehen nie in den Argumenten.
  for (const s of ["sub-secret-1", "or-secret-1", "https://openrouter.ai"]) assert.ok(![...subArgs, ...orp].some((a) => a.includes(s)), s);
});
