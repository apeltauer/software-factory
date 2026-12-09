// Tests für das Budget Ledger (Arbeitspaket 5): T-45, T-46, T-47 sowie Parallelität, Neustart und verlorene Läufe.
// Ausführen: node --test runner/ci-ledger.test.ts   (kein GitHub, kein Docker)

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assessCost, fileLedgerIO, openReservations, parseLedger, parseResultEvents, reserveRun, reservedAmount, restBudgetUsd, settleLostRuns,
  settleRun, taskLedger, type CostSource, type LedgerIO, type ReserveRequest,
} from "./ci-ledger.ts";

/** Ledger im Speicher, wie die Datei: append-only, Text */
function mem(initial = ""): LedgerIO & { text: string; appends: number } {
  const io = {
    text: initial, appends: 0,
    read() { return io.text === "" ? null : io.text; },
    append(line: string) { io.appends++; io.text += line.endsWith("\n") ? line : `${line}\n`; },
  };
  return io;
}

const REPO = "a/b";
const req = (id: string, over: Partial<ReserveRequest> = {}): ReserveRequest => ({
  id, repo: REPO, issue: 7, kind: "followup", runBudgetUsd: 100, taskBudgetUsd: 300, minRunBudgetUsd: 10, ...over,
});
const src = (cost: number | null, over: Partial<CostSource> = {}): CostSource => ({ results: 1, costUsd: cost, subtype: "success", isError: false, ...over });
const rest = (io: LedgerIO, issue = 7) => {
  const p = parseLedger(io.read());
  assert.ok(p.ok);
  return restBudgetUsd(300, taskLedger(p.entries, REPO, issue));
};

// ---------- T-45 / T-47: Reservierung ----------

test("T-47 Flag = min(Run-Budget, Rest); Rest sinkt mit jeder offenen Reservierung", () => {
  const io = mem();
  const a = reserveRun(io, req("r1"));
  assert.deepEqual(a, { ok: true, flagUsd: 100, restBeforeUsd: 300 });
  const b = reserveRun(io, req("r2"));
  assert.equal(b.ok && b.flagUsd, 100);
  assert.equal(rest(io), 100);
  const c = reserveRun(io, req("r3", { runBudgetUsd: 150 }));
  assert.equal(c.ok && c.flagUsd, 100, "nur der Rest ist noch frei");
  assert.equal(rest(io), 0);
  const d = reserveRun(io, req("r4"));
  assert.deepEqual(d, { ok: false, reason: "budget", restUsd: 0 });
});

test("T-47 Ein Versuch startet nur bei Rest ≥ 2 × Minimum, Abnahme und Rework schon bei Rest ≥ Minimum", () => {
  const io = mem();
  assert.equal(reserveRun(io, req("r1", { runBudgetUsd: 100, taskBudgetUsd: 300, minRunBudgetUsd: 10 })).ok, true);
  // Rest auf 19 bringen: 300 − 100 − 100 − 81
  reserveRun(io, req("r2")); reserveRun(io, req("r3", { runBudgetUsd: 81 }));
  assert.equal(rest(io), 19);
  const attempt = reserveRun(io, req("a1", { kind: "attempt" }));
  assert.deepEqual(attempt, { ok: false, reason: "budget", restUsd: 19 });
  const follow = reserveRun(io, req("f1", { kind: "followup" }));
  assert.equal(follow.ok && follow.flagUsd, 19);
  const none = reserveRun(io, req("f2", { kind: "followup" }));
  assert.equal(none.ok, false, "Rest 0 < Minimum");
});

test("T-47 ohne gültiges minRunBudgetUsd, Run- oder Task-Budget startet nichts und nichts wird geschrieben", () => {
  const io = mem();
  for (const bad of [{ minRunBudgetUsd: 0 }, { minRunBudgetUsd: NaN }, { minRunBudgetUsd: undefined as unknown as number }, { runBudgetUsd: -1 },
    { taskBudgetUsd: Infinity }, { issue: 0 }, { repo: "" }, { id: "../x" }, { id: "" }, { kind: "x" as any }]) {
    const r = reserveRun(io, req("r1", bad));
    assert.deepEqual(r, { ok: false, reason: "invalid" }, JSON.stringify(bad));
  }
  assert.equal(io.appends, 0);
});

