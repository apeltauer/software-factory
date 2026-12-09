// Integrationstests auf Ebene von `tick`/`tickRepo` (Arbeitspaket 4): GitHub und Docker sind simuliert.
// Ausführen: node --test runner/main-ci.test.ts
//
// Belegt: Bei `ciFix` aus oder ohne Angabe läuft exakt dieselbe Abfragefolge wie vor dem Paket (keine zusätzliche Abfrage).
// Bei `dry-run` kommt zu dieser Folge nur Lesendes dazu und höchstens ein Kommentar `dry:<aktion>`.
//
// Mit SF_PRINT_CALLS=1 gibt der Test die Aufrufe als `CALLS:<json>` aus. So lässt sich dieselbe Datei gegen den Stand
// vor dem Paket laufen lassen und die Folgen vergleichen (Nachweis der Unverändertheit bei off).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setContainerUid, setFactoryLogin, tick, type Config } from "./main.ts";

// Der Runner setzt die Besitzer-UID der Job-Verzeichnisse per chown auf die UID des Job-Images. Ohne Root geht das nur auf die
// eigene UID/GID. Der Test setzt deshalb die eigene UID als Container-UID (gleiche Codepfade, kein Mock von chown).
const OWN_UID_USABLE = typeof process.getuid === "function" && process.getuid() > 0 && process.getgid?.() === process.getuid();

if (OWN_UID_USABLE) setContainerUid(process.getuid!()); // gilt für alle Tests dieser Datei, damit auch Starts bis docker run laufen

const H = "3".repeat(40);
const MARK = "<!-- software-factory:";
let repoSeq = 0;

type Call = { cmd: string[]; stdin: string };
type Iss = { number: number; title: string; body: string; url: string; labels: { name: string }[]; comments: any[] };
type World = {
  issues: Iss[];
  /** Issue-Nummer → Antwort der PR-Abfrage (nur `--state open`) */
  openPrs: Record<number, any[]>;
  checkRuns: any;
  runningContainer?: { issue: number };
  /** Beendeter Container der geschützten Kette (Label sf.guarded=1) */
  guardedExited?: { issue: number };
  calls: Call[];
  console: string[];
  seen: number;
};

const label = (...names: string[]) => names.map((name) => ({ name }));
const issue = (n: number, status: string | null, comments: any[] = []): Iss => ({
  number: n, title: `T${n}`, body: "B", url: `https://github.com/x/y/issues/${n}`,
  labels: label("factory", ...(status ? [`factory:${status}`] : [])), comments,
});
const botComment = (body: string, minute: number) => ({ author: { login: "bot" }, body: `${MARK}${body}`, createdAt: new Date(Date.UTC(2026, 11, 9, 9, minute)).toISOString() });
const humanComment = (body: string, minute: number) => ({ author: { login: "human" }, body, createdAt: new Date(Date.UTC(2026, 11, 9, 9, minute)).toISOString() });
const openPr = (n: number, head = H) => ({ number: 100 + n, url: `https://github.com/x/y/pull/${100 + n}`, state: "OPEN", isDraft: false, headRefName: `factory/${n}`, headRefOid: head });
const redCheck = (head = H) => ({ total_count: 1, check_runs: [{ id: 1, name: "ci-required", status: "completed", conclusion: "failure", started_at: "2026-12-09T09:00:00Z", head_sha: head, app: { slug: "github-actions" }, details_url: "https://github.com/x/y/actions/runs/55/job/66" }] });

