// Tests für Zugang und Modell der geschützten CI-Kette aus dem Management (ADR 0026).
// Ausführen: node --test runner/ci-wire-lease.test.ts   (kein Docker, kein GitHub)

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chainDepsFor, type WireHost } from "./ci-wire.ts";
import type { DockerExec } from "./ci-chain.ts";
import type { Lease } from "./provider-lease.ts";

const SUB: Lease = { kind: "subscription", model: "opus", version: 3, profile: null, env: { CLAUDE_CODE_OAUTH_TOKEN: "sub-secret-1" } };
const OR: Lease = { kind: "openrouter", model: "deepseek/deepseek-v4.1-flash-1214", version: 4, profile: null, env: { ANTHROPIC_AUTH_TOKEN: "or-secret-1", ANTHROPIC_BASE_URL: "https://openrouter.ai/api" } };

type Call = { args: string[]; opts?: { timeoutMs?: number; env?: Record<string, string> } };
const host = (lease?: () => Promise<Lease | null>) => {
  const calls: Call[] = [];
  const exec: DockerExec = async (args, opts) => { calls.push({ args, opts }); return { status: 0, stdout: "", stderr: "" }; };
  const h = {
    dataDir: mkdtempSync(join(tmpdir(), "sf-wire-")), limits: [], model: "opus-fallback", workflow: "pocock", maxReworks: 2, uid: 1001,
    authVar: "ANTHROPIC_AUTH_TOKEN", imageFor: async () => "img", ghToken: async () => "t", gh: async () => "",
    log: () => {}, redact: (s: string) => s, roles: {}, postComment: async () => {}, setStage: async () => {}, exec,
    ...(lease ? { lease } : {}),
  } as unknown as WireHost;
  return { h, calls };
};
const ledger = {} as never;

test("ohne lease: authVar, Modell und Basis-URL wie bisher, kein zusätzliches env", async () => {
  const { h, calls } = host();
  const d = await chainDepsFor(h, "a/b", 7, ledger);
  assert.equal(d.authVar, "ANTHROPIC_AUTH_TOKEN"); assert.equal(d.model, "opus-fallback"); assert.deepEqual(d.extraEnv, ["ANTHROPIC_BASE_URL"]);
  await d.container.start(["run", "x"]);
  assert.equal(calls[0]!.opts?.env, undefined);
});

test("lease null (Rückfall): wie ohne lease", async () => {
  const { h } = host(async () => null);
  const d = await chainDepsFor(h, "a/b", 7, ledger);
  assert.equal(d.authVar, "ANTHROPIC_AUTH_TOKEN"); assert.equal(d.model, "opus-fallback"); assert.deepEqual(d.extraEnv, ["ANTHROPIC_BASE_URL"]);
});

test("Abo-Profil: Zugang und Modell aus dem Profil, keine Basis-URL, Werte nur im env des docker-Aufrufs", async () => {
  const { h, calls } = host(async () => SUB);
  const d = await chainDepsFor(h, "a/b", 7, ledger);
  assert.equal(d.authVar, "CLAUDE_CODE_OAUTH_TOKEN"); assert.equal(d.model, "opus"); assert.deepEqual(d.extraEnv, []);
  await d.container.start(["run", "-e", "CLAUDE_CODE_OAUTH_TOKEN"]);
  assert.deepEqual(calls[0]!.opts?.env, { CLAUDE_CODE_OAUTH_TOKEN: "sub-secret-1" });
  assert.ok(!calls[0]!.args.some((a) => a.includes("sub-secret-1")), "kein Wert auf der Kommandozeile");
});

test("OpenRouter-Profil: Schlüssel und eigene Basis-URL", async () => {
  const { h, calls } = host(async () => OR);
  const d = await chainDepsFor(h, "a/b", 7, ledger);
  assert.equal(d.authVar, "ANTHROPIC_AUTH_TOKEN"); assert.equal(d.model, "deepseek/deepseek-v4.1-flash-1214"); assert.deepEqual(d.extraEnv, ["ANTHROPIC_BASE_URL"]);
  await d.container.remove("n");
  assert.deepEqual(calls[0]!.opts?.env, OR.env);
});

test("ein Modell außerhalb der Zeichenmenge der geschützten Container fällt auf die Konfiguration zurück", async () => {
  const { h } = host(async () => ({ ...SUB, model: "name@version" }));
  const d = await chainDepsFor(h, "a/b", 7, ledger);
  assert.equal(d.model, "opus-fallback"); assert.equal(d.authVar, "ANTHROPIC_AUTH_TOKEN");
});

test("dockerExec: opts.env ergänzt die Umgebung des Runners, ohne sie zu ersetzen", async () => {
  const { writeFileSync, chmodSync, mkdirSync } = await import("node:fs");
  const { dockerExec } = await import("./ci-host.ts");
  const dir = mkdtempSync(join(tmpdir(), "sf-fakedocker-")); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "docker"), '#!/bin/sh\necho "$LEASE_TEST_A|$LEASE_TEST_B"\n'); chmodSync(join(dir, "docker"), 0o755);
  const oldPath = process.env.PATH; process.env.PATH = `${dir}:${oldPath}`; process.env.LEASE_TEST_A = "aus-runner";
  try {
    assert.equal((await dockerExec(["x"])).stdout.trim(), "aus-runner|");
    assert.equal((await dockerExec(["x"], { env: { LEASE_TEST_B: "aus-lease" } })).stdout.trim(), "aus-runner|aus-lease");
  } finally { process.env.PATH = oldPath; delete process.env.LEASE_TEST_A; }
});
