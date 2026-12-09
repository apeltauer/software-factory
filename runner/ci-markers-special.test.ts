// Tests für die CI-Selbstkorrektur, Arbeitspaket 3: Sonderfälle der Marker (aus Arbeitspaket 2):
// doppelte Fix-Marker, wiederholte Kommentare, Runner-Neustart, Kettenende nach menschlichem Kommentar, `claimed`.
// Ausführen: node --test runner/ci-markers-special.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { humanCommentsSinceFactory, isFactoryComment, isTrusted, setFactoryLogin, type Config } from "./main.ts";
import { chainEndHumanOpen, deriveCiMarkerState, formatCiMarker, type CiComment, type CiMarker, type CommentRoles } from "./ci-markers.ts";
import { decideCiAction, type CiDecisionInput } from "./ci-fix.ts";

const FACTORY = "apeltauer";
setFactoryLogin(FACTORY);
const cfg: Config = {
  repos: [], label: "factory", maxParallel: 1, model: "opus", workflow: "pocock", pollSeconds: 60,
  jobTimeoutMinutes: 90, image: "x", dataDir: "/tmp/x", containerMemory: "3g", maxReworks: 2, allowedUsers: [],
};
const STD = "<!-- software-factory:";
const roles: CommentRoles = {
  isFactory: isFactoryComment,
  isHuman: (c) => !c.body.includes(STD) && isTrusted(cfg, c.author?.login ?? ""),
};
const H1 = "a".repeat(40), H2 = "b".repeat(40), H3 = "c".repeat(40);
let clock = 0;
const com = (body: string): CiComment => ({ author: { login: FACTORY }, body, createdAt: new Date(Date.UTC(2026, 11, 9, 10, 0, 0) + 60_000 * clock++).toISOString() });
const fac = (marker: string, ci: CiMarker[] = []) => com(`${STD}${marker} -->\nText${ci.map((m) => `\n${formatCiMarker(m)}`).join("")}`);
const human = (text = "bitte ändern") => com(text);
const fix = (n: number, h = H1): CiMarker => ({ kind: "fix", n, sha: h });
const start = (n: number, h = H1) => fac("working:build", [fix(n, h)]);
const accepted = (h = H1) => fac("review:accept", [{ kind: "accepted", sha: h }]);
const aborted = (h = H1) => fac("review:notice", [{ kind: "aborted", reason: "lost", sha: h }]);
const st = (c: CiComment[], head?: string) => deriveCiMarkerState(c, roles, head);
const issue = (comments: CiComment[]) => ({ number: 7, title: "T", body: "B", url: "u", labels: [], comments });

// ---------- Doppelte Fix-Marker und wiederholte Kommentare ----------

test("Sonderfall: ein erneut geschriebener Start-Kommentar (gleiche Ordnungszahl) zählt nicht doppelt", () => {
  const original = start(1);
  const repost = fac("working:build", [fix(1)]); // etwa nach einem Neustart zwischen Schreiben und Merken
  const s = st([original, repost]);
  assert.equal(s.attemptsInIssue, 1);
  assert.equal(s.attemptsInCycle, 1);
  assert.equal(st([original, repost, repost, repost]).attemptsInIssue, 1);
});

test("Sonderfall: verschiedene Ordnungszahlen zählen einzeln, auch mit Wiederholungen dazwischen", () => {
  const c = [start(1), start(1), accepted(), start(2, H2), start(2, H2), start(3, H3)];
  const s = st(c);
  assert.equal(s.attemptsInIssue, 3);
  assert.equal(s.attemptsInCycle, 3);
  assert.equal(s.nextFixOrdinal, 4);
});

test("Sonderfall: Wiederholung nach einem menschlichen Kommentar zählt im neuen Zyklus nicht", () => {
  const c = [start(1), start(2, H2), human("weiter"), start(2, H2) /* Wiederholung */, start(3, H3)];
  const s = st(c);
  assert.equal(s.attemptsInIssue, 3);
  assert.equal(s.attemptsInCycle, 1); // nur n=3 beginnt im neuen Zyklus
  // eine Wiederholung allein ergibt im neuen Zyklus keinen Versuch
  assert.equal(st([start(1), human(), start(1)]).attemptsInCycle, 0);
});

test("Sonderfall: ein Kommentar mit mehreren fix-Markern zählt nur den ersten", () => {
  const c = [fac("working:build", [fix(1), fix(2, H2), fix(3, H3)])];
  assert.equal(st(c).attemptsInIssue, 1);
  assert.equal(st(c).nextFixOrdinal, 2);
});

test("Sonderfall: wiederholte Hinweise ändern weder Zähler noch Sperre", () => {
  const waiting = fac("review:notice", [{ kind: "waiting", sha: H1 }]);
  const ready = fac("review:notice", [{ kind: "ready", sha: H1 }]);
  const exh = fac("review:notice", [{ kind: "exhausted", scope: "cycle" }]);
  const once = st([start(1), waiting, ready, exh], H1);
  const many = st([start(1), waiting, waiting, ready, ready, exh, exh, exh], H1);
  assert.deepEqual(many, once);
  assert.equal(many.blockedByMarker, true);
});

