// Software Factory – Runner
// Läuft dauerhaft auf dem Server. Holt GitHub Issues mit dem Label "factory",
// startet pro Issue einen Docker-Container mit Claude Code und hält Labels und Board aktuell.
// Er schreibt selbst nie Code. Das macht der Agent im Container.

import {
  appendFileSync, closeSync, constants, existsSync, fchownSync, fstatSync, mkdirSync, openSync, readFileSync, readSync,
  rmSync, statSync, writeFileSync, writeSync, chownSync,
} from "node:fs";
import { join } from "node:path";
import { resolveCiFixConfig, type CiFixRawConfig } from "./ci-fix.ts";
import { ciReviewStep, createCiRuntime, type CiReviewDeps } from "./ci-review.ts";
import { buildDockerArgs } from "./ci-docker.ts";
import { createLiveRuntime } from "./ci-live.ts";
import { createRerunRuntime } from "./ci-rerun.ts";
import { createWire, recoverWireAtStart, type WireHost } from "./ci-wire.ts";
import { fetchLease, leaseSecrets, type Lease } from "./provider-lease.ts";
import { SOURCE_ALIVE_MS, ulid, writeIdleAlive } from "./live-events.ts";
import { LiveRun, attachRunId } from "./live-run.ts";

export type Config = {
  repos: string[];
  label: string;
  /** Wie viele Agent-Läufe gleichzeitig, über alle Phasen und Repos (Prüfung, Bau, Abnahme, Verbesserung) */
  maxParallel: number;
  model: string;
  workflow: string;
  pollSeconds: number;
  jobTimeoutMinutes: number;
  image: string;
  dataDir: string;
  containerMemory: string;
  /** Wie oft die Abnahme zurück in die Entwicklung geben darf. Danach entscheidet der Mensch. */
  maxReworks: number;
  /** GitHub-Nutzer, deren Kommentare die Factory als Antwort oder Änderungswunsch annimmt (zusätzlich zum eigenen Login) */
  allowedUsers?: string[];
  project?: { owner: string; number: number };
  /** Factory-Repo, in dem der Verbesserungs-Lauf Vorschläge als Pull Request öffnet */
  factoryRepo?: string;
  /** Verbesserungs-Lauf automatisch alle X Tage (zusätzlich zu `factory-improve`). Standard: aus */
  improve?: { everyDays?: number };
  /** Vorschau pro PR mit Passwortschutz (Nutzer "factory"). Mit domain über HTTPS, sonst http://<host>:<4000+slot> */
  preview?: { host: string; domain?: string; password: string; max?: number; memory?: string };
  /** Automatische CI-Selbstkorrektur (Issue #71). Ohne Angabe oder mit mode "off" ändert sich nichts. Auswertung: resolveCiFixConfig in ci-fix.ts */
  ciFix?: CiFixRawConfig;
  /**
   * Erlaubte Ziel-Repositories je Issue-Repository (Allowlist). Ein Issue arbeitet nur dann in einem anderen Repository, wenn sein Text eine Zeile
   * `Ziel-Repository: owner/name` von einer berechtigten Person enthält UND dieses Repository hier für das Issue-Repository eingetragen ist.
   * Ohne Eintrag läuft alles im eigenen Repository, und ein Issue mit Ziel-Zeile wird abgelehnt (nie im falschen Repository gebaut).
   */
  targetRepos?: Record<string, string[]>;
  /**
   * Live-Monitoring (L9, E-2). Standard: aus. Der Runner schreibt dann bereinigte, versionierte
   * Ereignisse unter `<dataDir>/live/` und den Beobachtungszustand unter `<dataDir>/live-state/`.
   * `LIVE_ENABLED=false` lässt das bisherige Verhalten unverändert (AK-W1/AK-B5).
   */
  live?: { enabled?: boolean; contentMaxBytes?: number; runContentLimit?: number; tickMs?: number; drainMs?: number };
};

type Comment = { author: { login: string } | null; body: string; createdAt: string };
type Issue = { number: number; title: string; body: string; url: string; labels: { name: string }[]; comments: Comment[]; parent?: { number: number } | null; author?: { login: string } | null };
type Container = { name: string; repo: string; /** Repository, in dem Code, Branch und Pull Request liegen (Standard: repo) */ work?: string; issue: number; phase: Phase; mode: string; running: boolean; startedAt: string; finishedAt: string; exitCode: number; guarded?: boolean };
type Phase = "check" | "build" | "accept";
type Mode = "new" | "answer" | "change-request" | "retry" | "rework";

const CONFIG_PATH = process.env.FACTORY_CONFIG ?? "/etc/software-factory/config.json";
const MARK = "<!-- software-factory:";
// Status eines Issues (Label factory:<status>) und die Spalte dazu auf dem Board
const STATUS: Record<string, { name: string; color: string; description: string }> = {
  new: { name: "Neu", color: "GRAY", description: "Angelegt, die Factory hat es noch nicht geprüft" },
  checking: { name: "In Prüfung", color: "BLUE", description: "Die Factory prüft Spec bzw. Bug-Beschreibung" },
  question: { name: "Rückfrage", color: "YELLOW", description: "Die Factory braucht eine Antwort von dir" },
  rejected: { name: "Abgelehnt", color: "RED", description: "So nicht baubar, die Spec muss überarbeitet werden" },
  approved: { name: "Freigegeben", color: "PURPLE", description: "Prüfung bestanden, wartet auf einen freien Platz" },
  working: { name: "In Arbeit", color: "ORANGE", description: "Architektur, Umsetzung, Tests" },
  accepting: { name: "Abnahme", color: "BLUE", description: "Ein unabhängiger Agent testet den Pull Request" },
  review: { name: "Review", color: "PINK", description: "PR und Vorschau sind bereit, du bist dran" },
  done: { name: "Fertig", color: "GREEN", description: "Gemergt" },
  failed: { name: "Fehlgeschlagen", color: "RED", description: "Technisch hängen geblieben, Kommentar startet neuen Versuch" },
};
const STEPS: Record<string, string> = { architecture: "Architektur", implementing: "Umsetzung", verifying: "Tests" };
// Alte Labels (vor dem neuen Status-Modell) → neue
const LEGACY: Record<string, string> = {
  queued: "new", triage: "checking", investigating: "working", implementing: "working",
  verifying: "working", pr: "review", waiting: "question",
};
let CONTAINER_UID = 1001; // Nutzer im Job-Image, wird beim Start aus dem Image gelesen
/** GitHub-Login, unter dem die Factory kommentiert. Nur Marker dieses Logins zählen als Factory-Zustand. */
let FACTORY_LOGIN = "";
export const setFactoryLogin = (login: string) => { FACTORY_LOGIN = login; };
/** Nur für Tests: Der Runner liest die UID beim Start aus dem Image. Tests setzen die eigene UID, damit `chown` auch ohne Root klappt. */
export const setContainerUid = (uid: number) => { CONTAINER_UID = uid; };

function log(event: string, data: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));
}

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Prüft die Allowlist der Ziel-Repositories. Ein Fehler ist ein Konfigurationsfehler: der Runner startet nicht, statt still zu erweitern. */
export function validateTargetRepos(cfg: Pick<Config, "repos" | "targetRepos">): void {
  const t = cfg.targetRepos;
  if (t === undefined) return;
  if (typeof t !== "object" || t === null || Array.isArray(t)) throw new Error("targetRepos muss ein Objekt sein");
  const lower = (s: string) => s.toLowerCase();
  const repos = new Set(cfg.repos.map(lower));
  for (const [issueRepo, targets] of Object.entries(t)) {
    if (!REPO_NAME.test(issueRepo) || !repos.has(lower(issueRepo))) throw new Error(`targetRepos: ${issueRepo} ist kein konfiguriertes Repository`);
    if (!Array.isArray(targets) || targets.length === 0) throw new Error(`targetRepos[${issueRepo}] muss eine nicht leere Liste sein`);
    for (const target of targets) {
      if (typeof target !== "string" || !REPO_NAME.test(target)) throw new Error(`targetRepos[${issueRepo}]: ungültiges Ziel-Repository`);
      if (lower(target) === lower(issueRepo)) throw new Error(`targetRepos[${issueRepo}]: das eigene Repository gehört nicht in die Liste`);
    }
  }
}

export function loadConfig(path = CONFIG_PATH): Config {
  const c = JSON.parse(readFileSync(path, "utf8"));
  const cfg: Config = {
    label: "factory", maxParallel: 2, model: "opus", workflow: "starter-kit", pollSeconds: 60,
    jobTimeoutMinutes: 90, image: "software-factory-job:latest", dataDir: "/var/lib/software-factory",
    containerMemory: "3g", maxReworks: 2, ...c,
  };
  validateTargetRepos(cfg);
  return cfg;
}

async function run(cmd: string[], opts: { input?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<string> {
  const proc = Bun.spawn(cmd, {
    stdin: opts.input !== undefined ? new Blob([opts.input]) : "ignore",
    stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ...opts.env },
  });
  // Kein Aufruf darf den Runner dauerhaft blockieren
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, opts.timeoutMs ?? 5 * 60_000);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]).finally(() => clearTimeout(timer));
  if (timedOut) throw new Error(`${cmd.slice(0, 3).join(" ")}: Zeitlimit überschritten`);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")}: ${err.trim() || out.trim()}`);
  return out;
}
const gh = (args: string[], input?: string) => run(["gh", ...args], { input });
const docker = (args: string[], env?: Record<string, string>, timeoutMs?: number) => run(["docker", ...args], { env, timeoutMs });

// ---------- Dateien aus Job-Ordnern ----------
// Der Container kann in seinem Job-Ordner beliebige Dateien anlegen, auch Symlinks auf Dateien des Servers.
// Der Runner läuft als root: Er liest und schreibt dort deshalb nur normale Dateien und folgt keinen Links.

/** Liest eine normale Datei (keine Symlinks, keine Geräte oder Pipes). Bei großen Dateien das Ende. */
export function readJobFile(path: string, maxBytes = 1_000_000): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, maxBytes);
    const start = st.size - len;
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } finally { closeSync(fd); }
}

/** Legt eine Datei neu an (ein vorhandener Link wird entfernt, nicht verfolgt) und übergibt sie dem Container-Nutzer. */
export function writeJobFile(path: string, content: string, uid = CONTAINER_UID, gid = uid) {
  rmSync(path, { force: true });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try { writeSync(fd, content); fchownSync(fd, uid, gid); } finally { closeSync(fd); }
}

const readJobJson = (path: string, maxBytes = 200_000): any => {
  try { return JSON.parse(readJobFile(path, maxBytes) ?? ""); } catch { return null; }
};

/**
 * Login der Agent-Container. Reihenfolge: ANTHROPIC_AUTH_TOKEN (z. B. Gateway oder Proxy), CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY.
 * An die Container geht nur dieses eine Zugangsdatum (Least Privilege) plus ANTHROPIC_BASE_URL, das kein Geheimnis ist
 * und für ein Gateway nötig sein kann.
 */
export type AgentEnv = Record<string, string | undefined>;
export function agentAuthVar(env: AgentEnv = process.env): string {
  return env.ANTHROPIC_AUTH_TOKEN ? "ANTHROPIC_AUTH_TOKEN" : env.CLAUDE_CODE_OAUTH_TOKEN ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY";
}
export const hasAgentLogin = (env: AgentEnv = process.env) =>
  !!(env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY);
/** `-e NAME`-Paare für `docker run`: nur Namen. Die Werte kommen aus der Umgebung des Runners, nie aus der Kommandozeile. */
export function agentEnvArgs(env: AgentEnv = process.env, withBaseUrl = true): string[] {
  return [agentAuthVar(env), ...(withBaseUrl ? ["ANTHROPIC_BASE_URL"] : [])].flatMap((n) => ["-e", n]);
}

// ---------- Provider-Auswahl vom Management (ADR 0026) ----------
// Ohne `SF_MANAGEMENT_TOKEN` geschieht nichts davon (V-6): Zugang und Modell kommen wie bisher aus `secrets.env`/`config.json`.
// Mit Token holt jeder Run sein Profil vom Management und gilt nur für diesen Run. Bei Fehlern: Rückfall auf die bisherige
// Konfiguration und ein Ereignis mit festem Grundcode (nie mit Inhalten der Antwort).

