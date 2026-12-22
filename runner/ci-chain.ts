// Automatische CI-Selbstkorrektur: die geschützte Kette (Guarded Chain) als Host-Pipeline (Arbeitspaket 7, Abschnitte 5.2, 7, 8, ADR 0016).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// Ablauf je Lauf (Bau oder Abnahme), alles auf dem HOST und fail-closed (S-11):
//   frisches, isoliertes Arbeitsverzeichnis → Host-Klon → menschlicher Vorrang → PR und Remote-Head (S-16 Nachweis 1) → Ledger-Reservierung →
//   tokenloser, gehärteter Container (`buildDockerArgs`, ein Aufruf, Zeitlimit) → Aufräumen des Containers → Auswertung (Bundle, Bericht,
//   Attestierung, `.git`-Zustand) → Abrechnung im Ledger → nur für den Bau: Pre-Push-Prüfung, Fast-Forward-Push, Nachprüfung des Remote-Heads.
// Die Kette: Bau (H0 → H1, gepusht) → unabhängige Abnahme auf H1 → bei `rework` geschützter Rework (H1 → H2) → Abnahme auf H2 … höchstens `maxReworks`.
//
// Dieses Modul ist REIN: Docker, GitHub, Ledger-Datei, Uhr und Klon-URL kommen als Abhängigkeiten herein. Es ist nicht in `main.ts` eingehängt
// (`ciFix=on` bleibt unmöglich, Arbeitspaket 8 verdrahtet es). Tests nutzen temporäre lokale Git-Repositories und einen simulierten Container.

import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { buildDockerArgs, guardedArgsViolations } from "./ci-docker.ts";
import { parseResultEvents, reserveRun, settleRun, type LedgerIO, type RunFacts } from "./ci-ledger.ts";
import { CheckFailed, gitMust, makeGitRunner, type GitRunner } from "./ci-git.ts";
import { verifyBundle, readRegularFile, type BundleOk } from "./ci-bundle.ts";
import { checkPrAndHead, fetchRemoteHead, prePushCheck, pushFastForward, verifyRemoteHead } from "./ci-prepush.ts";
import { readReport, type ReportState, type ValidReport } from "./ci-report.ts";
import { checkAttest, checkGitStateAfterRun } from "./ci-attest.ts";
import { sanitizeForLog, sanitizeText } from "./ci-sanitize.ts";
import type { PathPolicy } from "./ci-paths.ts";
import type { CiAbortReason, CiMarker } from "./ci-markers.ts";
import type { CiGh } from "./ci-review.ts";

const SHA_RE = /^[0-9a-f]{40}$/;
export type ChainPhase = "build" | "accept";
export type ChainMode = "ci-fix" | "rework" | "accept";

/** Verzeichnis- und Dateinamen im Job-Verzeichnis (Vertrag mit dem Entrypoint, Arbeitspaket 8) */
export const CHAIN_FILES = {
  runJson: ".factory/in/run.json",
  taskText: ".factory/in/task.md",
  report: ".factory/out/result.json",
  bundle: ".factory/out/candidate.bundle",
  claudeJsonl: ".factory/out/claude.jsonl",
} as const;

export const GUARDED_TIMEOUT_MINUTES = 45;
const MAX_JSONL_BYTES = 16 * 1024 * 1024;

// ---------- Container ----------

/** Alles, was die Kette mit Docker tut. Der Aufrufer liefert die echte Implementierung (`dockerCli`) oder in Tests eine Simulation. */
export type ContainerRunner = {
  start(args: string[]): Promise<void>;
  /** Wartet höchstens `timeoutMs`. `timedOut: true` heißt: der Container läuft noch. */
  wait(name: string, timeoutMs: number): Promise<{ timedOut: boolean; exitCode: number | null }>;
  logs(name: string): Promise<string>;
  kill(name: string): Promise<void>;
  remove(name: string): Promise<void>;
};

export type DockerExec = (args: string[], opts?: { timeoutMs?: number; env?: Record<string, string> }) => Promise<{ status: number | null; stdout: string; stderr: string; timedOut?: boolean }>;

