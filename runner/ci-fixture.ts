// Testhilfe für Arbeitspaket 6: echte, temporäre Git-Repositories (kein GitHub, kein Netz). Wird nur von Tests importiert.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SAFE_GIT_CONFIG, safeGitEnv } from "./ci-git.ts";
import type { PathPolicy } from "./ci-paths.ts";

export const POLICY: PathPolicy = {
  denylist: [".github/**", ".factory/**", "CODEOWNERS"],
  testPathGlobs: ["**/*.test.ts", "test/**"],
};

const IDENT = {
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

/** git für die Testvorbereitung (nicht die geprüfte Funktion). Wirft bei Exit != 0. */
export function git(cwd: string, args: string[], input?: string | Buffer): string {
  const r = spawnSync("git", [...SAFE_GIT_CONFIG, ...args], { cwd, env: safeGitEnv(tmpdir(), IDENT), input, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

export type World = {
  root: string; work: string; trusted: string; agentDir: string; agent: string; base: string; tmp: string;
  cleanup: () => void;
};

export function writeIn(repo: string, path: string, content: string): void {
  const full = join(repo, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

export function commitFile(repo: string, path: string, content: string, msg = "change"): string {
  writeIn(repo, path, content);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", msg]);
  return git(repo, ["rev-parse", "HEAD"]).trim();
}

/** Host-Repository `trusted` (bare, enthält `base`), `work` (Ursprung), `agent` (Klon im Job-Verzeichnis `agentDir`) */
export function makeWorld(): World {
  const root = mkdtempSync(join(tmpdir(), "sf-fx-"));
  const work = join(root, "work"), trusted = join(root, "trusted.git"), agentDir = join(root, "job"), tmp = join(root, "tmp");
  for (const d of [work, agentDir, tmp]) mkdirSync(d);
  git(work, ["init", "-q", "-b", "main"]);
  writeIn(work, "src/a.ts", "export const a = 1;\n");
  writeIn(work, "test/a.test.ts", "// test\n");
  writeIn(work, "src/b.test.ts", "// test b\n");
  writeIn(work, "README.md", "readme\n");
  writeIn(work, ".github/workflows/ci.yml", "name: ci\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "base"]);
  const base = git(work, ["rev-parse", "HEAD"]).trim();
  git(root, ["clone", "-q", "--bare", work, trusted]);
  const agent = join(agentDir, "repo");
  git(root, ["clone", "-q", trusted, agent]);
  return { root, work, trusted, agentDir, agent, base, tmp, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Bundle der Agentenarbeit seit `base` im Job-Verzeichnis */
export function bundleOf(w: World, name = "out.bundle", ref = "main"): string {
  const path = join(w.agentDir, name);
  git(w.agent, ["bundle", "create", path, ref, `^${w.base}`]);
  return path;
}

export function withWorld<T>(fn: (w: World) => T): T {
  const w = makeWorld();
  try { return fn(w); } finally { w.cleanup(); }
}

export async function withWorldAsync<T>(fn: (w: World) => Promise<T>): Promise<T> {
  const w = makeWorld();
  try { return await fn(w); } finally { w.cleanup(); }
}
