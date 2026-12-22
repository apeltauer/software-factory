// Automatische CI-Selbstkorrektur: Verdrahtung der Stufe `on` mit den echten Abhängigkeiten (Arbeitspaket 8).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// `main.ts` importiert nur dieses Modul (nie `ci-chain.ts`, `ci-bundle.ts`, `ci-prepush.ts` direkt, das schützt `regression.test.ts`).
// Hier entstehen aus den Funktionen des Runners die Abhängigkeiten von `ci-live.ts` und der geschützten Kette. Alles, was Docker,
// GitHub oder das Dateisystem berührt, kommt über `WireHost` herein oder ist in `ci-host.ts` einzeln getestet.

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { dockerCli, runGuardedChain, type ChainDeps, type ChainOutcome, type DockerExec, type HumanGate } from "./ci-chain.ts";
import type { CiFixSettings } from "./ci-fix.ts";
import { buildChainConfig, chownTree, dockerExec, recoverAtStart, tokenGitRunner } from "./ci-host.ts";
import { fileLedgerIO, type LedgerIO } from "./ci-ledger.ts";
import { createCiLive, recoverLostAttempt, type LiveDeps, type LiveRuntime } from "./ci-live.ts";
import type { CommentRoles, CiComment } from "./ci-markers.ts";
import type { RerunRuntime } from "./ci-rerun.ts";
import { isHumanCommentOpen, parseJson, type CiGh, type CiLive } from "./ci-review.ts";
import { leaseSecretName, type Lease } from "./provider-lease.ts";

export type WireHost = {
  dataDir: string;
  /** Ressourcengrenzen der Agent-Container (`agentLimits` in main.ts) */
  limits: readonly string[];
  model: string;
  workflow: string;
  maxReworks: number;
  /** UID des Basis-Images */
  uid: number;
  /** Name der Umgebungsvariable mit dem Claude-Zugang (`agentAuthVar`) */
  authVar: string;
  imageFor: (repo: string) => Promise<string>;
  /** Optional: Zugang und Modell aus dem Management (ADR 0026). `null` oder fehlend = `authVar`/`model` oben (Rückfall). Wirft nie. */
  lease?: () => Promise<Lease | null>;
  /** Token des Hosts für Klon und Push (`gh auth token`). Nie im Container. */
  ghToken: () => Promise<string>;
  gh: CiGh;
  log: (event: string, data?: Record<string, unknown>) => void;
  redact: (text: string) => string;
  roles: CommentRoles;
  postComment: (repo: string, issue: number, stage: string, text: string) => Promise<void>;
  setStage: (repo: string, issue: number, stage: "working" | "review") => Promise<void>;
  /** Nur für Tests */
  ledger?: LedgerIO;
  /** Nur für Tests: ersetzt die echte `docker`-CLI */
  exec?: DockerExec;
};

export const guardedPaths = (dataDir: string) => ({
  mountRoot: join(dataDir, "guarded"),
  hostRoot: join(dataDir, "guarded-host"),
  ledgerPath: join(dataDir, "ci-fix-ledger.jsonl"),
});

/** Frische Bewertung der Kommentare vor jedem Start und vor jedem Push (S-12 Invariante 4) */
function humanGateFor(host: WireHost, repo: string, issue: number): HumanGate {
  return async () => {
    try {
      const fresh = parseJson(await host.gh(["issue", "view", String(issue), "-R", repo, "--json", "comments"]), "Issue");
      if (typeof fresh !== "object" || fresh === null || !Array.isArray((fresh as { comments?: unknown }).comments)) return "unknown";
      return isHumanCommentOpen((fresh as { comments: CiComment[] }).comments, host.roles) ? "human" : "clear";
    } catch { return "unknown"; }
  };
}

// Wie `SAFE_VALUE` in ci-docker.ts: ein Modell, das dort durchfiele, würde den Start der geschützten Container verweigern.
const GUARDED_MODEL = /^[A-Za-z0-9._:/-]+$/;
const withEnv = (exec: DockerExec, env: Record<string, string>): DockerExec => (args, opts) => exec(args, { ...opts, env });