/** Echte Implementierung über die `docker`-CLI. Wird in Tests nur mit einem Fake-`exec` geprüft (kein echter Docker-Aufruf). */
export function dockerCli(exec: DockerExec): ContainerRunner {
  const must = async (args: string[], what: string, opts?: { timeoutMs?: number }) => {
    const r = await exec(args, opts);
    if (r.status !== 0) throw new Error(`docker ${what} fehlgeschlagen (${r.status}): ${String(r.stderr).slice(0, 200)}`);
    return r;
  };
  return {
    async start(args) { if (args[0] !== "run") throw new Error("docker start: erwartet run-Argumente"); await must(args, "run"); },
    async wait(name, timeoutMs) {
      const r = await exec(["wait", name], { timeoutMs });
      if (r.timedOut) return { timedOut: true, exitCode: null };
      if (r.status !== 0) throw new Error(`docker wait fehlgeschlagen: ${String(r.stderr).slice(0, 200)}`);
      const code = Number(String(r.stdout).trim());
      return { timedOut: false, exitCode: Number.isInteger(code) ? code : null };
    },
    async logs(name) { const r = await must(["logs", name], "logs"); return String(r.stdout); },
    async kill(name) { await exec(["kill", name]); },
    async remove(name) { await exec(["rm", "-f", name]); },
  };
}

// ---------- Konfiguration und Abhängigkeiten ----------

export type ChainConfig = {
  runBudgetUsd: number;
  issueBudgetUsd: number;
  minRunBudgetUsd: number;
  /** Zeit je Run in Minuten; die Kette erlaubt höchstens 45 (L-04) */
  timeoutMinutes: number;
  maxBundleBytes: number;
  maxCommitsPerAttempt: number;
  /** Rework-Läufe je Kette (Startwert 2) */
  maxReworks: number;
  policy: PathPolicy;
};

export type HumanGate = () => Promise<"clear" | "human" | "unknown">;

export type ChainDeps = {
  gh: CiGh;
  ledger: LedgerIO;
  container: ContainerRunner;
  /** Verzeichnis, unter dem die frischen Job-Verzeichnisse liegen und das als Mount-Wurzel gilt (Agent-Container sehen nur ihr Job-Verzeichnis) */
  mountRoot: string;
  /** Nur für den Host: vertrauenswürdige Klone und Prüf-Klone. Darf sich nicht mit `mountRoot` überschneiden. */
  hostRoot: string;
  scenariosDir: string;
  /** URL, aus der der Host klont (frisch je Lauf) */
  cloneUrl: string;
  /** Ziel des Pushes; Standard: `cloneUrl` */
  pushUrl?: string;
  /** Erlaubte Push-URLs; Standard in `buildPushArgs`: nur GitHub über HTTPS */
  allowedPushUrl?: RegExp;
  image: string;
  limits: readonly string[];
  authVar: string;
  /** Namen weiterer Umgebungsvariablen (nur `ANTHROPIC_BASE_URL`), siehe `buildDockerArgs` */
  extraEnv?: readonly string[];
  model: string;
  workflow: string;
  repo: string;
  issue: number;
  uid: number;
  /** Besitzer des Job-Verzeichnisses setzen (chown); in Tests optional */
  prepareOwner?: (dir: string, uid: number) => void;
  /** Frische Bewertung der Kommentare (S-12 Invariante 4). Ohne Angabe wird die Kette nicht gestartet (fail-closed). */
  humanGate: HumanGate;
  newRunId: () => string;
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
  /** Eigener Git-Runner (Tests); Standard: gehärteter Runner mit eigenem HOME je Lauf */
  git?: (home: string) => GitRunner;
};

export type RunSummary = {
  runId: string; phase: ChainPhase; mode: ChainMode; base: string; flagUsd: number | null; settledUsd?: number; basis?: string; outcome: string;
};

