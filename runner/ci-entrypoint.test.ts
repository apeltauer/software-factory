// Tests für die Container-Seite der geschützten Kette (Arbeitspaket 8): Entrypoint-Zweig GUARDED=1, `factory-report` im Dateimodus,
// geschützte Anweisungstexte, U-01 (der Pfad ohne GUARDED bleibt unverändert).
// Ausführen: node --test runner/ci-entrypoint.test.ts   (braucht bash, git, jq; kein Docker, kein Netzwerk, kein GitHub)
// `claude`, `gh` und `git` werden durch Shims ersetzt, die ihre Aufrufe protokollieren.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateReport } from "./ci-report.ts";
import { LiveRun } from "./live-run.ts";

const ROOT = join(import.meta.dirname, "..");
const ENTRYPOINT = join(ROOT, "image/entrypoint.sh");
const REPORT = join(ROOT, "image/bin/factory-report");
const REAL_GIT = ["/usr/bin/git", "/bin/git"].find((p) => existsSync(p)) ?? "git";
const SH_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };

function sh(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  return spawnSync(cmd, args, { cwd: opts.cwd, env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), ...SH_ENV, ...opts.env }, encoding: "utf8" });
}
const git = (cwd: string, ...a: string[]) => { const r = sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

type World = { dir: string; repo: string; fake: string; log: string; fh: string; home: string; head: string; tree: string; base: string };

/** Frischer Klon wie ihn der Host anlegt (Branch factory/7), dazu Shims für claude, gh und git und eine FACTORY_HOME mit den Anweisungen */
function makeWorld(o: { phase?: "build" | "accept"; mode?: string; runJson?: Record<string, unknown> | null } = {}): World {
  const phase = o.phase ?? "build";
  const dir = mkdtempSync(join(tmpdir(), "sf-ep-"));
  const repo = join(dir, "repo"), fake = join(dir, "bin"), log = join(dir, "log"), fh = join(dir, "factory"), home = join(dir, "home");
  for (const d of [repo, fake, log, fh, home]) mkdirSync(d);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "eins\n");
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "basis");
  git(repo, "checkout", "-q", "-B", "factory/7");
  const base = git(repo, "rev-parse", "HEAD");
  mkdirSync(join(repo, ".factory/in"), { recursive: true });
  writeFileSync(join(repo, ".git/info/exclude"), ".factory/\n");
  if (o.runJson !== null) writeFileSync(join(repo, ".factory/in/run.json"), JSON.stringify(o.runJson ?? { version: 1, phase, mode: o.mode ?? (phase === "build" ? "ci-fix" : "accept"), base, budgetUsd: 5 }));
  writeFileSync(join(repo, ".factory/in/task.md"), "Auftrag: CI ist rot.\n");
  cpSync(join(ROOT, "workflows/guarded"), join(fh, "workflows/guarded"), { recursive: true });
  const script = (name: string, body: string) => { writeFileSync(join(fake, name), `#!/bin/bash\n${body}\n`); chmodSync(join(fake, name), 0o755); };
  script("claude", `
if [ "$1" = "--help" ]; then [ "\${FAKE_NO_FLAG:-}" = 1 ] && echo "usage: claude [options]" || echo "  --max-budget-usd <amount>  Limit"; exit 0; fi
echo run >> "$FAKE_LOG/claude-runs"
printf '%s\\n' "$@" > "$FAKE_LOG/claude-args"
env > "$FAKE_LOG/claude-env"
case "\${FAKE_ACTION:-none}" in
  build) echo fix > fix.txt; git add fix.txt; git commit -q -m "fix: behoben"; factory-report built "behoben" ;;
  accept-ok) printf -- '- ok\\n' > "$FAKE_LOG/bericht.md"; factory-report accepted "geprueft" --body-file "$FAKE_LOG/bericht.md" ;;
  none) ;;
esac
echo '{"type":"result","subtype":"success","total_cost_usd":0.5,"is_error":false}'
exit \${FAKE_EXIT:-0}`);
  script("gh", `echo "$@" >> "$FAKE_LOG/gh-calls"
if [ "$1" = "issue" ] && [ "$2" = "view" ] && [ -n "\${FAKE_GH_SUBISSUES:-}" ]; then
  [ "\${FAKE_GH_EMPTY:-}" = "1" ] && exit 0
  for a in "$@"; do last="$a"; done
  exec jq "$last" "$FAKE_GH_SUBISSUES"
fi
exit "\${FAKE_GH_EXIT:-1}"`);
  script("git", `echo "$1" >> "$FAKE_LOG/git-calls"; exec ${REAL_GIT} "$@"`);
  script("factory-report", `exec bash ${REPORT} "$@"`);
  const head = git(repo, "rev-parse", "HEAD"), tree = git(repo, "rev-parse", "HEAD^{tree}");
  return { dir, repo, fake, log, fh, home, head, tree, base };
}
const cleanup = (w: World) => rmSync(w.dir, { recursive: true, force: true });
function withWorld(o: Parameters<typeof makeWorld>[0], fn: (w: World) => void) { const w = makeWorld(o); try { fn(w); } finally { cleanup(w); } }

function runEntry(w: World, env: Record<string, string> = {}) {
  return spawnSync("bash", [ENTRYPOINT], {
    cwd: w.repo, encoding: "utf8",
    env: {
      PATH: `${w.fake}:${process.env.PATH ?? ""}`, HOME: w.home, ...SH_ENV,
      REPO: "a/b", ISSUE: "7", BRANCH: "factory/7", MODEL: "opus", WORKFLOW: "pocock", PHASE: "build", MODE: "ci-fix",
      GUARDED: "1", FACTORY_HOME: w.fh, FACTORY_WORK_DIR: w.repo, FAKE_LOG: w.log, ...env,
    },
  });
}
const lines = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : []);

