// Automatische CI-Selbstkorrektur: letzte Prüfung vor dem Push und der Push selbst (Arbeitspaket 6, Abschnitt 8.3 Schritte 5 bis 7, S-07).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// - `prePushCheck`: PR ist offen, kein Draft, gehört zum Branch `factory/<n>` im selben Repository, der Remote-Head laut PR und laut Ref-API
//   ist noch `base_sha`, und der Kandidat ist ein reiner Fast-Forward davon. Jede Abweichung, jeder API-Fehler, jedes Zeitlimit verwirft.
// - `buildPushArgs`: baut den einzigen erlaubten Push (`<sha>:refs/heads/factory/<n>`), nie mit Force, nie mit `+`, nie mit Löschen.
// - `pushFastForward`: führt ihn aus. Ein inzwischen verschobener Branch wird vom Server als Nicht-Fast-Forward abgelehnt.
// - `verifyRemoteHead`: Nachprüfung, der Remote-Head ist die Kandidaten-SHA (sonst `aborted:push`).
//
// Dieses Modul pusht nirgends von selbst. Die Tests pushen ausschließlich in ein lokales Bare-Repository.

import { CheckFailed, failClosedAsync, gitMust, type GitRunner, type Verdict } from "./ci-git.ts";
import type { CiGh } from "./ci-review.ts";

const SHA_RE = /^[0-9a-f]{40}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseJson(text: string, what: string): unknown {
  try { return JSON.parse(text); } catch { throw new CheckFailed("api-error", `${what}: Antwort ist kein JSON`); }
}

export type PrePushInput = {
  repo: string;
  issue: number;
  baseSha: string;
  candidate: string;
  /** Der frische Prüf-Klon aus `verifyBundle` (enthält Basis und Kandidat) */
  cloneDir: string;
  gh: CiGh;
  git: GitRunner;
  timeoutMs?: number;
};

export type PrePushOk = { remoteHead: string; pr: { number: number; url: string } };

/** Remote-Head von `factory/<n>` laut Ref-API; wirft bei Fehlern */
export async function fetchRemoteHead(gh: CiGh, repo: string, issue: number): Promise<string> {
  let out: string;
  try { out = await gh(["api", `repos/${repo}/git/ref/heads/factory/${issue}`, "--jq", ".object.sha"]); }
  catch (e) { throw new CheckFailed("api-error", `Remote-Head nicht lesbar: ${String(e).slice(0, 200)}`); }
  const sha = String(out ?? "").trim();
  if (!SHA_RE.test(sha)) throw new CheckFailed("api-error", "Remote-Head ist keine vollständige SHA");
  return sha;
}

/**
 * PR offen, kein Draft, richtiger Factory-Branch im selben Repository, Head laut PR und laut Ref-API gleich `expectedHead`.
 * Wirft `CheckFailed`. Wird vor dem Start eines geschützten Laufs (S-16 Nachweis 1) und vor dem Push (S-07) verwendet.
 */
export async function checkPrAndHead(gh: CiGh, repo: string, issue: number, expectedHead: string): Promise<PrePushOk> {
  let list: unknown;
  try {
    list = parseJson(await gh(["pr", "list", "-R", repo, "--head", `factory/${issue}`, "--state", "open",
      "--json", "number,url,isDraft,headRefOid,headRefName,state,isCrossRepository"]), "PR-Liste");
  } catch (e) { if (e instanceof CheckFailed) throw e; throw new CheckFailed("api-error", `PR nicht lesbar: ${String(e).slice(0, 200)}`); }
  if (!Array.isArray(list)) throw new CheckFailed("api-error", "PR-Liste ist keine Liste");
  const open = list.filter((p): p is Record<string, unknown> => isObj(p) && p.state === "OPEN" && p.headRefName === `factory/${issue}`);
  if (open.length === 0) throw new CheckFailed("pr-closed", "kein offener PR für den Branch");
  if (open.length > 1) throw new CheckFailed("pr-ambiguous", "mehrere offene PRs für denselben Branch");
  const pr = open[0];
  if (pr.isCrossRepository !== false) throw new CheckFailed("pr-foreign", "PR stammt nicht eindeutig aus demselben Repository");
  if (pr.isDraft !== false) throw new CheckFailed("pr-draft", "PR ist ein Draft");
  if (typeof pr.number !== "number" || typeof pr.url !== "string" || typeof pr.headRefOid !== "string" || !SHA_RE.test(pr.headRefOid)) throw new CheckFailed("api-error", "PR-Antwort unvollständig");
  if (pr.headRefOid !== expectedHead) throw new CheckFailed("head-moved", "der Head des PR ist nicht mehr der erwartete", "stale");
  const remoteHead = await fetchRemoteHead(gh, repo, issue);
  if (remoteHead !== expectedHead) throw new CheckFailed("head-moved", "der Remote-Head ist nicht mehr der erwartete", "stale");
  return { remoteHead, pr: { number: pr.number, url: pr.url } };
}