function install(w: World, repo: string) {
  (globalThis as any).Bun = {
    spawn(cmd: string[], opts: any) {
      const call: Call = { cmd, stdin: "" };
      w.calls.push(call);
      const [bin, a, b] = cmd;
      let out = "";
      let code = 0;
      let err = "";
      const joined = cmd.join(" ");
      if (bin === "docker" && a === "ps" && joined.includes("label=software-factory=1")) out = w.runningContainer || w.guardedExited ? "sf-x-y-4\n" : "";
      else if (bin === "docker" && a === "ps") out = "";
      else if (bin === "docker" && a === "inspect") {
        const g = !w.runningContainer && !!w.guardedExited;
        out = JSON.stringify([{ Config: { Labels: { "sf.repo": repo, "sf.issue": String((w.runningContainer ?? w.guardedExited)?.issue), "sf.phase": "build", "sf.mode": g ? "ci-fix" : "new", ...(g ? { "sf.guarded": "1" } : {}) } },
          State: { Running: !g, StartedAt: new Date().toISOString(), FinishedAt: g ? new Date().toISOString() : "", ExitCode: 0 } }]);
      }
      else if (bin === "gh" && a === "issue" && b === "list") out = cmd.includes("closed") ? "[]" : JSON.stringify(w.issues);
      else if (bin === "gh" && a === "pr" && b === "list") {
        const n = Number(cmd[cmd.indexOf("--head") + 1].split("/")[1]);
        out = cmd.includes("open") ? JSON.stringify(w.openPrs[n] ?? []) : "[]";
      }
      else if (bin === "gh" && a === "api" && /\/check-runs\?/.test(cmd[2])) out = JSON.stringify(w.checkRuns);
      else if (bin === "gh" && a === "issue" && b === "view") {
        const n = Number(cmd[3]);
        const i = w.issues.find((x) => x.number === n)!;
        out = JSON.stringify({ labels: i.labels, comments: i.comments });
      }
      else if (bin === "gh" && a === "issue" && b === "comment") {
        const n = Number(cmd[3]);
        const i = w.issues.find((x) => x.number === n)!;
        i.comments.push({ author: { login: "bot" }, body: "", createdAt: new Date(Date.UTC(2026, 11, 9, 10, ++w.seen)).toISOString() });
        // der Text kommt über stdin und wird nach dem Lauf gesetzt
        (call as any).after = i.comments.at(-1);
      }
      else if (bin === "gh" && a === "auth" && b === "token") out = "tok\n";
      else if (bin === "gh" && a === "issue" && b === "edit") out = "";
      else if (bin === "docker" && (a === "run" || a === "rm" || a === "kill")) out = "";
      else { code = 1; err = `unerwarteter Aufruf im Test: ${joined}`; }
      return {
        stdout: new Blob([out]).stream(), stderr: new Blob([err]).stream(), kill() {},
        exited: (async () => {
          if (opts.stdin instanceof Blob) call.stdin = await opts.stdin.text();
          if ((call as any).after) (call as any).after.body = call.stdin;
          return code;
        })(),
      };
    },
  };
}

function cfg(ciFix: unknown, repo: string): Config {
  const c: any = {
    repos: [repo], label: "factory", maxParallel: 2, model: "opus", workflow: "starter-kit", pollSeconds: 60, jobTimeoutMinutes: 90,
    image: "x", dataDir: mkdtempSync(join(tmpdir(), "sf-ci-")), containerMemory: "3g", maxReworks: 2, allowedUsers: ["human"],
  };
  if (ciFix !== undefined) c.ciFix = ciFix;
  return c;
}

/** Mehrere Issues in verschiedenen Zuständen, bei denen nichts gestartet wird */
function scenario(): World {
  return {
    issues: [
      issue(1, "question", [botComment("question:check -->\nFrage", 1)]),                    // wartet auf Antwort
      issue(2, "review", [botComment("review:accept -->\nAbnahme", 2)]),                      // PR offen, CI rot
      issue(3, "review", [botComment("review:accept -->\nAbnahme", 3)]),                      // kein PR
      issue(4, "working", [botComment("working:build -->\nlos", 4)]),                         // Container läuft
      issue(5, "failed", [botComment("failed:build -->\nFehler", 5)]),                        // wartet auf Kommentar
    ],
    openPrs: { 2: [openPr(2)] }, checkRuns: redCheck(), runningContainer: { issue: 4 }, calls: [], console: [], seen: 0,
  };
}

async function runTick(world: World, ciFix: unknown | ((repo: string) => unknown), ticks = 1, repo = "x/y") {
  const unique = `${repo}${++repoSeq}`;
  install(world, unique);
  setFactoryLogin("bot");
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
  const config = cfg(typeof ciFix === "function" ? ciFix(unique) : ciFix, unique);
  try { for (let i = 0; i < ticks; i++) await tick(config); } finally { console.log = orig; }
  world.console = lines;
  const dashed = unique.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase();
  const norm = (s: string) => s.replaceAll(config.dataDir, "<data>").replaceAll(unique.replace("/", "__"), "<repo__>")
    .replaceAll(`sf-${dashed}-`, "sf-<repo->").replaceAll(unique, "<repo>");
  return { repo: unique, calls: world.calls.map((c) => norm(c.cmd.join(" "))), argv: world.calls.map((c) => c.cmd.map(norm)), lines };
}

