// Automatische CI-Selbstkorrektur: gehärteter Aufruf von git und Fail-closed-Hilfen (Arbeitspaket 6, S-04, S-05, S-11).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// Der Host führt git nie mit der Umgebung oder der Konfiguration des Agenten aus:
//  - die Umgebung wird neu aufgebaut (nur PATH, feste Werte), keine einzige GIT_*-Variable des Runner-Prozesses gelangt durch;
//  - keine System- und keine Benutzerkonfiguration (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`), kein Template-Verzeichnis;
//  - keine Hooks (`core.hooksPath=/dev/null`), kein `fsmonitor`, keine Aliase, kein interaktiver Prompt;
//  - jeder Aufruf hat ein Zeitlimit und eine Ausgabegrenze.
// Konfiguration und Hooks eines Verzeichnisses, in das der Agent schreiben konnte, werden nie gelesen: Prüfungen laufen in einem
// frischen Bare-Klon, den der Host selbst anlegt.

import { spawnSync } from "node:child_process";

export type GitResult = { status: number | null; stdout: string; stderr: string; error?: Error };
export type GitRunner = (args: readonly string[], opts?: { cwd?: string; env?: Record<string, string>; input?: string; timeoutMs?: number }) => GitResult;

/** Feste, sichere Konfiguration für jeden Prüfaufruf (vor dem Unterbefehl) */
export const SAFE_GIT_CONFIG: readonly string[] = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "core.untrackedCache=false",
  "-c", "transfer.fsckObjects=true",
  "-c", "fetch.fsckObjects=true",
  "-c", "receive.fsckObjects=true",
  "-c", "protocol.version=2",
  "-c", "advice.detachedHead=false",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
  "-c", "core.askPass=",
  "-c", "credential.helper=",
];

/** Umgebung für git: neu aufgebaut, nie aus `process.env` übernommen (außer PATH) */
export function safeGitEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TEMPLATE_DIR: "",
    GIT_ATTR_NOSYSTEM: "1",
    ...extra,
  };
}

/** Standard-Runner: `spawnSync` ohne Shell, mit Zeitlimit und Ausgabegrenze. Wirft nie, Fehler stehen im Ergebnis. */
export function makeGitRunner(home: string, defaults: { timeoutMs?: number; maxBuffer?: number } = {}): GitRunner {
  return (args, opts = {}) => {
    const r = spawnSync("git", [...SAFE_GIT_CONFIG, ...args], {
      cwd: opts.cwd, env: safeGitEnv(home, opts.env), input: opts.input, encoding: "utf8",
      timeout: opts.timeoutMs ?? defaults.timeoutMs ?? 60_000, maxBuffer: defaults.maxBuffer ?? 64 * 1024 * 1024, shell: false,
    });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error ?? undefined };
  };
}

/** Ergebnis ist erfolgreich beendet (Exit 0, kein Fehler, kein Zeitlimit). Alles andere, auch `null`, ist keine Freigabe. */
export const gitOk = (r: GitResult | null | undefined): boolean => !!r && !r.error && r.status === 0 && typeof r.stdout === "string";

export class CheckFailed extends Error {
  code: string;
  reason: "check" | "no-commit" | "stale" | "schema" | "question";
  /** zusätzliche Angaben zum Verwerfen (zum Beispiel die Pfadverstöße), nie Teil einer Freigabe */
  extra?: Record<string, unknown>;
  constructor(code: string, detail: string, reason: CheckFailed["reason"] = "check", extra?: Record<string, unknown>) { super(detail); this.code = code; this.reason = reason; this.extra = extra; }
}

/** Führt git aus und wirft `CheckFailed`, wenn es nicht mit 0 endet, ein Zeitlimit hatte oder nichts lieferte */
export function gitMust(run: GitRunner, args: readonly string[], code: string, opts?: Parameters<GitRunner>[1]): string {
  let r: GitResult | null | undefined;
  try { r = run(args, opts); } catch (e) { throw new CheckFailed(code, `git ${args[0]}: Ausnahme ${String(e)}`); }
  if (r?.error) throw new CheckFailed(code, `git ${args[0]}: ${(r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? "Zeitlimit" : String(r.error)}`);
  if (!gitOk(r)) throw new CheckFailed(code, `git ${args[0]} endete mit ${r?.status ?? "keinem Ergebnis"}: ${(r?.stderr ?? "").trim().slice(0, 300)}`);
  return (r as GitResult).stdout;
}

// ---------- Fail-closed (S-11) ----------

export type Verdict<T> = ({ ok: true } & T) | { ok: false; reason: CheckFailed["reason"]; code: string; detail: string; extra?: Record<string, unknown> };

/**
 * Macht aus einer Prüffunktion eine fail-closed Funktion: Jede Ausnahme, jedes `null`/`undefined` als Ergebnis und jede Zeitüberschreitung
 * wird zu einem Verwerfen. Eine Prüfung gibt nie ein Ergebnis frei, das sie nicht ausdrücklich mit `ok: true` bestätigt hat.
 */
export function failClosed<T>(fn: () => Verdict<T> | null | undefined): Verdict<T> {
  try {
    const v = fn();
    if (!v || typeof v !== "object" || typeof (v as { ok?: unknown }).ok !== "boolean") return { ok: false, reason: "check", code: "no-result", detail: "Prüfung lieferte kein Ergebnis" };
    return v;
  } catch (e) {
    if (e instanceof CheckFailed) return { ok: false, reason: e.reason, code: e.code, detail: e.message, ...(e.extra ? { extra: e.extra } : {}) };
    return { ok: false, reason: "check", code: "exception", detail: String(e).slice(0, 300) };
  }
}

/** Wie `failClosed`, für asynchrone Prüfungen, zusätzlich mit Zeitlimit */
export async function failClosedAsync<T>(fn: () => Promise<Verdict<T> | null | undefined>, timeoutMs: number): Promise<Verdict<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const v = await Promise.race([
      fn(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new CheckFailed("timeout", "Zeitüberschreitung")), timeoutMs); }),
    ]);
    if (!v || typeof v !== "object" || typeof (v as { ok?: unknown }).ok !== "boolean") return { ok: false, reason: "check", code: "no-result", detail: "Prüfung lieferte kein Ergebnis" };
    return v;
  } catch (e) {
    if (e instanceof CheckFailed) return { ok: false, reason: e.reason, code: e.code, detail: e.message };
    return { ok: false, reason: "check", code: "exception", detail: String(e).slice(0, 300) };
  } finally { if (timer) clearTimeout(timer); }
}
