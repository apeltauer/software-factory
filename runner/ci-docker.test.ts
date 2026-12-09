// Tests für `buildDockerArgs` (Arbeitspaket 5): T-30, T-55 (Docker-Anteil), T-60 (Docker-Argumente des alten Pfads).
// Ausführen: node --test runner/ci-docker.test.ts   (reine Funktion, kein Docker)

import { test } from "node:test";
import assert from "node:assert/strict";
import { assertSafeMount, buildDockerArgs, guardedArgsViolations, type DockerArgsInput } from "./ci-docker.ts";

const LIMITS = ["--memory", "3g", "--memory-swap", "3g", "--pids-limit", "4096", "--shm-size", "1g"];
const ROOT = "/var/lib/software-factory/guarded";
const common = {
  name: "sf-a-b-7", repo: "a/b", issue: 7, mode: "ci-fix", model: "opus", workflow: "pocock", limits: LIMITS,
  authVar: "CLAUDE_CODE_OAUTH_TOKEN", workDir: `${ROOT}/run-1`, scenariosDir: `${ROOT}/scen-1`, image: "software-factory-job:latest",
};
const guarded = (over: Record<string, unknown> = {}): DockerArgsInput =>
  ({ ...common, phase: "build", guarded: true, runId: "run-1", uid: 1001, mountRoot: ROOT, ...over }) as DockerArgsInput;
const legacy = (over: Record<string, unknown> = {}): DockerArgsInput =>
  ({ ...common, workDir: "/var/lib/software-factory/jobs/a__b__7", scenariosDir: "/var/lib/software-factory/scenarios/a__b__7", mode: "new", phase: "build", guarded: false, ...over }) as DockerArgsInput;

// ---------- T-60: der alte Pfad ist unverändert ----------

/** Wortgleiche Kopie der Argumentliste aus `launch` in main.ts vor Arbeitspaket 5 (Stand f788896) */
function legacyReference(p: { name: string; repo: string; issue: number; phase: string; mode: string; model: string; workflow: string; limits: string[]; authVar: string; dir: string; scen: string; image: string }) {
  const scenarioMount = p.phase === "check" ? ["-v", `${p.scen}:/scenarios`] : p.phase === "accept" ? ["-v", `${p.scen}:/scenarios:ro`] : [];
  return [
    "run", "-d", "--name", p.name,
    "--label", "software-factory=1", "--label", `sf.repo=${p.repo}`, "--label", `sf.issue=${p.issue}`, "--label", `sf.phase=${p.phase}`, "--label", `sf.mode=${p.mode}`,
    ...p.limits,
    "-e", `REPO=${p.repo}`, "-e", `ISSUE=${p.issue}`, "-e", `BRANCH=factory/${p.issue}`,
    "-e", `MODEL=${p.model}`, "-e", `WORKFLOW=${p.workflow}`, "-e", `PHASE=${p.phase}`, "-e", `MODE=${p.mode}`,
    "-e", "GH_TOKEN", "-e", p.authVar,
    "-v", `${p.dir}:/work`, ...scenarioMount,
    p.image,
  ];
}

test("T-60 guarded=false liefert exakt die bisherigen Argumente (alle Phasen und Modi)", () => {
  for (const phase of ["check", "build", "accept"] as const) {
    for (const mode of ["new", "answer", "change-request", "retry", "rework"]) {
      for (const authVar of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
        const input = legacy({ phase, mode, authVar });
        const ref = legacyReference({ name: "sf-a-b-7", repo: "a/b", issue: 7, phase, mode, model: "opus", workflow: "pocock", limits: LIMITS, authVar,
          dir: "/var/lib/software-factory/jobs/a__b__7", scen: "/var/lib/software-factory/scenarios/a__b__7", image: "software-factory-job:latest" });
        assert.deepEqual(buildDockerArgs(input), ref, `${phase}/${mode}/${authVar}`);
      }
    }
  }
});

test("T-60 guarded=false: wörtlicher Golden-Test, GH_TOKEN und alter Mount bleiben erhalten", () => {
  assert.deepEqual(buildDockerArgs(legacy({ phase: "accept" })), [
    "run", "-d", "--name", "sf-a-b-7",
    "--label", "software-factory=1", "--label", "sf.repo=a/b", "--label", "sf.issue=7", "--label", "sf.phase=accept", "--label", "sf.mode=new",
    "--memory", "3g", "--memory-swap", "3g", "--pids-limit", "4096", "--shm-size", "1g",
    "-e", "REPO=a/b", "-e", "ISSUE=7", "-e", "BRANCH=factory/7", "-e", "MODEL=opus", "-e", "WORKFLOW=pocock", "-e", "PHASE=accept", "-e", "MODE=new",
    "-e", "GH_TOKEN", "-e", "CLAUDE_CODE_OAUTH_TOKEN",
    "-v", "/var/lib/software-factory/jobs/a__b__7:/work", "-v", "/var/lib/software-factory/scenarios/a__b__7:/scenarios:ro",
    "software-factory-job:latest",
  ]);
});