test("T-45 Das Task-Budget gilt über alle Läufe der Kette, je Issue getrennt", () => {
  const io = mem();
  for (let i = 0; i < 3; i++) assert.equal(reserveRun(io, req(`r${i}`)).ok, true);
  assert.equal(reserveRun(io, req("r9")).ok, false);
  assert.equal(reserveRun(io, req("other", { issue: 8 })).ok, true, "anderes Issue hat sein eigenes Budget");
  assert.equal(reserveRun(io, req("otherRepo", { repo: "c/d" })).ok, true);
});

test("T-45 Abgerechnet wird weniger als reserviert: der Rest wächst, der Run belastet mindestens das Minimum", () => {
  const io = mem();
  reserveRun(io, req("r1"));
  const s = settleRun(io, "r1", { minRunBudgetUsd: 10, jsonl: src(12.5), logs: src(12.5) });
  assert.deepEqual(s, { ok: true, amountUsd: 12.5, basis: "reported" });
  assert.equal(rest(io), 287.5);
  reserveRun(io, req("r2"));
  const s2 = settleRun(io, "r2", { minRunBudgetUsd: 10, jsonl: src(0.01), logs: src(0.01) });
  assert.deepEqual(s2, { ok: true, amountUsd: 10, basis: "minimum" });
  assert.equal(rest(io), 277.5);
});

test("T-45 Rundung: das Flag ist auf volle Cent abgerundet und nie größer als der Rest", () => {
  const io = mem();
  const r = reserveRun(io, req("r1", { taskBudgetUsd: 10.999, runBudgetUsd: 100, minRunBudgetUsd: 1 }));
  assert.equal(r.ok && r.flagUsd, 10.99);
  const io2 = mem();
  assert.equal(reserveRun(io2, req("r1", { taskBudgetUsd: 10.009, runBudgetUsd: 100, minRunBudgetUsd: 10.005 })).ok, false, "gerundet unter dem Minimum");
});

// ---------- Parallelität, keine doppelte Vergabe ----------

test("parallele Reservierungen vergeben das Budget nie doppelt (gleiche Ledger-Datei, gleicher Prozess)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-ledger-"));
  const path = join(dir, "ci-fix-ledger.jsonl");
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => (async () => {
    await Promise.resolve(); // Aufrufer verteilen sich über die Ereignisschleife
    // jeder Aufrufer öffnet "sein" Ledger neu, wie getrennte Codepfade im Runner
    return reserveRun(fileLedgerIO(path), req(`par-${i}`));
  })()));
  const ok = results.filter((r) => r.ok);
  assert.equal(ok.length, 3, "300 / 100 = genau drei Läufe");
  assert.equal(results.filter((r) => !r.ok && r.reason === "budget").length, 22);
  const p = parseLedger(readFileSync(path, "utf8"));
  assert.ok(p.ok);
  const sum = p.entries.filter((e) => e.type === "reserve").reduce((a, e) => a + (e as any).amountUsd, 0);
  assert.ok(sum <= 300, `reserviert ${sum}`);
  assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 3);
});

test("parallele Reservierungen mit ungleichen Beträgen überschreiten das Task-Budget nie", async () => {
  const io = mem();
  const sizes = [70, 90, 60, 100, 30, 100, 55, 80];
  const results = await Promise.all(sizes.map((s, i) => Promise.resolve().then(() => reserveRun(io, req(`p${i}`, { runBudgetUsd: s, taskBudgetUsd: 300 })))));
  const p = parseLedger(io.read());
  assert.ok(p.ok);
  const sum = p.entries.reduce((a, e) => a + (e.type === "reserve" ? e.amountUsd : 0), 0);
  assert.ok(sum <= 300);
  assert.equal(results.filter((r) => r.ok).length, p.entries.length);
});

test("dieselbe Run-Id wird nie zweimal reserviert", () => {
  const io = mem();
  assert.equal(reserveRun(io, req("r1")).ok, true);
  assert.deepEqual(reserveRun(io, req("r1")), { ok: false, reason: "duplicate-id" });
  assert.equal(io.appends, 1);
});

// ---------- Ledger-Zustand und Fail-closed ----------