test("Sonderfall: wiederholte apiwarn-Marker mit gleicher Zahl zählen einmal", () => {
  const w = (n: number) => fac("review:notice", [{ kind: "apiwarn", n }]);
  assert.equal(st([w(1), w(1), w(1)]).apiwarnsInCycle, 1);
  assert.equal(st([w(1), w(2), w(2)]).apiwarnsInCycle, 2);
});

// ---------- Runner-Neustart ----------

test("Neustart: die Zähler sind abgeleitet; dieselben Kommentare ergeben nach dem Neustart dieselben Zahlen", () => {
  const c = [start(1), accepted(), start(2, H2), fac("review:notice", [{ kind: "waiting", sha: H2 }])];
  const before = st(c, H2);
  const afterRestart = st(JSON.parse(JSON.stringify(c)) as CiComment[], H2); // frisch aus GitHub gelesen, kein Speicher
  assert.deepEqual(afterRestart, before);
  assert.equal(before.attemptsInIssue, 2);
});

test("Neustart: ein Start-Kommentar ohne Ende ist ein offener Versuch, nie ein Grund für einen zweiten Start", () => {
  const c = [start(1)];
  const s = st(c);
  assert.deepEqual(s.openAttempt, { n: 1, sha: H1 });
  assert.equal(s.attemptsInIssue, 1);
  // Wird der Start-Kommentar nach dem Neustart noch einmal geschrieben, bleibt es ein Versuch und ein offener
  const again = st([start(1), start(1)]);
  assert.equal(again.attemptsInIssue, 1);
  assert.equal(again.attemptsInCycle, 1);
  assert.deepEqual(again.openAttempt, { n: 1, sha: H1 });
  assert.equal(again.nextFixOrdinal, 2);
});

test("Neustart: openAttempt endet mit accepted, unresolved oder aborted, nicht mit returned", () => {
  assert.equal(st([start(1), accepted()]).openAttempt, null);
  assert.equal(st([start(1), fac("review:accept", [{ kind: "unresolved", sha: H1 }])]).openAttempt, null);
  assert.equal(st([start(1), aborted()]).openAttempt, null);
  assert.deepEqual(st([start(1), fac("rework:accept", [{ kind: "returned", sha: H1 }])]).openAttempt, { n: 1, sha: H1 });
  // nur der neueste Versuch zählt
  assert.deepEqual(st([start(1), accepted(), start(2, H2)]).openAttempt, { n: 2, sha: H2 });
  assert.equal(st([start(1), accepted(), start(2, H2), aborted(H2)]).openAttempt, null);
  assert.equal(st([]).openAttempt, null);
});

test("Neustart: ein Abschluss eines früheren Versuchs schließt den neueren nicht", () => {
  // Versuch 2 begann nach dem Abschluss von Versuch 1; die Wiederholung des alten Abschlusses davor ändert nichts
  const c = [start(1), accepted(), start(2, H2)];
  assert.deepEqual(st(c).openAttempt, { n: 2, sha: H2 });
});

test("Neustart: die nächste Ordnungszahl setzt auch nach Lücken und Wiederholungen fort", () => {
  assert.equal(st([]).nextFixOrdinal, 1);
  assert.equal(st([start(1)]).nextFixOrdinal, 2);
  assert.equal(st([start(1), start(1)]).nextFixOrdinal, 2);
  assert.equal(st([start(1), start(5, H2)]).nextFixOrdinal, 6);
});

test("Neustart: Entscheidung vor und nach dem Neustart ist dieselbe (kein zweiter Start bei offenem Versuch im Status working)", () => {
  // Im Status review (Kette beendet) mit 2 Versuchen im Zyklus gibt es keinen dritten Start
  const c = [start(1), accepted(), start(2, H2), accepted(H2)];
  const s = st(c, H2);
  const input: CiDecisionInput = {
    mode: "on", paramsValid: true, status: "review", pr: { draft: false }, humanCommentOpen: false, containerRunning: false,
    slotFree: true, ci: "red", ciWaitedMinutes: 0, waitNoticeSent: s.waitNoticeSent, readyNoticeSent: s.readyNoticeSent,
    acceptancePassedForHead: s.acceptancePassedForHead, blockedByMarker: s.blockedByMarker, rerunDoneForHead: true, rerunInFlight: false,
    attemptsInCycle: s.attemptsInCycle, attemptsInIssue: s.attemptsInIssue, restBudgetUsd: 300, logsAvailable: true,
    dryNoticesSent: s.dryNoticesSent, limits: { maxAttemptsPerCycle: 2, maxAttemptsPerIssue: 6, ciWaitMinutes: 30, minRunBudgetUsd: 10 },
  };
  const first = decideCiAction(input);
  assert.deepEqual(first, { action: "notice", kind: "exhausted:cycle" });
  // nach einem Neustart: dieselben Kommentare, dieselbe Entscheidung
  const s2 = st(JSON.parse(JSON.stringify(c)) as CiComment[], H2);
  assert.deepEqual(decideCiAction({ ...input, attemptsInCycle: s2.attemptsInCycle, attemptsInIssue: s2.attemptsInIssue }), first);
  // und nach dem Hinweis sperrt der exhausted-Marker (Zeile 10): auch nach einem weiteren Neustart kein zweiter Hinweis
  const withNotice = [...c, fac("review:notice", [{ kind: "exhausted", scope: "cycle" }])];
  const s3 = st(withNotice, H2);
  assert.equal(decideCiAction({ ...input, blockedByMarker: s3.blockedByMarker }).action, "none");
});

