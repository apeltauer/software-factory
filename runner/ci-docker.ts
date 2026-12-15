// Automatische CI-Selbstkorrektur: Docker-Argumente für Agent-Container (Arbeitspaket 5, Abschnitt 8.2, S-02, S-10, S-16).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// `buildDockerArgs` ist eine REINE Funktion: Sie bekommt alle Werte als Eingabe, liest weder Umgebung noch Dateisystem und startet
// nichts. Sie baut die Argumente für `docker run` (ohne das Wort `docker`).
//
//  - `guarded: false` ergibt exakt die Argumente, die `launch` in main.ts schon immer gebaut hat (U-01, U-03, T-60).
//  - `guarded: true` baut den gehärteten Container der Guarded Chain: kein GH_TOKEN, keine GitHub-Zugangsdaten, `--cap-drop ALL`,
//    `no-new-privileges`, feste nicht privilegierte UID, kein Docker-Socket, nur das frische Job-Verzeichnis als Mount.
//
// Fail-closed: Ungültige Eingaben (Root-UID, Pfade außerhalb der erlaubten Wurzel, Sonderzeichen, unbekannte Umgebungsvariablen)
// führen zu einer Exception, nie zu einem entschärften Container.

import { posix } from "node:path";

export type DockerPhase = "check" | "build" | "accept";

type Common = {
  name: string;
  repo: string;
  issue: number;
  phase: DockerPhase;
  mode: string;
  model: string;
  workflow: string;
  /** Ressourcengrenzen (`agentLimits` in main.ts) */
  limits: readonly string[];
  /** Name der Umgebungsvariable mit dem Claude-Zugang; der Wert kommt aus der Umgebung des Runners, nie aus den Argumenten */
  authVar: string;
  /** Weitere Umgebungsvariablen, die nur als Name (`-e NAME`) durchgereicht werden. Erlaubt ist nur `ANTHROPIC_BASE_URL` (kein Geheimnis). */
  extraEnv?: readonly string[];
  /** Host-Verzeichnis, das als `/work` eingehängt wird */
  workDir: string;
  /** Host-Verzeichnis der Testszenarien (nur Prüfung und Abnahme) */
  scenariosDir: string;
  image: string;
  /**
   * Ziel-Repository, wenn Code und Pull Request nicht im Issue-Repository `repo` liegen. Nur für den ungeschützten Weg:
   * `REPO` ist dann das Ziel, `ISSUE_REPO` das Issue-Repository. Ohne Angabe (oder gleich `repo`) sind die Argumente unverändert (T-60).
   */
  work?: string;
};

export type DockerArgsInput =
  | (Common & { guarded: false })
  | (Common & {
    guarded: true;
    /** Eindeutige Id des Laufs, auch Schlüssel im Ledger */
    runId: string;
    /** UID des Basis-Images (nicht root). Gilt auch für die Gruppe. */
    uid: number;
    /** Einzige erlaubte Wurzel für Host-Pfade; Arbeits- und Szenarienverzeichnis müssen darunter liegen */
    mountRoot: string;
  });

/** Variablen, die ein geschützter Container nie bekommt, und Pfadbestandteile, die nie eingehängt werden (S-02, S-10) */
export const FORBIDDEN_ENV: readonly RegExp[] = [/^GH_/, /^GITHUB_/, /TOKEN/i, /SECRET/, /PASSWORD/i, /^SSH_/, /^NETRC/];
export const FORBIDDEN_MOUNT = /(^|\/)(docker\.sock|\.ssh|\.netrc|\.git-credentials)(\/|$)|\/\.config\/gh(\/|$)|^\/(etc|root|proc|sys|dev|run|var\/run|opt\/software-factory)(\/|$)|ci-fix-ledger|^\/var\/lib\/software-factory\/(state|metrics|secrets)/;
const ALLOWED_AUTH = ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
/** Nicht geheim, darf zusätzlich zum Claude-Zugang durchgereicht werden (Gateway oder Proxy) */
const ALLOWED_EXTRA_ENV = ["ANTHROPIC_BASE_URL"] as const;
const extraEnvArgs = (i: Common): string[] => (i.extraEnv ?? []).flatMap((n) => ["-e", n]);

// Inhaber wie bei GitHub (Buchstaben, Ziffern, Bindestrich), Name ohne "." und ".."
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SAFE_VALUE = /^[A-Za-z0-9._:\/-]+$/;
const SAFE_PATH = /^\/[A-Za-z0-9._\/-]+$/;

function need(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`buildDockerArgs: ${msg}`);
}