test("ein unlesbares oder widersprüchliches Ledger vergibt kein Budget mehr", () => {
  const reserve = JSON.stringify({ type: "reserve", t: "x", id: "r1", repo: REPO, issue: 7, amountUsd: 100, kind: "followup" });
  const cases: Record<string, string> = {
    "kein JSON": "kaputt\n",
    "unbekannter Typ": JSON.stringify({ type: "bonus", t: "x", id: "r1" }) + "\n",
    "negativer Betrag": JSON.stringify({ type: "reserve", t: "x", id: "r1", repo: REPO, issue: 7, amountUsd: -5, kind: "followup" }) + "\n",
    "doppelte Reservierung": reserve + "\n" + reserve + "\n",
    "Abrechnung ohne Reservierung": JSON.stringify({ type: "settle", t: "x", id: "ghost", amountUsd: 0, basis: "minimum", reasons: [] }) + "\n",
    "Abrechnung mit falscher Basis": reserve + "\n" + JSON.stringify({ type: "settle", t: "x", id: "r1", amountUsd: 0, basis: "gratis", reasons: [] }) + "\n",
  };
  for (const [name, text] of Object.entries(cases)) {
    const io = mem(text);
    const r = reserveRun(io, req("new"));
    assert.equal(r.ok, false, name);
    assert.equal((r as any).reason, "ledger-unreadable", name);
    assert.equal(io.appends, 0, name);
  }
  // Lesefehler und Schreibfehler
  const throwing: LedgerIO = { read() { throw new Error("EIO"); }, append() { throw new Error("nein"); } };
  assert.equal((reserveRun(throwing, req("x")) as any).reason, "ledger-unreadable");
  const writeFails: LedgerIO = { read: () => null, append() { throw new Error("Platte voll"); } };
  assert.equal((reserveRun(writeFails, req("x")) as any).reason, "ledger-unreadable");
});

