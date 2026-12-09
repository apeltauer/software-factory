// Tests für die Host-Bausteine der Stufe `on` (Arbeitspaket 8): Token für git, chown, docker-Exec, Kettenkonfiguration, Recovery beim Start.
// Ausführen: node --test runner/ci-host.test.ts   (temporäre Verzeichnisse, ein docker-Shim, kein echter Docker, kein GitHub)

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { buildChainConfig, chownTree, dockerExec, githubAuthEnv, recoverAtStart, tokenGitRunner } from "./ci-host.ts";
import { resolveCiFixConfig } from "./ci-fix.ts";
import { parseLedger, reserveRun, taskLedger, type LedgerIO } from "./ci-ledger.ts";
import type { DockerExec } from "./ci-chain.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "sf-host-"));
const TOKEN = "gho_abcdefghijklmnopqrstuvwxyz0123456789AB";

// ---------- githubAuthEnv, tokenGitRunner ----------

test("githubAuthEnv: Token nur als Header in GIT_CONFIG_*, gilt nur für https://github.com/, https erlaubt", () => {
  const e = githubAuthEnv(TOKEN);
  assert.equal(e.GIT_CONFIG_COUNT, "1");
  assert.equal(e.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.equal(e.GIT_CONFIG_VALUE_0, `Authorization: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
  assert.match(e.GIT_ALLOW_PROTOCOL, /https/);
  assert.ok(!Object.entries(e).some(([k, v]) => k !== "GIT_CONFIG_VALUE_0" && v.includes(TOKEN)));
});

test("githubAuthEnv: ungültige Token werden abgelehnt (leer, Leerraum, Zeilenumbruch, Anführungszeichen, zu kurz, zu lang, kein Text)", () => {
  for (const bad of ["", "kurz", `${TOKEN}\n`, `${TOKEN} x`, `${TOKEN}"`, "a".repeat(513), `${TOKEN}\0`, undefined as unknown as string, 42 as unknown as string]) {
    assert.throws(() => githubAuthEnv(bad), /Token/, JSON.stringify(bad));
  }
});

test("tokenGitRunner: git sieht den Header, das Token steht in keinem Argument und in keiner Datei; lokale Klone funktionieren weiter", () => {
  const dir = tmp();
  try {
    const home = join(dir, "home"); mkdirSync(home);
    const run = tokenGitRunner(home, TOKEN);
    const r = run(["config", "--get", "http.https://github.com/.extraheader"]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.startsWith("Authorization: basic "));
    // lokaler Klon (file) bleibt erlaubt, und die Konfiguration des Klons enthält das Token nicht
    const src = join(dir, "src"); mkdirSync(src);
    const g = (cwd: string, ...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null" } });
    assert.equal(g(src, "init", "-q", "-b", "main").status, 0);
    writeFileSync(join(src, "a"), "x"); g(src, "add", "-A"); assert.equal(g(src, "commit", "-q", "-m", "m").status, 0);
    const dst = join(dir, "dst");
    const c = run(["clone", "--bare", "--quiet", "--template=", src, dst]);
    assert.equal(c.status, 0, c.stderr);
    assert.ok(!readFileSync(join(dst, "config"), "utf8").includes(TOKEN));
    assert.ok(!readFileSync(join(dst, "config"), "utf8").toLowerCase().includes("authorization"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("tokenGitRunner: ohne gültiges Token entsteht gar kein Runner (fail-closed)", () => {
  assert.throws(() => tokenGitRunner(tmpdir(), ""), /Token/);
});

// ---------- chownTree ----------

test("chownTree: fasst jede Datei per lchown an, folgt keinem Symlink (auch nicht auf Verzeichnisse), prüft die UID", () => {
  const calls: string[] = [];
  const tree: Record<string, string[] | "file" | "link"> = {
    "/j": ["a", "d", "l", "dead"], "/j/a": "file", "/j/d": ["x"], "/j/d/x": "file", "/j/l": "link", "/j/dead": "link",
  };
  const n = chownTree("/j", 1001, {
    lchown: (p, u, g) => { calls.push(`${p}:${u}:${g}`); },
    isDir: (p) => Array.isArray(tree[p]),
    readdir: (p) => tree[p] as string[],
  });
  assert.equal(n, 6);
  assert.deepEqual([...calls].sort(), ["/j:1001:1001", "/j/a:1001:1001", "/j/d:1001:1001", "/j/d/x:1001:1001", "/j/dead:1001:1001", "/j/l:1001:1001"].sort());
  for (const uid of [0, 999, 70000, 1.5, NaN, -1]) assert.throws(() => chownTree("/j", uid, { lchown: () => {}, isDir: () => false, readdir: () => [] }), /UID/, String(uid));
  assert.throws(() => chownTree("/j", 1001, { lchown: () => { throw new Error("EPERM"); }, isDir: () => false, readdir: () => [] }), /EPERM/);
});

test("chownTree (echt): Symlink auf ein Verzeichnis außerhalb wird nicht betreten, hängende Symlinks stören nicht", { skip: (process.getuid?.() ?? 0) < 1000 ? "braucht eine nicht privilegierte UID" : false }, () => {
  const dir = tmp();
  try {
    const job = join(dir, "job"), out = join(dir, "outside");
    mkdirSync(join(job, "sub"), { recursive: true }); mkdirSync(out);
    writeFileSync(join(job, "sub", "f"), "x"); writeFileSync(join(out, "secret"), "y");
    symlinkSync(out, join(job, "link")); symlinkSync(join(dir, "gibt-es-nicht"), join(job, "dead"));
    const seen: string[] = [];
    const uid = process.getuid!();
    const n = chownTree(job, uid, { lchown: (p, u, g) => { seen.push(p); require_lchown(p, u, g); }, isDir: (p) => { try { return require_isdir(p); } catch { return false; } }, readdir: (p) => require_readdir(p) });
    assert.ok(n >= 5);
    assert.ok(!seen.some((p) => p.startsWith(out)), "nichts außerhalb des Job-Verzeichnisses");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
import { lchownSync as require_lchown, lstatSync as _lstat, readdirSync as require_readdir } from "node:fs";
const require_isdir = (p: string) => _lstat(p).isDirectory();

// ---------- dockerExec ----------

function withDockerShim(script: string, fn: () => Promise<void>) {
  const dir = tmp();
  const bin = join(dir, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "docker"), `#!/bin/bash\n${script}\n`); chmodSync(join(bin, "docker"), 0o755);
  const old = process.env.PATH;
  process.env.PATH = `${bin}:${old}`;
  return fn().finally(() => { process.env.PATH = old; rmSync(dir, { recursive: true, force: true }); });
}

test("dockerExec: Ausgabe und Exit-Code, ohne Shell (Sonderzeichen in Argumenten bleiben Argumente)", () => withDockerShim(
  `printf '%s|' "$@"; echo; echo fehler >&2; exit 3`, async () => {
    const r = await dockerExec(["ps", "a b; rm -rf /", "$(x)"]);
    assert.equal(r.status, 3);
    assert.equal(r.stdout.trim(), "ps|a b; rm -rf /|$(x)|");
    assert.equal(r.stderr.trim(), "fehler");
    assert.ok(!r.timedOut);
  }));

test("dockerExec: Zeitlimit beendet den Prozess hart und meldet timedOut", () => withDockerShim(`sleep 30`, async () => {
  const t0 = Date.now();
  const r = await dockerExec(["wait", "x"], { timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.equal(r.status, null);
  assert.ok(Date.now() - t0 < 5000);
}));

test("dockerExec: fehlendes docker ist ein Fehlerergebnis, keine Ausnahme", async () => {
  const old = process.env.PATH; process.env.PATH = "/nonexistent";
  try { const r = await dockerExec(["ps"]); assert.equal(r.status, null); assert.ok(r.stderr.length > 0); } finally { process.env.PATH = old; }
});

// ---------- buildChainConfig ----------

test("buildChainConfig: Einstellungen übernommen, Zeit auf 45 Minuten begrenzt, Pflichtparameter erforderlich", () => {
  const s = resolveCiFixConfig({ mode: "on", minRunBudgetUsd: 10, maxBundleBytes: 1000, maxCommitsPerAttempt: 3, timeoutMinutes: 120 }, "a/b").settings;
  const c = buildChainConfig(s, 2);
  assert.equal(c.timeoutMinutes, 45);
  assert.deepEqual([c.minRunBudgetUsd, c.maxBundleBytes, c.maxCommitsPerAttempt, c.maxReworks, c.runBudgetUsd, c.issueBudgetUsd], [10, 1000, 3, 2, s.runBudgetUsd, s.issueBudgetUsd]);
  assert.deepEqual(c.policy.denylist, s.pathDenylist);
  assert.deepEqual(c.policy.testPathGlobs, s.testPathGlobs);
  const s2 = resolveCiFixConfig({ mode: "dry-run" }, "a/b").settings;
  assert.throws(() => buildChainConfig(s2, 2), /Pflichtparameter/);
  assert.equal(buildChainConfig({ ...s, timeoutMinutes: 20 }, 2).timeoutMinutes, 20);
});

// ---------- recoverAtStart ----------

function memLedger(text: string | null = null): LedgerIO & { text: () => string | null } {
  let t = text;
  return { read: () => t, append: (l) => { t = (t ?? "") + (l.endsWith("\n") ? l : `${l}\n`); }, text: () => t };
}

function fakeDocker(containers: string[], opts: { psFails?: boolean; rmFails?: boolean } = {}) {
  const calls: string[][] = [];
  const exec: DockerExec = async (args) => {
    calls.push([...args]);
    if (args[0] === "ps") return opts.psFails ? { status: 1, stdout: "", stderr: "daemon down" } : { status: 0, stdout: containers.join("\n") + "\n", stderr: "" };
    if (args[0] === "rm") return { status: opts.rmFails ? 1 : 0, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { exec, calls };
}

test("Recovery beim Start: guarded-Container beenden und entfernen, offene Reservierungen als verloren abrechnen, Verzeichnisse löschen", async () => {
  const dir = tmp();
  try {
    const mountRoot = join(dir, "guarded"), hostRoot = join(dir, "guarded-host");
    for (const d of [join(mountRoot, "sf-run-aaa"), join(hostRoot, "sf-host-aaa"), join(mountRoot, "scenarios")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(mountRoot, "sf-run-aaa", "x"), "x");
    const ledger = memLedger();
    const res = reserveRun(ledger, { repo: "a/b", issue: 5, kind: "attempt", runBudgetUsd: 100, taskBudgetUsd: 300, minRunBudgetUsd: 10, id: "run1" } as never);
    assert.ok((res as { ok: boolean }).ok, JSON.stringify(res));
    const docker = fakeDocker(["sf-a-b-5", "böse; name", "sf-a-b-6"]);
    const logs: { event: string; data?: Record<string, unknown> }[] = [];
    const out = await recoverAtStart({ docker: docker.exec, ledger, roots: [mountRoot, hostRoot], log: (event, data) => { logs.push({ event, data }); } });
    assert.equal(out.containers, 2);
    assert.equal(out.settled, 1);
    assert.equal(out.dirs, 2);
    assert.equal(out.errors, 1, "der ungültige Name wird übersprungen und gezählt");
    assert.deepEqual(docker.calls.filter((c) => c[0] === "kill").map((c) => c[1]), ["sf-a-b-5", "sf-a-b-6"]);
    assert.deepEqual(docker.calls.filter((c) => c[0] === "rm").map((c) => c.slice(1)), [["-f", "sf-a-b-5"], ["-f", "sf-a-b-6"]]);
    assert.deepEqual(docker.calls[0].slice(0, 4), ["ps", "-a", "--filter", "label=sf.guarded=1"]);
    assert.ok(!existsSync(join(mountRoot, "sf-run-aaa")) && !existsSync(join(hostRoot, "sf-host-aaa")));
    assert.ok(existsSync(join(mountRoot, "scenarios")), "fremde Verzeichnisse bleiben");
    const parsed = parseLedger(ledger.text());
    assert.ok(parsed.ok);
    if (parsed.ok) {
      const t = taskLedger(parsed.entries, "a/b", 5);
      assert.equal(t.openUsd, 0, "nichts bleibt offen");
      assert.ok(t.settledUsd >= 100, "voll abgerechnet (verloren zählt voll)");
      assert.ok(parsed.entries.some((e) => e.type === "settle" && e.basis === "lost"));
    }
    // zweiter Lauf: nichts mehr zu tun
    const again = await recoverAtStart({ docker: fakeDocker([]).exec, ledger, roots: [mountRoot, hostRoot], log: () => {} });
    assert.deepEqual([again.containers, again.settled, again.dirs, again.errors], [0, 0, 0, 0]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Recovery beim Start: fällt docker aus, werden Ledger und Verzeichnisse trotzdem bereinigt; der Fehler wird gezählt, nie geworfen", async () => {
  const dir = tmp();
  try {
    const root = join(dir, "g"); mkdirSync(join(root, "sf-run-z"), { recursive: true });
    const ledger = memLedger();
    reserveRun(ledger, { repo: "a/b", issue: 5, kind: "attempt", runBudgetUsd: 100, taskBudgetUsd: 300, minRunBudgetUsd: 10, id: "run2" } as never);
    const out = await recoverAtStart({ docker: fakeDocker([], { psFails: true }).exec, ledger, roots: [root], log: () => {} });
    assert.equal(out.errors, 1); assert.equal(out.settled, 1); assert.equal(out.dirs, 1);
    const thrower: DockerExec = async () => { throw new Error("boom"); };
    await assert.doesNotReject(recoverAtStart({ docker: thrower, ledger: memLedger(), roots: [root], log: () => {} }));
    const bad = await recoverAtStart({ docker: fakeDocker([]).exec, ledger: memLedger("kein json\n"), roots: [root], log: () => {} });
    assert.equal(bad.errors, 1, "ein unlesbares Ledger wird gemeldet, nicht still ignoriert");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