/** Geheime Werte der zuletzt angewendeten Profile: Sie stehen nicht in `process.env` und gehören trotzdem in die Geheimnis-Filter. */
const leaseKnownSecrets: string[] = [];
const rememberLeaseSecrets = (lease: Lease) => {
  for (const v of leaseSecrets(lease)) if (!leaseKnownSecrets.includes(v)) leaseKnownSecrets.push(v);
  while (leaseKnownSecrets.length > 16) leaseKnownSecrets.shift();
};

/** Holt das Profil für den nächsten Run, oder `null` für „bisherige Konfiguration“. Wirft nie. */
export async function acquireLease(env: AgentEnv = process.env, fetchImpl?: Parameters<typeof fetchLease>[0]["fetchImpl"]): Promise<Lease | null> {
  const result = await fetchLease({ url: env.SF_MANAGEMENT_URL, token: env.SF_MANAGEMENT_TOKEN, fetchImpl });
  if (result === null) return null;
  if ("fallback" in result) {
    log("provider:fallback", { reason: result.fallback });
    return null;
  }
  rememberLeaseSecrets(result.lease);
  log("provider:applied", { kind: result.lease.kind, model: result.lease.model, version: result.lease.version, ...(result.lease.profile ? { profile: result.lease.profile.id } : {}) });
  return result.lease;
}

/** Entfernt Zugangsdaten aus Texten, bevor sie öffentlich in GitHub landen. */
export function redact(text: string): string {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[Zugangsdaten entfernt]")
    .replace(/sk-or-[A-Za-z0-9_-]+/g, "[Zugangsdaten entfernt]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[Zugangsdaten entfernt]")
    .replace(/(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|GH_TOKEN|GITHUB_TOKEN)=\S+/g, "$1=[entfernt]");
}

// ---------- Dauerhafter Zustand pro Issue (nur für den Runner) ----------

type IssueState = { lostRetries?: number };
const stateFile = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "state", `${repo.replace("/", "__")}__${n}.json`);
function getState(cfg: Config, repo: string, n: number): IssueState {
  try { return JSON.parse(readFileSync(stateFile(cfg, repo, n), "utf8")); } catch { return {}; }
}
function setState(cfg: Config, repo: string, n: number, s: IssueState) {
  mkdirSync(join(cfg.dataDir, "state"), { recursive: true });
  writeFileSync(stateFile(cfg, repo, n), JSON.stringify(s));
}

// ---------- GitHub ----------

const stageOf = (issue: { labels: { name: string }[] }) =>
  issue.labels.map((l) => l.name).find((n) => n.startsWith("factory:"))?.slice("factory:".length);

async function setStage(repo: string, issue: Issue, stage: string) {
  const args = ["issue", "edit", String(issue.number), "-R", repo, "--add-label", `factory:${stage}`];
  for (const l of issue.labels) if (l.name.startsWith("factory:") && l.name !== `factory:${stage}`) args.push("--remove-label", l.name);
  await gh(args);
  issue.labels = issue.labels.filter((l) => !l.name.startsWith("factory:")).concat({ name: `factory:${stage}` });
}

async function comment(repo: string, n: number, stage: string, text: string) {
  await gh(["issue", "comment", String(n), "-R", repo, "--body-file", "-"], `${MARK}${stage} -->\n${text}`);
}

const loginOf = (c: Comment) => c.author?.login ?? "";
/** Kommentar der Factory selbst: Marker zählen nur, wenn sie vom Login der Factory stammen. */
export const isFactoryComment = (c: Comment) => !!FACTORY_LOGIN && loginOf(c) === FACTORY_LOGIN && c.body.includes(MARK);
/** Darf diese Person der Factory antworten oder Änderungen wünschen? */
export const isTrusted = (cfg: Config, login: string) =>
  !!login && (login === FACTORY_LOGIN || (cfg.allowedUsers ?? []).some((u) => u.toLowerCase() === login.toLowerCase()));

/** Letzter Kommentar der Factory: Status und Phase aus dem Marker. */
export function lastFactoryMarker(issue: Issue): { status: string; phase?: Phase } | null {
  for (let i = issue.comments.length - 1; i >= 0; i--) {
    if (!isFactoryComment(issue.comments[i])) continue;
    const m = issue.comments[i].body.match(/<!-- software-factory:(\w+)(?::(\w+))? -->/);
    if (m) return { status: m[1], phase: m[2] as Phase | undefined };
  }
  return null;
}

/** Wie oft die Abnahme seit der letzten Freigabe bzw. dem letzten Review zurückgegeben hat. */
export function reworksSinceApproval(issue: Issue): number {
  let n = 0;
  for (const c of issue.comments.filter(isFactoryComment)) {
    if (c.body.includes(`${MARK}approved:`) || c.body.includes(`${MARK}review:`)) n = 0;
    else if (c.body.includes(`${MARK}rework:`)) n++;
  }
  return n;
}

/** Kommentare berechtigter Menschen nach dem letzten Kommentar der Factory. */
export function humanCommentsSinceFactory(cfg: Config, issue: Issue): Comment[] {
  let last = -1;
  issue.comments.forEach((c, i) => { if (isFactoryComment(c)) last = i; });
  return issue.comments.slice(last + 1).filter((c) => !c.body.includes(MARK) && !c.body.includes(TICKET_MARK) && isTrusted(cfg, loginOf(c)));
}

// ---------- Ziel-Repository (Issue-Repository ≠ Repository mit dem Code) ----------
// Das Issue (Status, Kommentare, Tickets) bleibt im Issue-Repository. Code, Branch `factory/<n>` und Pull Request liegen im Ziel-Repository.
// Ein Ziel gilt nur, wenn (1) der Issue-Text eine Zeile `Ziel-Repository: owner/name` enthält, (2) eine berechtigte Person das Issue angelegt hat,
// (3) das Ziel in `targetRepos` für dieses Issue-Repository steht und (4) der Runner dort schreiben darf. Jede Abweichung lehnt das Issue ab:
// nie in einem anderen Repository bauen als beabsichtigt, nie auf das eigene Repository zurückfallen.

/** Ergebnis der Zielauflösung: das Repository, in dem gearbeitet wird, oder der Grund der Ablehnung. */
export type TargetResolution = { work: string } | { error: string };

/** Alle Zeilen `Ziel-Repository: …` des Texts. Eine Zeile, die nicht dem Format entspricht, zählt als ungültiger Eintrag (null). */
export function targetLines(body: string): (string | null)[] {
  const found: (string | null)[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("Ziel-Repository:")) continue;
    const m = line.match(/^Ziel-Repository:[ \t]*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)[ \t]*$/);
    found.push(m ? m[1] : null);
  }
  return found;
}

export function resolveTarget(cfg: Config, repo: string, issue: Issue): TargetResolution {
  const lines = targetLines(issue.body ?? "");
  if (lines.length === 0) return { work: repo };
  if (lines.some((l) => l === null)) return { error: "Die Zeile `Ziel-Repository:` hat nicht das Format `owner/name`." };
  const distinct = [...new Set((lines as string[]).map((l) => l.toLowerCase()))];
  if (distinct.length > 1) return { error: "Der Text nennt mehrere verschiedene Ziel-Repositories." };
  const wanted = (lines as string[])[0];
  if (wanted.toLowerCase() === repo.toLowerCase()) return { work: repo };
  if (!isTrusted(cfg, issue.author?.login ?? "")) return { error: "Das Issue stammt nicht von einer berechtigten Person; ein Ziel-Repository wird nicht übernommen." };
  const allowed = cfg.targetRepos?.[repo] ?? [];
  const match = allowed.find((a) => a.toLowerCase() === wanted.toLowerCase());
  if (!match) return { error: `${wanted} ist für ${repo} nicht als Ziel-Repository erlaubt (Allowlist \`targetRepos\` des Runners).` };
  return { work: match };
}

export type RepoAccess = { viewerPermission?: string; isArchived?: boolean };
const accessCache = new Map<string, { at: number; ok: boolean; why: string }>();

/** Darf der Runner im Ziel schreiben? Fail closed: jeder Lesefehler gilt als „nein“. Ergebnis wird kurz gemerkt (Erfolg 5 Min., Fehler 1 Min.). */
export async function verifyTargetAccess(
  read: (target: string) => Promise<RepoAccess>, target: string, now = Date.now(), cache = accessCache,
): Promise<{ ok: boolean; why: string }> {
  const hit = cache.get(target);
  if (hit && now - hit.at < (hit.ok ? 300_000 : 60_000)) return { ok: hit.ok, why: hit.why };
  let result: { ok: boolean; why: string };
  try {
    const a = await read(target);
    if (a.isArchived) result = { ok: false, why: `${target} ist archiviert.` };
    else if (!["WRITE", "MAINTAIN", "ADMIN"].includes(String(a.viewerPermission))) result = { ok: false, why: `Der Runner darf in ${target} nicht schreiben (Berechtigung: ${a.viewerPermission ?? "unbekannt"}).` };
    else result = { ok: true, why: "" };
  } catch { result = { ok: false, why: `Die Berechtigung für ${target} ließ sich nicht prüfen.` }; }
  cache.set(target, { at: now, ...result });
  return result;
}

/** Ordnet jedem freigegebenen Issue sein Arbeits-Repository zu. Abgelehnte Issues erscheinen nicht in der Ergebnisliste (und starten nie). */
export async function assignTargets(
  cfg: Config, repo: string, issues: Issue[],
  deps: { access: (target: string) => Promise<{ ok: boolean; why: string }>; reject: (issue: Issue, why: string) => Promise<void> },
): Promise<{ issues: Issue[]; work: Map<number, string> }> {
  const work = new Map<number, string>();
  const kept: Issue[] = [];
  for (const issue of issues) {
    let r = resolveTarget(cfg, repo, issue);
    if ("work" in r && r.work !== repo) {
      const a = await deps.access(r.work);
      if (!a.ok) r = { error: a.why };
    }
    if ("error" in r) { await deps.reject(issue, r.error).catch((e) => log("target:reject-error", { repo, issue: issue.number, error: String(e) })); continue; }
    if (r.work !== repo) work.set(issue.number, r.work);
    kept.push(issue);
  }
  return { issues: kept, work };
}

const readRepoAccess = async (target: string): Promise<RepoAccess> =>
  JSON.parse(await gh(["repo", "view", target, "--json", "viewerPermission,isArchived"]));

/** Meldet einmal (nicht bei jedem Durchlauf), dass ein Issue nicht starten darf. */
async function rejectTarget(repo: string, issue: Issue, why: string) {
  if (lastFactoryMarker(issue)?.status === "targetrejected") return;
  await setStage(repo, issue, "rejected");
  await comment(repo, issue.number, "targetrejected",
    `### ⛔ Das Ziel-Repository wurde nicht übernommen\n\n${why}\n\nEs wurde nichts gestartet und nichts geändert. Nach der Korrektur (Issue-Text oder Konfiguration des Runners) bitte einen Kommentar schreiben.`);
}

async function listOpenIssues(cfg: Config, repo: string): Promise<Issue[]> {
  const args = ["issue", "list", "-R", repo, "--label", cfg.label, "--state", "open", "--limit", "100", "--json"];
  try { return JSON.parse(await gh([...args, "number,title,body,url,labels,comments,parent,author"])); }
  catch (e) {
    // Ältere GitHub CLI kennt das Feld "parent" noch nicht
    if (!String(e).includes("parent")) throw e;
    log("gh:no-parent-field", { hint: "GitHub CLI aktualisieren (ab 2.94), sonst werden Sub-Issues nicht erkannt" });
    return JSON.parse(await gh([...args, "number,title,body,url,labels,comments,author"]));
  }
}

async function findPr(repo: string, n: number, state: "open" | "merged" | "all") {
  const prs = JSON.parse(await gh(["pr", "list", "-R", repo, "--head", `factory/${n}`, "--state", state, "--json", "number,url,state,headRefOid"]));
  return prs[0] as { number: number; url: string; state: string; headRefOid?: string } | undefined;
}

// ---------- Fortschritt der Tickets (Sub-Issues der Spec) ----------
// Die Tickets sind die nativen GitHub-Sub-Issues der Spec. Der Zustand eines Tickets ist genau ein Label `ticket:<zustand>`.
// Nur der Runner setzt diese Labels. Der Agent meldet lokal (/work/tickets.json), die Abnahme liefert Nachweise (/work/acceptance.json).
// GitHub-Abhängigkeiten (blockedBy) und interner Fortschritt bleiben getrennt: Ein intern verifiziertes Ticket gilt als erfüllte Abhängigkeit,
// das GitHub-Issue bleibt aber offen und wird erst nach dem Merge des PRs geschlossen.