// ---------- Kettenende nach menschlichem Kommentar und claimed bei change-request ----------

test("Kettenende: mehrere menschliche Kommentare während der Kette bleiben alle offen, bis der Claim folgt", () => {
  const c = [start(1), human("erster"), human("zweiter"), accepted()];
  assert.equal(chainEndHumanOpen(c, roles), true);
  assert.equal(humanCommentsSinceFactory(cfg, issue(c)).length, 0); // der bestehende Mechanismus sieht nichts mehr
  const claimed = fac("claimed");
  assert.equal(chainEndHumanOpen([...c, claimed], roles), false); // ein Claim übernimmt beide
});

test("claimed bei change-request: ein Kommentar vor dem Claim ist übernommen, einer danach neu offen", () => {
  const c = [start(1), accepted(), human("Änderungswunsch")];
  // vor dem Claim: offen (Kettenende-Regel)
  assert.equal(chainEndHumanOpen(c, roles), true);
  // Claim des gestarteten change-request: übernommen
  const afterClaim = [...c, fac("claimed")];
  assert.equal(chainEndHumanOpen(afterClaim, roles), false);
  // Standardregel und Kettenende-Regel zusammen: kein zweiter Start (nichts offen)
  assert.equal(humanCommentsSinceFactory(cfg, issue(afterClaim)).length === 0 && !chainEndHumanOpen(afterClaim, roles), true);
  // der Bericht des change-request (review) ändert daran nichts
  const afterReport = [...afterClaim, fac("review:accept")];
  assert.equal(chainEndHumanOpen(afterReport, roles), false);
  // ein neuer Kommentar danach wird von der Standardregel erfasst, nicht doppelt von der Kettenende-Regel
  const later = [...afterReport, human("noch etwas")];
  assert.equal(humanCommentsSinceFactory(cfg, issue(later)).length, 1);
});

test("Kettenende: ein Claim aus einer früheren Kette schließt keinen Kommentar einer späteren", () => {
  const c = [start(1), human("a"), fac("claimed"), start(2, H2), human("b"), accepted(H2)];
  assert.equal(chainEndHumanOpen(c, roles), true); // "b" ist neuer als der Start der zweiten Kette und ohne Claim
  assert.equal(chainEndHumanOpen([...c, fac("claimed")], roles), false);
});

test("Kettenende zusammen mit der Entscheidung: ein offener Kommentar am Kettenende verhindert einen neuen ci-fix", () => {
  const c = [start(1), human("Bitte zuerst das hier"), accepted()];
  const open = chainEndHumanOpen(c, roles) || humanCommentsSinceFactory(cfg, issue(c)).length > 0;
  assert.equal(open, true);
  const s = st(c, H1);
  const input: CiDecisionInput = {
    mode: "on", paramsValid: true, status: "review", pr: { draft: false }, humanCommentOpen: open, containerRunning: false,
    slotFree: true, ci: "red", ciWaitedMinutes: 0, waitNoticeSent: false, readyNoticeSent: false, acceptancePassedForHead: s.acceptancePassedForHead,
    blockedByMarker: s.blockedByMarker, rerunDoneForHead: true, rerunInFlight: false, attemptsInCycle: s.attemptsInCycle,
    attemptsInIssue: s.attemptsInIssue, restBudgetUsd: 300, logsAvailable: true, dryNoticesSent: [],
    limits: { maxAttemptsPerCycle: 2, maxAttemptsPerIssue: 6, ciWaitMinutes: 30, minRunBudgetUsd: 10 },
  };
  assert.equal(decideCiAction(input).action, "none");
  assert.equal(decideCiAction({ ...input, humanCommentOpen: false }).action, "start-ci-fix");
});

test("Kettenende: der menschliche Kommentar beginnt zugleich einen neuen Zyklus für die Zähler", () => {
  const c = [start(1), accepted(), start(2, H2), human("jetzt reicht's"), accepted(H2)];
  const s = st(c, H2);
  assert.equal(s.attemptsInCycle, 0);
  assert.equal(s.attemptsInIssue, 2);
  assert.equal(s.blockedByMarker, false);
});
