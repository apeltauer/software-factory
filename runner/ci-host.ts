// Automatische CI-Selbstkorrektur: Host-Bausteine für den Betrieb der Stufe `on` (Arbeitspaket 8, Abschnitte 8.3, 7, 12).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// Alles hier ist klein und einzeln testbar; `main.ts` verdrahtet nur. Nichts davon läuft bei `off` oder `dry-run`.
//  - `githubAuthEnv` / `tokenGitRunner`: das Token des Hosts für Klon und Push. Es steht NUR in der Umgebung des git-Prozesses
//    (`GIT_CONFIG_COUNT`), nie in Argumenten, nie in der Konfiguration eines Klons, nie im Container (S-02, S-04).
//  - `chownTree`: Besitzer des frischen Job-Verzeichnisses (UID des Containers), folgt nie Symlinks.
//  - `dockerExec`: die echte `docker`-CLI für `dockerCli` (Zeitlimit, kein Shell).
//  - `buildChainConfig`: Einstellungen → `ChainConfig`, fail-closed bei fehlenden Pflichtparametern.
//  - `recoverAtStart`: nach einem Runner-Neustart sind geschützte Container und Verzeichnisse verwaist (L-04, S-03, F-18).

import { spawn } from "node:child_process";
import { lchownSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { GUARDED_TIMEOUT_MINUTES, sweepOrphanDirs, type ChainConfig, type DockerExec } from "./ci-chain.ts";
import type { CiFixSettings } from "./ci-fix.ts";
import { makeGitRunner, type GitRunner } from "./ci-git.ts";
import { settleLostRuns, type LedgerIO } from "./ci-ledger.ts";

// ---------- Token für git ----------

const TOKEN_RE = /^[A-Za-z0-9_\-.~+\/=]{8,512}$/;

/**
 * Umgebung für einen git-Prozess, der github.com per HTTPS erreichen darf. Das Token steht als HTTP-Header in `GIT_CONFIG_*`
 * (Umgebung des Prozesses), nicht in der Kommandozeile und nicht in einer Datei. Der Header gilt nur für `https://github.com/`.
 */
export function githubAuthEnv(token: string): Record<string, string> {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) throw new Error("githubAuthEnv: Token fehlt oder hat ein ungültiges Format");
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_ALLOW_PROTOCOL: "https:file",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `Authorization: basic ${basic}`,
  };
}

/** Der gehärtete git-Runner (`makeGitRunner`) mit dem Token des Hosts in der Umgebung jedes Aufrufs */
export function tokenGitRunner(home: string, token: string, defaults?: { timeoutMs?: number }): GitRunner {
  const auth = githubAuthEnv(token);
  const base = makeGitRunner(home, defaults);
  return (args, opts = {}) => base(args, { ...opts, env: { ...opts.env, ...auth } });
}

// ---------- Besitzer des Job-Verzeichnisses ----------

export type ChownOps = {
  lchown: (path: string, uid: number, gid: number) => void;
  readdir: (path: string) => string[];
  isDir: (path: string) => boolean;
};
const realChownOps: ChownOps = {
  lchown: (p, u, g) => lchownSync(p, u, g),
  readdir: (p) => readdirSync(p),
  isDir: (p) => lstatSync(p).isDirectory(), // lstat: ein Symlink auf ein Verzeichnis ist KEIN Verzeichnis
};

/** Setzt Besitzer und Gruppe rekursiv auf `uid`. Folgt nie Symlinks (`lchown`, `lstat`). Wirft bei Fehlern (fail-closed). */
export function chownTree(dir: string, uid: number, ops: ChownOps = realChownOps): number {
  if (!Number.isInteger(uid) || uid < 1000 || uid > 65533) throw new Error("chownTree: ungültige UID");
  let n = 0;
  const walk = (p: string) => {
    ops.lchown(p, uid, uid); n++;
    if (ops.isDir(p)) for (const name of ops.readdir(p)) walk(join(p, name));
  };
  walk(dir);
  return n;
}

// ---------- docker ----------