/** Die Abhängigkeiten der geschützten Kette für ein Issue */
export async function chainDepsFor(host: WireHost, repo: string, issue: number, ledger: LedgerIO): Promise<ChainDeps> {
  const p = guardedPaths(host.dataDir);
  for (const d of [p.mountRoot, p.hostRoot, join(p.mountRoot, "scenarios")]) mkdirSync(d, { recursive: true, mode: 0o755 });
  const token = await host.ghToken();
  const image = await host.imageFor(repo);
  // Profil aus dem Management für diese Kette; ein Modell außerhalb der engen Zeichenmenge wird nie verwendet (Rückfall).
  const found = (await host.lease?.()) ?? null;
  const lease = found !== null && GUARDED_MODEL.test(found.model) ? found : null;
  return {
    gh: host.gh, ledger, container: dockerCli(lease ? withEnv(host.exec ?? dockerExec, lease.env) : (host.exec ?? dockerExec)),
    mountRoot: p.mountRoot, hostRoot: p.hostRoot, scenariosDir: join(p.mountRoot, "scenarios"),
    cloneUrl: `https://github.com/${repo}.git`,
    image, limits: host.limits, authVar: lease ? leaseSecretName(lease.kind) : host.authVar,
    extraEnv: lease ? ("ANTHROPIC_BASE_URL" in lease.env ? ["ANTHROPIC_BASE_URL"] : []) : ["ANTHROPIC_BASE_URL"],
    model: lease ? lease.model : host.model, workflow: host.workflow, repo, issue, uid: host.uid,
    prepareOwner: (dir, uid) => { chownTree(dir, uid); },
    humanGate: humanGateFor(host, repo, issue),
    newRunId: () => randomUUID().replace(/-/g, "").slice(0, 20),
    log: (e) => host.log(typeof e.event === "string" ? e.event : "ci:chain", e),
    git: (home) => tokenGitRunner(home, token, { timeoutMs: 120_000 }),
  };
}

export type Wire = { live: CiLive; liveDeps: LiveDeps; recoverIssue: (p: { repo: string; issue: number; comments: readonly CiComment[]; status: string }) => Promise<boolean> };

/** Baut die Stufe-on-Abhängigkeiten. Billig genug, um sie je Durchlauf mit der frischen Konfiguration neu zu bauen; der Zustand liegt in `rt`. */
export function createWire(host: WireHost, rt: LiveRuntime, rerunRt: RerunRuntime): Wire {
  const ledger = host.ledger ?? fileLedgerIO(guardedPaths(host.dataDir).ledgerPath);
  const liveDeps: LiveDeps = {
    gh: host.gh, log: host.log, roles: host.roles, redact: host.redact,
    postComment: host.postComment, setStage: host.setStage,
    runChain: async (p: { repo: string; issue: number; head: string; taskText: string; settings: CiFixSettings }): Promise<ChainOutcome> => {
      const deps = await chainDepsFor(host, p.repo, p.issue, ledger);
      return runGuardedChain(deps, buildChainConfig(p.settings, host.maxReworks), { head: p.head, taskText: p.taskText });
    },
    ledger,
    rerun: { gh: host.gh, log: host.log, roles: host.roles, postComment: host.postComment },
    rerunRt,
  };
  return { live: createCiLive(liveDeps, rt), liveDeps, recoverIssue: (p) => recoverLostAttempt(liveDeps, rt, p) };
}

/** Beim Start des Runners, nur wenn mindestens ein Repository `on` hat (sonst geschieht nichts) */
export function recoverWireAtStart(host: WireHost) {
  const p = guardedPaths(host.dataDir);
  return recoverAtStart({ docker: dockerExec, ledger: host.ledger ?? fileLedgerIO(p.ledgerPath), roots: [p.mountRoot, p.hostRoot], log: host.log });
}