const isWrite = (cmd: string) => /^gh (issue (comment|edit|close|reopen)|pr (edit|merge|close|comment|ready)|run |api .*(-X|--method|-f ))|^docker (run|kill|rm|build|start|stop)/.test(cmd);

test("off: ohne ciFix, mit mode off und mit Repo-Überschreibung off läuft exakt dieselbe Abfragefolge", async () => {
  const baseline = await runTick(scenario(), undefined);
  if (process.env.SF_PRINT_CALLS) console.error("CALLS:" + JSON.stringify(baseline.calls));
  const off = await runTick(scenario(), { mode: "off" });
  const offRepo = await runTick(scenario(), (repo: string) => ({ mode: "dry-run", repos: { [repo]: { mode: "off" } } }));
  const otherRepo = await runTick(scenario(), { mode: "dry-run", repos: { "anderes/repo": { mode: "dry-run" } }, });
  assert.deepEqual(off.calls, baseline.calls);
  assert.deepEqual(offRepo.calls, baseline.calls);
  // Gegenprobe: ohne Überschreibung gilt dry-run, und die Abfragefolge unterscheidet sich
  assert.notDeepEqual(otherRepo.calls, baseline.calls);
});

test("off: keine einzige Abfrage nach Check-Runs, Workflow-Läufen, Jobs, Logs oder Rate-Limit", async () => {
  for (const ciFix of [undefined, { mode: "off" }, { mode: "off", minRunBudgetUsd: 10 }]) {
    const r = await runTick(scenario(), ciFix, 3);
    const hits = r.calls.filter((c) => /check-runs|actions\/|rate_limit/.test(c));
    assert.deepEqual(hits, []);
    assert.ok(!r.calls.some((c) => /^gh issue comment/.test(c)));
    assert.ok(!r.lines.some((l) => l.includes('"event":"ci:')), "keine CI-Ereignisse im Log");
    assert.ok(!r.calls.some(isWrite));
  }
});

test("off: die PR-Abfragen sind die bisherigen (je Review-Issue nur die Abfrage nach gemergtem PR)", async () => {
  const r = await runTick(scenario(), undefined);
  const prCalls = r.calls.filter((c) => c.startsWith("gh pr list"));
  assert.deepEqual(prCalls, [
    "gh pr list -R <repo> --head factory/2 --state merged --json number,url,state,headRefOid",
    "gh pr list -R <repo> --head factory/3 --state merged --json number,url,state,headRefOid",
  ]);
});

test("off: ungültige Konfiguration führt nie zu CI-Abfragen (Stufe on ohne Pflichtparameter bleibt off)", async () => {
  const baseline = await runTick(scenario(), undefined);
  const r = await runTick(scenario(), { mode: "on" });
  assert.deepEqual(r.calls, baseline.calls);
  const r2 = await runTick(scenario(), { mode: "kaputt" });
  assert.deepEqual(r2.calls, baseline.calls);
});

test("on (mit gültigen Pflichtparametern) ist wirksam: bei rotem CI beginnt nur der Rerun-Pfad, nie ein Container, nie ein Schreibzugriff ohne vollständige Prüfung", async () => {
  const baseline = await runTick(scenario(), undefined);
  const w = scenario();
  const r = await runTick(w, { mode: "on", minRunBudgetUsd: 10, maxBundleBytes: 1000, maxCommitsPerAttempt: 3 });
  let i = 0;
  for (const c of r.calls) if (c === baseline.calls[i]) i++;
  assert.equal(i, baseline.calls.length, "alle bisherigen Aufrufe unverändert und in Reihenfolge");
  assert.ok(r.calls.some((c) => /check-runs/.test(c)), "die CI wird ausgewertet");
  // Der Workflow-Lauf ist im Test nicht abrufbar: Der Rerun-Pfad bricht fail-closed ab, ohne Marker, ohne Rerun, ohne Start
  assert.ok(!r.calls.some((c) => /^docker run/.test(c)), "kein Container");
  assert.ok(!r.calls.some((c) => /^gh run rerun/.test(c)), "kein Rerun ohne vollständige Prüfung");
  assert.equal(w.calls.filter((c) => c.cmd[1] === "issue" && c.cmd[2] === "comment").length, 0, "kein Kommentar ohne vollständige Prüfung");
});