/** Die echte `docker`-CLI. Kein Shell, Zeitlimit mit Kill, Umgebung des Runners, bei Bedarf ergänzt um `opts.env` (der Claude-Zugang kommt per `-e NAME` aus ihr, nie als Wert auf der Kommandozeile). */
export const dockerExec: DockerExec = (args, opts = {}) => new Promise((resolve) => {
  const child = spawn("docker", [...args], { stdio: ["ignore", "pipe", "pipe"], env: opts.env ? { ...process.env, ...opts.env } : process.env });
  let out = "", err = "", timedOut = false, done = false;
  const cap = (s: string, chunk: Buffer) => (s.length < 32 * 1024 * 1024 ? s + chunk.toString("utf8") : s);
  child.stdout.on("data", (c: Buffer) => { out = cap(out, c); });
  child.stderr.on("data", (c: Buffer) => { err = cap(err, c); });
  const finish = (status: number | null, extra = "") => {
    if (done) return; done = true; if (timer) clearTimeout(timer);
    resolve({ status: timedOut ? null : status, stdout: out, stderr: err + extra, ...(timedOut ? { timedOut: true } : {}) });
  };
  // Zeitlimit: hart beenden und sofort antworten. Ein Enkelprozess, der die Pipes offen hält, darf das Ergebnis nicht aufhalten.
  const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; child.kill("SIGKILL"); child.stdout.destroy(); child.stderr.destroy(); finish(null); }, opts.timeoutMs) : undefined;
  child.on("error", (e) => finish(null, String(e)));
  child.on("close", (code) => finish(code));
});

// ---------- Konfiguration der Kette ----------

/** Einstellungen → Kettenkonfiguration. Wirft, wenn ein Pflichtparameter fehlt (die Stufe `on` ist dann ohnehin nicht wirksam). */
export function buildChainConfig(s: CiFixSettings, maxReworks: number): ChainConfig {
  if (s.minRunBudgetUsd === undefined || s.maxBundleBytes === undefined || s.maxCommitsPerAttempt === undefined) {
    throw new Error("buildChainConfig: Pflichtparameter fehlen (minRunBudgetUsd, maxBundleBytes, maxCommitsPerAttempt)");
  }
  return {
    runBudgetUsd: s.runBudgetUsd, issueBudgetUsd: s.issueBudgetUsd, minRunBudgetUsd: s.minRunBudgetUsd,
    timeoutMinutes: Math.min(s.timeoutMinutes, GUARDED_TIMEOUT_MINUTES),
    maxBundleBytes: s.maxBundleBytes, maxCommitsPerAttempt: s.maxCommitsPerAttempt, maxReworks,
    policy: { denylist: s.pathDenylist, testPathGlobs: s.testPathGlobs },
  };
}

// ---------- Recovery beim Start ----------

export type RecoverDeps = {
  docker: DockerExec;
  ledger: LedgerIO;
  /** Wurzeln der Job- und Host-Verzeichnisse (`mountRoot`, `hostRoot`) */
  roots: readonly string[];
  log: (event: string, data?: Record<string, unknown>) => void;
};

/**
 * Nach einem Neustart gibt es keine laufende Kette mehr: Alle Container mit `sf.guarded=1` gehören zu Ketten, die niemand mehr
 * auswertet, also werden sie beendet und entfernt. Offene Reservierungen im Ledger gelten als verloren (voll abgerechnet, L-11),
 * und alle `sf-run-*`/`sf-host-*`-Verzeichnisse werden gelöscht (S-03). Wirft nie; Fehler werden geloggt. Gibt die Zähler zurück.
 */
export async function recoverAtStart(d: RecoverDeps): Promise<{ containers: number; settled: number; dirs: number; errors: number }> {
  let errors = 0, containers = 0;
  try {
    const ls = await d.docker(["ps", "-a", "--filter", "label=sf.guarded=1", "--format", "{{.Names}}"], { timeoutMs: 60_000 });
    if (ls.status !== 0) throw new Error(`docker ps: ${ls.stderr.slice(0, 200)}`);
    for (const name of ls.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) { d.log("ci:recover-skip", { name: name.slice(0, 40) }); errors++; continue; }
      await d.docker(["kill", name], { timeoutMs: 30_000 });
      const rm = await d.docker(["rm", "-f", name], { timeoutMs: 30_000 });
      if (rm.status === 0) containers++; else { errors++; d.log("ci:recover-error", { what: "rm", name }); }
    }
  } catch (e) { errors++; d.log("ci:recover-error", { what: "docker", error: String(e).slice(0, 200) }); }
  let settled = 0;
  const s = settleLostRuns(d.ledger, new Set());
  settled = s.settled.length;
  if (s.error) { errors++; d.log("ci:recover-error", { what: "ledger", error: s.error.slice(0, 200) }); }
  const dirs = sweepOrphanDirs(d.roots, new Set()).length;
  d.log("ci:recovered", { containers, settled, dirs, errors });
  return { containers, settled, dirs, errors };
}
