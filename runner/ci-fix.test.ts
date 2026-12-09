// Tests für die CI-Selbstkorrektur, Arbeitspaket 1: decideCiAction (T-01, T-03) und Konfiguration (T-58, T-59).
// Ausführen: node --test runner/ci-fix.test.ts   (wie runner/main.test.ts; braucht kein GitHub, kein Docker)

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CI_FIX_DEFAULTS, CI_FIX_PATH_DENYLIST, decideCiAction, resolveCiFixConfig,
  type CiAction, type CiDecisionInput,
} from "./ci-fix.ts";

// Basiszustand: führt auf Zeile 15 (`start-ci-fix`). Jeder Test ändert genau das, was er prüft.
const base = (over: Partial<CiDecisionInput> = {}): CiDecisionInput => ({
  mode: "on", paramsValid: true, status: "review", pr: { draft: false }, humanCommentOpen: false,
  containerRunning: false, slotFree: true, ci: "red", ciWaitedMinutes: 0, waitNoticeSent: false,
  readyNoticeSent: false, acceptancePassedForHead: false, blockedByMarker: false, rerunDoneForHead: true,
  rerunInFlight: false, attemptsInCycle: 0, attemptsInIssue: 0, restBudgetUsd: 300, logsAvailable: true,
  dryNoticesSent: [],
  limits: { maxAttemptsPerCycle: 2, maxAttemptsPerIssue: 6, ciWaitMinutes: 30, minRunBudgetUsd: 10 },
  ...over,
});
const act = (over: Partial<CiDecisionInput> = {}): CiAction => decideCiAction(base(over));
const limits = (over: Partial<CiDecisionInput["limits"]>) => ({ ...base().limits, ...over });

// ---------- T-01: decideCiAction, jede Zeile der Tabelle 6.3 ----------

test("T-01 Basiszustand startet einen ci-fix (Zeile 15)", () => {
  assert.deepEqual(act(), { action: "start-ci-fix" });
});

test("T-01 Zeile 1: Schalter off ⇒ none, auch bei rotem CI", () => {
  assert.equal(act({ mode: "off" }).action, "none");
});

test("T-01 Zeile 1 (fail-closed): on ohne gültige Pflichtparameter startet nie", () => {
  assert.equal(act({ paramsValid: false }).action, "none");
  assert.equal(act({ limits: limits({ minRunBudgetUsd: undefined }) }).action, "none");
});

test("T-01 Zeile 2: nur im Status review", () => {
  for (const status of [null, "working", "accepting", "failed", "done", "approved"]) {
    assert.equal(act({ status }).action, "none", String(status));
  }
});

test("T-01 Zeile 3: kein offener Nicht-Draft-PR ⇒ none", () => {
  assert.equal(act({ pr: null }).action, "none");
  assert.equal(act({ pr: { draft: true } }).action, "none");
});

test("T-01 Zeile 4: offener menschlicher Kommentar hat Vorrang vor allem Weiteren", () => {
  assert.equal(act({ humanCommentOpen: true }).action, "none");
  assert.equal(act({ humanCommentOpen: true, ci: "green", acceptancePassedForHead: true }).action, "none");
  assert.equal(act({ humanCommentOpen: true, ci: "unknown" }).action, "none");
  assert.equal(act({ humanCommentOpen: true, rerunDoneForHead: false }).action, "none");
});

test("T-01 Zeile 5: laufender Container oder kein freier Platz ⇒ none", () => {
  assert.equal(act({ containerRunning: true }).action, "none");
  assert.equal(act({ slotFree: false }).action, "none");
  assert.equal(act({ containerRunning: true, ci: "unknown" }).action, "none");
});

test("T-01 Zeile 6: nicht prüfbarer CI-Zustand ⇒ unknown, nie rot und nie grün", () => {
  assert.equal(act({ ci: "unknown" }).action, "unknown");
  assert.equal(act({ ci: "unknown", acceptancePassedForHead: true }).action, "unknown");
  assert.equal(act({ ci: "unknown", rerunDoneForHead: false }).action, "unknown");
});