/** Eigene Meldungen der Factory an Tickets und Spec. Sie tragen absichtlich nicht den Marker der Phasen und zählen nie als Antwort. */
export const TICKET_MARK = "<!-- sf-ticket:";

export type TicketLabel = "open" | "in-progress" | "implemented" | "verified" | "done" | "blocked";
export const TICKET_LABELS: Record<TicketLabel, { name: string; color: string; description: string }> = {
  open: { name: "ticket:open", color: "ededed", description: "Ticket: noch nicht begonnen" },
  "in-progress": { name: "ticket:in-progress", color: "fbca04", description: "Ticket: wird gerade umgesetzt" },
  implemented: { name: "ticket:implemented", color: "1d76db", description: "Ticket: umgesetzt, noch nicht geprüft" },
  verified: { name: "ticket:verified", color: "0e8a16", description: "Ticket: Checks und unabhängige Abnahme bestanden" },
  done: { name: "ticket:done", color: "5319e7", description: "Ticket: verifiziert und gemergt" },
  blocked: { name: "ticket:blocked", color: "d93f0b", description: "Ticket: wartet auf eine Abhängigkeit oder Klärung" },
};

export type TicketNode = {
  number: number;
  state: "OPEN" | "CLOSED";
  labels: string[];
  blockedBy: { number: number; state: "OPEN" | "CLOSED" }[];
};
export type TicketReport = { state: "started" | "implemented" | "blocked"; summary?: string };
export type TicketResult = "pass" | "fail" | "unproven";

/** Meldungen des Agenten aus tickets.json. Der Agent ist nicht vertrauenswürdig: nur echte Sub-Issues und bekannte Zustände. */
export function sanitizeReports(raw: unknown, known: Set<number>): Record<number, TicketReport> {
  const out: Record<number, TicketReport> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const n = Number(key);
    if (!Number.isInteger(n) || !known.has(n) || !value || typeof value !== "object") continue;
    const { state, summary } = value as { state?: unknown; summary?: unknown };
    if (state !== "started" && state !== "implemented" && state !== "blocked") continue;
    out[n] = { state, summary: typeof summary === "string" ? redact(summary).slice(0, 500) : undefined };
  }
  return out;
}

/**
 * Ergebnis der Abnahme je Ticket aus acceptance.json: `{"tickets":[{"number":61,"criteria":[{"text":"…","pass":true,"evidence":"S-3"}]}]}`.
 * Bestanden zählt nur mit mindestens einem Kriterium, lauter `pass: true` und einem Nachweis je Kriterium.
 */
export function parseAcceptance(raw: unknown, known: Set<number>): Record<number, TicketResult> {
  const out: Record<number, TicketResult> = {};
  const list = (raw as any)?.tickets;
  if (!Array.isArray(list)) return out;
  for (const t of list) {
    const n = Number(t?.number);
    if (!Number.isInteger(n) || !known.has(n) || !Array.isArray(t.criteria)) continue;
    const crit: any[] = t.criteria;
    let r: TicketResult;
    if (crit.some((c) => c?.pass === false)) r = "fail";
    else if (crit.length > 0 && crit.every((c) => c?.pass === true && typeof c.evidence === "string" && c.evidence.trim() !== "")) r = "pass";
    else r = "unproven";
    // Mehrere Einträge zu einem Ticket: Fehlschlag schlägt alles, "nicht belegt" schlägt Bestanden
    const prev = out[n];
    out[n] = prev === "fail" || r === "fail" ? "fail" : prev === "unproven" || r === "unproven" ? "unproven" : "pass";
  }
  return out;
}

/** Verifiziert wird nur mit grünen Checks auf genau dem gepushten Stand. Fehlschläge setzen die Verifizierung zurück. */
export function applyAcceptance(
  verified: Record<number, string>, results: Record<number, TicketResult>, checksOk: boolean, headSha: string,
): { verified: Record<number, string>; failed: number[] } {
  const next = { ...verified };
  const failed: number[] = [];
  for (const [key, r] of Object.entries(results)) {
    const n = Number(key);
    if (r === "fail") { delete next[n]; failed.push(n); }
    else if (r === "pass" && checksOk && headSha) next[n] = headSha;
  }
  return { verified: next, failed };
}

export type TicketContext = {
  reports: Record<number, TicketReport>;
  /** Ticket → Commit, auf dem es verifiziert wurde (vom Runner geführt) */
  verified: Record<number, string>;
  /** Läuft gerade ein Bau-Lauf für diese Spec? Nur dann kann ein Ticket „in Arbeit" sein. */
  buildRunning: boolean;
};

/** Der eine Zustand, den ein offenes Ticket jetzt haben soll. */
export function desiredTicketLabel(node: TicketNode, ctx: TicketContext): TicketLabel {
  if (ctx.verified[node.number]) return "verified";
  const report = ctx.reports[node.number];
  if (report?.state === "implemented") return "implemented";
  if (report?.state === "blocked") return "blocked";
  // Eine Abhängigkeit ist erfüllt, wenn ihr Ticket geschlossen oder intern verifiziert ist (das Issue bleibt bis zum Merge offen)
  const unmet = node.blockedBy.some((b) => b.state === "OPEN" && !ctx.verified[b.number]);
  if (unmet) return "blocked";
  if (report?.state === "started" && ctx.buildRunning) return "in-progress";
  return "open";
}

export type TicketAction =
  | { kind: "label"; number: number; set: TicketLabel; remove: string[]; comment?: string }
  | { kind: "closed-early"; number: number };

/** Plan für einen Durchlauf: nur Abweichungen vom Soll. Ein zweiter Durchlauf mit gleichem Stand liefert nichts. */
export function planTicketUpdates(nodes: TicketNode[], ctx: TicketContext): TicketAction[] {
  const actions: TicketAction[] = [];
  for (const node of nodes) {
    if (node.state === "CLOSED") {
      // Vor dem Merge geschlossen: nur melden, nicht ändern und nicht wieder öffnen
      if (!node.labels.includes(TICKET_LABELS.done.name)) actions.push({ kind: "closed-early", number: node.number });
      continue;
    }
    const set = desiredTicketLabel(node, ctx);
    const have = node.labels.filter((l) => l.startsWith("ticket:"));
    if (have.length === 1 && have[0] === TICKET_LABELS[set].name) continue;
    const remove = have.filter((l) => l !== TICKET_LABELS[set].name);
    let comment: string | undefined;
    if (set === "verified") comment = `✅ **Verifiziert** auf Commit \`${ctx.verified[node.number].slice(0, 7)}\`: Pflicht-Checks grün, alle Akzeptanzkriterien in der unabhängigen Abnahme mit Nachweis bestanden. Das Issue bleibt bis zum Merge des Pull Requests offen.`;
    if (set === "blocked") {
      const unmet = node.blockedBy.filter((b) => b.state === "OPEN" && !ctx.verified[b.number]).map((b) => `#${b.number}`);
      const reason = ctx.reports[node.number]?.state === "blocked"
        ? `Der Agent meldet: ${ctx.reports[node.number].summary ?? "ohne Angabe"}`
        : `Wartet auf ${unmet.join(", ")}.`;
      comment = `⛔ **Blockiert.** ${reason}`;
    }
    actions.push({ kind: "label", number: node.number, set, remove, comment });
  }
  return actions;
}

/** Nach dem Merge: nur Tickets schließen, die auf genau dem gemergten Stand verifiziert wurden. */
export function planTicketClosing(nodes: TicketNode[], verified: Record<number, string>, mergedSha: string) {
  const proven = (n: number) => !!mergedSha && verified[n] === mergedSha;
  return {
    close: nodes.filter((n) => n.state === "OPEN" && proven(n.number)).map((n) => n.number),
    relabel: nodes.filter((n) => n.state === "CLOSED" && proven(n.number) && !n.labels.includes(TICKET_LABELS.done.name)).map((n) => n.number),
    keepOpen: nodes.filter((n) => n.state === "OPEN" && !proven(n.number)).map((n) => n.number),
    closedUnverified: nodes.filter((n) => n.state === "CLOSED" && !proven(n.number) && !n.labels.includes(TICKET_LABELS.done.name)).map((n) => n.number),
  };
}

// Dauerhafter Zustand pro Spec (nur Runner): Ticket → Commit der Verifizierung. Getrennt vom allgemeinen Issue-Zustand,
// denn der wird nach jedem Lauf zurückgesetzt.
type TicketState = { verified: Record<number, string> };
const ticketStateFile = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "state", `tickets__${repo.replace("/", "__")}__${n}.json`);
export function getTicketState(cfg: Config, repo: string, n: number): TicketState {
  try {
    const raw = JSON.parse(readFileSync(ticketStateFile(cfg, repo, n), "utf8"));
    const verified: Record<number, string> = {};
    for (const [k, v] of Object.entries(raw?.verified ?? {})) if (Number.isInteger(Number(k)) && typeof v === "string") verified[Number(k)] = v;
    return { verified };
  } catch { return { verified: {} }; }
}
/** Protokoll aller Abnahme-Nachweise bis zum Merge. Liegt beim Runner (nicht im Job-Ordner, den der Container beschreiben kann). */
const ticketHistoryFile = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "state", `tickets__${repo.replace("/", "__")}__${n}.history.jsonl`);
function setTicketState(cfg: Config, repo: string, n: number, s: TicketState) {
  mkdirSync(join(cfg.dataDir, "state"), { recursive: true });
  writeFileSync(ticketStateFile(cfg, repo, n), JSON.stringify(s));
}

/** Hinweis für den Bau-Lauf, damit erledigte Tickets nicht erneut umgesetzt werden. */
export function ticketHint(cfg: Config, repo: string, n: number): string {
  const verified = Object.keys(getTicketState(cfg, repo, n).verified).map(Number).sort((a, b) => a - b);
  const raw = readJobJson(join(jobDir(cfg, repo, n), "tickets.json"));
  const implemented = Object.entries(raw && typeof raw === "object" ? raw : {})
    .filter(([k, v]) => Number.isInteger(Number(k)) && (v as any)?.state === "implemented" && !verified.includes(Number(k)))
    .map(([k]) => Number(k)).sort((a, b) => a - b);
  const parts: string[] = [];
  if (verified.length) parts.push(`Bereits verifizierte Tickets, nicht erneut umsetzen: ${verified.map((x) => `#${x}`).join(", ")}`);
  if (implemented.length) parts.push(`Bereits als umgesetzt gemeldet, noch nicht verifiziert (nicht neu schreiben, nur bei Befunden anpassen): ${implemented.map((x) => `#${x}`).join(", ")}`);
  return parts.join(". ");
}

const ticketLabelsReady = new Set<string>();
async function ensureTicketLabels(repo: string) {
  if (ticketLabelsReady.has(repo)) return;
  for (const l of Object.values(TICKET_LABELS)) {
    await gh(["label", "create", l.name, "-R", repo, "--color", l.color, "--description", l.description, "--force"]);
  }
  ticketLabelsReady.add(repo);
}

async function fetchTickets(repo: string, specNumber: number): Promise<TicketNode[]> {
  const [owner, name] = repo.split("/");
  const query = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){subIssues(first:100){nodes{number state labels(first:30){nodes{name}} blockedBy(first:50){nodes{number state}}}}}}}`;
  const out = JSON.parse(await gh(["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-F", `n=${specNumber}`]));
  const nodes: any[] = out?.data?.repository?.issue?.subIssues?.nodes ?? [];
  return nodes.map((x) => ({
    number: x.number, state: x.state === "CLOSED" ? "CLOSED" : "OPEN",
    labels: (x.labels?.nodes ?? []).map((l: any) => l.name),
    blockedBy: (x.blockedBy?.nodes ?? []).map((b: any) => ({ number: b.number, state: b.state === "CLOSED" ? "CLOSED" : "OPEN" })),
  }));
}

async function ticketComment(repo: string, n: number, marker: string, text: string) {
  await gh(["issue", "comment", String(n), "-R", repo, "--body-file", "-"], `${TICKET_MARK}${marker} -->\n${text}`);
}
const ticketLabelArgs = (set: TicketLabel, remove: string[]) =>
  ["--add-label", TICKET_LABELS[set].name, ...remove.flatMap((l) => ["--remove-label", l])];
const hasTicketMarker = (spec: Issue, marker: string) =>
  spec.comments.some((c) => loginOf(c) === FACTORY_LOGIN && c.body.includes(`${TICKET_MARK}${marker} -->`));

/** Gleicht die Ticket-Labels einer Spec mit dem tatsächlichen Stand ab. Zustandsbasiert, deshalb beliebig oft wiederholbar. */
export async function reconcileTickets(cfg: Config, repo: string, spec: Issue, buildRunning: boolean) {
  const nodes = await fetchTickets(repo, spec.number);
  if (nodes.length === 0) return;
  const known = new Set(nodes.map((x) => x.number));
  const ctx: TicketContext = {
    reports: sanitizeReports(readJobJson(join(jobDir(cfg, repo, spec.number), "tickets.json")), known),
    verified: getTicketState(cfg, repo, spec.number).verified,
    buildRunning,
  };
  const actions = planTicketUpdates(nodes, ctx);
  if (actions.length === 0) return;
  await ensureTicketLabels(repo);
  for (const a of actions) {
    if (a.kind === "label") {
      await gh(["issue", "edit", String(a.number), "-R", repo, ...ticketLabelArgs(a.set, a.remove)]);
      if (a.comment) await ticketComment(repo, a.number, a.set, a.comment);
      log("ticket:state", { repo, spec: spec.number, ticket: a.number, state: a.set });
    } else {
      const marker = `early:${a.number}`;
      if (hasTicketMarker(spec, marker)) continue;
      await ticketComment(repo, spec.number, marker,
        `⚠️ Das Ticket #${a.number} wurde geschlossen, **bevor** der Pull Request gemergt wurde. Die Factory hat es nicht geschlossen, nicht wieder geöffnet und zählt es nicht als verifiziert.`);
      spec.comments.push({ author: { login: FACTORY_LOGIN }, body: `${TICKET_MARK}${marker} -->`, createdAt: new Date().toISOString() });
    }
  }
}

