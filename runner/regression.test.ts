// T-62: Regression für Teile, die die CI-Selbstkorrektur nicht verändern darf (U-04, U-05).
// Ausführen: node --test runner/regression.test.ts
//
// `reported_end()` und die `factory-total`-Zusammenfassung im Entrypoint sowie der Typ `Phase` in main.ts dürfen sich durch die
// Kette nicht ändern (die Kette nutzt sie nicht). Die Prüfsummen stammen aus dem Stand vor allen Paketen (Commit f788896).
// Ändert ein späteres Paket diese Stellen bewusst, muss es die Prüfsumme hier mit Begründung anpassen.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Funktion `name() { … }` des Entrypoints: von der Kopfzeile bis zur ersten Zeile, die nur `}` enthält */
export function shellFunction(script: string, name: string): string {
  const lines = script.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`${name}() {`));
  assert.ok(start >= 0, `${name} nicht gefunden`);
  const end = lines.findIndex((l, i) => i > start && l === "}");
  assert.ok(end > start, `${name} nicht abgeschlossen`);
  return lines.slice(start, end + 1).join("\n");
}

/** Der `jq`-Aufruf, der die Zeile `factory-total` schreibt: von `jq -s -c` bis zum Ziel `>> /work/claude.jsonl` */
export function factoryTotalBlock(script: string): string {
  const lines = script.split("\n");
  const start = lines.findIndex((l) => l.includes('subtype: "factory-total"'));
  assert.ok(start > 0, "factory-total nicht gefunden");
  const from = lines.slice(0, start + 1).reverse().findIndex((l) => l.trimStart().startsWith("jq -s -c"));
  const first = start - from;
  const end = lines.findIndex((l, i) => i >= start && l.includes(">> /work/claude.jsonl"));
  assert.ok(from >= 0 && end >= start);
  return lines.slice(first, end + 1).join("\n");
}

const EXPECTED = {
  reportedEnd: "2ae9d53de9301465556ee569d8cce41b7d869fe090d79e30dac02b7940d0e77f",
  factoryTotal: "cb2cca311d3576e9783044f3b56bf4bb20490b98e40b2ed7b5cbb82d9c67a52e",
  dockerfile: "4c62a6a5fe324ab8f58c448a7bbd70398ab2172e3f9e2493ab6467035e95ccda",
};

test("T-62 reported_end() im Entrypoint ist unverändert", () => {
  const body = shellFunction(read("image/entrypoint.sh"), "reported_end");
  assert.ok(body.includes("question|failed|rejected|approved|accepting|review"));
  assert.equal(sha(body), EXPECTED.reportedEnd);
});

test("T-62 die Aggregation factory-total im Entrypoint ist unverändert", () => {
  const block = factoryTotalBlock(read("image/entrypoint.sh"));
  assert.ok(block.includes("total_cost_usd"));
  assert.equal(sha(block), EXPECTED.factoryTotal);
});

test("T-62 das Job-Image (Dockerfile) ist unverändert, die CLI bleibt ungepinnt", () => {
  assert.equal(sha(read("image/Dockerfile")), EXPECTED.dockerfile);
});

test("T-62 der Typ Phase bleibt check|build|accept, Mode bekommt keinen Wert ci-fix im bestehenden Typ", () => {
  const main = read("runner/main.ts");
  assert.ok(main.includes('type Phase = "check" | "build" | "accept";'));
  const mode = main.match(/type Mode = ([^;]+);/);
  assert.ok(mode);
  assert.equal(mode[1], '"new" | "answer" | "change-request" | "retry" | "rework"');
});

test("T-62 der Runner kennt die neuen Module nur über importierte, reine Pfade (keine Aufrufe von Aktionen bei off)", () => {
  const main = read("runner/main.ts");
  // Der einzige Aufruf von ciReviewStep steht hinter dem Schalter; requestCiRerun und reserveRun sind noch nicht angeschlossen.
  assert.equal((main.match(/ciReviewStep\(/g) ?? []).length, 1);
  assert.ok(!main.includes("requestCiRerun"));
  assert.ok(!main.includes("reserveRun"));
  assert.ok(!/guarded:\s*true/.test(main), "kein Start eines geschützten Containers in diesem Stand");
  // Die geschützte Kette erreicht main.ts nur über ci-wire.ts (Arbeitspaket 8), nie direkt
  for (const name of ["ci-chain", "runGuardedChain", "ci-bundle", "ci-prepush", "pushFastForward", "verifyBundle"]) assert.ok(!main.includes(name), `main.ts darf ${name} nicht direkt kennen (nur über ci-wire.ts)`);
});

test("T-62b Arbeitspaket 8: die Stufe on ist nur über den Schalter erreichbar, geschützte Container gehen nie durch finish", () => {
  const main = read("runner/main.ts");
  // Die Verdrahtung wird nur bei wirksamer Stufe on gebaut; bei off und dry-run entsteht sie nie
  assert.equal((main.match(/ciWire\(cfg\)/g) ?? []).length, 2, "Review-Schritt und Recovery je Issue (beide nur bei on)");
  assert.ok(main.includes('ci.mode === "on" ? ciWire(cfg).live : undefined'));
  assert.ok(main.includes('ciSettingsFor(cfg, repo)?.mode === "on"'), "Recovery je Issue nur bei on");
  assert.ok(main.includes("if (anyCiOn(cfg)) await recoverWireAtStart("), "Start-Recovery nur bei on");
  assert.ok(main.includes("if (c.guarded) continue;"), "geschützte Container wertet die Host-Pipeline der Kette aus, nie finish");
  assert.ok(main.includes("liveRuntime.active.has("), "ein Issue mit laufender Kette fasst der bestehende Ablauf nicht an");
  assert.ok(!/guarded:\s*true/.test(main));
  const wire = read("runner/ci-wire.ts").replace(/\/\/.*$/gm, "");
  assert.ok(!/GH_TOKEN/.test(wire), "ci-wire.ts reicht GH_TOKEN nie an einen Container");
});