test("T-01 Zeile 7: wartendes CI ⇒ wait; nach ciWaitMinutes einmal notice(waiting)", () => {
  assert.deepEqual(act({ ci: "waiting", ciWaitedMinutes: 5 }), { action: "wait" });
  assert.deepEqual(act({ ci: "waiting", ciWaitedMinutes: 30 }), { action: "wait" }); // genau die Grenze: noch nicht länger
  assert.deepEqual(act({ ci: "waiting", ciWaitedMinutes: 31 }), { action: "notice", kind: "waiting" });
  assert.deepEqual(act({ ci: "waiting", ciWaitedMinutes: 90, waitNoticeSent: true }), { action: "wait" });
});

test("T-01 Zeile 8: grünes CI ⇒ notice(ready) einmal je H, nur mit bestandener Abnahme", () => {
  assert.deepEqual(act({ ci: "green", acceptancePassedForHead: true }), { action: "notice", kind: "ready" });
  assert.equal(act({ ci: "green", acceptancePassedForHead: true, readyNoticeSent: true }).action, "none");
  assert.equal(act({ ci: "green", acceptancePassedForHead: false }).action, "none");
});

test("T-01 Zeile 9: ignorierbarer CI-Zustand ⇒ none", () => {
  assert.equal(act({ ci: "ignore" }).action, "none");
});

test("T-01 Zeile 10: exhausted/aborted seit dem letzten menschlichen Kommentar sperrt", () => {
  assert.equal(act({ blockedByMarker: true }).action, "none");
  assert.equal(act({ blockedByMarker: true, rerunDoneForHead: false }).action, "none");
});

test("T-01 Zeile 11: rotes CI ohne Rerun für H ⇒ rerun", () => {
  assert.deepEqual(act({ rerunDoneForHead: false }), { action: "rerun" });
});

test("T-01 Zeile 12: Rerun läuft noch ⇒ wait", () => {
  assert.deepEqual(act({ rerunInFlight: true }), { action: "wait" });
});

test("T-01 Zeile 13: Erschöpfung nach Zyklus, Task oder Budget, je einmal benannt", () => {
  assert.deepEqual(act({ attemptsInCycle: 2 }), { action: "notice", kind: "exhausted:cycle" });
  assert.deepEqual(act({ attemptsInIssue: 6 }), { action: "notice", kind: "exhausted:issue" });
  assert.deepEqual(act({ restBudgetUsd: 19.99 }), { action: "notice", kind: "exhausted:budget" }); // < 2 × 10
  // Grenzen sind exakt: 1 Versuch im Zyklus, 5 im Task und Rest = 2 × Minimum starten noch
  assert.deepEqual(act({ attemptsInCycle: 1, attemptsInIssue: 5, restBudgetUsd: 20 }), { action: "start-ci-fix" });
});

test("T-01 Zeile 13: bei mehreren Gründen gilt die absolute Grenze zuerst (issue, cycle, budget)", () => {
  assert.deepEqual(act({ attemptsInCycle: 2, attemptsInIssue: 6, restBudgetUsd: 0 }), { action: "notice", kind: "exhausted:issue" });
  assert.deepEqual(act({ attemptsInCycle: 2, restBudgetUsd: 0 }), { action: "notice", kind: "exhausted:cycle" });
});

test("T-01 Zeile 13 nutzt die konfigurierten Grenzen, nicht feste Zahlen", () => {
  assert.equal(act({ attemptsInCycle: 2, limits: limits({ maxAttemptsPerCycle: 3 }) }).action, "start-ci-fix");
  assert.equal(act({ restBudgetUsd: 50, limits: limits({ minRunBudgetUsd: 30 }) }).action, "notice");
});

test("T-01 Zeile 14: Logs nicht abrufbar ⇒ unknown, kein Start", () => {
  assert.equal(act({ logsAvailable: false }).action, "unknown");
});