test("ein zweites settle für denselben Lauf in der Datei wird ignoriert, das erste gilt", () => {
  const lines = [
    { type: "reserve", t: "x", id: "r1", repo: REPO, issue: 7, amountUsd: 100, kind: "followup" },
    { type: "settle", t: "x", id: "r1", amountUsd: 10, basis: "minimum", reasons: [] },
    { type: "settle", t: "y", id: "r1", amountUsd: 1, basis: "minimum", reasons: [] },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n";
  const p = parseLedger(lines);
  assert.ok(p.ok);
  assert.equal(taskLedger(p.entries, REPO, 7).settledUsd, 10);
});

// ---------- T-46: Abrechnung ----------

test("T-46 jede Auffälligkeit rechnet das volle Flag ab", () => {
  const ok = src(20);
  const flag = 100, min = 10;
  const cases: [string, Parameters<typeof assessCost>[0]][] = [
    ["Quelle claude.jsonl fehlt", { flagUsd: flag, minRunBudgetUsd: min, jsonl: null, logs: ok }],
    ["Quelle docker logs fehlt", { flagUsd: flag, minRunBudgetUsd: min, jsonl: ok, logs: null }],
    ["beide Quellen fehlen", { flagUsd: flag, minRunBudgetUsd: min, jsonl: null, logs: null }],
    ["kein result-Ereignis", { flagUsd: flag, minRunBudgetUsd: min, jsonl: src(null, { results: 0 }), logs: ok }],
    ["doppeltes result (eingefügte Zeile)", { flagUsd: flag, minRunBudgetUsd: min, jsonl: src(20, { results: 2 }), logs: ok }],
    ["Quellen weichen ab", { flagUsd: flag, minRunBudgetUsd: min, jsonl: src(1), logs: src(20) }],
    ["Kostenwert fehlt", { flagUsd: flag, minRunBudgetUsd: min, jsonl: src(null), logs: src(null) }],
    ["unbekannter Subtyp", { flagUsd: flag, minRunBudgetUsd: min, jsonl: src(20, { subtype: "neu" }), logs: src(20, { subtype: "neu" }) }],
    ["widersprüchlicher Subtyp", { flagUsd: flag, minRunBudgetUsd: min, jsonl: src(20, { isError: true }), logs: src(20, { isError: true }) }],
    ["Subtypen unterschiedlich", { flagUsd: flag, minRunBudgetUsd: min, jsonl: src(20), logs: src(20, { subtype: "error_max_turns" }) }],
    ["Zeitlimit", { flagUsd: flag, minRunBudgetUsd: min, jsonl: ok, logs: ok, facts: { timedOut: true } }],
    ["Kill", { flagUsd: flag, minRunBudgetUsd: min, jsonl: ok, logs: ok, facts: { killed: true } }],
    ["Absturz", { flagUsd: flag, minRunBudgetUsd: min, jsonl: ok, logs: ok, facts: { crashed: true } }],
    ["verlorener Container", { flagUsd: flag, minRunBudgetUsd: min, jsonl: ok, logs: ok, facts: { lost: true } }],
    ["Schemaverstoß", { flagUsd: flag, minRunBudgetUsd: min, jsonl: ok, logs: ok, facts: { schemaViolation: true } }],
    ["Abnahme-Nachweis fehlt", { flagUsd: flag, minRunBudgetUsd: min, jsonl: ok, logs: ok, facts: { attestationRequired: true, attestationOk: false } }],
  ];
  for (const [name, input] of cases) {
    const a = assessCost(input);
    assert.equal(a.basis, "full", name);
    assert.equal(a.amountUsd, flag, name);
    assert.ok(a.reasons.length > 0, name);
  }
});

test("T-46 unauffällig: höchster gemeldeter Betrag, mindestens minRunBudgetUsd; über dem Flag gilt der gemeldete Betrag", () => {
  const base = { flagUsd: 100, minRunBudgetUsd: 10 };
  assert.deepEqual(assessCost({ ...base, jsonl: src(42.5), logs: src(42.5) }), { amountUsd: 42.5, basis: "reported", reasons: [] });
  assert.equal(assessCost({ ...base, jsonl: src(0.5), logs: src(0.5) }).amountUsd, 10);
  assert.equal(assessCost({ ...base, jsonl: src(0.5), logs: src(0.5) }).basis, "minimum");
  assert.equal(assessCost({ ...base, jsonl: src(0), logs: src(0) }).amountUsd, 10);
  const over = assessCost({ ...base, jsonl: src(130), logs: src(130) });
  assert.equal(over.amountUsd, 130);
  assert.equal(over.basis, "reported");
  // Abnahme mit gültigem Nachweis
  assert.equal(assessCost({ ...base, jsonl: src(30), logs: src(30), facts: { attestationRequired: true, attestationOk: true } }).basis, "reported");
  // Rundungsdifferenz zwischen den Quellen ist keine Abweichung
  assert.equal(assessCost({ ...base, jsonl: src(30.001), logs: src(30) }).basis, "reported");
});

test("T-46 eine manipulierte Datei senkt die Abrechnung nie unter das Minimum", () => {
  const forged = [
    '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0}',
    '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":-50}',
    '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":"0"}',
    '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":1e-9}',
  ];
  for (const line of forged) {
    const s = parseResultEvents(line + "\n");
    const a = assessCost({ flagUsd: 100, minRunBudgetUsd: 10, jsonl: s, logs: s });
    assert.ok(a.amountUsd >= 10, line);
  }
  // Eingefügte Zeile vor dem echten Ergebnis: zwei result-Ereignisse ⇒ volles Flag
  const real = '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":55}';
  const two = parseResultEvents(`{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.01}\n${real}\n`);
  assert.equal(two?.results, 2);
  assert.equal(assessCost({ flagUsd: 100, minRunBudgetUsd: 10, jsonl: two, logs: two }).basis, "full");
});

test("parseResultEvents: fehlende Quelle, kein Ergebnis, kaputte Zeilen", () => {
  assert.equal(parseResultEvents(null), null);
  assert.equal(parseResultEvents(undefined), null);
  assert.deepEqual(parseResultEvents(""), { results: 0, costUsd: null, subtype: null, isError: null });
  assert.equal(parseResultEvents("kein json\n{kaputt\n")?.results, 0);
  const one = parseResultEvents('{"type":"assistant"}\n{"type":"result","subtype":"error_max_budget_usd","is_error":true,"total_cost_usd":99.5}\n');
  assert.deepEqual(one, { results: 1, costUsd: 99.5, subtype: "error_max_budget_usd", isError: true });
});

test("T-46 Abrechnung nimmt das Flag aus dem Ledger, nicht vom Aufrufer; zweite Abrechnung ändert nichts", () => {
  const io = mem();
  reserveRun(io, req("r1", { runBudgetUsd: 40 }));
  assert.equal(reservedAmount(io, "r1"), 40);
  const s = settleRun(io, "r1", { minRunBudgetUsd: 10, jsonl: null, logs: null });
  assert.deepEqual(s, { ok: true, amountUsd: 40, basis: "full" });
  const again = settleRun(io, "r1", { minRunBudgetUsd: 10, jsonl: src(1), logs: src(1) });
  assert.deepEqual(again, { ok: false, reason: "already-settled" });
  assert.equal(rest(io), 260);
  assert.deepEqual(settleRun(io, "unbekannt", { minRunBudgetUsd: 10, jsonl: src(1), logs: src(1) }), { ok: false, reason: "unknown-id" });
});

// ---------- Neustart und verlorene Läufe ----------

test("offene Reservierung zählt voll weiter, auch nach einem Neustart (Ledger wird neu gelesen)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-ledger-"));
  const path = join(dir, "ledger.jsonl");
  reserveRun(fileLedgerIO(path), req("r1"));
  // "Neustart": nichts im Speicher, nur die Datei
  assert.equal(rest(fileLedgerIO(path)), 200);
  const open = openReservations(fileLedgerIO(path));
  assert.ok(open.ok);
  assert.deepEqual(open.open.map((o) => o.id), ["r1"]);
  // der nächste Lauf sieht die offene Reservierung
  const r = reserveRun(fileLedgerIO(path), req("r2", { runBudgetUsd: 250 }));
  assert.equal(r.ok && r.flagUsd, 200);
});