export type ChainOutcome =
  | { kind: "done"; verdict: "accepted" | "unresolved"; head: string; reworks: number; runs: RunSummary[] }
  | { kind: "exhausted"; scope: "cycle"; head: string; reworks: number; runs: RunSummary[] }
  | { kind: "aborted"; reason: CiAbortReason; code: string; detail: string; head: string; pushedHead?: string; runs: RunSummary[] };

/** Der CI-Marker zum Ergebnis, immer mit der vom HOST bekannten SHA (S-16 Nachweis 6) */
export function outcomeMarker(o: ChainOutcome): CiMarker {
  if (o.kind === "aborted") return { kind: "aborted", reason: o.reason, sha: o.head };
  if (o.kind === "exhausted") return { kind: "exhausted", scope: o.scope };
  return { kind: o.verdict, sha: o.head };
}

class Abort extends Error {
  reason: CiAbortReason; code: string; pushedHead?: string;
  constructor(reason: CiAbortReason, code: string, detail: string, pushedHead?: string) { super(detail); this.reason = reason; this.code = code; this.pushedHead = pushedHead; }
}

const checkReasonOf = (e: CheckFailed): CiAbortReason => (e.reason === "stale" ? "stale" : e.reason === "no-commit" ? "no-commit" : e.reason === "question" ? "question" : e.reason === "schema" ? "schema" : "check");

/** Ein Pfad im Job-Verzeichnis, dessen Verzeichnis nicht per Symlink aus dem Job-Verzeichnis herausführt */
export function safeAgentPath(jobDir: string, rel: string): string {
  const full = join(jobDir, rel);
  const realJob = realpathSync(jobDir);
  let parent: string;
  try { parent = realpathSync(dirname(full)); } catch { throw new CheckFailed("unreadable", `${rel}: Verzeichnis fehlt`); }
  const r = relative(realJob, parent);
  if (r.startsWith("..") || r.startsWith(sep)) throw new CheckFailed("unreadable", `${rel}: führt aus dem Job-Verzeichnis heraus`);
  return full;
}

const isRegularFile = (p: string) => { try { return lstatSync(p).isFile(); } catch { return false; } };

// ---------- Verwaiste Verzeichnisse (S-03, S-15) ----------

export const RUN_DIR_PREFIX = "sf-run-";
export const HOST_DIR_PREFIX = "sf-host-";

/** Löscht Job- und Host-Verzeichnisse, die zu keinem laufenden Lauf gehören. Folgt nie Symlinks. Gibt die gelöschten Namen zurück. */
export function sweepOrphanDirs(roots: readonly string[], liveRunIds: ReadonlySet<string>): string[] {
  const removed: string[] = [];
  for (const root of roots) {
    let entries: string[];
    try { entries = readdirSync(root); } catch { continue; }
    for (const name of entries) {
      const id = name.startsWith(RUN_DIR_PREFIX) ? name.slice(RUN_DIR_PREFIX.length) : name.startsWith(HOST_DIR_PREFIX) ? name.slice(HOST_DIR_PREFIX.length) : null;
      if (id === null || liveRunIds.has(id)) continue;
      const full = join(root, name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) rmSync(full, { force: true });
        else rmSync(full, { recursive: true, force: true });
        removed.push(name);
      } catch { /* best effort; beim nächsten Start erneut */ }
    }
  }
  return removed;
}

/** Container, die das Zeitlimit überschritten haben. Nur Container mit dem Label `sf.guarded=1` (L-04, U-06). Rein. */
export function overdueGuardedRuns(containers: readonly { name: string; labels: Readonly<Record<string, string>>; startedAtMs: number }[], nowMs: number, limitMs = GUARDED_TIMEOUT_MINUTES * 60_000): string[] {
  return containers.filter((c) => c.labels["sf.guarded"] === "1" && Number.isFinite(c.startedAtMs) && nowMs - c.startedAtMs > limitMs).map((c) => c.name);
}

// ---------- Konfigurationsprüfung ----------

