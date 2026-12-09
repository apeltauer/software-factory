// Testhilfe für Arbeitspaket 7: simulierter Container, gemocktes GitHub, In-Memory-Ledger, echte temporäre Git-Repositories.
// Es gibt weder Docker noch GitHub noch Netz. "Remote" ist ein lokales Bare-Repository; `gh` liest dessen Zustand.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChainConfig, ChainDeps, ContainerRunner } from "./ci-chain.ts";
import { CHAIN_FILES } from "./ci-chain.ts";
import type { LedgerIO } from "./ci-ledger.ts";
import type { CiGh } from "./ci-review.ts";
import { bundleOf as _unused, commitFile, git, POLICY, makeWorld, type World } from "./ci-fixture.ts";

void _unused;
export const ISSUE = 7, REPO = "owner/repo";
export const RESULT_LINE = (cost = 5, subtype = "success") => JSON.stringify({ type: "result", subtype, is_error: subtype !== "success", total_cost_usd: cost });

export type AgentCtx = { job: string; phase: string; mode: string; args: string[]; call: number; base: string; w: Harness };
export type AgentOut = { logs?: string; exitCode?: number; timedOut?: boolean; waitThrows?: boolean; startThrows?: boolean };
export type Agent = (ctx: AgentCtx) => AgentOut | void | Promise<AgentOut | void>;

export type Harness = {
  w: World; remote: string; deps: ChainDeps; cfg: ChainConfig; ledgerText: () => string;
  started: { args: string[]; job: string; name: string; phase: string; mode: string }[];
  killed: string[]; removed: string[]; waitTimeouts: number[]; ghCalls: string[][];
  remoteHead: () => string; setAgents: (a: Agent[]) => void;
  gate: { values: ("clear" | "human" | "unknown" | "throw")[]; calls: number };
  ghOver: { draft?: boolean; closed?: boolean; fail?: boolean; headOverride?: string; refOverride?: string; refAfterPushOverride?: string };
};

export function memLedger(initial = ""): LedgerIO & { text: () => string } {
  let text = initial;
  return { read: () => (text === "" ? null : text), append: (l) => { text += `${l}\n`; }, text: () => text };
}

export function fileOf(job: string, rel: string): string { return join(job, rel); }
export function writeOut(job: string, name: string, content: string): void {
  mkdirSync(join(job, ".factory", "out"), { recursive: true });
  writeFileSync(join(job, ".factory", "out", name), content);
}
export const runJson = (job: string) => JSON.parse(readFileSync(join(job, CHAIN_FILES.runJson), "utf8")) as { base: string; phase: string; budgetUsd: number };

/** Der Agent im Bau: committet auf factory/7, schreibt Bundle, Bericht und Kosten */
export function agentBuild(o: {
  file?: string; content?: string; cost?: number; report?: unknown; noBundle?: boolean; noJsonl?: boolean; exitCode?: number; commits?: number;
  tamper?: (ctx: AgentCtx) => void; logsExtra?: string; beforeBundle?: (ctx: AgentCtx) => void;
} = {}): Agent {
  return (ctx) => {
    const { job } = ctx;
    const n = o.commits ?? 1;
    for (let i = 0; i < n; i++) commitFile(job, o.file ?? "src/a.ts", `${o.content ?? "export const a = 2;\n"}// ${i}\n`, `fix ${i}`);
    o.beforeBundle?.(ctx);
    if (!o.noBundle) git(job, ["bundle", "create", join(job, CHAIN_FILES.bundle), `factory/${ISSUE}`, `^${runJson(job).base}`]);
    writeOut(job, "result.json", typeof o.report === "string" ? o.report : JSON.stringify(o.report ?? { version: 1, phase: "build", state: "built", summary: "behoben" }));
    if (!o.noJsonl) writeOut(job, "claude.jsonl", `${RESULT_LINE(o.cost ?? 5)}\n`);
    o.tamper?.(ctx);
    return { logs: `${RESULT_LINE(o.cost ?? 5)}\n${o.logsExtra ?? ""}`, exitCode: o.exitCode ?? 0 };
  };
}

/** Der Agent in der Abnahme: schreibt nur Dateien; Attestierung kommt vom (simulierten) Entrypoint als erste Logzeile */
export function agentAccept(o: {
  state?: string; cost?: number; report?: unknown; attest?: "ok" | "none" | "wrong-head" | "wrong-tree" | "late-only" | "wrong-first"; tamper?: (ctx: AgentCtx) => void; findings?: string[]; noJsonl?: boolean;
} = {}): Agent {
  return (ctx) => {
    const { job } = ctx;
    const head = git(job, ["rev-parse", "HEAD"]).trim(), tree = git(job, ["rev-parse", "HEAD^{tree}"]).trim();
    const good = `SF-ATTEST start head=${head} tree=${tree}`;
    const bad = `SF-ATTEST start head=${"9".repeat(40)} tree=${tree}`;
    const lines = {
      ok: [good], none: [], "wrong-head": [bad], "wrong-tree": [`SF-ATTEST start head=${head} tree=${"8".repeat(40)}`],
      "late-only": ["agent schreibt etwas", good], "wrong-first": [bad, good],
    }[o.attest ?? "ok"];
    writeOut(job, "result.json", typeof o.report === "string" ? o.report : JSON.stringify(o.report ?? { version: 1, phase: "accept", state: o.state ?? "accepted", findings: o.findings ?? [] }));
    if (!o.noJsonl) writeOut(job, "claude.jsonl", `${RESULT_LINE(o.cost ?? 5)}\n`);
    o.tamper?.(ctx);
    return { logs: `${lines.join("\n")}${lines.length ? "\n" : ""}${RESULT_LINE(o.cost ?? 5)}\n`, exitCode: 0 };
  };
}