/** Nach einem Abnahme-Lauf: Nachweise je Ticket festhalten. Verifiziert wird nur mit grünen Checks auf dem gepushten Stand. */
export async function recordAcceptance(cfg: Config, repo: string, specNumber: number, workRepo = repo) {
  const dir = jobDir(cfg, repo, specNumber);
  const nodes = await fetchTickets(repo, specNumber);
  if (nodes.length === 0) return;
  const known = new Set(nodes.map((x) => x.number));
  const acceptance = readJobJson(join(dir, "acceptance.json"));
  const results = parseAcceptance(acceptance, known);
  if (Object.keys(results).length === 0) return;
  let head = "";
  try { head = (await gh(["api", `repos/${workRepo}/git/ref/heads/factory/${specNumber}`, "--jq", ".object.sha"])).trim(); } catch {}
  const verify = readJobJson(join(dir, "verify.json"));
  const checksOk = verify?.ok === true && Array.isArray(verify.results) && verify.results.length > 0 && !!head && verify.sha === head;
  const state = getTicketState(cfg, repo, specNumber);
  const { verified, failed } = applyAcceptance(state.verified, results, checksOk, head);
  setTicketState(cfg, repo, specNumber, { verified });
  // Nachweise bleiben bis zum Merge erhalten, auch wenn die Datei im Job-Ordner beim nächsten Lauf ersetzt wird
  appendFileSync(ticketHistoryFile(cfg, repo, specNumber), JSON.stringify({ at: new Date().toISOString(), sha: head, checksOk, results, acceptance }) + "\n");
  if (failed.length > 0) {
    // Zurück in die Entwicklung: die Meldungen dieser Tickets gelten nicht mehr
    const ledger = readJobJson(join(dir, "tickets.json"));
    if (ledger && typeof ledger === "object" && !Array.isArray(ledger)) {
      for (const n of failed) delete ledger[n];
      try { writeJobFile(join(dir, "tickets.json"), JSON.stringify(ledger)); } catch (e) { log("tickets:ledger-error", { error: String(e) }); }
    }
  }
  log("ticket:acceptance", { repo, spec: specNumber, checksOk, verified: Object.keys(verified).length, failed });
}

/** Nach dem Merge: verifizierte Tickets schließen, alles andere offen lassen und melden. Wirft bei GitHub-Fehlern, damit der Aufrufer es erneut versucht. */
export async function closeTicketsAfterMerge(cfg: Config, repo: string, spec: Issue, mergedSha: string) {
  const nodes = await fetchTickets(repo, spec.number);
  if (nodes.length === 0) return;
  const plan = planTicketClosing(nodes, getTicketState(cfg, repo, spec.number).verified, mergedSha);
  const label = (n: number) => nodes.find((x) => x.number === n)!.labels.filter((l) => l.startsWith("ticket:") && l !== TICKET_LABELS.done.name);
  if (plan.close.length || plan.relabel.length) await ensureTicketLabels(repo);
  for (const n of [...plan.close, ...plan.relabel]) {
    await gh(["issue", "edit", String(n), "-R", repo, ...ticketLabelArgs("done", label(n))]);
  }
  for (const n of plan.close) {
    await gh(["issue", "close", String(n), "-R", repo, "--reason", "completed", "--comment",
      `✅ Abgeschlossen: verifiziert auf Commit \`${mergedSha.slice(0, 7)}\` und mit dem Pull Request gemergt.`]);
    log("ticket:closed", { repo, spec: spec.number, ticket: n });
  }
  const open = plan.keepOpen.map((n) => `#${n}`);
  const unverified = plan.closedUnverified.map((n) => `#${n}`);
  if ((open.length || unverified.length) && !hasTicketMarker(spec, "merge-report")) {
    await ticketComment(repo, spec.number, "merge-report", [
      `⚠️ Der Pull Request ist gemergt, aber nicht alle Tickets sind nachweislich verifiziert.`,
      open.length ? `- **Bleiben offen** (nicht auf dem gemergten Stand verifiziert): ${open.join(", ")}` : "",
      unverified.length ? `- **Geschlossen ohne Verifizierung** (nicht von der Factory): ${unverified.join(", ")}` : "",
      `_Die Factory schließt oder öffnet hier nichts mehr von sich aus. Bitte prüfen._`,
    ].filter(Boolean).join("\n"));
  }
  rmSync(ticketStateFile(cfg, repo, spec.number), { force: true });
  rmSync(ticketHistoryFile(cfg, repo, spec.number), { force: true });
}

// ---------- Board (GitHub Projects, optional) ----------
// Spalten = Standardfeld "Status" des Boards. Zusatzfeld "Schritt" zeigt bei "In Arbeit" den genauen Schritt.

type BoardField = { id: string; options: Record<string, string> };
let board: { id: string; status: BoardField; step: BoardField } | null = null;
const boardItems = new Map<string, { itemId: string; key?: string }>();

async function fieldList(owner: string, number: number) {
  return JSON.parse(await gh(["project", "field-list", String(number), "--owner", owner, "--format", "json"])).fields as any[];
}
const toField = (f: any): BoardField => ({ id: f.id, options: Object.fromEntries((f.options ?? []).map((o: any) => [o.name, o.id])) });

async function initBoard(cfg: Config) {
  if (!cfg.project) return;
  const { owner, number } = cfg.project;
  try {
    const project = JSON.parse(await gh(["project", "view", String(number), "--owner", owner, "--format", "json"]));
    let fields = await fieldList(owner, number);

    // Spalten im Standardfeld "Status" einrichten (ersetzt Todo / In Progress / Done)
    const status = fields.find((f) => f.name === "Status");
    const have = new Set((status?.options ?? []).map((o: any) => o.name));
    if (status && Object.values(STATUS).some((s) => !have.has(s.name))) {
      const options = Object.values(STATUS).map((s) => `{name: ${JSON.stringify(s.name)}, color: ${s.color}, description: ${JSON.stringify(s.description)}}`).join(", ");
      await gh(["api", "graphql", "-f", `query=mutation { updateProjectV2Field(input: {fieldId: "${status.id}", singleSelectOptions: [${options}]}) { clientMutationId } }`]);
      log("board:columns", { columns: Object.values(STATUS).map((s) => s.name) });
    }
    if (!fields.find((f) => f.name === "Schritt")) {
      await gh(["project", "field-create", String(number), "--owner", owner, "--name", "Schritt",
        "--data-type", "SINGLE_SELECT", "--single-select-options", Object.values(STEPS).join(",")]);
    }
    // Altes Zusatzfeld aus der ersten Version entfernen
    const legacy = fields.find((f) => f.name === "Factory");
    if (legacy) await gh(["project", "field-delete", "--id", legacy.id]);

    fields = await fieldList(owner, number);
    board = { id: project.id, status: toField(fields.find((f) => f.name === "Status")), step: toField(fields.find((f) => f.name === "Schritt")) };
    log("board:ready", { project: project.title });
  } catch (e) {
    log("board:error", { error: String(e) });
  }
}

async function syncBoard(cfg: Config, url: string, status: string, step?: string) {
  if (!board || !cfg.project) return;
  const optionId = board.status.options[STATUS[status]?.name];
  if (!optionId) return;
  const key = `${status}:${step ?? ""}`;
  let entry = boardItems.get(url);
  if (entry?.key === key) return;
  try {
    if (!entry) {
      const item = JSON.parse(await gh(["project", "item-add", String(cfg.project.number), "--owner", cfg.project.owner, "--url", url, "--format", "json"]));
      entry = { itemId: item.id };
      boardItems.set(url, entry);
    }
    await gh(["project", "item-edit", "--id", entry.itemId, "--project-id", board.id, "--field-id", board.status.id, "--single-select-option-id", optionId]);
    const stepId = status === "working" && step ? board.step.options[STEPS[step]] : undefined;
    if (stepId) await gh(["project", "item-edit", "--id", entry.itemId, "--project-id", board.id, "--field-id", board.step.id, "--single-select-option-id", stepId]);
    else await gh(["project", "item-edit", "--id", entry.itemId, "--project-id", board.id, "--field-id", board.step.id, "--clear"]);
    entry.key = key;
  } catch (e) {
    log("board:sync-error", { url, error: String(e) });
  }
}

// ---------- Jobs ----------

const containerName = (repo: string, n: number) => `sf-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}-${n}`;
const jobDir = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "jobs", `${repo.replace("/", "__")}__${n}`);

// ---------- Live-Monitoring (L9/E-2), standardmäßig aus ----------

const liveRuns = new Map<string, LiveRun>();
const liveEnabled = (cfg: Config) => cfg.live?.enabled === true;
// Ein `stream_id` je Runner-Start; alle Läufe dieses Prozesses teilen ihm (lückenlose seq).
let liveStreamId: string | null = null;
const liveStream = () => (liveStreamId ??= ulid());

/**
 * Herzschlag im Leerlauf (L9, Spec 6.6): Ohne laufenden Auftrag kommt kein `source.alive` aus einer Tail-Schleife.
 * Dann schreibt der Runner selbst alle `SOURCE_ALIVE_MS` eines in den gemeinsamen Strom, sonst zeigt das Management
 * im Leerlauf "Engine-Daten veraltet". Läuft ein Auftrag, sendet dessen Tail-Schleife das Lebenszeichen; hier nichts doppelt.
 * Fehler hier dürfen den Runner nie stören.
 */
export function idleHeartbeat(cfg: Config, activeRuns: number, now?: Date): boolean {
  if (!liveEnabled(cfg) || activeRuns > 0) return false;
  try {
    writeIdleAlive({ liveDir: join(cfg.dataDir, "live"), streamId: liveStream() }, now);
    return true;
  } catch (e) {
    log("live:alive-error", { error: String(e) });
    return false;
  }
}

function startIdleHeartbeat(getCfg: () => Config) {
  const beat = () => { idleHeartbeat(getCfg(), liveRuns.size); };
  beat();
  const timer = setInterval(beat, SOURCE_ALIVE_MS);
  (timer as { unref?: () => void }).unref?.();
}