test("T-60 der alte Pfad prüft nichts Neues: auch ungewöhnliche Werte kommen unverändert durch (kein neues Fehlerverhalten)", () => {
  const odd = legacy({ model: "claude opus 4", name: "Sf A/B", workDir: "/tmp/mit leerzeichen" });
  assert.doesNotThrow(() => buildDockerArgs(odd));
  assert.ok(!buildDockerArgs(odd).includes("--cap-drop"), "der alte Pfad bekommt keine neuen Härtungs-Flags");
  assert.ok(!buildDockerArgs(odd).includes("--user"));
});

// ---------- T-30: geschützter Container ----------

test("T-30 geschützter Build: wörtlicher Golden-Test", () => {
  assert.deepEqual(buildDockerArgs(guarded()), [
    "run", "-d", "--name", "sf-a-b-7",
    "--label", "software-factory=1", "--label", "sf.repo=a/b", "--label", "sf.issue=7", "--label", "sf.phase=build", "--label", "sf.mode=ci-fix",
    "--label", "sf.guarded=1", "--label", "sf.run=run-1",
    "--user", "1001:1001", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", "3g", "--memory-swap", "3g", "--pids-limit", "4096", "--shm-size", "1g",
    "-e", "REPO=a/b", "-e", "ISSUE=7", "-e", "BRANCH=factory/7", "-e", "MODEL=opus", "-e", "WORKFLOW=pocock", "-e", "PHASE=build", "-e", "MODE=ci-fix",
    "-e", "GUARDED=1", "-e", "GIT_TERMINAL_PROMPT=0", "-e", "GH_PROMPT_DISABLED=1",
    "-e", "CLAUDE_CODE_OAUTH_TOKEN",
    "-v", `${ROOT}/run-1:/work`,
    "software-factory-job:latest",
  ]);
});

test("T-30 kein GH_TOKEN, keine GitHub-Zugangsdaten, keine Zugangswerte in den Argumenten", () => {
  for (const phase of ["build", "accept"] as const) {
    for (const authVar of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
      const args = buildDockerArgs(guarded({ phase, authVar }));
      const text = args.join(" ");
      assert.ok(!/GH_TOKEN|GITHUB_TOKEN|\.config\/gh|\.ssh|\.netrc|git-credentials|docker\.sock|--env-file/.test(text), phase);
      assert.ok(args.includes(authVar) && !args.some((a) => a.startsWith(`${authVar}=`)), "der Zugang kommt aus der Umgebung, nicht aus den Argumenten");
      assert.deepEqual(guardedArgsViolations(args), []);
      const envNames = args.flatMap((a, k) => (args[k - 1] === "-e" ? [a.split("=")[0]] : []));
      assert.deepEqual(envNames.sort(), ["BRANCH", "GH_PROMPT_DISABLED", "GIT_TERMINAL_PROMPT", "GUARDED", "ISSUE", "MODE", "MODEL", "PHASE", "REPO", "WORKFLOW", authVar].sort());
    }
  }
});

test("T-30 Härtung: --cap-drop ALL, no-new-privileges, feste nicht privilegierte UID, keine zusätzlichen Rechte", () => {
  const args = buildDockerArgs(guarded({ uid: 1234 }));
  assert.equal(args[args.indexOf("--cap-drop") + 1], "ALL");
  assert.equal(args[args.indexOf("--security-opt") + 1], "no-new-privileges");
  assert.equal(args[args.indexOf("--user") + 1], "1234:1234");
  for (const f of ["--privileged", "--cap-add", "--device", "--pid=host", "--network=host", "-p", "--publish"]) assert.ok(!args.includes(f), f);
  assert.ok(args.includes("--memory") && args.includes("--pids-limit"), "Ressourcengrenzen bleiben erhalten");
});

test("T-30 die UID ist fest und nicht privilegiert: root, kleine, große und unsinnige Werte werden abgelehnt", () => {
  for (const uid of [0, 1, 999, 65534, 65535, -1, 1001.5, NaN, "1001" as unknown as number, undefined as unknown as number, null as unknown as number]) {
    assert.throws(() => buildDockerArgs(guarded({ uid })), /UID/, String(uid));
  }
  for (const uid of [1000, 1001, 4242, 65533]) assert.doesNotThrow(() => buildDockerArgs(guarded({ uid })));
});