test("T-01 Zeile 14 kommt nach Zeile 13: Erschöpfung wird auch ohne Logs gemeldet", () => {
  assert.deepEqual(act({ logsAvailable: false, attemptsInCycle: 2 }), { action: "notice", kind: "exhausted:cycle" });
});

test("T-01 Priorität: frühere Zeilen schlagen spätere", () => {
  // Zeile 3 vor 4
  assert.equal(act({ pr: null, humanCommentOpen: true }).action, "none");
  // Zeile 5 vor 8: laufender Container verhindert auch den ready-Hinweis
  assert.equal(act({ containerRunning: true, ci: "green", acceptancePassedForHead: true }).action, "none");
  // Zeile 10 vor 13: gesperrt, obwohl Zyklus erschöpft (kein zweiter Hinweis)
  assert.equal(act({ blockedByMarker: true, attemptsInCycle: 2 }).action, "none");
  // Zeile 11 vor 13: der Rerun kommt vor der Erschöpfungsprüfung
  assert.deepEqual(act({ rerunDoneForHead: false, attemptsInCycle: 2 }), { action: "rerun" });
  // Zeile 12 vor 13
  assert.deepEqual(act({ rerunInFlight: true, attemptsInCycle: 2 }), { action: "wait" });
});

test("T-01 Entscheidung ist rein: gleiche Eingabe, gleiche Aktion, Eingabe bleibt unverändert", () => {
  const input = base({ attemptsInCycle: 1 });
  const snapshot = JSON.stringify(input);
  assert.deepEqual(decideCiAction(input), decideCiAction(input));
  assert.equal(JSON.stringify(input), snapshot);
});

// ---------- T-03: dry-run ----------

test("T-03 dry-run ersetzt rerun und start-ci-fix durch Hinweise", () => {
  assert.deepEqual(act({ mode: "dry-run", rerunDoneForHead: false }), { action: "notice", kind: "dry:rerun" });
  assert.deepEqual(act({ mode: "dry-run" }), { action: "notice", kind: "dry:start-ci-fix" });
});

test("T-03 dry-run: jeder Hinweis nur einmal je Aktion und H", () => {
  assert.equal(act({ mode: "dry-run", rerunDoneForHead: false, dryNoticesSent: ["rerun"] }).action, "none");
  assert.equal(act({ mode: "dry-run", dryNoticesSent: ["start-ci-fix"] }).action, "none");
  // ein gemeldeter Rerun sperrt den Hinweis auf den Start nicht
  assert.deepEqual(act({ mode: "dry-run", dryNoticesSent: ["rerun"] }), { action: "notice", kind: "dry:start-ci-fix" });
});

test("T-03 dry-run erzeugt nie rerun und nie start-ci-fix, in keinem Zustand", () => {
  for (const ci of ["waiting", "green", "red", "ignore", "unknown"] as const) {
    for (const rerunDoneForHead of [true, false]) {
      for (const attemptsInCycle of [0, 2]) {
        const a = act({ mode: "dry-run", ci, rerunDoneForHead, attemptsInCycle }).action;
        assert.ok(a !== "rerun" && a !== "start-ci-fix", `${ci}/${rerunDoneForHead}/${attemptsInCycle} ⇒ ${a}`);
      }
    }
  }
});

test("T-03 dry-run: übrige Zeilen wirken wie bei on (Vorrang, Erschöpfung, wait)", () => {
  assert.equal(act({ mode: "dry-run", humanCommentOpen: true }).action, "none");
  assert.deepEqual(act({ mode: "dry-run", attemptsInCycle: 2 }), { action: "notice", kind: "exhausted:cycle" });
  assert.deepEqual(act({ mode: "dry-run", ci: "waiting" }), { action: "wait" });
});