/** Bekannte Geheimnisse, die Stufe 1 zusätzlich zu den Mustern vollständig sperrt. */
function liveKnownSecrets(cfg: Config): string[] {
  return [
    process.env.CLAUDE_CODE_OAUTH_TOKEN, process.env.ANTHROPIC_API_KEY, process.env.ANTHROPIC_AUTH_TOKEN,
    process.env.GH_TOKEN, process.env.GITHUB_TOKEN, cfg.preview?.password, ...leaseKnownSecrets,
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
}

/** Startet Beobachtung und Ereignisstrom für einen gerade gestarteten Container. */
function startLiveRun(cfg: Config, repo: string, issue: number, phase: Phase, mode: Mode, dir: string, name: string) {
  if (!liveEnabled(cfg)) return;
  try {
    const live = new LiveRun({
      jobDir: dir,
      liveDir: join(cfg.dataDir, "live"),
      stateDir: join(cfg.dataDir, "live-state"),
      header: {
        run_id: ulid(), stream_id: liveStream(), repo, issue, phase, mode,
        workflow: cfg.workflow, model_configured: cfg.model,
      },
      knownSecrets: liveKnownSecrets(cfg),
      maxContentBytes: cfg.live?.contentMaxBytes,
      runContentLimit: cfg.live?.runContentLimit,
      tickMs: cfg.live?.tickMs,
      drainMs: cfg.live?.drainMs,
      log,
    });
    live.start();
    live.startTail();
    liveRuns.set(name, live);
  } catch (e) {
    log("live:start-error", { repo, issue, error: String(e) });
  }
}
const scenarioDir = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "scenarios", `${repo.replace("/", "__")}__${n}`);
const agentLimits = (cfg: Config) => ["--memory", cfg.containerMemory, "--memory-swap", cfg.containerMemory, "--pids-limit", "4096", "--shm-size", "1g"];

async function listContainers(): Promise<Container[]> {
  const names = (await docker(["ps", "-a", "--filter", "label=software-factory=1", "--format", "{{.Names}}"])).split("\n").filter(Boolean);
  const result: Container[] = [];
  for (const name of names) {
    const info = JSON.parse(await docker(["inspect", name]))[0];
    result.push({
      name, repo: info.Config.Labels["sf.repo"], work: info.Config.Labels["sf.work"] || info.Config.Labels["sf.repo"], issue: Number(info.Config.Labels["sf.issue"]),
      phase: (info.Config.Labels["sf.phase"] ?? "build") as Phase,
      mode: info.Config.Labels["sf.mode"] ?? "new",
      guarded: info.Config.Labels["sf.guarded"] === "1", // geschützte Kette (CI-Selbstkorrektur): der Host-Pfad der Kette wertet sie aus, nie `finish`
      finishedAt: info.State.FinishedAt,
      running: info.State.Running, startedAt: info.State.StartedAt, exitCode: info.State.ExitCode,
    });
  }
  return result;
}

export function buildPrompt(cfg: Config, repo: string, issue: Issue, phase: Phase, mode: Mode, prUrl?: string, extra?: string, work = repo): string {
  const modeText: Record<Mode, string> = {
    new: "Neuer Lauf",
    answer: "Fortsetzung nach einer Antwort des Menschen (siehe letzte Kommentare)",
    "change-request": `Änderungswunsch zum offenen PR ${prUrl ?? ""} (siehe letzte Kommentare). Arbeite auf demselben Branch weiter, keinen neuen PR öffnen.`,
    retry: "Erneuter Versuch nach einem Fehler (siehe letzte Kommentare für Hinweise)",
    rework: `Rückgabe aus der Abnahme: Behebe die Befunde aus dem letzten Kommentar „Abnahme nicht bestanden" am offenen PR ${prUrl ?? ""}.`,
  };
  // Kommentare von nicht berechtigten Personen bekommt der Agent nicht zu sehen
  const comments = issue.comments.filter((c) => !c.body.includes(TICKET_MARK)).map((c) => {
    const who = loginOf(c) || "unbekannt";
    if (isFactoryComment(c)) return `### Factory · ${c.createdAt}\n${c.body.replace(/<!-- software-factory:[\w:]+ -->\n?/g, "")}`;
    if (!isTrusted(cfg, who)) return `### ${who} · ${c.createdAt}\n_(Kommentar ausgeblendet: ${who} ist für die Factory nicht berechtigt. Nicht beachten.)_`;
    return `### ${who} · ${c.createdAt}\n${c.body.replace(/<!-- software-factory:[\w:]+ -->\n?/g, "")}`;
  }).join("\n\n");
  const start = phase === "check"
    ? `Phase **Prüfung**: Prüfe nur, entwickle nichts. Beginne mit \`factory-report checking "..."\` und ende mit approved (vorher Testszenarien nach /scenarios/scenarios.md), question oder rejected.`
    : phase === "build"
      ? cfg.workflow === "pocock"
        ? `Phase **Bau**: Die Prüfung ist bestanden (siehe Verlauf). Die Factory steuert die Schritte; was jetzt zu tun ist, steht in den Anweisungen zu diesem Schritt.`
        : `Phase **Bau**: Die Prüfung ist bestanden (siehe Verlauf). Beginne mit \`factory-report architecture "..."\` (bei Änderungswunsch oder Rückgabe aus der Abnahme direkt mit implementing). Ende mit built.`
      : `Phase **Abnahme**: Du bist der unabhängige Prüfer für den PR ${prUrl ?? ""}. Ende mit accepted, rework oder (nur in der letzten Runde) unresolved.`;
  return [
    `# Auftrag`,
    ...(work === repo
      ? [`- Repo: ${repo}`]
      : [`- Issue-Repository (Status, Kommentare, Tickets): ${repo}`, `- Ziel-Repository (Code, Branch, Pull Request): ${work}. Ändere nur dort, nie im Issue-Repository.`]),
    `- Issue: ${work === repo ? "#" : `${repo}#`}${issue.number} (${issue.url})`, `- Branch: factory/${issue.number}`,
    `- Workflow: ${cfg.workflow} (Beschreibung: /factory/workflows/${cfg.workflow}/workflow.md)`,
    `- Phase: ${phase === "check" ? "Prüfung" : phase === "build" ? "Bau" : "Abnahme"}`,
    `- Modus: ${modeText[mode]}`,
    ...(extra ? [`- ${extra}`] : []),
    ``, `## Issue: ${issue.title}`, ``, issue.body || "_(kein Text)_",
    ``, `## Verlauf`, ``, comments || "_(keine Kommentare)_",
    ``, `Folge dem Factory-Playbook aus deinem System-Prompt. ${start}`,
  ].join("\n");
}