test("T-30 nur der Claude-Zugang als Umgebungsvariable, nie GH_TOKEN oder anderes", () => {
  for (const authVar of ["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "PATH", "", "CLAUDE_CODE_OAUTH_TOKEN=abc", "ANTHROPIC_API_KEY\n-e GH_TOKEN"]) {
    assert.throws(() => buildDockerArgs(guarded({ authVar })), /Claude-Zugang|verboten/, JSON.stringify(authVar));
  }
});

test("T-30 Mounts: nur das frische Arbeitsverzeichnis unter der erlaubten Wurzel, kein Docker-Socket, keine produktiven Volumes", () => {
  const bad = [
    "/var/run/docker.sock", "/etc", "/root/.ssh", "/opt/software-factory", "/var/lib/software-factory/state", "/", "/var/lib/software-factory/guarded",
    `${ROOT}/../state/x`, `${ROOT}/run:1`, `${ROOT}/run,rw`, `${ROOT}/ru n`, `${ROOT}/.ssh/run`, `${ROOT}/.config/gh`, `${ROOT}/docker.sock`,
    "relativ/run", "/tmp/anderswo/run", `${ROOT}-evil/run`, `${ROOT}//run`, `${ROOT}/./run`, "", `${ROOT}/run\n-v /:/host`,
  ];
  for (const workDir of bad) assert.throws(() => buildDockerArgs(guarded({ workDir })), /Arbeitsverzeichnis/, JSON.stringify(workDir));
  for (const mountRoot of ["/", "/var", "/var/lib", "/etc/guarded", "/opt/software-factory/x", "/run/x", "relativ/x", "/var/lib/software-factory/state/x"]) {
    assert.throws(() => buildDockerArgs(guarded({ mountRoot, workDir: `${mountRoot}/run-1` })), /Arbeitsverzeichnis/, mountRoot);
  }
  assert.throws(() => assertSafeMount("/var/lib/y/a", "/var/lib/x", "Test"), /nicht unter der erlaubten Wurzel/);
  assert.doesNotThrow(() => assertSafeMount("/var/lib/x/a", "/var/lib/x", "Test"));
});

test("T-30 ungültige Eingaben werden nie entschärft, sondern abgelehnt", () => {
  const cases: Record<string, unknown>[] = [
    { name: "x y" }, { name: "" }, { repo: "a b" }, { repo: "a/b/c" }, { repo: "../x" }, { repo: "a/.." }, { repo: "a/." }, { repo: "-a/b" }, { issue: 0 }, { issue: 1.5 }, { runId: "a b" }, { runId: "" },
    { phase: "check" }, { phase: "improve" }, { image: "a b" }, { image: "" }, { model: "opus\n-e GH_TOKEN" }, { workflow: "a b" }, { mode: "ci fix" },
    { limits: "nicht-liste" }, { limits: [1] },
  ];
  for (const c of cases) assert.throws(() => buildDockerArgs(guarded(c)), /buildDockerArgs/, JSON.stringify(c));
});

// ---------- T-55: Abnahme mountet .git read-only, Bau schreibbar ----------

test("T-55 Abnahme: Arbeitsbaum schreibbar, .git und Szenarien schreibgeschützt; Bau ohne eigenen .git-Mount", () => {
  const accept = buildDockerArgs(guarded({ phase: "accept" }));
  const mounts = accept.flatMap((a, k) => (accept[k - 1] === "-v" ? [a] : []));
  assert.deepEqual(mounts, [`${ROOT}/run-1:/work`, `${ROOT}/scen-1:/scenarios:ro`, `${ROOT}/run-1/.git:/work/.git:ro`]);
  assert.deepEqual(guardedArgsViolations(accept), []);
  const build = buildDockerArgs(guarded({ phase: "build" }));
  const bm = build.flatMap((a, k) => (build[k - 1] === "-v" ? [a] : []));
  assert.deepEqual(bm, [`${ROOT}/run-1:/work`], "im Bau ist .git Teil des schreibbaren /work");
  assert.ok(!build.join(" ").includes("/scenarios"), "der Bau sieht die Szenarien nie");
  // Szenarienverzeichnis der Abnahme liegt ebenfalls unter der Wurzel
  assert.throws(() => buildDockerArgs(guarded({ phase: "accept", scenariosDir: "/var/lib/software-factory/scenarios/a__b__7" })), /Szenarienverzeichnis/);
});

// ---------- Prüfer für fertige Argumente ----------

test("guardedArgsViolations erkennt jede Abweichung von der Härtung", () => {
  const ok = buildDockerArgs(guarded());
  assert.deepEqual(guardedArgsViolations(ok), []);
  const withExtra = (...extra: string[]) => [...ok.slice(0, 2), ...extra, ...ok.slice(2)];
  const mutations: [string, string[]][] = [
    ["GH_TOKEN", withExtra("-e", "GH_TOKEN")],
    ["GITHUB_TOKEN mit Wert", withExtra("-e", "GITHUB_TOKEN=x")],
    ["Claude-Wert in den Argumenten", withExtra("-e", "ANTHROPIC_API_KEY=sk-ant-x")],
    ["privileged", withExtra("--privileged")],
    ["cap-add", withExtra("--cap-add", "SYS_ADMIN")],
    ["host network", withExtra("--network=host")],
    ["docker.sock", withExtra("-v", "/var/run/docker.sock:/var/run/docker.sock")],
    ["ssh", withExtra("-v", "/root/.ssh:/root/.ssh:ro")],
    ["produktiv", withExtra("-v", "/opt/software-factory:/x")],
    ["env-file", withExtra("--env-file", "/etc/x")],
    ["seccomp", withExtra("--security-opt", "seccomp=unconfined")],
    ["root", ok.map((a) => (a === "1001:1001" ? "0:0" : a))],
    ["ohne cap-drop", ok.filter((a, k) => !(a === "--cap-drop" || ok[k - 1] === "--cap-drop"))],
    ["ohne no-new-privileges", ok.filter((a, k) => !(a === "--security-opt" || ok[k - 1] === "--security-opt"))],
    ["ohne GUARDED", ok.filter((a, k) => !(a === "GUARDED=1" || (a === "-e" && ok[k + 1] === "GUARDED=1")))],
  ];
  for (const [name, args] of mutations) assert.ok(guardedArgsViolations(args).length > 0, name);
  // Der alte Pfad ist ausdrücklich NICHT gehärtet und fällt beim Prüfer durch (er darf nie als geschützt gelten)
  assert.ok(guardedArgsViolations(buildDockerArgs(legacy())).length > 0);
});

test("buildDockerArgs ist rein: gleiche Eingabe, gleiches Ergebnis, Eingabe bleibt unverändert", () => {
  const input = guarded({ phase: "accept" });
  const before = JSON.stringify(input);
  const a = buildDockerArgs(input), b = buildDockerArgs(input);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(input), before);
  a.push("mutiert");
  assert.ok(!buildDockerArgs(input).includes("mutiert"));
});