test("verlorener Lauf nach Neustart: ohne Container wird die Reservierung voll abgerechnet, mit Container bleibt sie offen", () => {
  const io = mem();
  reserveRun(io, req("alive")); reserveRun(io, req("dead")); reserveRun(io, req("done"));
  settleRun(io, "done", { minRunBudgetUsd: 10, jsonl: src(15), logs: src(15) });
  const before = rest(io);
  const res = settleLostRuns(io, new Set(["alive"]));
  assert.deepEqual(res.settled, ["dead"]);
  assert.equal(rest(io), before, "die Abrechnung ändert den Rest nicht: offen zählte schon voll");
  const p = parseLedger(io.read());
  assert.ok(p.ok);
  const lost = p.entries.find((e) => e.type === "settle" && e.id === "dead");
  assert.ok(lost && lost.type === "settle" && lost.basis === "lost" && lost.amountUsd === 100);
  // zweiter Aufruf nach weiterem Neustart schreibt nichts mehr
  const appends = io.appends;
  assert.deepEqual(settleLostRuns(io, new Set(["alive"])).settled, []);
  assert.equal(io.appends, appends);
  // der Lauf, der noch lebt, kann später normal abgerechnet werden
  assert.equal(settleRun(io, "alive", { minRunBudgetUsd: 10, jsonl: src(20), logs: src(20) }).ok, true);
});

test("ein abgestürzter Lauf (kein settle) kann später nicht billiger abgerechnet werden als sein Flag, wenn er als verloren gilt", () => {
  const io = mem();
  reserveRun(io, req("r1"));
  settleLostRuns(io, new Set());
  const late = settleRun(io, "r1", { minRunBudgetUsd: 10, jsonl: src(1), logs: src(1) });
  assert.deepEqual(late, { ok: false, reason: "already-settled" });
  assert.equal(rest(io), 200);
});

test("settleLostRuns bei unlesbarem Ledger: nichts geschrieben, Fehler gemeldet", () => {
  const io = mem("kaputt\n");
  const r = settleLostRuns(io, new Set());
  assert.deepEqual(r.settled, []);
  assert.ok(r.error);
  assert.equal(io.appends, 0);
});

// ---------- Datei ----------

test("fileLedgerIO: fehlende Datei ist leer, Zeilen werden angehängt, ein Eingriff von außen sperrt das Ledger", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-ledger-"));
  const path = join(dir, "sub", "ledger.jsonl");
  const io = fileLedgerIO(path);
  assert.equal(io.read(), null);
  assert.equal(reserveRun(io, req("r1")).ok, true);
  assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 1);
  appendFileSync(path, "hier hat jemand editiert\n");
  const r = reserveRun(io, req("r2"));
  assert.equal(r.ok, false);
  assert.equal((r as any).reason, "ledger-unreadable");
  writeFileSync(path, "");
  assert.equal(reserveRun(io, req("r3")).ok, true, "leere Datei ist ein leeres Ledger");
});


// ---------- Host-Lock: mehrere Prozesse (versehentlicher zweiter Runner) ----------

const LEDGER_MODULE = pathToFileURL(join(import.meta.dirname ?? ".", "ci-ledger.ts")).href;
const nodeFlags = process.execArgv.filter((a) => /^--(experimental|no-warnings|import)/.test(a));