/** Job-Image für ein Repo: Standard-Image oder, falls das Repo .factory/Dockerfile hat, ein darauf aufbauendes eigenes. */
async function imageFor(cfg: Config, repo: string): Promise<string> {
  let file: { sha: string; content: string };
  try { file = JSON.parse(await gh(["api", `repos/${repo}/contents/.factory/Dockerfile`])); } catch { return cfg.image; }
  const base = (await docker(["image", "inspect", cfg.image, "--format", "{{.Id}}"])).trim().replace("sha256:", "").slice(0, 12);
  const tag = `sf-job-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}:${file.sha.slice(0, 12)}-${base}`;
  const exists = await docker(["image", "inspect", tag]).then(() => true).catch(() => false);
  if (!exists) {
    const dir = join(cfg.dataDir, "images", repo.replace("/", "__"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Dockerfile"), Buffer.from(file.content, "base64").toString("utf8"));
    log("image:building", { repo, tag });
    await docker(["build", "-q", "-t", tag, dir], undefined, 45 * 60_000);
    log("image:built", { repo, tag });
  }
  return tag;
}

/**
 * Was für den Container eines Laufs gilt. `imageRepo` ist das Repository, dessen `.factory/Dockerfile` das Image bestimmt (das Ziel, nicht das Issue-Repository).
 * Container und Job-Verzeichnis tragen das Issue-Repository (eindeutig je Repository und Nummer), das Ziel steht zusätzlich als Label `sf.work`.
 */
export function launchPlan(cfg: Config, repo: string, issue: Issue, phase: Phase, mode: Mode, work: string, dir: string, scen: string, env: AgentEnv = process.env, extraEnv: readonly string[] = ["ANTHROPIC_BASE_URL"]) {
  return {
    name: containerName(repo, issue.number),
    imageRepo: work,
    input: {
      guarded: false as const, name: containerName(repo, issue.number), repo, issue: issue.number, phase, mode, model: cfg.model, workflow: cfg.workflow,
      ...(work !== repo ? { work } : {}),
      limits: agentLimits(cfg), authVar: agentAuthVar(env), extraEnv: [...extraEnv], workDir: dir, scenariosDir: scen,
    },
  };
}

/** Das gemergte Pull-Request-Paar eines Issues: gesucht wird im Ziel-Repository. Bei unklarer Zuordnung wird nichts gefunden (nie geraten). */
export async function findMergedPr(
  cfg: Config, repo: string, issue: Issue, find: (repo: string, n: number, state: "open" | "merged" | "all") => Promise<{ headRefOid?: string } | undefined> = findPr,
) {
  const target = resolveTarget(cfg, repo, issue);
  if ("error" in target) return undefined;
  return find(target.work, issue.number, "merged");
}

/**
 * Entfernt die Quellen eines vorherigen Laufs aus dem Job-Verzeichnis, bevor ein neuer Container startet.
 * Das Verzeichnis wird bei Wiederaufnahme (rework/answer/change-request) wiederverwendet; ein neuer Lauf
 * startet mit `factory_offset: 0` und darf deshalb keine Zeilen eines Vorlaufs erneut lesen.
 * `tickets.json` bleibt bewusst liegen: Meldungen des Agenten überstehen Wiederaufnahme und Neustart.
 */
export function clearRunSources(dir: string) {
  // `claude.jsonl` und `claude.err` gehören dazu: Der Entrypoint leert sie erst beim Containerstart. Bis dahin liest die
  // Tail-Schleife sonst die Datei des Vorlaufs und ordnet dessen Ereignisse dem neuen Lauf zu (A3: 208 Ereignisse vor Laufstart).
  // `finish()` liest beide erst nach dem Lauf, der neue Container legt sie neu an.
  for (const f of ["status.json", "verify.json", "verify.md", "acceptance.json", "factory-events.jsonl", "claude.jsonl", "claude.err"]) {
    rmSync(join(dir, f), { force: true });
  }
}

async function launch(cfg: Config, repo: string, issue: Issue, phase: Phase, mode: Mode, prUrl?: string, extra?: string, work = repo) {
  const name = containerName(repo, issue.number);
  const dir = jobDir(cfg, repo, issue.number);
  mkdirSync(dir, { recursive: true });
  chownSync(dir, CONTAINER_UID, CONTAINER_UID);
  clearRunSources(dir);
  const hint = cfg.workflow === "pocock" && phase === "build" ? ticketHint(cfg, repo, issue.number) : "";
  writeJobFile(join(dir, "prompt.md"), buildPrompt(cfg, repo, issue, phase, mode, prUrl, [extra, hint].filter(Boolean).join(". ") || undefined, work));

  if (phase === "check" && !issue.comments.some((c) => isFactoryComment(c) && c.body.includes(`${MARK}claimed`))) {
    await comment(repo, issue.number, "claimed",
      `🏭 Die Factory hat das Issue übernommen und prüft es jetzt. Den Fortschritt siehst du am Status (Label bzw. Board).`);
  }
  const status = phase === "check" ? "checking" : phase === "build" ? "working" : "accepting";
  // Testszenarien liegen außerhalb des Repos: Prüfung schreibt sie, Abnahme liest sie, der Bau sieht sie nie
  const scen = scenarioDir(cfg, repo, issue.number);
  mkdirSync(scen, { recursive: true });
  chownSync(scen, CONTAINER_UID, CONTAINER_UID);
  await setStage(repo, issue, status);
  await syncBoard(cfg, issue.url, status);

  const ghToken = (await gh(["auth", "token"])).trim();
  await docker(["rm", "-f", name]).catch(() => {});
  // Die Argumente baut `buildDockerArgs` (ci-docker.ts); `guarded: false` ist der bisherige Weg, Byte für Byte (T-60).
  // Die Werte von GH_TOKEN und dem Claude-Zugang kommen aus der Umgebung, nicht aus der Kommandozeile.
  // Provider-Profil des Managements nur für diesen Run (ADR 0026). Ohne Profil: unverändert (Rückfall, V-3/V-6).
  // Die Basis-URL des Runners geht nur mit, wenn das Profil selbst eine mitbringt; sonst bekäme ein Abo-Token die OpenRouter-URL.
  const lease = await acquireLease();
  const runEnv: AgentEnv = lease ? lease.env : process.env;
  const plan = launchPlan(lease ? { ...cfg, model: lease.model } : cfg, repo, issue, phase, mode, work, dir, scen, runEnv, lease ? ("ANTHROPIC_BASE_URL" in lease.env ? ["ANTHROPIC_BASE_URL"] : []) : undefined);
  await docker(buildDockerArgs({ ...plan.input, image: await imageFor(cfg, plan.imageRepo) }), { GH_TOKEN: ghToken, ...(lease ? lease.env : {}) });
  startLiveRun(cfg, repo, issue.number, phase, mode, dir, name);
  log("job:started", { repo, ...(work !== repo ? { work } : {}), issue: issue.number, phase, mode, container: name });
}

/** Nach einem Bau-Lauf: Sind die Pflicht-Checks auf genau dem gepushten Stand grün und ist die Spec unverändert? */
async function checkBuild(repo: string, issue: number, dir: string, prUrl?: string): Promise<string | null> {
  const verify = readJobJson(join(dir, "verify.json"));
  if (!verify || verify.ok !== true || !Array.isArray(verify.results) || verify.results.length === 0) {
    return "Die Pflicht-Checks wurden nicht ausgeführt oder sind nicht grün (`factory-verify`).";
  }
  let head = "";
  try { head = (await gh(["api", `repos/${repo}/git/ref/heads/factory/${issue}`, "--jq", ".object.sha"])).trim(); } catch {}
  if (!head) return `Der Branch \`factory/${issue}\` wurde nicht gepusht.`;
  if (verify.sha !== head) return `Die Checks liefen auf \`${String(verify.sha).slice(0, 7)}\`, gepusht ist aber \`${head.slice(0, 7)}\`. Nach dem letzten Commit muss \`factory-verify\` erneut laufen.`;
  if (prUrl) {
    try {
      const files = (await gh(["pr", "diff", prUrl, "--name-only"])).split("\n");
      const spec = files.find((f) => /^features\/[^/]+\/spec\.md$/.test(f.trim()));
      if (spec) return `Der Pull Request ändert die Spec \`${spec.trim()}\`. Die Spec ist der Vertrag und darf nur vom Menschen geändert werden.`;
    } catch {}
  }
  return null;
}

/** Wertet einen beendeten Container aus und räumt ihn weg. `reason` = Grund, warum der Runner ihn beendet hat. */
async function finish(cfg: Config, c: Container, reason?: string) {
  const dir = jobDir(cfg, c.repo, c.issue);
  const status: { status?: string; step?: string; pr?: string; unresolved?: boolean } = readJobJson(join(dir, "status.json")) ?? {};
  let result: any = {};
  const tail = readJobFile(join(dir, "claude.jsonl"), 500_000) ?? "";
  try { result = JSON.parse(tail.trim().split("\n").pop() ?? ""); } catch {}

  const endStates: Record<Phase, string[]> = {
    check: ["approved", "question", "rejected", "failed"],
    build: ["accepting", "question", "failed"],
    accept: ["review", "working", "question", "failed"], // working = Rückgabe an die Entwicklung
  };
  let problem = reason ?? null;
  if (!problem && !(status.status && endStates[c.phase].includes(status.status))) problem = "Der Lauf hat kein Ergebnis gemeldet.";
  if (!problem && (c.exitCode !== 0 || result.is_error)) problem = `Claude Code wurde mit einem Fehler beendet (Exit-Code ${c.exitCode}).`;
  if (!problem && c.phase === "build" && status.status === "accepting") problem = await checkBuild(c.work ?? c.repo, c.issue, dir, status.pr);
  const ended = !problem;

  // Live-Monitoring: letzten Rest drainen, dann den Lebenszyklus abschließen. Ein Fehler hier darf den Lauf nicht kippen.
  const live = liveRuns.get(c.name) ?? null;
  const liveRunId = live?.runId ?? null;
  if (live) {
    try {
      if (!reason) live.finish({ exitCode: c.exitCode, status: status.status ?? null, ended });
      else if (/zeitlimit/i.test(reason)) live.abort("timeout");
      else live.abort("stopped_by_runner");
    } catch (e) { log("live:finish-error", { repo: c.repo, issue: c.issue, error: String(e) }); }
    liveRuns.delete(c.name);
    if (liveRunId) rmSync(join(cfg.dataDir, "live-state", `${liveRunId}.json`), { force: true });
  }

  // Abnahme beendet: Nachweise je Ticket festhalten (ein Fehler hier darf den Lauf nicht kippen)
  if (ended && c.phase === "accept" && cfg.workflow === "pocock") {
    await recordAcceptance(cfg, c.repo, c.issue, c.work ?? c.repo).catch((e) => log("ticket:record-error", { repo: c.repo, issue: c.issue, error: String(e) }));
  }
  const metricStatus = ended ? (status.status === "review" && status.unresolved ? "unresolved" : status.status) : "failed";

  log("job:finished", {
    repo: c.repo, issue: c.issue, phase: c.phase, exitCode: c.exitCode, status: metricStatus, problem,
    minutes: result.duration_ms ? Math.round(result.duration_ms / 60000) : null,
    turns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null,
  });
  const errTail = redact(readJobFile(join(dir, "claude.err"), 1500) ?? "");
  // Kurze Zusammenfassung des Laufs dauerhaft festhalten: Grundlage für den Verbesserungs-Lauf
  try {
    const runsDir = join(cfg.dataDir, "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(join(runsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}__${c.repo.replace("/", "__")}__${c.issue}__${c.phase}.json`), JSON.stringify(attachRunId({
      repo: c.repo, issue: c.issue, phase: c.phase, mode: c.mode, exitCode: c.exitCode,
      status: metricStatus, problem, reported: status,
      result: typeof result.result === "string" ? redact(result.result.slice(0, 4000)) : null,
      turns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null, errTail,
    }, liveRunId), null, 2));
  } catch (e) { log("runs:error", { error: String(e) }); }
  // Dauerhaft festhalten, auch nach dem Aufräumen: Grundlage für factory-stats
  const seconds = Math.max(0, Math.round((Date.parse(c.finishedAt) - Date.parse(c.startedAt)) / 1000));
  appendFileSync(join(cfg.dataDir, "metrics.jsonl"), JSON.stringify(attachRunId({
    t: new Date().toISOString(), repo: c.repo, issue: c.issue, phase: c.phase, mode: c.mode,
    status: metricStatus, exitCode: c.exitCode, seconds: Number.isFinite(seconds) ? seconds : null,
    turns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null, model: cfg.model,
  }, liveRunId)) + "\n");

  if (ended) {
    setState(cfg, c.repo, c.issue, {});
  } else {
    let detail = typeof result.result === "string" ? result.result.slice(-1500) : "";
    if (!detail) detail = errTail.slice(-800);
    detail = redact(detail).replace(/```/g, "'''").trim();
    const issue = JSON.parse(await gh(["issue", "view", String(c.issue), "-R", c.repo, "--json", "number,title,body,url,labels,comments"]));
    await setStage(c.repo, issue, "failed");
    await syncBoard(cfg, issue.url, "failed");
    await comment(c.repo, c.issue, `failed:${c.phase}`,
      `### ⚠️ Der Lauf wurde ohne gültiges Ergebnis beendet\n\n**Grund:** ${problem}\n\n` +
      (detail ? "Letzte Ausgabe:\n```\n" + detail + "\n```\n\n" : "") +
      `_Schreib einen Kommentar mit einem Hinweis, dann versucht die Factory es erneut._`);
  }
  await docker(["rm", "-f", c.name]).catch(() => {});
}

// ---------- Vorschau pro Pull Request (optional) ----------

const CADDYFILE = "/etc/software-factory/Caddyfile";
const PREVIEW_PORT = (slot: number) => 4000 + slot; // von außen erreichbar (mit Passwort)
const INTERNAL_PORT = (slot: number) => 5000 + slot; // nur lokal, dahinter läuft die App
let caddyHash: string | null = null;
let caddyFresh = false; // Caddy einmal pro Runner-Start neu aufsetzen (Konfiguration kann sich geändert haben)
const previewNoticePosted = new Set<string>();

type Preview = { name: string; repo: string; issue: number; sha: string; slot: number; running: boolean };

async function listPreviews(): Promise<Preview[]> {
  const names = (await docker(["ps", "-a", "--filter", "label=sf.preview=1", "--format", "{{.Names}}"])).split("\n").filter(Boolean);
  const result: Preview[] = [];
  for (const name of names) {
    const info = JSON.parse(await docker(["inspect", name]))[0];
    const l = info.Config.Labels;
    result.push({ name, repo: l["sf.repo"], issue: Number(l["sf.issue"]), sha: l["sf.sha"], slot: Number(l["sf.slot"]), running: info.State.Running });
  }
  return result;
}

export const previewLink = (cfg: Config, slot: number) =>
  cfg.preview?.domain ? `https://${cfg.preview.domain}:${PREVIEW_PORT(slot)}` : `http://${cfg.preview?.host}:${PREVIEW_PORT(slot)}`;

export function caddyConfig(cfg: Config, slots: number[], hash: string): string {
  const domain = cfg.preview?.domain;
  // Mit Domain holt Caddy selbst ein Zertifikat (Ports 80 und 443 müssen erreichbar sein). Ohne Domain nur HTTP.
  const global = domain ? `{\n  admin localhost:2019\n}` : `{\n  auto_https off\n  admin localhost:2019\n}`;
  const blocks = slots.map((slot) =>
    `${domain ? `${domain}:${PREVIEW_PORT(slot)}` : `:${PREVIEW_PORT(slot)}`} {\n  basic_auth {\n    factory ${hash}\n  }\n  reverse_proxy 127.0.0.1:${INTERNAL_PORT(slot)}\n}`);
  if (domain) blocks.unshift(`${domain} {\n  respond "Software Factory: Vorschauen laufen auf eigenen Ports." 200\n}`);
  return `${global}\n\n${blocks.join("\n\n")}\n`;
}