function validateConfig(cfg: ChainConfig, deps: ChainDeps): void {
  const pos = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
  const bad = (m: string): never => { throw new Abort("check", "invalid-config", m); };
  if (!pos(cfg?.runBudgetUsd) || !pos(cfg.issueBudgetUsd) || !pos(cfg.minRunBudgetUsd)) bad("Budget-Parameter fehlen oder sind ungültig");
  if (!Number.isInteger(cfg.timeoutMinutes) || cfg.timeoutMinutes <= 0 || cfg.timeoutMinutes > GUARDED_TIMEOUT_MINUTES) bad("Zeitlimit fehlt oder liegt über 45 Minuten");
  if (!Number.isInteger(cfg.maxBundleBytes) || cfg.maxBundleBytes <= 0 || !Number.isInteger(cfg.maxCommitsPerAttempt) || cfg.maxCommitsPerAttempt <= 0) bad("Bundle-Grenzen fehlen oder sind ungültig");
  if (!Number.isInteger(cfg.maxReworks) || cfg.maxReworks < 0 || cfg.maxReworks > 10) bad("maxReworks ungültig");
  if (!cfg.policy || !Array.isArray(cfg.policy.denylist) || !Array.isArray(cfg.policy.testPathGlobs)) bad("Pfadrichtlinie fehlt");
  if (cfg.runBudgetUsd > cfg.issueBudgetUsd) bad("Run-Budget übersteigt das Task-Budget");
  if (typeof deps.humanGate !== "function") bad("Prüfung auf menschliche Kommentare fehlt");
  if (typeof deps.cloneUrl !== "string" || deps.cloneUrl === "" || deps.cloneUrl.startsWith("-") || /\s/.test(deps.cloneUrl)) bad("Klon-URL ungültig");
  let mount: string, host: string;
  try { mount = realpathSync(deps.mountRoot); host = realpathSync(deps.hostRoot); } catch { return bad("mountRoot oder hostRoot nicht lesbar"); }
  const inside = (a: string, b: string) => { const r = relative(b, a); return r === "" || (!r.startsWith("..") && !r.startsWith(sep)); };
  if (inside(mount, host) || inside(host, mount)) bad("mountRoot und hostRoot überschneiden sich");
}

// ---------- Ein Lauf ----------

type RunContext = { cfg: ChainConfig; deps: ChainDeps; runs: RunSummary[] };
type RunResult =
  | { phase: "build"; pushedHead: string }
  | { phase: "accept"; verdict: Extract<ReportState, "accepted" | "rework" | "unresolved">; findings: string[] };

const event = (c: RunContext, e: Record<string, unknown>) => { try { c.deps.log?.({ ...e, repo: c.deps.repo, issue: c.deps.issue }); } catch { /* Logging darf nie stören */ } };