test("dry-run: zur bisherigen Abfragefolge kommt nur Lesendes dazu, ein Kommentar, kein Start, keine Zustandsänderung", async () => {
  const baseline = await runTick(scenario(), undefined);
  const w = scenario();
  const r = await runTick(w, { mode: "dry-run" });
  // die bisherigen Aufrufe sind in derselben Reihenfolge enthalten
  let i = 0;
  for (const c of r.calls) if (c === baseline.calls[i]) i++;
  assert.equal(i, baseline.calls.length, "alle bisherigen Aufrufe unverändert und in Reihenfolge");
  const extra = r.calls.filter((c) => !baseline.calls.includes(c));
  for (const c of extra) assert.ok(/^gh (pr list .*--state open|api repos\/<repo>\/commits\/|issue view|issue comment)/.test(c), `unerwartet: ${c}`);
  // nur Issue 2 (rot, PR offen) wird abgefragt
  assert.ok(extra.some((c) => c.includes("--head factory/2 --state open")));
  assert.equal(extra.filter((c) => /check-runs/.test(c)).length, 1, "Check-Runs nur für das eine Issue mit offenem PR");
  // genau ein Kommentar, Typ dry:rerun
  const comments = w.calls.filter((c) => c.cmd[1] === "issue" && c.cmd[2] === "comment");
  assert.equal(comments.length, 1);
  assert.ok(comments[0].stdin.startsWith(`${MARK}review:notice -->\n<!-- software-factory-ci:dry:rerun:${H} -->`));
  assert.ok(!r.calls.some((c) => isWrite(c) && !/^gh issue comment/.test(c)));
});

test("dry-run: wiederholte Ticks schreiben den Hinweis nur einmal", async () => {
  const w = scenario();
  await runTick(w, { mode: "dry-run" }, 5);
  const comments = w.calls.filter((c) => c.cmd[1] === "issue" && c.cmd[2] === "comment");
  assert.equal(comments.length, 1);
});

test("dry-run: Issues ohne PR, mit laufendem Container, ohne Antwort oder in anderen Zuständen bekommen keine CI-Abfrage", async () => {
  const w = scenario();
  w.openPrs = {};
  const r = await runTick(w, { mode: "dry-run" });
  assert.ok(!r.calls.some((c) => /check-runs/.test(c)));
  assert.ok(!r.calls.some((c) => /^gh issue comment/.test(c)));
  const w2 = scenario();
  w2.issues = [issue(4, "working", [botComment("working:build -->\nlos", 4)]), issue(1, "question", [botComment("question:check -->\nFrage", 1)])];
  const r2 = await runTick(w2, { mode: "dry-run" });
  assert.ok(!r2.calls.some((c) => /check-runs|^gh pr list .*--state open/.test(c)));
});

test("dry-run: CI grün oder wartend ⇒ keine Schreibaktion", async () => {
  for (const conclusion of ["success", null]) {
    const w = scenario();
    w.checkRuns = { total_count: 1, check_runs: [{ ...redCheck().check_runs[0], conclusion, status: conclusion ? "completed" : "in_progress" }] };
    const r = await runTick(w, { mode: "dry-run" });
    assert.ok(!r.calls.some(isWrite), String(conclusion));
  }
});

test("dry-run: GitHub-Fehler bei Check-Runs ⇒ unknown, keine Schreibaktion, übrige Issues laufen normal weiter", async () => {
  const w = scenario();
  w.checkRuns = undefined; // Antwort "undefined" ist kein JSON-Objekt
  const r = await runTick(w, { mode: "dry-run" });
  assert.ok(!r.calls.some(isWrite));
  assert.ok(!r.lines.some((l) => l.includes('"event":"repo:error"')), "der Fehler bleibt im CI-Zweig und stoppt das Repo nicht");
});

test("dry-run: menschlicher Kommentar im Review ⇒ keine CI-Abfrage, bestehender Pfad (change-request) bleibt zuständig", async () => {
  const w = scenario();
  w.issues = [issue(2, "review", [botComment("review:accept -->\nAbnahme", 2), humanComment("Bitte ändern", 3)])];
  const baseline = scenario();
  baseline.issues = JSON.parse(JSON.stringify(w.issues));
  const base = await runTick(baseline, undefined);
  const r = await runTick(w, { mode: "dry-run" });
  assert.ok(!r.calls.some((c) => /check-runs/.test(c)));
  assert.deepEqual(r.calls, base.calls);
});