export function prePushCheck(input: PrePushInput): Promise<Verdict<PrePushOk>> {
  return failClosedAsync<PrePushOk>(async () => {
    const { repo, issue, baseSha, candidate } = input;
    if (typeof repo !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/.test(repo) || !Number.isInteger(issue) || issue <= 0
      || !SHA_RE.test(String(baseSha)) || !SHA_RE.test(String(candidate))) throw new CheckFailed("invalid-input", "ungültige Eingabe");
    if (baseSha === candidate) throw new CheckFailed("no-commit", "Kandidat entspricht der Basis", "no-commit");

    const { remoteHead, pr } = await checkPrAndHead(input.gh, repo, issue, baseSha);

    // Nur Fast-Forward: der Remote-Head ist Vorfahre des Kandidaten, im frischen Prüf-Klon
    const r = input.git(["merge-base", "--is-ancestor", remoteHead, candidate], { cwd: input.cloneDir });
    if (!r || r.error) throw new CheckFailed("ancestor-check-failed", "Fast-Forward-Prüfung nicht möglich");
    if (r.status === 1) throw new CheckFailed("not-fast-forward", "der Kandidat ist kein Fast-Forward des Remote-Heads");
    if (r.status !== 0) throw new CheckFailed("ancestor-check-failed", `Fast-Forward-Prüfung endete mit ${r.status}`);
    return { ok: true, remoteHead, pr };
  }, input.timeoutMs ?? 60_000);
}

// ---------- Push ----------

/** Nur HTTPS-URLs von GitHub. Tests übergeben eine eigene Prüfung für ein lokales Bare-Repository. */
export const GITHUB_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}(?:\.git)?$)[A-Za-z0-9._-]+(?:\.git)?$/;

const FORBIDDEN_PUSH_ARGS = /^(?:-f|--force(?:-with-lease|-if-includes)?(?:=.*)?|--mirror|--delete|-d|--all|--prune|--tags|--follow-tags|--no-verify|--receive-pack=.*|--exec=.*|-o|--push-option(?:=.*)?|--atomic)$/;

/** Baut den einzigen erlaubten Push. Wirft bei jeder Abweichung. */
export function buildPushArgs(p: { remoteUrl: string; candidate: string; issue: number; allowedUrl?: RegExp }): string[] {
  if (!SHA_RE.test(String(p.candidate))) throw new Error("buildPushArgs: Kandidat ist keine vollständige SHA");
  if (!Number.isInteger(p.issue) || p.issue <= 0) throw new Error("buildPushArgs: ungültige Issue-Nummer");
  if (typeof p.remoteUrl !== "string" || p.remoteUrl.startsWith("-") || /\s/.test(p.remoteUrl) || !(p.allowedUrl ?? GITHUB_URL_RE).test(p.remoteUrl)) {
    throw new Error("buildPushArgs: ungültige oder nicht erlaubte Remote-URL");
  }
  const args = ["push", "--porcelain", "--no-follow-tags", p.remoteUrl, `${p.candidate}:refs/heads/factory/${p.issue}`];
  assertNoForcePush(args);
  return args;
}

/** Stellt sicher, dass Argumente für `git push` weder erzwingen noch löschen noch mehr als einen Zweig anfassen */
export function assertNoForcePush(args: readonly string[]): void {
  if (args[0] !== "push") throw new Error("assertNoForcePush: kein push");
  for (const a of args.slice(1)) {
    if (FORBIDDEN_PUSH_ARGS.test(a)) throw new Error(`assertNoForcePush: verbotenes Argument ${a}`);
    if (a.startsWith("+") || a.startsWith(":")) throw new Error("assertNoForcePush: Refspec mit + oder : (Force, Löschen)");
  }
  const specs = args.slice(1).filter((a) => /^[0-9a-f]{40}:refs\/heads\/factory\/[0-9]+$/.test(a));
  if (specs.length !== 1) throw new Error("assertNoForcePush: genau ein Refspec <sha>:refs/heads/factory/<n> erwartet");
  const positional = args.slice(1).filter((a) => !a.startsWith("--"));
  if (positional.length !== 2) throw new Error("assertNoForcePush: erwartet werden Remote und ein Refspec");
}

export type PushResult = { ok: true } | { ok: false; reason: "push"; code: string; detail: string };

/** Führt den Push aus dem Prüf-Klon aus. Nicht-Fast-Forward und jeder andere Fehler ergeben `aborted:push`. */
export function pushFastForward(git: GitRunner, p: { cloneDir: string; remoteUrl: string; candidate: string; issue: number; allowedUrl?: RegExp; env?: Record<string, string> }): PushResult {
  let args: string[];
  try { args = buildPushArgs(p); } catch (e) { return { ok: false, reason: "push", code: "invalid-push", detail: String(e) }; }
  try {
    const r = git(args, { cwd: p.cloneDir, env: p.env, timeoutMs: 120_000 });
    if (!r || r.error) return { ok: false, reason: "push", code: "push-failed", detail: r?.error ? String(r.error) : "kein Ergebnis" };
    if (r.status !== 0) return { ok: false, reason: "push", code: "push-rejected", detail: `${r.stdout}${r.stderr}`.trim().slice(0, 300) };
    return { ok: true };
  } catch (e) { return { ok: false, reason: "push", code: "exception", detail: String(e).slice(0, 300) }; }
}

/** Nachprüfung: Der Remote-Head per API ist die Kandidaten-SHA, sonst `aborted:push` */
export function verifyRemoteHead(gh: CiGh, p: { repo: string; issue: number; candidate: string; timeoutMs?: number }): Promise<Verdict<{ remoteHead: string }>> {
  return failClosedAsync<{ remoteHead: string }>(async () => {
    const head = await fetchRemoteHead(gh, p.repo, p.issue);
    if (head !== p.candidate) throw new CheckFailed("push-mismatch", "der Remote-Head ist nicht die Kandidaten-SHA", "check");
    return { ok: true, remoteHead: head };
  }, p.timeoutMs ?? 60_000);
}

export { gitMust };