test("T-59 dry-run ohne Pflichtparameter: Hinweis dry:params-missing, danach nichts, kein Start", () => {
  const noParams = { paramsValid: false, limits: limits({ minRunBudgetUsd: undefined }) };
  assert.deepEqual(act({ mode: "dry-run", ...noParams }), { action: "notice", kind: "dry:params-missing" });
  assert.equal(act({ mode: "dry-run", ...noParams, dryNoticesSent: ["params-missing"] }).action, "none");
  // auch wenn nur ein anderer Pflichtparameter fehlt, `minRunBudgetUsd` aber gesetzt ist
  assert.deepEqual(act({ mode: "dry-run", paramsValid: false }), { action: "notice", kind: "dry:params-missing" });
  // der Rerun-Hinweis (Zeile 11) braucht keinen Parameter und kommt weiter zuerst
  assert.deepEqual(act({ mode: "dry-run", ...noParams, rerunDoneForHead: false }), { action: "notice", kind: "dry:rerun" });
});

// ---------- T-58 / T-59: Konfiguration ----------

const VALID = { minRunBudgetUsd: 10, maxBundleBytes: 1_000_000, maxCommitsPerAttempt: 20 };

test("F-01 ohne Konfiguration oder mit leerem Objekt ist ciFix off, ohne Warnung", () => {
  for (const raw of [undefined, {}, { mode: "off" }]) {
    const { settings, warnings } = resolveCiFixConfig(raw);
    assert.equal(settings.mode, "off");
    assert.equal(settings.requestedMode, "off");
    assert.deepEqual(warnings, []);
  }
});

test("F-01 Standardwerte entsprechen Anhang A; die Pflichtparameter haben keinen Standard", () => {
  const { settings: s } = resolveCiFixConfig({});
  assert.equal(s.maxAttemptsPerCycle, 2);
  assert.equal(s.maxAttemptsPerIssue, 6);
  assert.equal(s.runBudgetUsd, 100);
  assert.equal(s.issueBudgetUsd, 300);
  assert.equal(s.timeoutMinutes, 45);
  assert.equal(s.turnTarget, 400);
  assert.equal(s.ciWaitMinutes, 30);
  assert.equal(s.logMaxJobs, 3);
  assert.equal(s.logMaxLinesPerJob, 200);
  assert.equal(s.logMaxBytes, 30720);
  assert.equal(s.minRunBudgetUsd, undefined);
  assert.equal(s.maxBundleBytes, undefined);
  assert.equal(s.maxCommitsPerAttempt, undefined);
  assert.equal(s.paramsValid, false);
  assert.deepEqual(s.testPathGlobs, CI_FIX_DEFAULTS.testPathGlobs);
  assert.ok(!("minRunBudgetUsd" in CI_FIX_DEFAULTS) && !("maxBundleBytes" in CI_FIX_DEFAULTS) && !("maxCommitsPerAttempt" in CI_FIX_DEFAULTS));
});

test("T-58 on mit vollständigen gültigen Pflichtparametern ist zulässig", () => {
  const { settings, warnings } = resolveCiFixConfig({ mode: "on", ...VALID });
  assert.equal(settings.mode, "on");
  assert.equal(settings.paramsValid, true);
  assert.equal(settings.minRunBudgetUsd, 10);
  assert.equal(settings.maxBundleBytes, 1_000_000);
  assert.equal(settings.maxCommitsPerAttempt, 20);
  assert.deepEqual(warnings, []);
});

test("T-58 on ohne einen der drei Pflichtparameter wird abgelehnt: Repository bleibt off, Warnung", () => {
  for (const missing of Object.keys(VALID)) {
    const raw: Record<string, unknown> = { mode: "on", ...VALID };
    delete raw[missing];
    const { settings, warnings } = resolveCiFixConfig(raw);
    assert.equal(settings.mode, "off", missing);
    assert.equal(settings.requestedMode, "on");
    assert.equal(settings.paramsValid, false);
    assert.ok(warnings.some((w) => w.includes(missing) && w.includes("on abgelehnt")), `${missing}: ${warnings.join("|")}`);
  }
  assert.equal(resolveCiFixConfig({ mode: "on" }).settings.mode, "off");
});