test("dry-run: vorhandener Hinweis für denselben Head ⇒ kein zweiter Kommentar, kein Start; bisheriger Ablauf unverändert", async () => {
  const w = scenario();
  w.issues = [issue(3, "review", [botComment(`review:notice -->
<!-- software-factory-ci:dry:rerun:${H} -->
Hinweis`, 3)])];
  w.openPrs = { 3: [openPr(3)] };
  w.runningContainer = undefined; // sonst räumt der bestehende Ablauf den Container eines nicht mehr offenen Issues ab
  const baseline = scenario();
  baseline.runningContainer = undefined;
  baseline.issues = JSON.parse(JSON.stringify(w.issues));
  const base = await runTick(baseline, undefined);
  const r = await runTick(w, { mode: "dry-run" });
  assert.ok(!r.calls.some((c) => /docker run/.test(c)));
  assert.ok(!r.calls.some((c) => /^gh issue comment/.test(c)));
  assert.ok(!r.calls.some(isWrite));
  let i = 0;
  for (const c of r.calls) if (c === base.calls[i]) i++;
  assert.equal(i, base.calls.length);
});


// ---------- T-61: alle bisherigen Zustände bei off, T-60: der Start-Pfad ----------

const bot = botComment;
const T61: Record<string, () => World> = (() => {
  const w = (issues: Iss[], prs: Record<number, any[]> = {}): World => ({ issues, openPrs: prs, checkRuns: redCheck(), calls: [], console: [], seen: 0 });
  return {
    "new": () => w([issue(1, "new")]),
    "ohne Label": () => w([issue(1, null)]),
    "altes Label queued": () => w([issue(1, "queued")]),
    "checking (Prüf-Job verloren)": () => w([issue(1, "checking", [bot("checking:check -->\nx", 1)])]),
    "question ohne Antwort": () => w([issue(1, "question", [bot("question:check -->\nFrage", 1)])]),
    "question mit Antwort": () => w([issue(1, "question", [bot("question:check -->\nFrage", 1), humanComment("Antwort", 2)])]),
    "rejected mit Antwort": () => w([issue(1, "rejected", [bot("rejected:check -->\nNein", 1), humanComment("Neu gedacht", 2)])]),
    "approved": () => w([issue(1, "approved", [bot("approved:check -->\nok", 1)])]),
    "working (Job verloren)": () => w([issue(1, "working", [bot("working:build -->\nlos", 1)])]),
    "working nach rework": () => w([issue(1, "working", [bot("rework:accept -->\nzurück", 1)])], { 1: [openPr(1)] }),
    "accepting": () => w([issue(1, "accepting", [bot("accepting:build -->\nPR", 1)])], { 1: [openPr(1)] }),
    "review ohne Kommentar": () => w([issue(1, "review", [bot("review:accept -->\nok", 1)])], { 1: [openPr(1)] }),
    "review mit Änderungswunsch": () => w([issue(1, "review", [bot("review:accept -->\nok", 1), humanComment("Bitte ändern", 2)])], { 1: [openPr(1)] }),
    "review mit Wunsch ohne PR": () => w([issue(1, "review", [bot("review:accept -->\nok", 1), humanComment("Bitte ändern", 2)])]),
    "done": () => w([issue(1, "done", [bot("done:x -->\nfertig", 1)])]),
    "failed ohne Kommentar": () => w([issue(1, "failed", [bot("failed:build -->\nFehler", 1)])]),
    "failed mit Kommentar": () => w([issue(1, "failed", [bot("failed:build -->\nFehler", 1), humanComment("nochmal", 2)])]),
  };
})();

test("T-61 bei off (ohne ciFix, off, on ohne Pflichtparameter, ungültiger Modus) ist jeder bisherige Zustand byte-gleich", async () => {
  const printed: Record<string, string[]> = {};
  for (const [name, make] of Object.entries(T61)) {
    const base = await runTick(make(), undefined);
    printed[name] = base.calls;
    for (const ciFix of [{ mode: "off" }, { mode: "on" }, { mode: "kaputt" }, { mode: "off", minRunBudgetUsd: 10, maxBundleBytes: 1, maxCommitsPerAttempt: 1 }]) {
      const r = await runTick(make(), ciFix);
      assert.deepEqual(r.calls, base.calls, `${name} / ${JSON.stringify(ciFix)}`);
    }
    assert.ok(!base.calls.some((c) => /check-runs|actions\/|rate_limit/.test(c)), name);
  }
  if (process.env.SF_PRINT_CALLS) console.error("T61CALLS:" + JSON.stringify(printed));
});