function child(code: string, env: Record<string, string>): Promise<{ code: number | null; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [...nodeFlags, "--no-warnings", "--input-type=module", "-e", code], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err += d; });
    p.on("exit", (c) => resolve({ code: c, err }));
  });
}

const RESERVER = `
  import { existsSync } from "node:fs";
  const { fileLedgerIO, reserveRun } = await import(process.env.MOD);
  const io = fileLedgerIO(process.env.LEDGER);
  while (!existsSync(process.env.GO)) {}
  for (let i = 0; i < 30; i++) reserveRun(io, { id: process.env.PFX + "-" + i, repo: "a/b", issue: 7, kind: "followup", runBudgetUsd: 100, taskBudgetUsd: 300, minRunBudgetUsd: 10 });
`;

test("Host-Lock: mehrere gleichzeitige Prozesse vergeben das Budget nie doppelt (versehentlicher zweiter Runner)", async () => {
  for (let round = 0; round < 3; round++) {
    const dir = mkdtempSync(join(tmpdir(), "sf-ledger-mp-"));
    const ledger = join(dir, "ledger.jsonl"), go = join(dir, "go");
    const kids = Array.from({ length: 5 }, (_, k) => child(RESERVER, { MOD: LEDGER_MODULE, LEDGER: ledger, GO: go, PFX: `r${round}p${k}` }));
    await new Promise((r) => setTimeout(r, 700));
    writeFileSync(go, "1");
    const results = await Promise.all(kids);
    for (const r of results) assert.equal(r.code, 0, r.err);
    const p = parseLedger(readFileSync(ledger, "utf8"));
    assert.ok(p.ok, "das Ledger bleibt gültig");
    const reserves = p.entries.filter((e) => e.type === "reserve");
    assert.equal(reserves.length, 3, `Runde ${round}: genau drei Läufe à 100 USD`);
    assert.equal(reserves.reduce((a, e) => a + (e as any).amountUsd, 0), 300);
    assert.ok(!existsSync(`${ledger}.lock`), "die Sperre ist freigegeben");
  }
});

test("Host-Lock: Sperre wird auch nach einer Exception freigegeben und lässt Aufrufer nacheinander durch", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-ledger-lock-"));
  const path = join(dir, "ledger.jsonl");
  const io = fileLedgerIO(path);
  assert.throws(() => io.lock!(() => { throw new Error("kaputt"); }), /kaputt/);
  assert.ok(!existsSync(`${path}.lock`));
  assert.equal(io.lock!(() => io.lock!(() => 42)), 42, "wiederholter Eintritt im selben Prozess verklemmt nicht");
  assert.ok(!existsSync(`${path}.lock`));
});

test("Host-Lock: eine gehaltene Sperre eines lebenden Prozesses lässt nach dem Zeitlimit nichts durch (fail-closed)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-ledger-lock-"));
  const path = join(dir, "ledger.jsonl");
  writeFileSync(`${path}.lock`, String(process.pid)); // "lebender Halter" = dieser Prozess
  const io = fileLedgerIO(path, { timeoutMs: 150, staleMs: 10 });
  const r = reserveRun(io, req("r1"));
  assert.equal(r.ok, false);
  assert.equal((r as any).reason, "ledger-unreadable");
  assert.match((r as any).detail, /Sperre/);
  assert.equal(io.read(), null, "nichts geschrieben");
  assert.equal(settleRun(io, "r1", { minRunBudgetUsd: 10, jsonl: src(1), logs: src(1) }).ok, false);
  assert.ok(settleLostRuns(io, new Set()).error);
});

test("Host-Lock: die Sperre eines toten Prozesses wird nach staleMs übernommen, eine frische nicht", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-ledger-lock-"));
  const path = join(dir, "ledger.jsonl");
  writeFileSync(`${path}.lock`, "2147483646"); // PID, die es nicht gibt
  const fresh = fileLedgerIO(path, { timeoutMs: 100, staleMs: 60_000 });
  assert.equal(reserveRun(fresh, req("r1")).ok, false, "zu frisch: nicht übernommen");
  await new Promise((r) => setTimeout(r, 30));
  const stale = fileLedgerIO(path, { timeoutMs: 1000, staleMs: 10 });
  assert.equal(reserveRun(stale, req("r1")).ok, true, "alt und Halter tot: übernommen");
  assert.ok(!existsSync(`${path}.lock`));
});