// ---------- Entrypoint: Bau ----------

test("GUARDED Bau: erste stdout-Zeile ist die Attestierung, genau ein claude-Aufruf, Bundle und Bericht entstehen", () => withWorld({}, (w) => {
  const r = runEntry(w, { FAKE_ACTION: "build" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.stdout.split("\n")[0], `SF-ATTEST start head=${w.head} tree=${w.tree}`);
  assert.equal(lines(join(w.log, "claude-runs")).length, 1, "L-06: genau ein Aufruf");
  const args = lines(join(w.log, "claude-args"));
  assert.equal(args[args.indexOf("--max-budget-usd") + 1], "5");
  assert.ok(args.includes("--dangerously-skip-permissions") && args.includes("--output-format"));
  const out = join(w.repo, ".factory/out");
  const bundle = sh("git", ["bundle", "verify", join(out, "candidate.bundle")], { cwd: w.repo });
  assert.equal(bundle.status, 0, bundle.stderr);
  const newHead = git(w.repo, "rev-parse", "HEAD");
  assert.notEqual(newHead, w.head);
  const report = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
  assert.equal(validateReport(report, "build", newHead).state, "built");
  assert.ok(existsSync(join(out, "claude.jsonl")) && readFileSync(join(out, "claude.jsonl"), "utf8").includes('"type":"result"'));
  assert.ok(r.stdout.includes('"type":"result"'), "Ergebnis-Ereignisse zusätzlich auf stdout (L-11)");
}));

test("GUARDED: weder gh-Aufruf noch GitHub-Zugangsdaten, auch wenn die Umgebung des Prozesses welche hätte", () => withWorld({}, (w) => {
  const r = runEntry(w, { FAKE_ACTION: "build" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(join(w.log, "gh-calls")).length, 0, "kein einziger gh-Aufruf");
  const env = readFileSync(join(w.log, "claude-env"), "utf8");
  assert.ok(!/^(GH_TOKEN|GITHUB_TOKEN)=/m.test(env));
  const sub = new Set(lines(join(w.log, "git-calls")));
  for (const bad of ["push", "fetch", "pull", "remote", "clone", "credential"]) assert.ok(!sub.has(bad), `kein git ${bad}`);
}));

test("GUARDED: ohne --max-budget-usd in claude --help gibt es keinen Aufruf (L-12)", () => withWorld({}, (w) => {
  const r = runEntry(w, { FAKE_ACTION: "build", FAKE_NO_FLAG: "1" });
  assert.equal(r.status, 4);
  assert.equal(lines(join(w.log, "claude-runs")).length, 0);
  assert.ok(!existsSync(join(w.repo, ".factory/out/candidate.bundle")));
}));

test("GUARDED: ungültige oder fehlende Eingaben beenden den Lauf vor dem claude-Aufruf", () => {
  const bad: [string, Parameters<typeof makeWorld>[0]][] = [
    ["run.json fehlt", { runJson: null }],
    ["Phase passt nicht", { runJson: { version: 1, phase: "accept", mode: "accept", base: "a".repeat(40), budgetUsd: 5 } }],
    ["Modus unbekannt", { runJson: { version: 1, phase: "build", mode: "new", base: "a".repeat(40), budgetUsd: 5 } }],
    ["Budget fehlt", { runJson: { version: 1, phase: "build", mode: "ci-fix", base: "a".repeat(40) } }],
    ["Budget kein Betrag", { runJson: { version: 1, phase: "build", mode: "ci-fix", base: "a".repeat(40), budgetUsd: "5; rm" } }],
  ];
  for (const [name, o] of bad) withWorld(o, (w) => {
    const r = runEntry(w, { FAKE_ACTION: "build" });
    assert.equal(r.status, 3, `${name}: ${r.stderr}${r.stdout}`);
    assert.equal(lines(join(w.log, "claude-runs")).length, 0, name);
  });
});

test("GUARDED: ungültige Phase in der Umgebung oder fehlende Anweisungen enden vor dem Aufruf", () => {
  withWorld({}, (w) => { assert.equal(runEntry(w, { PHASE: "check" }).status, 3); assert.equal(lines(join(w.log, "claude-runs")).length, 0); });
  withWorld({}, (w) => { rmSync(join(w.fh, "workflows/guarded/steps/ci-fix.md")); assert.equal(runEntry(w, { FAKE_ACTION: "build" }).status, 3); assert.equal(lines(join(w.log, "claude-runs")).length, 0); });
});

test("GUARDED Bau ohne neuen Commit: kein Bundle, der Host verwirft (no-commit)", () => withWorld({}, (w) => {
  const r = runEntry(w, { FAKE_ACTION: "none" });
  assert.equal(r.status, 0);
  assert.ok(!existsSync(join(w.repo, ".factory/out/candidate.bundle")));
}));

test("GUARDED: der Exit-Code von claude bleibt erhalten", () => withWorld({}, (w) => {
  assert.equal(runEntry(w, { FAKE_ACTION: "none", FAKE_EXIT: "9" }).status, 9);
}));

// ---------- Entrypoint: Abnahme ----------

test("GUARDED Abnahme: ruft nur rev-parse auf (kein reset, clean, fetch, checkout), schreibt kein Bundle, Bericht passt", () => withWorld({ phase: "accept" }, (w) => {
  const r = runEntry(w, { PHASE: "accept", MODE: "accept", FAKE_ACTION: "accept-ok" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.stdout.split("\n")[0], `SF-ATTEST start head=${w.head} tree=${w.tree}`);
  assert.deepEqual([...new Set(lines(join(w.log, "git-calls")))].sort(), ["rev-parse"]);
  assert.ok(!existsSync(join(w.repo, ".factory/out/candidate.bundle")));
  assert.equal(git(w.repo, "rev-parse", "HEAD"), w.head, "HEAD unverändert");
  const report = JSON.parse(readFileSync(join(w.repo, ".factory/out/result.json"), "utf8"));
  assert.equal(validateReport(report, "accept", w.head).state, "accepted");
  assert.equal(lines(join(w.log, "gh-calls")).length, 0);
}));

// ---------- factory-report im Dateimodus ----------

function report(w: World, args: string[], env: Record<string, string> = {}) {
  return spawnSync("bash", [REPORT, ...args], {
    cwd: w.repo, encoding: "utf8",
    env: { PATH: `${w.fake}:${process.env.PATH ?? ""}`, HOME: w.home, ...SH_ENV, FAKE_LOG: w.log, FACTORY_REPORT_MODE: "file", FACTORY_REPORT_FILE: join(w.dir, "result.json"), ...env },
  });
}
const result = (w: World) => JSON.parse(readFileSync(join(w.dir, "result.json"), "utf8"));

// ---------- factory-report ticket-start/ticket-done (E-3.1/#174): nur lokal ----------

const EVENTS_FILE = "factory-events.jsonl";
const events = (w: World) => join(w.dir, EVENTS_FILE);
// Ein Loader für beide Testgruppen (#174/#175): die Grenzen kommen aus der Vertragsdatei, keine neue Dependency.
const FACTORY_EVENTS_SCHEMA = JSON.parse(readFileSync(join(ROOT, "docs/contracts/live-events/v1/factory-events.schema.json"), "utf8"));
const WRITTEN_AT = new RegExp(FACTORY_EVENTS_SCHEMA.properties.written_at.pattern);
/** Alle Abweichungen einer Zeile vom Schema; leere Liste heißt gültig. Akzeptiert Rohzeile oder geparstes Objekt. */
function eventViolations(line: string | Record<string, unknown>): string[] {
  const bad: string[] = [];
  const raw = typeof line === "string" ? line : JSON.stringify(line);
  let ev: Record<string, unknown>;
  if (typeof line === "string") {
    try { ev = JSON.parse(line) as Record<string, unknown>; } catch { return ["kein gültiges JSON"]; }
  } else {
    ev = line;
  }
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return ["Zeile ist kein Objekt"];
  const properties = FACTORY_EVENTS_SCHEMA.properties as Record<string, { enum?: string[]; pattern?: string; minimum?: number }>;
  for (const k of Object.keys(ev)) if (!(k in properties)) bad.push(`Feld nicht erlaubt: ${k}`);
  for (const req of FACTORY_EVENTS_SCHEMA.required as string[]) if (!(req in ev)) bad.push(`Pflichtfeld fehlt: ${req}`);
  if (!(properties.kind.enum as string[]).includes(ev.kind as string)) bad.push(`kind ungültig: ${String(ev.kind)}`);
  if (typeof ev.written_at !== "string" || !WRITTEN_AT.test(ev.written_at)) bad.push(`written_at ungültig: ${String(ev.written_at)}`);
  if (ev.kind === "tickets_created") {
    if (!("tickets" in ev)) bad.push("tickets fehlt bei tickets_created");
    if ("ticket_number" in ev) bad.push("ticket_number verboten bei tickets_created");
    if ("tickets" in ev && !Array.isArray(ev.tickets)) bad.push("tickets ist keine Liste");
    const defs = FACTORY_EVENTS_SCHEMA.$defs as {
      tickets: { maxItems: number };
      ticket_item: { required: string[]; properties: { number: { minimum: number }; title: { minLength: number; maxLength: number } } };
    };
    if (Array.isArray(ev.tickets)) {
      if (ev.tickets.length > defs.tickets.maxItems) bad.push(`mehr als ${defs.tickets.maxItems} Tickets`);
      for (const t of ev.tickets) {
        if (!t || typeof t !== "object" || Array.isArray(t)) { bad.push("Ticket ist kein Objekt"); continue; }
        const item = t as Record<string, unknown>;
        for (const k of Object.keys(item)) if (!(k in defs.ticket_item.properties)) bad.push(`Ticket-Feld nicht erlaubt: ${k}`);
        for (const req of defs.ticket_item.required) if (!(req in item)) bad.push(`Ticket-Pflichtfeld fehlt: ${req}`);
        if (!Number.isInteger(item.number) || (item.number as number) < defs.ticket_item.properties.number.minimum) bad.push(`Ticket-number ungültig: ${String(item.number)}`);
        if (typeof item.title !== "string" || item.title.length < defs.ticket_item.properties.title.minLength || item.title.length > defs.ticket_item.properties.title.maxLength) bad.push(`Ticket-title ungültig: ${String(item.title)}`);
      }
    }
  } else if (ev.kind === "ticket_started" || ev.kind === "ticket_finished") {
    if (!("ticket_number" in ev)) bad.push("ticket_number fehlt");
    if ("tickets" in ev) bad.push("tickets verboten bei ticket_*");
    const min = properties.ticket_number.minimum as number;
    if (!Number.isInteger(ev.ticket_number) || (ev.ticket_number as number) < min) bad.push(`ticket_number ungültig: ${String(ev.ticket_number)}`);
  }
  if (Buffer.byteLength(raw, "utf8") > 4096) bad.push("Zeile länger als 4096 Bytes");
  return bad;
}

test("#174/#175 einheitlicher Validator: beide kind-Fälle, Allowlist und Grenzen aus dem Schema", () => {
  const at = "2026-12-09T12:00:00Z";
  for (const ev of [
    { kind: "ticket_started", written_at: at, ticket_number: 1 },
    { kind: "ticket_finished", written_at: at, ticket_number: 99 },
    { kind: "tickets_created", written_at: at, tickets: [{ number: 1, title: "Eins" }] },
  ]) assert.deepEqual(eventViolations(ev), [], JSON.stringify(ev));
  const bad: [Record<string, unknown>, string][] = [
    [{ kind: "tickets_created", written_at: at }, "tickets fehlt bei tickets_created"],
    [{ kind: "tickets_created", written_at: at, tickets: [{ number: 0, title: "x" }] }, "Ticket-number ungültig"],
    [{ kind: "tickets_created", written_at: at, tickets: [{ number: 1, title: "" }] }, "Ticket-title ungültig"],
    [{ kind: "tickets_created", written_at: at, tickets: [{ number: 1, title: "x", extra: true }] }, "Ticket-Feld nicht erlaubt: extra"],
    [{ kind: "tickets_created", written_at: at, tickets: Array.from({ length: 101 }, (_, i) => ({ number: i + 1, title: "t" })) }, "mehr als 100 Tickets"],
    [{ kind: "ticket_started", written_at: at, ticket_number: 1, tickets: [] }, "tickets verboten bei ticket_*"],
    [{ kind: "ticket_started", written_at: at, ticket_number: 0 }, "ticket_number ungültig"],
    [{ kind: "ticket_started", written_at: at }, "ticket_number fehlt"],
    [{ kind: "anderes", written_at: at }, "kind ungültig"],
    [{ kind: "ticket_started", written_at: "gestern", ticket_number: 1 }, "written_at ungültig"],
    [{ kind: "ticket_started", written_at: at, ticket_number: 1, extra: 1 }, "Feld nicht erlaubt: extra"],
  ];
  for (const [ev, want] of bad) assert.ok(eventViolations(ev).some((v) => v.includes(want)), `${want}: ${eventViolations(ev).join("; ")}`);
  // Schema-gültige Zeile, die nur an der 4096-Byte-Grenze scheitert
  const long = JSON.stringify({ kind: "tickets_created", written_at: at, tickets: Array.from({ length: 50 }, (_, i) => ({ number: i + 1, title: "x".repeat(120) })) });
  assert.ok(Buffer.byteLength(long, "utf8") > 4096);
  assert.deepEqual(eventViolations(long), ["Zeile länger als 4096 Bytes"]);
});

test("factory-report ticket-start (normaler Weg, ohne REPO/ISSUE): genau eine gültige Zeile, kein gh, kein status.json/result.json", () => withWorld({}, (w) => {
  const r = report(w, ["ticket-start", "61"], { FACTORY_REPORT_MODE: "", FACTORY_WORK: w.dir });
  assert.equal(r.status, 0, r.stderr);
  const l = lines(events(w));
  assert.equal(l.length, 1);
  const ev = JSON.parse(l[0]);
  assert.deepEqual(Object.keys(ev).sort(), ["kind", "ticket_number", "written_at"]);
  assert.equal(ev.kind, "ticket_started");
  assert.equal(ev.ticket_number, 61);
  assert.match(ev.written_at, WRITTEN_AT);
  assert.deepEqual(eventViolations(l[0]), []);
  assert.equal(lines(join(w.log, "gh-calls")).length, 0, "kein gh-Aufruf");
  assert.ok(!existsSync(join(w.dir, "result.json")), "kein result.json");
  assert.ok(!existsSync(join(w.dir, "status.json")), "kein status.json");
}));

test("factory-report ticket-start (Dateimodus): gleiche Zeile, kein result.json", () => withWorld({}, (w) => {
  // report() setzt FACTORY_REPORT_MODE=file; der Befehl verhält sich identisch.
  const r = report(w, ["ticket-start", "61"], { FACTORY_WORK: w.dir });
  assert.equal(r.status, 0, r.stderr);
  const l = lines(events(w));
  assert.equal(l.length, 1);
  const ev = JSON.parse(l[0]);
  assert.deepEqual(Object.keys(ev).sort(), ["kind", "ticket_number", "written_at"]);
  assert.equal(ev.kind, "ticket_started");
  assert.equal(ev.ticket_number, 61);
  assert.deepEqual(eventViolations(l[0]), []);
  assert.ok(!existsSync(join(w.dir, "result.json")), "kein result.json");
}));

test("factory-report ticket-done meldet ticket_finished", () => withWorld({}, (w) => {
  const r = report(w, ["ticket-done", "62"], { FACTORY_REPORT_MODE: "", FACTORY_WORK: w.dir });
  assert.equal(r.status, 0, r.stderr);
  const ev = JSON.parse(lines(events(w))[0]);
  assert.equal(ev.kind, "ticket_finished");
  assert.equal(ev.ticket_number, 62);
  assert.deepEqual(eventViolations(lines(events(w))[0]), []);
  assert.equal(lines(join(w.log, "gh-calls")).length, 0);
}));

test("factory-report ticket-*: fehlende, nicht-numerische oder < 1 Nummer enden mit Exit 2 ohne Zeile und ohne Datei", () => withWorld({}, (w) => {
  const bad = [["ticket-start"], ["ticket-start", "abc"], ["ticket-start", "0"], ["ticket-start", "-1"], ["ticket-start", "1.5"], ["ticket-done", "0"]];
  for (const mode of ["file", ""]) {
    for (const args of bad) {
      rmSync(events(w), { force: true });
      const r = report(w, args, { FACTORY_REPORT_MODE: mode, FACTORY_WORK: w.dir });
      assert.equal(r.status, 2, `${mode || "normal"} ${args.join(" ")}: ${r.stderr}`);
      assert.ok(!existsSync(events(w)), `${mode || "normal"} ${args.join(" ")}: keine Datei`);
      assert.ok(!existsSync(join(w.dir, "result.json")), `${mode || "normal"} ${args.join(" ")}: kein result.json`);
    }
  }
  assert.equal(lines(join(w.log, "gh-calls")).length, 0);
}));

test("factory-report ticket-*: mehrere Aufrufe hängen mehrere gültige Zeilen in Reihenfolge an", () => withWorld({}, (w) => {
  for (const args of [["ticket-start", "61"], ["ticket-done", "61"], ["ticket-start", "62"]]) {
    assert.equal(report(w, args, { FACTORY_REPORT_MODE: "", FACTORY_WORK: w.dir }).status, 0);
  }
  const l = lines(events(w));
  assert.equal(l.length, 3);
  assert.deepEqual(l.map((x) => { const e = JSON.parse(x); return [e.kind, e.ticket_number]; }),
    [["ticket_started", 61], ["ticket_finished", 61], ["ticket_started", 62]]);
  for (const raw of l) assert.deepEqual(eventViolations(raw), []);
}));

test("factory-report ticket-*: die geschriebene Datei ergibt ticket.started/ticket.finished im LiveRun", () => withWorld({}, (w) => {
  const job = join(w.dir, "job");
  mkdirSync(job);
  assert.equal(report(w, ["ticket-start", "61"], { FACTORY_REPORT_MODE: "", FACTORY_WORK: job }).status, 0);
  assert.equal(report(w, ["ticket-done", "61"], { FACTORY_REPORT_MODE: "", FACTORY_WORK: job }).status, 0);
  const run = new LiveRun({
    jobDir: job, liveDir: join(w.dir, "live"), stateDir: join(w.dir, "live-state"),
    clock: () => new Date("2026-12-09T12:00:05.000Z"),
    header: {
      run_id: "01JXRN00000000000000000001", stream_id: "01JXST00000000000000000001",
      repo: "a/b", issue: 7, phase: "build", mode: "new", workflow: "pocock", model_configured: "opus",
    },
  });
  run.start();
  run.pump();
  const evs = run.readEvents();
  assert.deepEqual(evs.filter((e) => e.type === "ticket.started").map((e) => e.payload), [{ ticket_number: 61 }]);
  assert.deepEqual(evs.filter((e) => e.type === "ticket.finished").map((e) => e.payload), [{ ticket_number: 61 }]);
}));

test("factory-report Dateimodus: gültige Zustände je Phase, keine gh-Aufrufe, --pr nicht nötig, Schema des Hosts erfüllt", () => withWorld({}, (w) => {
  writeFileSync(join(w.dir, "befunde.md"), "Befund 1\n\nBefund 2\n");
  const cases: [string, string[], string, string][] = [
    ["build", ["built", "ok"], "built", "built"],
    ["build", ["failed", "kaputt"], "failed", "failed"],
    ["accept", ["accepted", "ok", "--body-file", join(w.dir, "befunde.md")], "accepted", "accepted"],
    ["accept", ["review", "ok"], "accepted", "accepted"],
    ["accept", ["rework", "mist", "--body-file", join(w.dir, "befunde.md")], "rework", "rework"],
    ["accept", ["unresolved", "offen", "--body-file", join(w.dir, "befunde.md")], "unresolved", "unresolved"],
    ["accept", ["failed", "kaputt"], "failed", "failed"],
  ];
  for (const [phase, args, , want] of cases) {
    rmSync(join(w.dir, "result.json"), { force: true });
    const r = report(w, args, { PHASE: phase });
    assert.equal(r.status, 0, `${phase} ${args[0]}: ${r.stderr}`);
    assert.equal(validateReport(result(w), phase as "build" | "accept", w.head).state, want, `${phase} ${args[0]}`);
  }
  assert.equal(lines(join(w.log, "gh-calls")).length, 0);
  assert.deepEqual(validateReport(result(w), "accept", w.head).findings, []);
  rmSync(join(w.dir, "result.json")); report(w, ["rework", "mist", "--body-file", join(w.dir, "befunde.md")], { PHASE: "accept" });
  assert.deepEqual(validateReport(result(w), "accept", w.head).findings, ["Befund 1", "Befund 2"]);
}));

test("factory-report Dateimodus: question wird gemeldet, der Host bricht dann ab; Zwischenschritte schreiben keine Datei", () => withWorld({}, (w) => {
  assert.equal(report(w, ["question", "unklar", "--question", "was?"], { PHASE: "build" }).status, 0);
  assert.equal(result(w).state, "question");
  rmSync(join(w.dir, "result.json"));
  for (const s of ["architecture", "implementing", "verifying"]) assert.equal(report(w, [s, "x"], { PHASE: "build" }).status, 0);
  assert.ok(!existsSync(join(w.dir, "result.json")));
}));

test("factory-report Dateimodus: unpassende oder unerlaubte Zustände, fehlende Pflichtangaben und Symlink-Befunde enden mit Fehler ohne Datei", () => withWorld({}, (w) => {
  writeFileSync(join(w.dir, "b.md"), "x\n"); symlinkSync(join(w.dir, "b.md"), join(w.dir, "link.md"));
  const bad: [string, string[]][] = [
    ["build", ["accepted", "x"]], ["build", ["rework", "x", "--body-file", join(w.dir, "b.md")]],
    ["accept", ["built", "x"]], ["build", ["approved", "x"]], ["build", ["rejected", "x", "--question", "q"]], ["build", ["checking", "x"]],
    ["build", ["built", ""]], ["accept", ["rework", "x"]], ["accept", ["unresolved", "x", "--body-file", join(w.dir, "link.md")]],
    ["accept", ["rework", "x", "--body-file", join(w.dir, "fehlt.md")]], ["build", ["built", "x", "--unbekannt", "y"]],
  ];
  for (const [phase, args] of bad) {
    const r = report(w, args, { PHASE: phase });
    assert.equal(r.status, 2, `${phase} ${args.join(" ")}`);
    assert.ok(!existsSync(join(w.dir, "result.json")), `${phase} ${args.join(" ")}`);
  }
  assert.equal(lines(join(w.log, "gh-calls")).length, 0);
}));

test("factory-report Dateimodus: Steuerzeichen werden entfernt, Längen begrenzt, der Bericht bleibt für den Host gültig", () => withWorld({}, (w) => {
  const long = "ä".repeat(5000) + "\u0001\u001b[31m";
  const findings = Array.from({ length: 40 }, (_, i) => `Befund ${i} ${"x".repeat(900)}\u0007`).join("\n");
  writeFileSync(join(w.dir, "f.md"), findings);
  assert.equal(report(w, ["rework", long, "--body-file", join(w.dir, "f.md")], { PHASE: "accept" }).status, 0);
  const v = validateReport(result(w), "accept", w.head);
  assert.ok(v.summary.length <= 2000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v.summary));
  assert.equal(v.findings.length, 20);
  assert.ok(v.findings.every((f) => f.length <= 500));
}));

test("factory-report Dateimodus: unbekannte Felder oder Zusatzoptionen schleusen nichts in die Datei", () => withWorld({}, (w) => {
  assert.equal(report(w, ["built", "ok", "--pr", "https://evil/x", "--tickets-file", "/etc/passwd"], { PHASE: "build" }).status, 0);
  assert.deepEqual(Object.keys(result(w)).sort(), ["findings", "phase", "state", "summary", "version"]);
}));

// ---------- #175: Ticketliste nach /to-tickets (factory-events.jsonl) ----------

/**
 * Funktion `name() { … }` des Entrypoints, von der Kopfzeile bis zur ersten Zeile, die nur `}` enthält.
 * So lässt sich die Hilfsfunktion aus dem echten Skript heraus testen, ohne den normalen Pfad
 * (der fest nach /work wechselt) zu starten.
 */
const ENTRY_SRC = readFileSync(ENTRYPOINT, "utf8");
function entryFunction(name: string): string {
  const src = ENTRY_SRC.split("\n");
  const start = src.findIndex((l) => l.startsWith(`${name}() {`));
  assert.ok(start >= 0, `${name} nicht gefunden`);
  const end = src.findIndex((l, i) => i > start && l === "}");
  assert.ok(end > start, `${name} nicht abgeschlossen`);
  return src.slice(start, end + 1).join("\n");
}

/** Führt extrahierte Entrypoint-Funktionen mit gh-/jq-Shims aus; `call` ist die aufzurufende Zeile. */
function runShell(w: World, fns: string[], call: string, env: Record<string, string> = {}) {
  return spawnSync("bash", ["-c", `set -euo pipefail\nlog() { echo "[factory] $*" >&2; }\n${fns.join("\n")}\n${call}\n`], {
    cwd: w.dir, encoding: "utf8",
    env: { PATH: `${w.fake}:${process.env.PATH ?? ""}`, HOME: w.home, ...SH_ENV, FAKE_LOG: w.log, ...env },
  });
}

/** Ruft `write_tickets_created` isoliert auf; `subIssues` wird vom gh-Shim wie `--json subIssues` geliefert. */
function runTickets(w: World, o: { subIssues?: unknown; ghExit?: number; empty?: boolean } = {}) {
  const raw = join(w.dir, "subissues.json");
  if (o.subIssues !== undefined) writeFileSync(raw, JSON.stringify(o.subIssues));
  return runShell(w, [entryFunction("write_tickets_created")], `write_tickets_created 7 a/b ${w.dir}`, {
    FAKE_GH_SUBISSUES: o.subIssues !== undefined ? raw : "",
    FAKE_GH_EXIT: String(o.ghExit ?? 1),
    FAKE_GH_EMPTY: o.empty ? "1" : "",
  });
}

const eventLines = (w: World) => lines(join(w.dir, "factory-events.jsonl"));
function firstEvent(w: World): Record<string, unknown> {
  const l = eventLines(w);
  assert.equal(l.length, 1, "genau eine Zeile");
  return JSON.parse(l[0]) as Record<string, unknown>;
}

/** Dünner Wrapper um `eventViolations` für die #175-Tests: gültige Zeile oder Assertion-Fehler. */
function assertFactoryEvent(line: string): { kind: string; written_at: string; tickets: { number: number; title: string }[] } {
  const bad = eventViolations(line);
  assert.deepEqual(bad, [], bad.join("; "));
  return JSON.parse(line) as { kind: string; written_at: string; tickets: { number: number; title: string }[] };
}

test("#175 Abfragefelder: gh wird strukturiert zu issue view … --json subIssues aufgerufen; Reihenfolge, number/title, ungültige Knoten verworfen", () => withWorld({}, (w) => {
  const r = runTickets(w, { subIssues: { subIssues: { totalCount: 8, nodes: [
    { number: 0, title: "null" },
    { number: "5", title: "string" },
    { number: 2.5, title: "float" },
    { number: 3, title: "" },
    { number: 4 },
    { number: 7, title: "Sieben" },
    { number: 6, title: "Sechs" },
    { number: 8, title: "x".repeat(130) },
  ] } } });
  assert.equal(r.status, 0, r.stderr);
  const call = lines(join(w.log, "gh-calls"))[0];
  assert.ok(call.startsWith("issue view 7 -R a/b --json subIssues --jq "), call);
  const ev = firstEvent(w);
  assert.deepEqual(ev.tickets, [
    { number: 7, title: "Sieben" },
    { number: 6, title: "Sechs" },
    { number: 8, title: "x".repeat(120) },
  ]);
}));

test("#175 Abfragefelder: mehr als 100 Knoten werden auf 100 gekürzt", () => withWorld({}, (w) => {
  const nodes = Array.from({ length: 105 }, (_, i) => ({ number: i + 1, title: `t${i + 1}` }));
  const r = runTickets(w, { subIssues: { subIssues: { totalCount: 105, nodes } } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(firstEvent(w).tickets.map((t: { number: number }) => t.number), Array.from({ length: 100 }, (_, i) => i + 1));
}));

test("#175 Dateiinhalt: genau eine Zeile, nur kind/written_at/tickets, gültiges JSON und written_at-Muster", () => withWorld({}, (w) => {
  const r = runTickets(w, { subIssues: { subIssues: { totalCount: 2, nodes: [{ number: 1, title: "Eins" }, { number: 2, title: "Zwei" }] } } });
  assert.equal(r.status, 0, r.stderr);
  const raw = eventLines(w);
  assert.equal(raw.length, 1);
  assert.doesNotThrow(() => JSON.parse(raw[0]));
  const ev = firstEvent(w);
  assert.deepEqual(Object.keys(ev).sort(), ["kind", "tickets", "written_at"]);
  assert.equal(ev.kind, "tickets_created");
  assert.ok(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/.test(ev.written_at as string), String(ev.written_at));
}));

test("#175 Schema: die Zeile erfüllt die Regeln aus factory-events.schema.json (Felder, Grenzen)", () => withWorld({}, (w) => {
  const r = runTickets(w, { subIssues: { subIssues: { totalCount: 2, nodes: [{ number: 1, title: "Eins" }, { number: 2, title: "Zwei" }] } } });
  assert.equal(r.status, 0, r.stderr);
  assertFactoryEvent(eventLines(w)[0]);
}));

test("#175 4096 Bytes: 100 Tickets mit 120-Zeichen-Titeln werden von hinten gekürzt, die Zeile bleibt schema-gültig", () => withWorld({}, (w) => {
  const nodes = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, title: `${i + 1}`.padStart(3, "0") + "x".repeat(117) }));
  const r = runTickets(w, { subIssues: { subIssues: { totalCount: 100, nodes } } });
  assert.equal(r.status, 0, r.stderr);
  const raw = eventLines(w);
  assert.equal(raw.length, 1);
  assert.ok(Buffer.byteLength(raw[0], "utf8") <= 4096, `${Buffer.byteLength(raw[0], "utf8")} Bytes`);
  const ev = assertFactoryEvent(raw[0]);
  assert.ok(ev.tickets.length > 0 && ev.tickets.length < 100, `gekürzt: ${ev.tickets.length}`);
  assert.deepEqual(ev.tickets.map((t) => t.number), Array.from({ length: ev.tickets.length }, (_, i) => i + 1), "von hinten gekürzt");
}));

test("#175 Abfragefehler (Exit ≠ 0 oder leere Ausgabe): keine Zeile, der Lauf geht weiter", () => {
  withWorld({}, (w) => {
    const r = runTickets(w, { ghExit: 1 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(eventLines(w).length, 0);
  });
  withWorld({}, (w) => {
    const r = runTickets(w, { subIssues: { subIssues: { totalCount: 0, nodes: [] } }, empty: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(eventLines(w).length, 0);
  });
});

test("#175 geschützter Pfad: keine factory-events.jsonl im Job-Verzeichnis und kein gh-Aufruf; Code außerhalb des GUARDED-Blocks", () => withWorld({}, (w) => {
  const r = runEntry(w, { FAKE_ACTION: "build" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(join(w.repo, "factory-events.jsonl")), "keine Zeile im geschützten Pfad");
  assert.equal(lines(join(w.log, "gh-calls")).length, 0, "kein gh-Aufruf");
  const end = ENTRY_SRC.indexOf("# --- GUARDED END ---");
  for (const marker of ["write_tickets_created() {", "maybe_write_tickets_created() {", 'maybe_write_tickets_created "$CODE"']) {
    assert.ok(ENTRY_SRC.indexOf(marker) > end, `${marker} liegt außerhalb des geschützten Blocks`);
  }
}));

test("#175 /to-tickets scheitert (CODE ≠ 0): keine Ticketabfrage, keine Zeile", () => withWorld({}, (w) => {
  const r = runShell(w, [entryFunction("write_tickets_created"), entryFunction("maybe_write_tickets_created")], `maybe_write_tickets_created 1 7 a/b ${w.dir}`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(join(w.log, "gh-calls")).length, 0, "keine Abfrage bei Fehler");
  assert.equal(eventLines(w).length, 0);
}));

/** Ruft `maybe_write_tickets_created` mit Stub für `reported_end` auf (die Funktion ruft sie dynamisch auf). */
function runMaybeTickets(w: World, o: { reportedEnd?: 0 | 1; env?: Record<string, string> } = {}) {
  const raw = join(w.dir, "subissues.json");
  writeFileSync(raw, JSON.stringify({ subIssues: { totalCount: 1, nodes: [{ number: 7, title: "Sieben" }] } }));
  return runShell(
    w,
    [entryFunction("write_tickets_created"), entryFunction("maybe_write_tickets_created"), `reported_end() { return ${o.reportedEnd ?? 1}; }`],
    `maybe_write_tickets_created 0 7 a/b ${w.dir}`,
    { FAKE_GH_SUBISSUES: raw, FAKE_GH_EXIT: "1", ...o.env },
  );
}

test("#175 Dateimodus: maybe_write_tickets_created kehrt sofort zurück (kein gh, keine Zeile)", () => withWorld({}, (w) => {
  const r = runMaybeTickets(w, { reportedEnd: 1, env: { FACTORY_REPORT_MODE: "file" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(join(w.log, "gh-calls")).length, 0, "kein gh-Aufruf im Dateimodus");
  assert.equal(eventLines(w).length, 0, "keine Zeile im Dateimodus");
}));

test("#175 ohne Endstand (reported_end = 1): Ticketliste wird gemeldet, genau eine Abfrage und eine Zeile", () => withWorld({}, (w) => {
  const r = runMaybeTickets(w, { reportedEnd: 1 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(join(w.log, "gh-calls")).length, 1, "genau eine Abfrage");
  const l = eventLines(w);
  assert.equal(l.length, 1);
  assert.equal((JSON.parse(l[0]) as { kind: string }).kind, "tickets_created");
}));

test("#175 mit Endstand (reported_end = 0): keine Abfrage, keine Zeile", () => withWorld({}, (w) => {
  const r = runMaybeTickets(w, { reportedEnd: 0 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(join(w.log, "gh-calls")).length, 0, "keine Abfrage nach Rückfrage/Fehler");
  assert.equal(eventLines(w).length, 0);
}));

test("#175 fehlendes Verzeichnis: write_tickets_created legt es an und schreibt die Zeile", () => withWorld({}, (w) => {
  const dir = join(w.dir, "neu", "unter");
  const raw = join(w.dir, "subissues.json");
  writeFileSync(raw, JSON.stringify({ subIssues: { totalCount: 1, nodes: [{ number: 7, title: "Sieben" }] } }));
  const r = runShell(w, [entryFunction("write_tickets_created")], `write_tickets_created 7 a/b ${dir}`, { FAKE_GH_SUBISSUES: raw, FAKE_GH_EXIT: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(join(dir, "factory-events.jsonl")).length, 1);
}));

// ---------- U-01: der alte Pfad ist unverändert ----------

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const stripGuarded = (s: string) => s.replace(/^# --- GUARDED BEGIN ---\n[\s\S]*?^# --- GUARDED END ---\n/gm, "");

// E-3.1/#174: zwei lokale Befehle (ticket-start/ticket-done) sind additiv vor dem geschützten Block ergänzt.
// E-3.2/#175: Nach erfolgreichem /to-tickets wird die strukturierte Ticketliste als Zeile
// `factory-events.jsonl` ergänzt (`write_tickets_created`/`maybe_write_tickets_created` und der Aufruf).
// Der Code liegt hinter dem geschützten Block, deshalb ändert sich nur die Prüfsumme des freien Teils.
// Code-Review E-3.2: Im Dateimodus kehrt `maybe_write_tickets_created` sofort zurück (kein gh, keine Zeile),
// und `write_tickets_created` legt das Zielverzeichnis an (`mkdir -p`). Beides ändert nur den freien Teil.
test("U-01 ohne die markierten Blöcke sind entrypoint.sh und factory-report Byte für Byte der Stand von origin/main (48e52dc) plus ISSUE_REPO (Ziel-Repository) und die Ticketliste (#174/#175)", () => {
  assert.equal(sha(stripGuarded(readFileSync(ENTRYPOINT, "utf8"))), "f0774db8c01a2614d61e9009f56629f89fd9030d4b40f8b490fe77c987cec2bf");
  assert.equal(sha(stripGuarded(readFileSync(REPORT, "utf8"))), "b58f6547ec6ecf5e541735b65ce4dd3bb0048794c9e1ab452f5fe2508adb52b8");
  for (const f of [ENTRYPOINT, REPORT]) assert.equal((readFileSync(f, "utf8").match(/# --- GUARDED BEGIN ---/g) ?? []).length, 1, "genau ein Block je Datei");
});

test("U-01 ohne GUARDED=1 läuft der alte Weg: keine Attestierung, gh wird wie bisher gebraucht", () => withWorld({}, (w) => {
  const r = runEntry(w, { GUARDED: "", FAKE_ACTION: "build" });
  assert.ok(!r.stdout.includes("SF-ATTEST"));
  assert.ok(lines(join(w.log, "gh-calls")).length > 0, "der alte Pfad ruft gh auf (hier: Shim, scheitert)");
  assert.equal(lines(join(w.log, "claude-runs")).length, 0);
}));

test("U-01 factory-report ohne Dateimodus ruft weiter gh auf", () => withWorld({}, (w) => {
  const r = report(w, ["built", "x", "--pr", "https://github.com/a/b/pull/1"], { PHASE: "build", FACTORY_REPORT_MODE: "", REPO: "a/b", ISSUE: "7" });
  assert.notEqual(r.status, 0, "gh-Shim scheitert");
  assert.ok(lines(join(w.log, "gh-calls")).length > 0);
  assert.ok(!existsSync(join(w.dir, "result.json")));
}));

// ---------- Anweisungstexte ----------

test("geschützte Anweisungen: kein Push, kein gh pr/issue/api, kein finish; Regeln für Pfade und Tests sind genannt", () => {
  const dir = join(ROOT, "workflows/guarded");
  const files = [join(dir, "playbook.md"), ...readdirSync(join(dir, "steps")).map((f) => join(dir, "steps", f))];
  assert.deepEqual(readdirSync(join(dir, "steps")).sort(), ["accept.md", "ci-fix.md", "rework.md"]);
  for (const f of files) {
    const t = readFileSync(f, "utf8");
    assert.ok(!/gh (pr|issue|api|repo)\b/.test(t.replace(/`gh`/g, "")), `${f}: kein gh-Befehl`);
    assert.ok(!/factory-report (verifying|checking|approved)/.test(t) && !/finish/i.test(t), `${f}: kein finish-Schritt`);
    for (const l of t.split("\n").filter((l) => /git push|git fetch|git pull/.test(l))) assert.ok(/\b(kein|keinen|nie|Kein)\b/.test(l), `${f}: ${l}`);
    assert.ok(!lstatSync(f).isSymbolicLink());
  }
  const play = readFileSync(join(dir, "playbook.md"), "utf8");
  for (const must of [".github/**", ".factory/**", "CODEOWNERS", ".gitmodules", ".gitattributes", "spec.md", "Symlinks", "Merge-Commits", "Tests"]) assert.ok(play.includes(must), must);
  assert.ok(readFileSync(join(dir, "steps/accept.md"), "utf8").includes("git reset"), "Abnahme verbietet reset, clean, checkout, fetch ausdrücklich");
});