test("T-58 ungültige Pflichtparameter lehnen on ab (F-01.3)", () => {
  const bad: Record<string, unknown>[] = [
    { minRunBudgetUsd: 0 }, { minRunBudgetUsd: -1 }, { minRunBudgetUsd: "10" }, { minRunBudgetUsd: NaN },
    { minRunBudgetUsd: Infinity }, { minRunBudgetUsd: null },
    { maxBundleBytes: 0 }, { maxBundleBytes: 1.5 }, { maxBundleBytes: -5 }, { maxBundleBytes: "1000" },
    { maxCommitsPerAttempt: 0 }, { maxCommitsPerAttempt: 2.5 }, { maxCommitsPerAttempt: "20" },
  ];
  for (const b of bad) {
    const { settings, warnings } = resolveCiFixConfig({ mode: "on", ...VALID, ...b });
    assert.equal(settings.mode, "off", JSON.stringify(b));
    assert.equal(settings.paramsValid, false, JSON.stringify(b));
    assert.ok(warnings.length > 0, JSON.stringify(b));
  }
});

test("T-58 inkonsistente Pflichtparameter lehnen on ab: min ≤ runBudget und 2 × min ≤ issueBudget", () => {
  assert.equal(resolveCiFixConfig({ mode: "on", ...VALID, minRunBudgetUsd: 100.01 }).settings.mode, "off");
  assert.equal(resolveCiFixConfig({ mode: "on", ...VALID, minRunBudgetUsd: 100 }).settings.mode, "on"); // 2 × 100 ≤ 300
  assert.equal(resolveCiFixConfig({ mode: "on", ...VALID, minRunBudgetUsd: 150, runBudgetUsd: 200 }).settings.mode, "on"); // 2 × 150 = 300
  assert.equal(resolveCiFixConfig({ mode: "on", ...VALID, minRunBudgetUsd: 151, runBudgetUsd: 200 }).settings.mode, "off");
  assert.equal(resolveCiFixConfig({ mode: "on", ...VALID, minRunBudgetUsd: 10, runBudgetUsd: 5 }).settings.mode, "off");
  assert.equal(resolveCiFixConfig({ mode: "on", ...VALID, minRunBudgetUsd: 10, issueBudgetUsd: 19 }).settings.mode, "off");
  assert.equal(resolveCiFixConfig({ mode: "on", ...VALID, minRunBudgetUsd: 10, issueBudgetUsd: 20 }).settings.mode, "on");
});

test("T-58 ein anderer ungültiger Wert lässt on nicht durch; dry-run bleibt mit Warnung und Standardwert", () => {
  const on = resolveCiFixConfig({ mode: "on", ...VALID, maxAttemptsPerCycle: 0 });
  assert.equal(on.settings.mode, "off");
  assert.equal(on.settings.maxAttemptsPerCycle, 2);
  assert.ok(on.warnings.some((w) => w.includes("maxAttemptsPerCycle")));
  const dry = resolveCiFixConfig({ mode: "dry-run", ...VALID, ciWaitMinutes: "dreißig" });
  assert.equal(dry.settings.mode, "dry-run");
  assert.equal(dry.settings.ciWaitMinutes, 30);
  assert.ok(dry.warnings.some((w) => w.includes("ciWaitMinutes")));
});

test("T-59 dry-run ohne Pflichtparameter ist erlaubt; paramsValid ist false", () => {
  const { settings, warnings } = resolveCiFixConfig({ mode: "dry-run" });
  assert.equal(settings.mode, "dry-run");
  assert.equal(settings.paramsValid, false);
  assert.ok(warnings.some((w) => w.includes("dry-run")));
  const full = resolveCiFixConfig({ mode: "dry-run", ...VALID });
  assert.equal(full.settings.mode, "dry-run");
  assert.equal(full.settings.paramsValid, true);
  assert.deepEqual(full.warnings, []);
});

test("F-01 unbekannte oder fehlerhafte Stufe ergibt off, nie on", () => {
  for (const mode of ["ON", "true", "yes", 1, true, null, {}, []]) {
    const { settings, warnings } = resolveCiFixConfig({ mode, ...VALID });
    assert.equal(settings.mode, "off", JSON.stringify(mode));
    assert.ok(warnings.length > 0, JSON.stringify(mode));
  }
});