function checkCommon(i: Common) {
  need(NAME_RE.test(i.name), "ungültiger Containername");
  need(REPO_RE.test(i.repo), "ungültiges Repository");
  need(Number.isInteger(i.issue) && i.issue > 0, "ungültige Issue-Nummer");
  need(i.phase === "check" || i.phase === "build" || i.phase === "accept", "ungültige Phase");
  need(typeof i.image === "string" && i.image !== "" && !/\s/.test(i.image), "ungültiges Image");
  need(Array.isArray(i.limits) && i.limits.every((l) => typeof l === "string"), "ungültige Ressourcengrenzen");
  need(SAFE_VALUE.test(i.mode) && SAFE_VALUE.test(i.model) && SAFE_VALUE.test(i.workflow), "ungültiger Modus, Modell oder Workflow");
}

/** Pfad ist absolut, normalisiert, ohne Sonderzeichen und liegt unter `root`. Sperrt Zugangsdaten und produktive Verzeichnisse. */
export function assertSafeMount(path: string, root: string, what: string) {
  need(typeof path === "string" && typeof root === "string" && SAFE_PATH.test(path) && SAFE_PATH.test(root), `${what}: ungültiger Pfad`);
  need(posix.normalize(path) === path && posix.normalize(root) === root && !path.split("/").includes(".."), `${what}: Pfad nicht normalisiert`);
  need(root.split("/").filter(Boolean).length >= 3, `${what}: erlaubte Wurzel ist zu allgemein`);
  need(!FORBIDDEN_MOUNT.test(root), `${what}: erlaubte Wurzel ist gesperrt`);
  need(path.startsWith(root.endsWith("/") ? root : `${root}/`), `${what}: liegt nicht unter der erlaubten Wurzel`);
  need(!FORBIDDEN_MOUNT.test(path), `${what}: gesperrter Pfad`);
}

/**
 * Argumente für `docker run -d …` eines Agent-Containers. Der Aufrufer hängt nichts an und setzt für geschützte Container
 * keine Umgebungsvariable außer dem Claude-Zugang (der Wert wird aus der Umgebung des Runners übernommen, `-e NAME` ohne Wert).
 */
export function buildDockerArgs(i: DockerArgsInput): string[] {
  const branch = `factory/${i.issue}`;
  const target = i.work && i.work !== i.repo ? i.work : null;
  need(!target || !i.guarded, "eine geschützte Kette kennt kein Ziel-Repository");
  need(!target || REPO_RE.test(target), "ungültiges Ziel-Repository");
  const base = [
    "run", "-d", "--name", i.name,
    "--label", "software-factory=1", "--label", `sf.repo=${i.repo}`, "--label", `sf.issue=${i.issue}`,
    "--label", `sf.phase=${i.phase}`, "--label", `sf.mode=${i.mode}`,
    ...(target ? ["--label", `sf.work=${target}`] : []),
  ];

  if (!i.guarded) {
    // Der bisherige Weg, Byte für Byte (T-60), bewusst ohne neue Prüfungen. GH_TOKEN und der Claude-Zugang kommen aus der Umgebung (`-e NAME`).
    const scenarioMount = i.phase === "check" ? ["-v", `${i.scenariosDir}:/scenarios`] : i.phase === "accept" ? ["-v", `${i.scenariosDir}:/scenarios:ro`] : [];
    return [
      ...base,
      ...i.limits,
      "-e", `REPO=${target ?? i.repo}`, ...(target ? ["-e", `ISSUE_REPO=${i.repo}`] : []), "-e", `ISSUE=${i.issue}`, "-e", `BRANCH=${branch}`,
      "-e", `MODEL=${i.model}`, "-e", `WORKFLOW=${i.workflow}`, "-e", `PHASE=${i.phase}`, "-e", `MODE=${i.mode}`,
      "-e", "GH_TOKEN", "-e", i.authVar, ...extraEnvArgs(i),
      "-v", `${i.workDir}:/work`, ...scenarioMount,
      i.image,
    ];
  }

  // ---------- Geschützter Container (S-02, S-10, S-16) ----------
  checkCommon(i);
  need(Number.isInteger(i.uid) && i.uid >= 1000 && i.uid <= 65533, "UID muss eine feste, nicht privilegierte UID (1000 bis 65533) sein");
  need((ALLOWED_AUTH as readonly string[]).includes(i.authVar), "unerlaubter Name für den Claude-Zugang");
  need(!FORBIDDEN_ENV.some((re) => re.test(i.authVar)) || (ALLOWED_AUTH as readonly string[]).includes(i.authVar), "verbotene Umgebungsvariable");
  need(Array.isArray(i.extraEnv ?? []) && (i.extraEnv ?? []).every((n) => (ALLOWED_EXTRA_ENV as readonly string[]).includes(n)), "unerlaubte zusätzliche Umgebungsvariable");
  need(/^[A-Za-z0-9._-]{1,120}$/.test(i.runId), "ungültige Run-Id");
  need(i.phase === "build" || i.phase === "accept", "die Kette kennt nur Bau und Abnahme");
  assertSafeMount(i.workDir, i.mountRoot, "Arbeitsverzeichnis");
  if (i.phase === "accept") assertSafeMount(i.scenariosDir, i.mountRoot, "Szenarienverzeichnis");

  const mounts = ["-v", `${i.workDir}:/work`];
  if (i.phase === "accept") {
    // Szenarien nur lesbar. `.git` schreibgeschützt über den schreibbaren Arbeitsbaum gelegt (S-16, Nachweis 3).
    mounts.push("-v", `${i.scenariosDir}:/scenarios:ro`, "-v", `${i.workDir}/.git:/work/.git:ro`);
  }
  return [
    ...base,
    "--label", "sf.guarded=1", "--label", `sf.run=${i.runId}`,
    "--user", `${i.uid}:${i.uid}`, "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    ...i.limits,
    "-e", `REPO=${i.repo}`, "-e", `ISSUE=${i.issue}`, "-e", `BRANCH=${branch}`,
    "-e", `MODEL=${i.model}`, "-e", `WORKFLOW=${i.workflow}`, "-e", `PHASE=${i.phase}`, "-e", `MODE=${i.mode}`,
    "-e", "GUARDED=1", "-e", "GIT_TERMINAL_PROMPT=0", "-e", "GH_PROMPT_DISABLED=1",
    "-e", i.authVar, ...extraEnvArgs(i),
    ...mounts,
    i.image,
  ];
}