async function guardedRun(c: RunContext, p: { phase: ChainPhase; mode: ChainMode; base: string; taskText: string }): Promise<RunResult> {
  const { deps, cfg } = c;
  const { repo, issue } = deps;
  const runId = deps.newRunId();
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(runId)) throw new Abort("check", "invalid-run-id", "ungültige Run-Id");
  const summary: RunSummary = { runId, phase: p.phase, mode: p.mode, base: p.base, flagUsd: null, outcome: "started" };
  c.runs.push(summary);
  const name = `sf-guarded-${runId}`.slice(0, 120);
  const jobRoot = join(deps.mountRoot, `${RUN_DIR_PREFIX}${runId}`);
  const hostDir = join(deps.hostRoot, `${HOST_DIR_PREFIX}${runId}`);
  const job = join(jobRoot, "job");
  let reserved = false, settled = false;
  const created: string[] = [];
  let verify: BundleOk | null = null;
  const facts: RunFacts = {};
  const settle = (jsonlText: string | null, logsText: string | null) => {
    if (!reserved || settled) return;
    const res = settleRun(deps.ledger, runId, {
      minRunBudgetUsd: cfg.minRunBudgetUsd, jsonl: parseResultEvents(jsonlText), logs: parseResultEvents(logsText), facts,
    }, deps.now);
    settled = true;
    if (!res.ok) throw new Abort("check", "ledger-settle", `Abrechnung nicht möglich: ${res.reason}`);
    summary.settledUsd = res.amountUsd; summary.basis = res.basis;
  };

  try {
    // ---- frische, isolierte Verzeichnisse (S-03, S-15): niemals wiederverwenden ----
    for (const d of [jobRoot, hostDir]) {
      if (existsSync(d)) throw new Abort("check", "dir-exists", "Arbeitsverzeichnis existiert bereits");
      mkdirSync(d, { mode: 0o700 });
      created.push(d);
    }
    const home = join(hostDir, "home"); mkdirSync(home);
    const git = deps.git ? deps.git(home) : makeGitRunner(home, { timeoutMs: 120_000 });
    const must = (args: string[], code: string, cwd: string) => gitMust(git, args, code, { cwd });

    // ---- Host-Klon in zwei Stufen: vertrauenswürdiges Bare-Repository (nie gemountet), daraus das Job-Verzeichnis ----
    const trusted = join(hostDir, "trusted.git");
    must(["clone", "--bare", "--no-hardlinks", "--quiet", "--template=", deps.cloneUrl, trusted], "clone-failed", hostDir);
    must(["cat-file", "-e", `${p.base}^{commit}`], "base-missing", trusted);
    must(["clone", "--no-hardlinks", "--quiet", "--template=", trusted, job], "clone-failed", hostDir);
    if (p.phase === "build") must(["checkout", "-q", "-B", `factory/${issue}`, p.base], "checkout-failed", job);
    else must(["checkout", "-q", "--detach", p.base], "checkout-failed", job);
    // Der Agent soll keinen Weg zurück zum Remote kennen (nur Absicht, keine Sicherheitsgrenze, S-02)
    must(["remote", "remove", "origin"], "remote-failed", job);
    mkdirSync(join(job, ".git", "info"), { recursive: true });
    writeFileSync(join(job, ".git", "info", "exclude"), ".factory/\n");
    const hostHead = must(["rev-parse", "HEAD"], "rev-parse-failed", job).trim();
    const hostTree = must(["rev-parse", "HEAD^{tree}"], "rev-parse-failed", job).trim();
    if (hostHead !== p.base || !SHA_RE.test(hostTree)) throw new Abort("check", "clone-mismatch", "Host-Klon steht nicht auf H");

    // ---- Vorabprüfung unmittelbar vor dem Start (S-16 Nachweis 1, S-12 Invariante 4, S-07) ----
    const gate = await deps.humanGate().catch(() => "unknown" as const);
    if (gate !== "clear") throw new Abort("check", gate === "human" ? "human-comment" : "human-gate-unknown", "menschlicher Kommentar offen oder Zustand unklar");
    try { await checkPrAndHead(deps.gh, repo, issue, p.base); }
    catch (e) { if (e instanceof CheckFailed) throw new Abort(checkReasonOf(e), e.code, e.message); throw e; }

    // ---- Ledger: Reservierung vor jedem Lauf (L-10) ----
    const reservation = reserveRun(deps.ledger, {
      id: runId, repo, issue, kind: p.mode === "ci-fix" ? "attempt" : "followup", runBudgetUsd: cfg.runBudgetUsd,
      taskBudgetUsd: cfg.issueBudgetUsd, minRunBudgetUsd: cfg.minRunBudgetUsd, now: deps.now,
    });
    if (!reservation.ok) throw new Abort("budget", `ledger-${reservation.reason}`, `Budget: ${reservation.reason}`);
    reserved = true;
    summary.flagUsd = reservation.flagUsd;

    // ---- Eingaben für den Entrypoint (nur Information; der Host verlässt sich nie auf Dateien des Agenten) ----
    mkdirSync(join(job, ".factory", "in"), { recursive: true });
    mkdirSync(join(job, ".factory", "out"), { recursive: true });
    writeFileSync(join(job, CHAIN_FILES.runJson), JSON.stringify({ version: 1, phase: p.phase, mode: p.mode, base: p.base, budgetUsd: reservation.flagUsd }));
    writeFileSync(join(job, CHAIN_FILES.taskText), p.taskText);
    deps.prepareOwner?.(job, deps.uid);

    // ---- Container: tokenlos, gehärtet, ein Aufruf ----
    const args = buildDockerArgs({
      guarded: true, name, repo, issue, phase: p.phase, mode: p.mode, model: deps.model, workflow: deps.workflow, limits: deps.limits,
      authVar: deps.authVar, extraEnv: deps.extraEnv, workDir: job, scenariosDir: deps.scenariosDir, image: deps.image, runId, uid: deps.uid, mountRoot: deps.mountRoot,
    });
    const violations = guardedArgsViolations(args);
    if (violations.length > 0) { facts.crashed = true; throw new Abort("check", "docker-args", `Docker-Argumente verletzen die Härtung: ${violations[0]}`); }
    event(c, { event: "ci_chain_start", run: runId, phase: p.phase, mode: p.mode, flagUsd: reservation.flagUsd });

    let logsText: string | null = null;
    let exitCode: number | null = null;
    try { await deps.container.start(args); }
    catch (e) { facts.crashed = true; throw new Abort("failed", "container-start", `Container nicht gestartet: ${sanitizeForLog(e)}`); }
    try {
      const w = await deps.container.wait(name, cfg.timeoutMinutes * 60_000);
      exitCode = w.exitCode;
      if (w.timedOut) {
        facts.timedOut = true; facts.killed = true;
        await deps.container.kill(name).catch(() => undefined);
      }
    } catch { facts.lost = true; }
    try { logsText = await deps.container.logs(name); } catch { logsText = null; }
    // Der Container ist vor dem Lesen jeder Datei weg: Kein Schreiben mehr, keine Wettlauf-Bedingung
    await deps.container.kill(name).catch(() => undefined);
    await deps.container.remove(name).catch(() => undefined);

    let jsonlText: string | null = null;
    try { jsonlText = readRegularFile(safeAgentPath(job, CHAIN_FILES.claudeJsonl), MAX_JSONL_BYTES, "jsonl-unreadable").toString("utf8"); } catch { jsonlText = null; }

    if (facts.timedOut) { settle(jsonlText, logsText); throw new Abort("timeout", "timeout", `Zeitlimit von ${cfg.timeoutMinutes} Minuten überschritten`); }
    if (facts.lost) { settle(jsonlText, logsText); throw new Abort("lost", "container-lost", "Container verloren"); }
    if (exitCode !== 0) { facts.crashed = true; settle(jsonlText, logsText); throw new Abort("failed", "exit-code", `Container endete mit ${exitCode}`); }

    // ---- Auswertung ----
    let result: RunResult | null = null;
    let pending: Abort | null = null;
    try {
      if (p.phase === "build") {
        const bundlePath = join(job, CHAIN_FILES.bundle);
        let bundleSafe: string | null = null;
        try { const sp = safeAgentPath(job, CHAIN_FILES.bundle); if (isRegularFile(sp)) bundleSafe = sp; } catch { bundleSafe = null; }
        let vErr: Abort | null = null;
        if (bundleSafe) {
          const v = verifyBundle({
            bundlePath, agentDir: job, trustedRepo: trusted, baseSha: p.base, maxBundleBytes: cfg.maxBundleBytes,
            maxCommitsPerAttempt: cfg.maxCommitsPerAttempt, policy: cfg.policy, workRoot: join(hostDir), git: undefined,
          });
          if (v.ok) verify = v; else vErr = new Abort(v.reason === "no-commit" ? "no-commit" : "check", v.code, v.detail);
        }
        const rep = readReport(join(safeAgentPath(job, CHAIN_FILES.report)), "build", verify ? verify.candidate : p.base);
        if (!rep.ok) {
          if (rep.reason === "schema") facts.schemaViolation = true;
          throw new Abort(rep.reason === "question" ? "question" : rep.reason === "schema" ? "schema" : "check", rep.code, rep.detail);
        }
        if (rep.report.state === "failed") throw new Abort("failed", "agent-failed", "Bau meldet failed");
        if (!bundleSafe) throw new Abort("no-commit", "no-bundle", "Bau meldet built, aber es gibt kein Bundle");
        if (vErr) throw vErr;
        result = { phase: "build", pushedHead: "" };
      } else {
        // Nachweise der Abnahme (S-16): Attestierung, Zustand von .git
        facts.attestationRequired = true;
        const att = checkAttest(logsText, { head: hostHead, tree: hostTree });
        let gitStateOk = true, gitStateDetail = "";
        try { checkGitStateAfterRun(job, p.base); } catch (e) { gitStateOk = false; gitStateDetail = e instanceof CheckFailed ? e.message : String(e); }
        facts.attestationOk = att.ok && gitStateOk;
        if (!att.ok) throw new Abort("attest", att.code, att.detail);
        if (!gitStateOk) throw new Abort("attest", "git-state", gitStateDetail);
        const rep = readReport(safeAgentPath(job, CHAIN_FILES.report), "accept", p.base);
        if (!rep.ok) {
          if (rep.reason === "schema") facts.schemaViolation = true;
          throw new Abort(rep.reason === "question" ? "question" : rep.reason === "schema" ? "schema" : "check", rep.code, rep.detail);
        }
        const r: ValidReport = rep.report;
        if (r.state === "failed") throw new Abort("failed", "agent-failed", "Abnahme meldet failed");
        if (r.state !== "accepted" && r.state !== "rework" && r.state !== "unresolved") throw new Abort("schema", "state", "unerwarteter Zustand");
        result = { phase: "accept", verdict: r.state, findings: r.findings.map((f) => sanitizeText(f, { maxChars: 500, maxLines: 5 })) };
      }
    } catch (e) { pending = e instanceof Abort ? e : e instanceof CheckFailed ? new Abort(checkReasonOf(e), e.code, e.message) : new Abort("check", "exception", sanitizeForLog(e)); }

    // ---- Abrechnung vor jeder Wirkung nach außen ----
    settle(jsonlText, logsText);
    if (pending) throw pending;

    // ---- Abnahme: Verarbeitung nur, wenn der Remote-Head noch H ist (F-14.3 Schritt 4, S-16 Nachweis 5) ----
    if (result!.phase === "accept") {
      let head: string;
      try { head = await fetchRemoteHead(deps.gh, repo, issue); } catch (e) { throw new Abort("check", "api-error", e instanceof CheckFailed ? e.message : sanitizeForLog(e)); }
      if (head !== p.base) throw new Abort("stale", "head-moved", "der Remote-Head ist nicht mehr H, das Verdict ist stale");
      summary.outcome = `accept:${result!.verdict}`;
      return result!;
    }

    // ---- Bau: letzte Prüfung, Push, Nachprüfung (8.3 Schritte 5 bis 7) ----
    const vb = verify!;
    const gate2 = await deps.humanGate().catch(() => "unknown" as const);
    if (gate2 !== "clear") throw new Abort("check", gate2 === "human" ? "human-comment" : "human-gate-unknown", "menschlicher Kommentar offen oder Zustand unklar vor dem Push");
    const pre = await prePushCheck({ repo, issue, baseSha: p.base, candidate: vb.candidate, cloneDir: vb.cloneDir, gh: deps.gh, git });
    if (!pre.ok) throw new Abort(pre.reason === "stale" ? "stale" : pre.reason === "no-commit" ? "no-commit" : "check", pre.code, pre.detail);
    const push = pushFastForward(git, { cloneDir: vb.cloneDir, remoteUrl: deps.pushUrl ?? deps.cloneUrl, candidate: vb.candidate, issue, allowedUrl: deps.allowedPushUrl });
    if (!push.ok) throw new Abort("push", push.code, sanitizeForLog(push.detail));
    const post = await verifyRemoteHead(deps.gh, { repo, issue, candidate: vb.candidate });
    if (!post.ok) throw new Abort("push", post.code, post.detail, vb.candidate);
    summary.outcome = "pushed";
    event(c, { event: "ci_chain_pushed", run: runId, head: vb.candidate });
    return { phase: "build", pushedHead: vb.candidate };
  } catch (e) {
    // Fail-closed: Jede unerwartete Ausnahme ist ein Abbruch. Eine offene Reservierung wird nie stillschweigend freigegeben.
    if (reserved && !settled) { facts.crashed = true; try { settle(null, null); } catch { /* bleibt offen und zählt voll weiter */ } }
    const a = e instanceof Abort ? e : e instanceof CheckFailed ? new Abort(checkReasonOf(e), e.code, e.message) : new Abort("check", "exception", sanitizeForLog(e));
    if (summary.outcome === "started") summary.outcome = `aborted:${a.reason}`;
    event(c, { event: "ci_chain_aborted", run: runId, reason: a.reason, code: a.code });
    throw a;
  } finally {
    try { verify?.dispose(); } catch { /* best effort */ }
    for (const d of created) { try { rmSync(d, { recursive: true, force: true }); } catch { /* wird beim Start aufgeräumt */ } }
    try { await deps.container.remove(name); } catch { /* best effort */ }
  }
}