export function makeHarness(over: { cfg?: Partial<ChainConfig>; deps?: Partial<ChainDeps>; gate?: Harness["gate"]["values"] } = {}): Harness {
  const w = makeWorld();
  const mountRoot = join(w.root, "mount"), hostRoot = join(w.root, "host");
  mkdirSync(mountRoot); mkdirSync(hostRoot); mkdirSync(join(mountRoot, "scenarios"));
  const remote = join(w.root, "remote.git");
  git(w.root, ["clone", "-q", "--bare", w.trusted, remote]);
  git(remote, ["branch", `factory/${ISSUE}`, w.base]);
  const ledger = memLedger();
  const remoteHead = () => git(remote, ["rev-parse", `refs/heads/factory/${ISSUE}`]).trim();

  const h = {} as Harness;
  let agents: Agent[] = [];
  h.w = w; h.remote = remote; h.started = []; h.killed = []; h.removed = []; h.waitTimeouts = []; h.ghCalls = []; h.remoteHead = remoteHead;
  h.gate = { values: over.gate ?? ["clear", "clear", "clear", "clear", "clear", "clear", "clear", "clear"], calls: 0 };
  h.ghOver = {};
  h.setAgents = (a) => { agents = a; };
  h.ledgerText = () => ledger.text();

  const outs = new Map<string, AgentOut>();
  const container: ContainerRunner = {
    async start(args) {
      const call = h.started.length;
      const vArg = args[args.indexOf("-v") + 1];
      const job = vArg.split(":")[0];
      const name = args[args.indexOf("--name") + 1];
      const phase = (args.find((a) => a.startsWith("PHASE=")) ?? "").slice(6), mode = (args.find((a) => a.startsWith("MODE=")) ?? "").slice(5);
      h.started.push({ args, job, name, phase, mode });
      const agent = agents[call];
      if (!agent) throw new Error(`kein simulierter Agent für Start ${call}`);
      const base = runJson(job).base;
      const out = (await agent({ job, phase, mode, args, call, base, w: h })) ?? {};
      if (out.startThrows) throw new Error("docker run fehlgeschlagen");
      outs.set(name, out);
    },
    async wait(name, timeoutMs) {
      h.waitTimeouts.push(timeoutMs);
      const o = outs.get(name) ?? {};
      if (o.waitThrows) throw new Error("docker wait fehlgeschlagen");
      return { timedOut: !!o.timedOut, exitCode: o.timedOut ? null : (o.exitCode ?? 0) };
    },
    async logs(name) { return outs.get(name)?.logs ?? ""; },
    async kill(name) { h.killed.push(name); },
    async remove(name) { h.removed.push(name); },
  };

  const gh: CiGh = async (args) => {
    h.ghCalls.push(args);
    if (h.ghOver.fail) throw new Error("HTTP 502");
    const head = remoteHead();
    if (args[0] === "pr" && args[1] === "list") {
      if (h.ghOver.closed) return "[]";
      return JSON.stringify([{
        number: 12, url: `https://github.com/${REPO}/pull/12`, isDraft: !!h.ghOver.draft, headRefOid: h.ghOver.headOverride ?? head,
        headRefName: `factory/${ISSUE}`, state: "OPEN", isCrossRepository: false,
      }]);
    }
    if (args[0] === "api" && /git\/ref\/heads\/factory\/7$/.test(args[1])) {
      const afterPush = h.started.length > 0 && head !== w.base && h.ghOver.refAfterPushOverride;
      return `${afterPush || h.ghOver.refOverride || head}\n`;
    }
    throw new Error(`unerwarteter gh-Aufruf: ${args.join(" ")}`);
  };

  h.deps = {
    gh, ledger, container, mountRoot, hostRoot, scenariosDir: join(mountRoot, "scenarios"), cloneUrl: remote, pushUrl: remote,
    allowedPushUrl: /^\/[A-Za-z0-9._\/-]+\/remote\.git$/, image: "sf-agent:test", limits: ["--cpus", "1", "--memory", "1g"], authVar: "CLAUDE_CODE_OAUTH_TOKEN",
    model: "sonnet", workflow: "pocock", repo: REPO, issue: ISSUE, uid: 1001,
    humanGate: async () => { const v = h.gate.values[h.gate.calls++] ?? "unknown"; if (v === "throw") throw new Error("gate"); return v; },
    newRunId: (() => { let n = 0; return () => `run${++n}`; })(), now: () => new Date("2026-12-09T10:00:00Z"),
    ...over.deps,
  };
  h.cfg = {
    runBudgetUsd: 100, issueBudgetUsd: 300, minRunBudgetUsd: 10, timeoutMinutes: 45, maxBundleBytes: 1_000_000, maxCommitsPerAttempt: 5, maxReworks: 2,
    policy: POLICY, ...over.cfg,
  };
  return h;
}
export const cleanup = (h: Harness) => h.w.cleanup();