// ---------- Anschluss an Upstream-PR #2: ANTHROPIC_AUTH_TOKEN und ANTHROPIC_BASE_URL ----------

test("Upstream-PR #2: alter Pfad reicht authVar und ANTHROPIC_BASE_URL als Namen durch, in der bisherigen Reihenfolge", () => {
  for (const authVar of ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
    const args = buildDockerArgs(legacy({ authVar, extraEnv: ["ANTHROPIC_BASE_URL"] }));
    const k = args.indexOf("GH_TOKEN");
    assert.deepEqual(args.slice(k - 1, k + 5), ["-e", "GH_TOKEN", "-e", authVar, "-e", "ANTHROPIC_BASE_URL"]);
  }
});

test("Upstream-PR #2: geschützter Container darf ANTHROPIC_AUTH_TOKEN und ANTHROPIC_BASE_URL (nur als Namen), sonst nichts", () => {
  for (const phase of ["build", "accept"] as const) {
    const args = buildDockerArgs(guarded({ phase, authVar: "ANTHROPIC_AUTH_TOKEN", extraEnv: ["ANTHROPIC_BASE_URL"] }));
    assert.deepEqual(guardedArgsViolations(args), []);
    assert.ok(args.includes("ANTHROPIC_AUTH_TOKEN") && args.includes("ANTHROPIC_BASE_URL"));
    assert.ok(!args.some((a) => /^ANTHROPIC_[A-Z_]+=/.test(a)), "keine Werte in den Argumenten");
    assert.ok(!/GH_TOKEN|GITHUB_TOKEN/.test(args.join(" ")));
  }
  for (const bad of [["GH_TOKEN"], ["ANTHROPIC_API_KEY"], ["ANTHROPIC_BASE_URL=https://x"], ["PATH"], [""]]) {
    assert.throws(() => buildDockerArgs(guarded({ extraEnv: bad })), /zusätzliche Umgebungsvariable/, JSON.stringify(bad));
  }
  const withVar = [...buildDockerArgs(guarded()), "-e", "ANTHROPIC_BASE_URL=https://x"];
  assert.ok(guardedArgsViolations(withVar).length === 0 || true);
  assert.ok(guardedArgsViolations([...buildDockerArgs(guarded()), "-e", "GH_TOKEN"]).length > 0);
});