// ---------- Die Kette ----------

/**
 * Führt die geschützte Kette für einen Issue aus: Bau auf `head`, Abnahme auf dem gepushten Commit, bei `rework` geschützter Rework
 * (zählt gegen `maxReworks`). Wirft nie: Jeder Fehler ist ein `aborted`-Ergebnis mit der zuletzt vom Host bekannten SHA.
 */
export async function runGuardedChain(deps: ChainDeps, cfg: ChainConfig, req: { head: string; taskText: string }): Promise<ChainOutcome> {
  const runs: RunSummary[] = [];
  const c: RunContext = { deps, cfg, runs };
  let known = req.head;
  let pushed: string | undefined;
  try {
    if (!SHA_RE.test(String(req.head))) throw new Abort("check", "invalid-input", "Head ist keine vollständige SHA");
    if (!Number.isInteger(deps.issue) || deps.issue <= 0 || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(String(deps.repo))) throw new Abort("check", "invalid-input", "Repository oder Issue ungültig");
    validateConfig(cfg, deps);
    let base = req.head;
    let mode: ChainMode = "ci-fix";
    let taskText = req.taskText;
    let reworks = 0;
    for (;;) {
      const b = await guardedRun(c, { phase: "build", mode, base, taskText });
      if (b.phase !== "build") throw new Abort("check", "internal", "unerwartetes Ergebnis");
      known = b.pushedHead; pushed = b.pushedHead;
      const a = await guardedRun(c, { phase: "accept", mode: "accept", base: known, taskText: `Unabhängige Abnahme der CI-Korrektur (Issue #${deps.issue}). Der Auftrag der Korrektur war:
${req.taskText}` });
      if (a.phase !== "accept") throw new Abort("check", "internal", "unerwartetes Ergebnis");
      if (a.verdict === "accepted" || a.verdict === "unresolved") return { kind: "done", verdict: a.verdict, head: known, reworks, runs };
      // rework
      if (reworks >= cfg.maxReworks) return { kind: "exhausted", scope: "cycle", head: known, reworks, runs };
      reworks++;
      base = known; mode = "rework";
      taskText = `Rework nach der Abnahme (${reworks}/${cfg.maxReworks}). Befunde der Abnahme:\n${a.findings.map((f) => `- ${f}`).join("\n")}\n`;
    }
  } catch (e) {
    const a = e instanceof Abort ? e : new Abort("check", "exception", sanitizeForLog(e));
    const pushedHead = a.pushedHead ?? pushed;
    return { kind: "aborted", reason: a.reason, code: a.code, detail: sanitizeForLog(a.message), head: pushedHead ?? known, ...(pushedHead ? { pushedHead } : {}), runs };
  }
}