test("F-01 Konfiguration, die kein Objekt ist, ergibt off mit Warnung (wirft nie)", () => {
  for (const raw of ["on", 5, true, null, [], ["on"]]) {
    const { settings } = resolveCiFixConfig(raw);
    assert.equal(settings.mode, "off");
  }
  assert.ok(resolveCiFixConfig("on").warnings.length > 0);
});

test("Je Repository überschreibbar: Überschreibung gewinnt, andere Repositories bleiben unberührt", () => {
  const raw = {
    mode: "off", ...VALID,
    repos: { "o/a": { mode: "dry-run" }, "o/b": { mode: "on", maxAttemptsPerCycle: 1 }, "o/c": { mode: "on", minRunBudgetUsd: 0 } },
  };
  assert.equal(resolveCiFixConfig(raw, "o/a").settings.mode, "dry-run");
  const b = resolveCiFixConfig(raw, "o/b").settings;
  assert.equal(b.mode, "on");
  assert.equal(b.maxAttemptsPerCycle, 1);
  assert.equal(resolveCiFixConfig(raw, "o/c").settings.mode, "off"); // ungültiger Parameter je Repository
  assert.equal(resolveCiFixConfig(raw, "o/andere").settings.mode, "off");
  assert.equal(resolveCiFixConfig(raw).settings.mode, "off");
  assert.ok(resolveCiFixConfig(raw, "o/c").warnings.every((w) => w.includes("(o/c)")));
});

test("Pfadsperre ist erweiterbar, aber nicht verkleinerbar", () => {
  const ext = resolveCiFixConfig({ pathDenylist: ["deploy/**"] }).settings.pathDenylist;
  assert.ok(ext.includes("deploy/**"));
  for (const p of CI_FIX_PATH_DENYLIST) assert.ok(ext.includes(p), p);
  // eine Konfiguration, die die Standardsperren nicht nennt, entfernt sie nicht
  const only = resolveCiFixConfig({ pathDenylist: ["x/**"] }).settings.pathDenylist;
  for (const p of CI_FIX_PATH_DENYLIST) assert.ok(only.includes(p), p);
  assert.equal(new Set(only).size, only.length);
  // ungültig: nur die eingebaute Liste gilt
  const bad = resolveCiFixConfig({ pathDenylist: "nichts" });
  assert.deepEqual(bad.settings.pathDenylist, [...CI_FIX_PATH_DENYLIST]);
  assert.ok(bad.warnings.length > 0);
});

test("Unbekannte Schlüssel erzeugen eine Warnung (Tippfehler bei Pflichtparametern fallen auf)", () => {
  const { settings, warnings } = resolveCiFixConfig({ mode: "on", minRunBudgetUSD: 10, maxBundleBytes: 1, maxCommitsPerAttempt: 1 });
  assert.equal(settings.mode, "off");
  assert.ok(warnings.some((w) => w.includes("minRunBudgetUSD")));
});

test("Konfiguration und Entscheidung zusammen: wirksame Stufe off startet nie, gültiges on startet", () => {
  const toInput = (raw: unknown) => {
    const { settings } = resolveCiFixConfig(raw);
    return base({
      mode: settings.mode, paramsValid: settings.paramsValid,
      limits: {
        maxAttemptsPerCycle: settings.maxAttemptsPerCycle, maxAttemptsPerIssue: settings.maxAttemptsPerIssue,
        ciWaitMinutes: settings.ciWaitMinutes, minRunBudgetUsd: settings.minRunBudgetUsd,
      },
    });
  };
  assert.equal(decideCiAction(toInput({ mode: "on" })).action, "none");
  assert.equal(decideCiAction(toInput({ mode: "on", ...VALID })).action, "start-ci-fix");
  assert.equal(decideCiAction(toInput({ mode: "dry-run" })).action, "notice");
  assert.equal(decideCiAction(toInput(undefined)).action, "none");
});