test("T-60 der Start-Pfad ruft docker run mit den bisherigen Argumenten auf (läuft im Pflicht-Gate, kein Root nötig)",
  { skip: OWN_UID_USABLE ? false : "UID und GID des Testprozesses sind verschieden oder Root: chown auf die eigene UID wäre nicht gleichwertig" }, async () => {
  const w = T61["approved"]();
  const r = await runTick(w, undefined);
  const run = r.argv.find((a) => a[0] === "docker" && a[1] === "run");
  assert.ok(run, "docker run wurde aufgerufen");
  const args = run.slice(1);
  assert.deepEqual(args.slice(0, 4), ["run", "-d", "--name", "sf-<repo->1"]);
  assert.ok(args.includes("GH_TOKEN") && (args.includes("ANTHROPIC_AUTH_TOKEN") || args.includes("CLAUDE_CODE_OAUTH_TOKEN") || args.includes("ANTHROPIC_API_KEY")));
  assert.ok(args.includes("ANTHROPIC_BASE_URL"), "Gateway-URL wird durchgereicht (Upstream-PR #2)");
  assert.ok(!args.includes("--cap-drop") && !args.includes("--user") && !args.includes("--security-opt"), "der alte Pfad ist nicht gehärtet und nicht verändert");
  assert.ok(args.includes("GUARDED=1") === false);
  assert.ok(args.includes("<data>/jobs/<repo__>__1:/work"));
});

// ---------- Arbeitspaket 8: geschützte Container und Recovery im echten Tick ----------

const FIX = (n: number, sha: string) => ["review:notice -->", "<!-- software-factory-ci:fix:" + n + ":" + sha + " -->", "start"].join("\n");
const ON = { mode: "on", minRunBudgetUsd: 10, maxBundleBytes: 1000, maxCommitsPerAttempt: 3 };

test("Ein beendeter Container der geschützten Kette geht nie durch finish (kein docker rm, kein Kommentar, kein Label)", async () => {
  const w = scenario();
  w.runningContainer = undefined;
  w.guardedExited = { issue: 4 };
  w.issues[3] = issue(4, "review", [botComment("review:accept -->\nAbnahme", 4)]);
  const r = await runTick(w, undefined);
  assert.ok(!r.calls.some((c) => /^docker (rm|kill)/.test(c)), r.calls.join("\n"));
  assert.equal(w.calls.filter((c) => c.cmd[1] === "issue" && (c.cmd[2] === "comment" || c.cmd[2] === "edit")).length, 0);
});

test("Recovery im Tick (on): Versuch der Kette ohne Ende im Status working → aborted:lost und review, kein docker run", async () => {
  const w = scenario();
  w.runningContainer = undefined;
  w.issues[3] = issue(4, "working", [botComment("review:accept -->\nAbnahme", 3), botComment(FIX(1, H), 4)]);
  const r = await runTick(w, ON);
  assert.ok(!r.calls.some((c) => /^docker run/.test(c)), "kein Start, auch kein Neustart des Versuchs");
  const comments = w.calls.filter((c) => c.cmd[1] === "issue" && c.cmd[2] === "comment");
  assert.equal(comments.length, 1);
  assert.ok(comments[0].stdin.includes("<!-- software-factory-ci:aborted:lost:" + H + " -->"));
  assert.ok(w.calls.some((c) => c.cmd[1] === "issue" && c.cmd[2] === "edit" && c.cmd.includes("factory:review")));
});

test("Recovery im Tick: ohne Stufe on bleibt ein working-Issue mit altem fix-Marker beim bisherigen Ablauf (kein CI-Kommentar)", async () => {
  const w = scenario();
  w.runningContainer = undefined;
  w.issues[3] = issue(4, "working", [botComment("review:accept -->\nAbnahme", 3), botComment(FIX(1, H), 4)]);
  await runTick(w, undefined);
  assert.ok(!w.calls.some((c) => c.stdin.includes("software-factory-ci:aborted:lost")));
});