/** Prüft fertige Argumente auf alles, was ein geschützter Container nie haben darf. Gibt die Verstöße zurück (leer = sauber). */
export function guardedArgsViolations(args: readonly string[]): string[] {
  const bad: string[] = [];
  const flag = (f: string) => args.includes(f);
  const next = (f: string) => { const k = args.indexOf(f); return k >= 0 ? args[k + 1] : undefined; };
  for (const f of ["--privileged", "--pid=host", "--network=host", "--net=host", "--ipc=host", "--uts=host", "--userns=host", "--cap-add", "--device"]) if (flag(f)) bad.push(`verboten: ${f}`);
  for (const a of args) if (/^--(cap-add|device|pid|network|net|ipc|userns)(=|$)|^--security-opt=/.test(a)) bad.push(`verboten: ${a}`);
  for (let k = 0; k < args.length - 1; k++) if (args[k] === "--security-opt" && args[k + 1] !== "no-new-privileges") bad.push(`verboten: --security-opt ${args[k + 1]}`);
  if (next("--cap-drop") !== "ALL") bad.push("fehlt: --cap-drop ALL");
  if (!args.some((a, k) => a === "--security-opt" && args[k + 1] === "no-new-privileges")) bad.push("fehlt: --security-opt no-new-privileges");
  const user = next("--user");
  if (!user || !/^[0-9]+:[0-9]+$/.test(user) || Number(user.split(":")[0]) < 1000 || user.split(":")[0] === "0") bad.push("fehlt oder ungültig: --user");
  if (!args.includes("GUARDED=1")) bad.push("fehlt: GUARDED=1");
  for (let k = 0; k < args.length; k++) {
    if (args[k] === "-e") {
      const name = String(args[k + 1]).split("=")[0];
      const allowed = ["REPO", "ISSUE", "BRANCH", "MODEL", "WORKFLOW", "PHASE", "MODE", "GUARDED", "GIT_TERMINAL_PROMPT", "GH_PROMPT_DISABLED", ...ALLOWED_AUTH, ...ALLOWED_EXTRA_ENV];
      if (!allowed.includes(name)) bad.push(`unerlaubte Umgebungsvariable: ${name}`);
      if (String(args[k + 1]).includes("=") && (ALLOWED_AUTH as readonly string[]).includes(name)) bad.push(`Claude-Zugang als Wert in den Argumenten: ${name}`);
    }
    if (args[k] === "-v") {
      const host = String(args[k + 1]).split(":")[0];
      if (FORBIDDEN_MOUNT.test(host) || host === "/" || !host.startsWith("/")) bad.push(`unerlaubter Mount: ${host}`);
    }
    if (args[k] === "--env-file" || args[k]?.startsWith("--env-file=")) bad.push("verboten: --env-file");
  }
  return bad;
}