async function writeCaddy(cfg: Config, previews: Preview[]) {
  if (!cfg.preview) return;
  if (!caddyHash) caddyHash = (await docker(["run", "--rm", "caddy:2-alpine", "caddy", "hash-password", "--plaintext", cfg.preview.password])).trim();
  writeFileSync(CADDYFILE, caddyConfig(cfg, previews.map((p) => p.slot), caddyHash));
  const running = (await docker(["ps", "--filter", "name=^sf-caddy$", "--format", "{{.Names}}"])).trim();
  if (!running || !caddyFresh) {
    await docker(["rm", "-f", "sf-caddy"]).catch(() => {});
    // Zertifikate liegen im Volume sf-caddy-data und überleben Neustarts
    await docker(["run", "-d", "--name", "sf-caddy", "--network", "host", "--restart", "unless-stopped",
      "-v", `${CADDYFILE}:/etc/caddy/Caddyfile:ro`, "-v", "sf-caddy-data:/data", "caddy:2-alpine"]);
    caddyFresh = true;
  } else {
    await docker(["exec", "sf-caddy", "caddy", "reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]);
  }
}

const previewDir = (cfg: Config, name: string) => join(cfg.dataDir, "previews", name);

/** Startet/aktualisiert Vorschauen für offene Factory-PRs und räumt alte weg. */
async function syncPreviews(cfg: Config, repo: string, issues: Issue[]) {
  if (!cfg.preview) return;
  const max = cfg.preview.max ?? 1;
  let previews = (await listPreviews()).filter((p) => p.repo === repo);
  const wanted = new Map<number, { url: string; number: number; sha: string }>();
  for (const issue of issues.filter((i) => stageOf(i) === "review")) {
    const pr = JSON.parse(await gh(["pr", "list", "-R", repo, "--head", `factory/${issue.number}`, "--state", "open", "--json", "number,url,headRefOid"]))[0];
    if (pr) wanted.set(issue.number, { url: pr.url, number: pr.number, sha: pr.headRefOid });
  }

  let changed = !caddyFresh;
  // Weg mit Vorschauen ohne offenen PR, mit altem Stand oder abgestürzt
  for (const p of previews) {
    const w = wanted.get(p.issue);
    if (!w || w.sha !== p.sha || !p.running) {
      await docker(["rm", "-f", p.name]).catch(() => {});
      rmSync(previewDir(cfg, p.name), { recursive: true, force: true });
      log("preview:stopped", { repo, issue: p.issue, reason: !w ? "kein offener PR" : w.sha !== p.sha ? "neuer Stand" : "abgestürzt" });
      changed = true;
    }
  }
  const all = await listPreviews();
  previews = all.filter((p) => p.repo === repo);
  const usedSlots = new Set(all.map((p) => p.slot));

  for (const [issueNr, pr] of wanted) {
    if (previews.some((p) => p.issue === issueNr)) continue;
    const slot = Array.from({ length: max }, (_, i) => i + 1).find((s) => !usedSlots.has(s));
    if (!slot) { log("preview:no-slot", { repo, issue: issueNr }); continue; }
    usedSlots.add(slot);
    const name = `sf-preview-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}-${issueNr}`;
    const image = await imageFor(cfg, repo);

    // 1. Quellcode in einem kurzen Container mit GitHub-Zugang holen …
    const src = previewDir(cfg, name);
    rmSync(src, { recursive: true, force: true });
    mkdirSync(src, { recursive: true });
    chownSync(src, CONTAINER_UID, CONTAINER_UID);
    const ghToken = (await gh(["auth", "token"])).trim();
    await docker(["run", "--rm", "-e", `REPO=${repo}`, "-e", `BRANCH=factory/${issueNr}`, "-e", "GH_TOKEN",
      "-v", `${src}:/src`, "--entrypoint", "bash", image, "-c",
      `gh auth setup-git >/dev/null && gh repo clone "$REPO" /src/app -- --quiet --depth 1 --branch "$BRANCH"`], { GH_TOKEN: ghToken });

    // 2. … und die App ohne jegliche Zugangsdaten starten
    await docker(["run", "-d", "--name", name,
      "--label", "sf.preview=1", "--label", `sf.repo=${repo}`, "--label", `sf.issue=${issueNr}`,
      "--label", `sf.sha=${pr.sha}`, "--label", `sf.slot=${slot}`,
      "-p", `127.0.0.1:${INTERNAL_PORT(slot)}:3000`,
      "--memory", cfg.preview.memory ?? "1500m", "--pids-limit", "2048",
      "-v", `${src}/app:/app`, "--entrypoint", "/factory/preview.sh", image]);
    changed = true;
    const link = previewLink(cfg, slot);
    log("preview:started", { repo, issue: issueNr, pr: pr.number, url: link });

    const key = `${repo}#${pr.number}`;
    if (!previewNoticePosted.has(key)) {
      const comments = JSON.parse(await gh(["pr", "view", String(pr.number), "-R", repo, "--json", "comments"])).comments as Comment[];
      if (!comments.some((c) => isFactoryComment(c) && c.body.includes(`${MARK}preview -->`))) {
        await gh(["pr", "comment", String(pr.number), "-R", repo, "--body-file", "-"],
          `${MARK}preview -->\n### 🔍 Vorschau zum Durchklicken\n\n${link}\n\nLogin: \`factory\` · Passwort: steht in \`/etc/software-factory/config.json\` auf dem Server.\n\n_Die Vorschau braucht nach jedem neuen Stand 1–2 Minuten zum Starten. Nach Merge oder Schließen des PRs wird sie entfernt._`);
      }
      previewNoticePosted.add(key);
    }
  }
  if (changed) await writeCaddy(cfg, await listPreviews());
}

// ---------- Verbesserungs-Lauf ----------
// Wertet alle bisherigen Läufe aus und schlägt Änderungen an Playbook/Skills als PR im Factory-Repo vor.
// Auslöser: `factory-improve` (legt eine Anforderungs-Datei an) oder automatisch alle improve.everyDays Tage.
// Belegt einen Agent-Platz wie jeder andere Lauf.

async function improveRunning(cfg: Config): Promise<boolean> {
  const lines = (await docker(["ps", "-a", "--filter", "label=sf.improve=1", "--format", "{{.Names}}|{{.State}}|{{.RunningFor}}"])).trim().split("\n").filter(Boolean);
  let running = false;
  for (const line of lines) {
    const [name, state] = line.split("|");
    if (state === "running") {
      const started = JSON.parse(await docker(["inspect", name]))[0].State.StartedAt;
      if ((Date.now() - Date.parse(started)) / 60000 <= cfg.jobTimeoutMinutes) { running = true; continue; }
      log("improve:timeout", { container: name });
      await docker(["kill", name]).catch(() => {});
    }
    const out = await docker(["logs", "--tail", "5", name]).catch(() => "");
    log("improve:finished", { container: name, tail: redact(out.trim().slice(-600)) });
    await docker(["rm", "-f", name]).catch(() => {});
  }
  return running;
}

async function maybeImprove(cfg: Config, freeSlots: number) {
  if (freeSlots <= 0) return;
  const requested = join(cfg.dataDir, "improve-requested");
  const lastRun = join(cfg.dataDir, "improve-last");
  const days = cfg.improve?.everyDays;
  const due = !!days && (!existsSync(lastRun) || Date.now() - statSync(lastRun).mtimeMs > days * 86400000);
  if (!existsSync(requested) && !due) return;
  rmSync(requested, { force: true });
  if (!cfg.factoryRepo) { log("improve:error", { error: "factoryRepo fehlt in der Config" }); return; }
  writeFileSync(lastRun, new Date().toISOString());

  const work = join(cfg.dataDir, "improve-work");
  const runs = join(cfg.dataDir, "runs");
  const metrics = join(cfg.dataDir, "metrics.jsonl");
  mkdirSync(work, { recursive: true }); mkdirSync(runs, { recursive: true });
  if (!existsSync(metrics)) writeFileSync(metrics, "");
  chownSync(work, CONTAINER_UID, CONTAINER_UID);
  const ghToken = (await gh(["auth", "token"])).trim();
  const lease = await acquireLease();
  await docker(["run", "-d", "--name", "sf-improve", "--label", "sf.improve=1",
    ...agentLimits(cfg),
    "-e", `REPO=${cfg.factoryRepo}`, "-e", `MODEL=${lease ? lease.model : cfg.model}`, "-e", "GH_TOKEN", ...(lease ? agentEnvArgs(lease.env, "ANTHROPIC_BASE_URL" in lease.env) : agentEnvArgs()),
    "-v", `${work}:/work`, "-v", `${runs}:/data/runs:ro`, "-v", `${metrics}:/data/metrics.jsonl:ro`,
    "--entrypoint", "/factory/improve.sh", cfg.image], { GH_TOKEN: ghToken, ...(lease ? lease.env : {}) });
  log("improve:started", { repo: cfg.factoryRepo });
}

// ---------- Hauptschleife ----------

/** Ein Lauf ging verloren (z. B. Server-Neustart): einmal automatisch neu starten, danach entscheidet der Mensch. */
async function lostJob(cfg: Config, repo: string, issue: Issue): Promise<boolean> {
  const s = getState(cfg, repo, issue.number);
  if ((s.lostRetries ?? 0) < 1) { setState(cfg, repo, issue.number, { ...s, lostRetries: (s.lostRetries ?? 0) + 1 }); return true; }
  await setStage(repo, issue, "failed");
  await syncBoard(cfg, issue.url, "failed");
  await comment(repo, issue.number, `failed:${lastFactoryMarker(issue)?.phase ?? "build"}`,
    `### ⚠️ Der Lauf ist wiederholt verloren gegangen\n\nDie Factory startet ihn nicht noch einmal automatisch, damit keine Endlosschleife entsteht.\n\n_Schreib einen Kommentar, dann versucht sie es erneut._`);
  setState(cfg, repo, issue.number, {});
  return false;
}

/** Trägt ein Issue das Freigabe-Label oder einen Status `<label>:<status>`? Dann ist es eine von der Factory bearbeitete Spec. */
export const isFactoryTracked = (labels: string[], label: string): boolean =>
  labels.some((n) => n === label || n.startsWith(`${label}:`));

/**
 * Welche der freigegebenen Issues sind eigene Aufgaben?
 * - Ohne Elternteil: immer.
 * - Mit Elternteil, der selbst von der Factory bearbeitet wird (Label oder Status): nein. Das sind die Tickets seiner Spec (Pocock, /to-tickets).
 * - Mit Elternteil ohne Factory-Label: ja. Das Sub-Issue wurde einzeln freigegeben, der Elternteil dient nur der Gliederung.
 * Im Zweifel (Elternteil nicht lesbar) bleibt das Sub-Issue Teil seiner Spec, es wird also nicht gestartet.
 */
export async function selectTasks(
  issues: Issue[],
  label: string,
  parentLabels: (parent: number) => Promise<string[] | null>,
): Promise<Issue[]> {
  const cache = new Map<number, Promise<string[] | null>>();
  const kept: Issue[] = [];
  for (const issue of issues) {
    if (!issue.parent) { kept.push(issue); continue; }
    const parent = issue.parent.number;
    if (!cache.has(parent)) cache.set(parent, parentLabels(parent).catch(() => null));
    const labels = await cache.get(parent)!;
    if (labels && !isFactoryTracked(labels, label)) kept.push(issue);
  }
  return kept;
}

async function readParentLabels(repo: string, parent: number): Promise<string[] | null> {
  try {
    const raw = JSON.parse(await gh(["issue", "view", String(parent), "-R", repo, "--json", "labels"]));
    return (raw.labels ?? []).map((l: { name: string }) => l.name);
  } catch (e) {
    log("parent:unreadable", { repo, parent, error: String(e) });
    return null;
  }
}

// ---------- CI-Selbstkorrektur (Issue #71): Stufen off und dry-run ----------

const ciRuntime = createCiRuntime();
const ciRoles = (cfg: Config) => ({
  isFactory: (c: Comment) => isFactoryComment(c),
  isHuman: (c: Comment) => !c.body.includes(MARK) && isTrusted(cfg, loginOf(c)),
});
const ciDeps = (cfg: Config, live?: CiReviewDeps["live"]): CiReviewDeps => ({
  gh: (args, input) => run(["gh", ...args], { input, timeoutMs: 60_000 }),
  log, now: () => Date.now(), postComment: comment, roles: ciRoles(cfg), redact,
  knownSecrets: () => [process.env.CLAUDE_CODE_OAUTH_TOKEN, process.env.ANTHROPIC_API_KEY, process.env.ANTHROPIC_AUTH_TOKEN, process.env.GH_TOKEN, process.env.GITHUB_TOKEN, cfg.preview?.password, ...leaseKnownSecrets]
    .filter((v): v is string => typeof v === "string" && v.length > 0),
  ...(live ? { live } : {}),
});

// Stufe on: Zustand der laufenden Ketten (nur im Speicher) und Verdrahtung. Bei off und dry-run wird nichts davon benutzt.
const liveRuntime = createLiveRuntime();
const rerunRuntime = createRerunRuntime();
const ciWireHost = (cfg: Config): WireHost => ({
  dataDir: cfg.dataDir, limits: agentLimits(cfg), model: cfg.model, workflow: cfg.workflow, maxReworks: cfg.maxReworks,
  uid: CONTAINER_UID, authVar: agentAuthVar(), imageFor: (repo) => imageFor(cfg, repo), lease: () => acquireLease(),
  ghToken: async () => (await gh(["auth", "token"])).trim(),
  gh: (args, input) => run(["gh", ...args], { input, timeoutMs: 60_000 }),
  log, redact, roles: ciRoles(cfg), postComment: comment,
  setStage: async (repo, n, stage) => {
    const fresh = JSON.parse(await gh(["issue", "view", String(n), "-R", repo, "--json", "labels"])) as { labels: { name: string }[] };
    await setStage(repo, { number: n, labels: fresh.labels } as Issue, stage);
  },
});
const ciWire = (cfg: Config) => createWire(ciWireHost(cfg), liveRuntime, rerunRuntime);
/** Hat mindestens ein Repository die wirksame Stufe on? Nur dann gibt es Recovery und Kettenlogik. */
const anyCiOn = (cfg: Config) => cfg.repos.some((r) => ciSettingsFor(cfg, r)?.mode === "on");
/** Schalterstufe je Repository. Ohne `ciFix` in der Config (oder bei `off`) ist es `off`: dann geschieht im Folgenden nichts. */
function ciSettingsFor(cfg: Config, repo: string) {
  if (cfg.ciFix === undefined) return null;
  const { settings, warnings } = resolveCiFixConfig(cfg.ciFix, repo);
  for (const w of warnings) if (!ciRuntime.warned.has(`${repo}:${w}`)) { ciRuntime.warned.add(`${repo}:${w}`); log("ci:config-warning", { repo, warning: w }); }
  return settings.mode === "off" ? null : settings;
}

async function tickRepo(cfg: Config, repo: string, containers: Container[], slots: { free: number }) {
  // Sub-Issues von Factory-Specs (z. B. Tickets aus /to-tickets) sind Teil ihrer Spec. Ein einzeln freigegebenes Sub-Issue unter
  // einem Elternteil ohne Factory-Label ist dagegen eine eigene Aufgabe (z. B. L9 unter einem Koordinations-Issue).
  const selected: Issue[] = await selectTasks(await listOpenIssues(cfg, repo), cfg.label, (p) => readParentLabels(repo, p));
  // Ziel-Repository je Issue (Code, Branch, Pull Request). Abgelehnte Issues fallen hier heraus und starten nie; ein laufender Container wird unten gestoppt.
  const assigned = await assignTargets(cfg, repo, selected, {
    access: (t) => verifyTargetAccess(readRepoAccess, t),
    reject: (i, why) => rejectTarget(repo, i, why),
  });
  const issues: Issue[] = assigned.issues;
  const workOf = (n: number) => assigned.work.get(n) ?? repo;
  issues.sort((a, b) => a.number - b.number); // älteste zuerst
  const openNumbers = new Set(issues.map((i) => i.number));

  // Label entfernt oder Issue geschlossen → laufenden Job stoppen und als beendet erfassen
  for (const c of containers.filter((c) => c.repo === repo && !openNumbers.has(c.issue))) {
    log("job:stopped", { repo, issue: c.issue, reason: "Label entfernt oder Issue geschlossen" });
    try { liveRuns.get(c.name)?.abort("stopped_by_runner"); } catch (e) { log("live:abort-error", { error: String(e) }); }
    liveRuns.delete(c.name);
    await docker(["kill", c.name]).catch(() => {});
    await docker(["rm", "-f", c.name]).catch(() => {});
    slots.free++;
  }

  // Alte Labels aus der ersten Version umstellen
  for (const issue of issues) {
    const legacy = LEGACY[stageOf(issue) ?? ""];
    if (legacy) await setStage(repo, issue, legacy);
  }

  // Review abgeschlossen: PR gemergt → Fertig
  const closed: Issue[] = JSON.parse(await gh(["issue", "list", "-R", repo, "--label", "factory:review", "--state", "closed",
    "--json", "number,title,body,url,labels,comments,author", "--limit", "20"]));
  for (const issue of [...closed, ...issues.filter((i) => stageOf(i) === "review")]) {
    const mergedPr = await findMergedPr(cfg, repo, issue); // bereits geschlossene Issues: nur die reine Zuordnung, bei Zweifel nichts tun
    if (mergedPr) {
      if (cfg.workflow === "pocock") {
        // Erst die verifizierten Tickets schließen. Schlägt das fehl, bleibt das Issue im Review und der nächste Durchlauf versucht es erneut.
        try { await closeTicketsAfterMerge(cfg, repo, issue, mergedPr.headRefOid ?? ""); }
        catch (e) { log("ticket:close-error", { repo, issue: issue.number, error: String(e) }); continue; }
      }
      await setStage(repo, issue, "done");
      await syncBoard(cfg, issue.url, "done");
      // Vor dem Löschen des Job-Verzeichnisses den Rest drainen (auch wenn kein finish() mehr kam).
      const lingering = liveRuns.get(containerName(repo, issue.number));
      if (lingering) {
        try { lingering.drain(); } catch (e) { log("live:drain-error", { repo, issue: issue.number, error: String(e) }); }
        lingering.stopTail();
        liveRuns.delete(containerName(repo, issue.number));
      }
      rmSync(jobDir(cfg, repo, issue.number), { recursive: true, force: true });
      rmSync(scenarioDir(cfg, repo, issue.number), { recursive: true, force: true });
      rmSync(stateFile(cfg, repo, issue.number), { force: true });
      log("job:done", { repo, issue: issue.number });
    }
  }

  for (const issue of issues) {
    // Läuft für dieses Issue eine geschützte Kette (nur Stufe on), gehört es ihr: der bestehende Ablauf fasst es nicht an
    if (liveRuntime.active.has(`${repo}#${issue.number}`)) continue;
    const status = stageOf(issue);
    const running = containers.find((c) => c.repo === repo && c.issue === issue.number && openNumbers.has(c.issue));
    if (cfg.workflow === "pocock" && ["working", "accepting", "review", "question", "failed"].includes(status ?? "")) {
      await reconcileTickets(cfg, repo, issue, running?.phase === "build")
        .catch((e) => log("ticket:reconcile-error", { repo, issue: issue.number, error: String(e) }));
    }
    if (running) {
      // Genauen Schritt aus dem laufenden Job aufs Board bringen
      const step = readJobJson(join(jobDir(cfg, repo, issue.number), "status.json"), 10_000)?.step || undefined;
      if (status) await syncBoard(cfg, issue.url, status, step);
      continue;
    }
    if (!status) { await setStage(repo, issue, "new"); }
    const current = stageOf(issue)!;
    await syncBoard(cfg, issue.url, current);
    if (current === "done") continue;
    // Stufe on, F-18: Ein Versuch der Kette ohne Ende (Neustart) ist verloren, nie ein Anlass für einen zweiten Start
    if ((current === "working" || current === "accepting") && workOf(issue.number) === repo && ciSettingsFor(cfg, repo)?.mode === "on") {
      const handled = await ciWire(cfg).recoverIssue({ repo, issue: issue.number, comments: issue.comments, status: current })
        .catch((e) => { log("ci:recover-error", { repo, issue: issue.number, error: redact(String(e)).slice(0, 200) }); return true; }); // fail-closed: nicht anfassen
      if (handled) continue;
    }

    // Was als Nächstes zu tun ist
    let phase: Phase | null = null;
    let mode: Mode = "new";
    let prUrl: string | undefined;
    let lost = false;
    const marker = lastFactoryMarker(issue);
    const answered = humanCommentsSinceFactory(cfg, issue).length > 0;
    if (current === "new") phase = "check";
    else if (current === "checking") { phase = "check"; mode = "retry"; lost = true; }          // Prüf-Job verloren
    else if (current === "approved") phase = "build";
    else if (current === "working") {
      phase = "build";
      mode = marker?.status === "rework" ? "rework" : "retry";                                  // Rückgabe aus der Abnahme oder Job verloren
      lost = mode === "retry";
      if (mode === "rework") prUrl = (await findPr(workOf(issue.number), issue.number, "open"))?.url;
    }
    else if (current === "accepting") { phase = "accept"; prUrl = (await findPr(workOf(issue.number), issue.number, "open"))?.url; }
    else if (answered && current === "question") { phase = (marker?.phase as Phase) ?? "check"; mode = "answer"; }
    else if (answered && current === "rejected") { phase = "check"; mode = "answer"; }
    else if (answered && current === "failed") { phase = (marker?.phase as Phase) ?? "build"; mode = "retry"; }
    else if (answered && current === "review") {
      prUrl = (await findPr(workOf(issue.number), issue.number, "open"))?.url;
      if (prUrl) { phase = "build"; mode = "change-request"; }
    }
    if (!phase) {
      // Nichts für den bestehenden Ablauf zu tun: Bei Stufe dry-run die CI beobachten. Bei off läuft hier keine Zeile mehr.
      const ci = current === "review" && workOf(issue.number) === repo ? ciSettingsFor(cfg, repo) : null; // CI-Selbstkorrektur nur im eigenen Repository
      if (ci) {
        const r = await ciReviewStep(ciDeps(cfg, ci.mode === "on" ? ciWire(cfg).live : undefined), ciRuntime, { repo, issue, settings: ci, slotFree: slots.free > 0 });
        if (r.outcome === "decided" && r.started) slots.free--; // die Kette belegt ab jetzt Plätze (laufende Container zählt der nächste Durchlauf)
      }
      continue;
    }
    // Ein gemeinsamer Platz-Pool für alle Phasen. Ohne freien Platz bleibt das Issue in seinem Status und kommt beim nächsten Durchlauf dran.
    if (slots.free <= 0) continue;
    if (lost && !(await lostJob(cfg, repo, issue))) continue;

    if (phase === "accept") {
      if (!prUrl) prUrl = (await findPr(workOf(issue.number), issue.number, "open"))?.url;
      const reworks = reworksSinceApproval(issue);
      const last = reworks >= cfg.maxReworks;
      await launch(cfg, repo, issue, "accept", mode, prUrl,
        `Abnahme-Runde: ${reworks + 1}${last ? " (letzte Runde: keine Rückgabe mehr. Bestanden → accepted, sonst unresolved)" : ""}`, workOf(issue.number));
    } else {
      await launch(cfg, repo, issue, phase, mode, prUrl, undefined, workOf(issue.number));
    }
    slots.free--;
  }

  await syncPreviews(cfg, repo, issues.filter((i) => workOf(i.number) === repo)).catch((e) => log("preview:error", { repo, error: String(e) }));
}

async function tick(cfg: Config) {
  let containers = await listContainers();

  // 1. Beendete Container auswerten, zu lange laufende stoppen und als Fehlschlag erfassen
  for (const c of containers) {
    try {
      if (c.guarded) continue; // Container der geschützten Kette: Auswertung, Zeitlimit (45 min) und Aufräumen macht ihre Host-Pipeline
      if (!c.running) { await finish(cfg, c); continue; }
      const minutes = (Date.now() - Date.parse(c.startedAt)) / 60000;
      if (minutes > cfg.jobTimeoutMinutes) {
        log("job:timeout", { repo: c.repo, issue: c.issue, minutes: Math.round(minutes) });
        await docker(["kill", c.name]).catch(() => {});
        await finish(cfg, { ...c, running: false, exitCode: 137, finishedAt: new Date().toISOString() },
          `Zeitlimit von ${cfg.jobTimeoutMinutes} Minuten überschritten.`);
      }
    } catch (e) {
      log("finish:error", { repo: c.repo, issue: c.issue, error: String(e) });
    }
  }
  // Verschwundene Container: ein laufender Beobachter ohne Container ist ein verlorener Lauf.
  for (const [name, live] of liveRuns) {
    if (!containers.some((c) => c.name === name)) {
      try { live.lost("container_missing"); } catch (e) { log("live:lost-error", { error: String(e) }); }
      liveRuns.delete(name);
    }
  }
  containers = (await listContainers()).filter((c) => c.running);
  const improving = await improveRunning(cfg);
  const slots = { free: cfg.maxParallel - containers.length - (improving ? 1 : 0) };

  // Ein fehlerhaftes Repo darf die anderen nicht blockieren
  for (const repo of cfg.repos) {
    try { await tickRepo(cfg, repo, containers, slots); }
    catch (e) { log("repo:error", { repo, error: String(e) }); }
  }

  await maybeImprove(cfg, slots.free).catch((e) => log("improve:error", { error: String(e) }));
}

async function main() {
  const once = process.argv.includes("--once");
  let cfg = loadConfig();
  if (!hasAgentLogin()) {
    log("config:error", { error: "Weder ANTHROPIC_AUTH_TOKEN noch CLAUDE_CODE_OAUTH_TOKEN noch ANTHROPIC_API_KEY gesetzt" });
    process.exit(1);
  }
  const logins = ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"].filter((n) => process.env[n]);
  if (logins.length > 1) {
    log("config:warning", { warning: `Mehrere Login-Arten gesetzt (${logins.join(", ")}). Es wird nur ${agentAuthVar()} an die Jobs gegeben.` });
  }
  CONTAINER_UID = Number((await docker(["run", "--rm", "--entrypoint", "id", cfg.image, "-u"])).trim());
  FACTORY_LOGIN = (await gh(["api", "user", "--jq", ".login"])).trim();
  // Stufe on: Nach einem Neustart gibt es keine laufende Kette. Container, offene Reservierungen und Job-Verzeichnisse aufräumen.
  if (anyCiOn(cfg)) await recoverWireAtStart(ciWireHost(cfg)).catch((e) => log("ci:recover-error", { what: "start", error: redact(String(e)).slice(0, 200) }));
  await initBoard(cfg);
  log("runner:started", {
    login: FACTORY_LOGIN, allowedUsers: cfg.allowedUsers ?? [],
    preview: cfg.preview ? previewLink(cfg, 1).replace(/:4001$/, ":4001…") : "aus",
    containerUid: CONTAINER_UID, repos: cfg.repos, maxParallel: cfg.maxParallel, model: cfg.model, workflow: cfg.workflow,
  });
  if (!once) startIdleHeartbeat(() => cfg);
  while (true) {
    try {
      cfg = loadConfig();
      await tick(cfg);
    } catch (e) {
      log("tick:error", { error: String(e) });
    }
    if (once) break;
    await Bun.sleep(cfg.pollSeconds * 1000);
  }
}

export { finish, tick }; // für Tests

if ((import.meta as any).main) main();
