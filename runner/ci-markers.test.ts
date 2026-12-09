// Tests für die CI-Selbstkorrektur, Arbeitspaket 2: CI-Marker, abgeleitete Zähler, Kettenende-Regel,
// Golden-Tests der bestehenden Parser (T-16) und Marker-Prüfungen (T-17).
// Ausführen: node --test runner/ci-markers.test.ts   (braucht kein GitHub, kein Docker)

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  humanCommentsSinceFactory, isFactoryComment, isTrusted, lastFactoryMarker, reworksSinceApproval,
  setFactoryLogin, type Config,
} from "./main.ts";
import {
  chainEndHumanOpen, ciMarkersOf, deriveCiMarkerState, formatCiMarker, parseCiMarkers, standardMarkerOf,
  CI_ABORT_REASONS, type CiComment, type CiMarker, type CommentRoles,
} from "./ci-markers.ts";

const FACTORY = "apeltauer"; // Mensch und Factory teilen ein Konto (S-12)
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

const sha = (ch: string) => ch.repeat(40);
const H1 = sha("a"), H2 = sha("b"), H3 = sha("c");
let clock = 0;
const nextTime = () => new Date(Date.UTC(2026, 11, 9, 10, 0, 0) + 60_000 * clock++).toISOString();
const com = (login: string | null, body: string, createdAt = nextTime()): CiComment => ({ author: login ? { login } : null, body, createdAt });
/** Kommentar der Factory mit Standardmarker; `ci` hängt CI-Marker im selben Kommentar an (Anhang B) */
const fac = (marker: string, ci: CiMarker[] = [], extra = "Text") =>
  com(FACTORY, `${STD}${marker} -->\n${extra}${ci.map((m) => `\n${formatCiMarker(m)}`).join("")}`);
const human = (text = "bitte ändern") => com(FACTORY, text);
const issue = (comments: CiComment[]) => ({ number: 7, title: "T", body: "B", url: "u", labels: [], comments });

const fix = (n: number, h = H1): CiMarker => ({ kind: "fix", n, sha: h });
const exhausted: CiMarker = { kind: "exhausted", scope: "cycle" };
const aborted = (h = H1): CiMarker => ({ kind: "aborted", reason: "stale", sha: h });

// ---------- T-16: Golden-Tests der bestehenden Parser (unverändert, Eingaben ohne CI-Marker) ----------

test("T-16 lastFactoryMarker: Status und Phase des letzten Factory-Kommentars", () => {
  assert.equal(lastFactoryMarker(issue([])), null);
  assert.equal(lastFactoryMarker(issue([human()])), null);
  assert.deepEqual(lastFactoryMarker(issue([fac("claimed")])), { status: "claimed", phase: undefined });
  assert.deepEqual(lastFactoryMarker(issue([fac("working:build")])), { status: "working", phase: "build" });
  assert.deepEqual(lastFactoryMarker(issue([fac("review:accept")])), { status: "review", phase: "accept" });
  assert.deepEqual(lastFactoryMarker(issue([fac("failed:build"), fac("rework:accept")])), { status: "rework", phase: "accept" });
});

test("T-16 lastFactoryMarker überspringt Menschen und fremde Konten", () => {
  const c = [fac("review:accept"), human("Danke"), com("mallory", `${STD}failed:build -->`)];
  assert.deepEqual(lastFactoryMarker(issue(c)), { status: "review", phase: "accept" });
});

test("T-16 reworksSinceApproval: zählt Rückgaben, Freigabe und Review setzen zurück", () => {
  assert.equal(reworksSinceApproval(issue([])), 0);
  assert.equal(reworksSinceApproval(issue([fac("rework:accept"), fac("rework:accept")])), 2);
  assert.equal(reworksSinceApproval(issue([fac("rework:accept"), fac("approved:check"), fac("rework:accept")])), 1);
  assert.equal(reworksSinceApproval(issue([fac("rework:accept"), fac("rework:accept"), fac("review:accept")])), 0);
  assert.equal(reworksSinceApproval(issue([fac("rework:accept"), com("mallory", `${STD}review:accept -->`)])), 1); // fremder Marker setzt nichts zurück
  assert.equal(reworksSinceApproval(issue([fac("rework:accept"), human(`${STD}review:accept --> gefälscht`)])), 0); // gleiches Konto: gilt als Factory-Kommentar (bekannte Grenze, Abschnitt 14)
});

test("T-16 U-02: working:build ändert den Zähler nicht, review:notice setzt ihn zurück wie jedes review:", () => {
  assert.equal(reworksSinceApproval(issue([fac("rework:accept"), fac("working:build")])), 1);
  assert.equal(reworksSinceApproval(issue([fac("rework:accept"), fac("review:notice")])), 0);
  assert.equal(reworksSinceApproval(issue([fac("rework:accept"), fac("working:build", [fix(1)])])), 1);
  assert.equal(reworksSinceApproval(issue([fac("rework:accept"), fac("review:notice", [{ kind: "waiting", sha: H1 }])])), 0);
});

test("T-16 humanCommentsSinceFactory: nur berechtigte Menschen nach dem letzten Factory-Kommentar", () => {
  const h1 = human("a"), h2 = human("b");
  assert.deepEqual(humanCommentsSinceFactory(cfg, issue([fac("review:accept"), h1, h2])), [h1, h2]);
  assert.deepEqual(humanCommentsSinceFactory(cfg, issue([h1, fac("review:accept"), h2])), [h2]);
  assert.deepEqual(humanCommentsSinceFactory(cfg, issue([fac("review:accept"), com("mallory", "hallo")])), []);
  assert.deepEqual(humanCommentsSinceFactory(cfg, issue([h1, fac("review:accept")])), []);
});

test("T-16 F-13 Kommentar nur mit CI-Marker ist kein Factory-Kommentar, sondern menschlich", () => {
  const onlyCi = com(FACTORY, `kurz\n${formatCiMarker(fix(1))}`);
  assert.equal(isFactoryComment(onlyCi), false);
  assert.deepEqual(lastFactoryMarker(issue([fac("review:accept"), onlyCi])), { status: "review", phase: "accept" });
  assert.deepEqual(humanCommentsSinceFactory(cfg, issue([fac("review:accept"), onlyCi])), [onlyCi]);
});

test("T-16 standardMarkerOf verhält sich wie lastFactoryMarker (gleiche Grammatik)", () => {
  const bodies = [
    `${STD}claimed -->`, `${STD}working:build -->`, `${STD}review:notice -->`, `${STD}rework:accept -->`, `${STD}failed:build -->`,
    `${STD}x:y:z -->`, `${STD}claimed-->`, `${STD}Claimed -->`, `${STD} claimed -->`, "ohne Marker", `${STD}review:accept -->\n${formatCiMarker(fix(1))}`,
  ];
  for (const body of bodies) {
    const viaMain = lastFactoryMarker(issue([com(FACTORY, body)]));
    const mine = standardMarkerOf(body);
    assert.deepEqual(mine, viaMain, body);
  }
});

// Erschöpfend: Für alle Kommentarfolgen bis Länge 4 liefern die drei bestehenden Funktionen mit und ohne
// angehängte CI-Marker dasselbe Ergebnis (U-02, F-13).
test("T-16 Golden: CI-Marker in Factory-Kommentaren ändern die bestehenden Parser nie (alle Folgen bis Länge 4)", () => {
  const alphabet: { name: string; make: (ci: CiMarker[]) => CiComment }[] = [
    { name: "claimed", make: (ci) => fac("claimed", ci) },
    { name: "working:build", make: (ci) => fac("working:build", ci) },
    { name: "rework:accept", make: (ci) => fac("rework:accept", ci) },
    { name: "review:accept", make: (ci) => fac("review:accept", ci) },
    { name: "approved:check", make: (ci) => fac("approved:check", ci) },
    { name: "failed:build", make: (ci) => fac("failed:build", ci) },
    { name: "human", make: () => human() },
    { name: "fremder Marker", make: () => com("mallory", `${STD}review:accept -->`) },
    { name: "fremd", make: () => com("mallory", "hallo") },
  ];
  const ciPool: CiMarker[][] = [
    [fix(1)], [{ kind: "rerun", sha: H1, runId: "123", runAttempt: 2 }], [exhausted, aborted()], [{ kind: "ready", sha: H2 }, fix(2, H2)],
  ];
  let checked = 0;
  const walk = (prefix: number[], depth: number) => {
    const plain = prefix.map((i) => alphabet[i].make([]));
    const rich = prefix.map((i, k) => alphabet[i].make(ciPool[k % ciPool.length]));
    const out = (c: CiComment[]) => ({
      last: lastFactoryMarker(issue(c)),
      reworks: reworksSinceApproval(issue(c)),
      humans: humanCommentsSinceFactory(cfg, issue(c)).length,
    });
    assert.deepEqual(out(rich), out(plain), prefix.map((i) => alphabet[i].name).join(" > "));
    checked++;
    if (depth === 4) return;
    for (let i = 0; i < alphabet.length; i++) walk([...prefix, i], depth + 1);
  };
  walk([], 0);
  assert.equal(checked, 1 + 9 + 81 + 729 + 6561);
});

// ---------- T-17: CI-Marker (Anhang B) ----------

test("T-17 jeder Markertyp wird geschrieben und wieder gelesen (Anhang B)", () => {
  const all: CiMarker[] = [
    fix(3), { kind: "rerun", sha: H1, runId: "9876543210", runAttempt: 2 },
    { kind: "accepted", sha: H1 }, { kind: "returned", sha: H2 }, { kind: "unresolved", sha: H3 },
    { kind: "ready", sha: H1 }, { kind: "waiting", sha: H1 },
    { kind: "exhausted", scope: "cycle" }, { kind: "exhausted", scope: "issue" }, { kind: "exhausted", scope: "budget" },
    ...CI_ABORT_REASONS.map((reason): CiMarker => ({ kind: "aborted", reason, sha: H1 })),
    { kind: "apiwarn", n: 10 },
    { kind: "dry", action: "rerun", sha: H1 }, { kind: "dry", action: "start-ci-fix", sha: H1 }, { kind: "dry", action: "params-missing", sha: H1 },
  ];
  for (const m of all) {
    const text = formatCiMarker(m);
    assert.deepEqual(parseCiMarkers(text), [m], text);
  }
  assert.equal(formatCiMarker(fix(3)), `<!-- software-factory-ci:fix:3:${H1} -->`);
  assert.equal(formatCiMarker({ kind: "dry", action: "params-missing", sha: H1 }), `<!-- software-factory-ci:dry:params-missing:${H1} -->`);
});

test("T-17 SHA-Format: nur 40 Hex-Zeichen in Kleinbuchstaben, sonst wird der Marker ignoriert", () => {
  const bad = ["abc1234", "a".repeat(39), "a".repeat(41), "A".repeat(40), "g".repeat(40), "", `${"a".repeat(39)}-`, "a".repeat(64)];
  for (const s of bad) {
    for (const head of ["fix:1:", "accepted:", "ready:", "waiting:", "aborted:stale:", "dry:rerun:", "rerun:"]) {
      const payload = head === "rerun:" ? `rerun:${s}:12:1` : `${head}${s}`;
      assert.deepEqual(parseCiMarkers(`<!-- software-factory-ci:${payload} -->`), [], payload);
    }
  }
  assert.throws(() => formatCiMarker({ kind: "accepted", sha: "abc1234" }));
});

test("T-17 Zahlenfelder: nur positive ganze Zahlen ohne führende Null", () => {
  for (const n of ["0", "-1", "01", "1.5", "x", "", "1e3", "1234567890123"]) {
    assert.deepEqual(parseCiMarkers(`<!-- software-factory-ci:fix:${n}:${H1} -->`), [], `fix n=${n}`);
    assert.deepEqual(parseCiMarkers(`<!-- software-factory-ci:apiwarn:${n} -->`), [], `apiwarn n=${n}`);
    assert.deepEqual(parseCiMarkers(`<!-- software-factory-ci:rerun:${H1}:12:${n} -->`), [], `runAttempt=${n}`);
  }
  for (const id of ["0", "abc", "-5", "", "1.0"]) assert.deepEqual(parseCiMarkers(`<!-- software-factory-ci:rerun:${H1}:${id}:1 -->`), [], `runId=${id}`);
});

test("T-17 unbekannte Typen, Gründe, Bereiche und falsche Feldzahl werden ignoriert", () => {
  const bad = [
    "unbekannt:1", "fix", "fix:1", `fix:1:${H1}:extra`, `accepted`, `accepted:${H1}:extra`, `ready:${H1}:1`,
    "exhausted", "exhausted:week", "exhausted:cycle:extra", `aborted:nope:${H1}`, `aborted:stale`, `aborted:${H1}`,
    "apiwarn", "apiwarn:1:2", `dry:nichts:${H1}`, `dry:rerun`, `rerun:${H1}:1`, `rerun:${H1}:1:1:1`, "FIX:1:" + H1, "",
  ];
  for (const p of bad) assert.deepEqual(parseCiMarkers(`<!-- software-factory-ci:${p} -->`), [], p);
});

test("T-17 strenge Schreibweise: Leerzeichen, Großschreibung und fremde Zeichen führen zum Ignorieren", () => {
  const ok = `fix:1:${H1}`;
  for (const text of [
    `<!--software-factory-ci:${ok} -->`, `<!-- software-factory-ci:${ok}-->`, `<!--  software-factory-ci:${ok} -->`,
    `<!-- Software-Factory-CI:${ok} -->`, `<!-- software-factory-ci: ${ok} -->`, `<!-- software-factory-ci:${ok} --`,
    `<!-- software-factory-ci:fix:1:${H1};x -->`, `<!-- software-factory-ci:fix:1:${H1}\n -->`,
  ]) assert.deepEqual(parseCiMarkers(text), [], text);
  assert.equal(parseCiMarkers(`vorher <!-- software-factory-ci:${ok} --> nachher`).length, 1);
});

test("T-17 mehrere Marker in einem Text, ungültige werden einzeln übergangen, höchstens 16", () => {
  const text = `${formatCiMarker(fix(1))}\n<!-- software-factory-ci:kaputt -->\n${formatCiMarker({ kind: "ready", sha: H1 })}`;
  assert.deepEqual(parseCiMarkers(text).map((m) => m.kind), ["fix", "ready"]);
  assert.equal(parseCiMarkers(Array.from({ length: 40 }, () => formatCiMarker(fix(1))).join("\n")).length, 16);
});

test("T-17 Fremdautor: CI-Marker eines anderen Kontos zählen nicht", () => {
  const foreign = com("mallory", `${STD}working:build -->\n${formatCiMarker(fix(1))}`);
  assert.deepEqual(ciMarkersOf(foreign, roles), []);
  const st = deriveCiMarkerState([foreign, foreign], roles, H1);
  assert.equal(st.attemptsInIssue, 0);
  assert.equal(st.attemptsInCycle, 0);
});

test("T-17 Marker in menschlichem Kommentar (ohne Standardmarker) zählt nie und beginnt einen neuen Zyklus", () => {
  const sneaky = com(FACTORY, `ich war's\n${formatCiMarker(fix(9))}\n${formatCiMarker(exhausted)}`);
  assert.deepEqual(ciMarkersOf(sneaky, roles), []);
  const st = deriveCiMarkerState([fac("working:build", [fix(1)]), sneaky], roles, H1);
  assert.equal(st.attemptsInIssue, 1);
  assert.equal(st.attemptsInCycle, 0); // der Kommentar ist menschlich: neuer Zyklus
  assert.equal(st.blockedByMarker, false);
});

test("T-17 CI-Marker in Kommentar der Factory mit Standardmarker werden gelesen", () => {
  const c = fac("working:build", [fix(1)]);
  assert.deepEqual(ciMarkersOf(c, roles), [fix(1)]);
});

test("T-17 Zähler: Versuche je Zyklus und je Task", () => {
  const c = [fac("working:build", [fix(1)]), fac("review:accept", [{ kind: "accepted", sha: H1 }]), fac("working:build", [fix(2, H2)])];
  const st = deriveCiMarkerState(c, roles, H2);
  assert.equal(st.attemptsInCycle, 2);
  assert.equal(st.attemptsInIssue, 2);
  assert.equal(deriveCiMarkerState([], roles).attemptsInIssue, 0);
});

test("T-17 Zähler nach Reset: ein menschlicher Kommentar setzt den Zyklus zurück, nicht die Task-Summe", () => {
  const c = [fac("working:build", [fix(1)]), fac("working:build", [fix(2, H2)]), human("Bitte weiter"), fac("working:build", [fix(3, H3)])];
  const st = deriveCiMarkerState(c, roles, H3);
  assert.equal(st.attemptsInCycle, 1);
  assert.equal(st.attemptsInIssue, 3);
  const afterHuman = deriveCiMarkerState([...c, human("noch einer")], roles, H3);
  assert.equal(afterHuman.attemptsInCycle, 0);
  assert.equal(afterHuman.attemptsInIssue, 3);
});

test("T-17 exhausted und aborted sperren bis zum nächsten menschlichen Kommentar", () => {
  const blocked = [fac("working:build", [fix(1)]), fac("review:notice", [exhausted])];
  assert.equal(deriveCiMarkerState(blocked, roles, H1).blockedByMarker, true);
  assert.deepEqual(deriveCiMarkerState(blocked, roles, H1).blockedBy, exhausted);
  const abort = [fac("working:build", [fix(1)]), fac("review:notice", [aborted()])];
  assert.deepEqual(deriveCiMarkerState(abort, roles, H1).blockedBy, aborted());
  assert.equal(deriveCiMarkerState([...blocked, human()], roles, H1).blockedByMarker, false);
  assert.equal(deriveCiMarkerState([...abort, human(), fac("review:notice", [{ kind: "ready", sha: H1 }])], roles, H1).blockedByMarker, false);
  assert.equal(deriveCiMarkerState([human(), ...blocked], roles, H1).blockedByMarker, true); // Marker steht nach dem Kommentar
});

test("T-17 ein Kommentar mit mehreren fix-Markern zählt als ein Versuch", () => {
  const c = [fac("working:build", [fix(1), fix(2), fix(3)])];
  const st = deriveCiMarkerState(c, roles, H1);
  assert.equal(st.attemptsInCycle, 1);
  assert.equal(st.attemptsInIssue, 1);
});

test("T-17 Hinweise und Rerun gelten nur für genau die SHA H", () => {
  const c = [
    fac("review:notice", [{ kind: "rerun", sha: H1, runId: "55", runAttempt: 1 }]),
    fac("review:notice", [{ kind: "waiting", sha: H1 }]),
    fac("review:notice", [{ kind: "ready", sha: H2 }]),
    fac("review:notice", [{ kind: "dry", action: "rerun", sha: H1 }, { kind: "dry", action: "params-missing", sha: H2 }]),
  ];
  const s1 = deriveCiMarkerState(c, roles, H1);
  assert.equal(s1.rerunDoneForHead, true);
  assert.deepEqual(s1.lastRerunForHead, { runId: "55", runAttempt: 1 });
  assert.equal(s1.waitNoticeSent, true);
  assert.equal(s1.readyNoticeSent, false);
  assert.deepEqual(s1.dryNoticesSent, ["rerun"]);
  const s2 = deriveCiMarkerState(c, roles, H2);
  assert.equal(s2.rerunDoneForHead, false);
  assert.equal(s2.lastRerunForHead, null);
  assert.equal(s2.waitNoticeSent, false);
  assert.equal(s2.readyNoticeSent, true);
  assert.deepEqual(s2.dryNoticesSent, ["params-missing"]);
  const s3 = deriveCiMarkerState(c, roles, H3);
  assert.deepEqual([s3.rerunDoneForHead, s3.waitNoticeSent, s3.readyNoticeSent, s3.dryNoticesSent], [false, false, false, []]);
});

test("T-17 Hinweise je H überleben einen menschlichen Kommentar (einmal je H, nicht je Zyklus)", () => {
  const c = [fac("review:notice", [{ kind: "rerun", sha: H1, runId: "5", runAttempt: 1 }, { kind: "waiting", sha: H1 }]), human()];
  const st = deriveCiMarkerState(c, roles, H1);
  assert.equal(st.rerunDoneForHead, true);
  assert.equal(st.waitNoticeSent, true);
});

test("T-17 Abnahme-Urteil: nur das letzte Urteil des Hosts für H zählt; ohne Urteil keine Abnahme", () => {
  const acc = fac("review:accept", [{ kind: "accepted", sha: H1 }]);
  const unres = fac("review:accept", [{ kind: "unresolved", sha: H1 }]);
  const ret = fac("rework:accept", [{ kind: "returned", sha: H1 }]);
  assert.equal(deriveCiMarkerState([acc], roles, H1).acceptancePassedForHead, true);
  assert.equal(deriveCiMarkerState([acc], roles, H2).acceptancePassedForHead, false); // F-14.2: neuer Commit hebt auf
  assert.equal(deriveCiMarkerState([acc, unres], roles, H1).acceptancePassedForHead, false);
  assert.equal(deriveCiMarkerState([acc, ret], roles, H1).verdictForHead, "returned");
  assert.equal(deriveCiMarkerState([unres, acc], roles, H1).acceptancePassedForHead, true);
  assert.equal(deriveCiMarkerState([], roles, H1).verdictForHead, null);
  // Fremder Marker und Kommentar eines Menschen ergeben keine Abnahme
  assert.equal(deriveCiMarkerState([com("mallory", `${STD}review:accept -->\n${formatCiMarker({ kind: "accepted", sha: H1 })}`)], roles, H1).acceptancePassedForHead, false);
  assert.equal(deriveCiMarkerState([com(FACTORY, formatCiMarker({ kind: "accepted", sha: H1 }))], roles, H1).acceptancePassedForHead, false);
});

test("T-17 ohne gültige SHA bleiben die auf H bezogenen Felder leer, die Zähler funktionieren weiter", () => {
  const c = [fac("working:build", [fix(1)]), fac("review:notice", [{ kind: "ready", sha: H1 }])];
  for (const head of [undefined, "abc1234", "", "Z".repeat(40)]) {
    const st = deriveCiMarkerState(c, roles, head);
    assert.equal(st.attemptsInIssue, 1);
    assert.equal(st.readyNoticeSent, false);
  }
});

test("T-17 apiwarn wird je Zyklus gezählt", () => {
  const c = [fac("review:notice", [{ kind: "apiwarn", n: 1 }]), human(), fac("review:notice", [{ kind: "apiwarn", n: 2 }])];
  assert.equal(deriveCiMarkerState(c, roles).apiwarnsInCycle, 1);
});

test("T-17 Autor ohne Konto (gelöschter Nutzer) ist weder Factory noch Mensch", () => {
  const ghost = com(null, `${STD}working:build -->\n${formatCiMarker(fix(1))}`);
  assert.deepEqual(ciMarkersOf(ghost, roles), []);
  assert.equal(roles.isHuman(com(null, "hallo")), false);
});

// ---------- Kettenende-Regel (F-08, Regel A; Teil von T-08) ----------

test("F-08 Kommentar während der Kette bleibt am Kettenende offen, auch nach dem Bericht des Hosts", () => {
  const start = fac("working:build", [fix(1)]);
  const during = human("Bitte auch X");
  assert.equal(chainEndHumanOpen([start, during], roles), true);
  const end = fac("review:accept", [{ kind: "accepted", sha: H1 }]);
  assert.equal(chainEndHumanOpen([start, during, end], roles), true);
  // Der bestehende Mechanismus sieht ihn dann nicht mehr:
  assert.equal(humanCommentsSinceFactory(cfg, issue([start, during, end])).length, 0);
});

test("F-08 der Start-Kommentar (claimed) des gestarteten Laufs beendet die Offen-Eigenschaft: genau einmal", () => {
  const start = fac("working:build", [fix(1)]);
  const during = human();
  const end = fac("review:accept", [{ kind: "accepted", sha: H1 }]);
  const claimed = fac("claimed");
  assert.equal(chainEndHumanOpen([start, during, end, claimed], roles), false);
  // ein zweiter Kommentar nach dem Claim ist wieder offen
  assert.equal(chainEndHumanOpen([start, during, end, claimed, human("noch was")], roles), true);
});

test("F-08 Kommentare vor dem Start der Kette sind nicht betroffen; nur der neueste Start zählt", () => {
  assert.equal(chainEndHumanOpen([human(), fac("working:build", [fix(1)])], roles), false);
  const c = [fac("working:build", [fix(1)]), human(), fac("claimed"), fac("working:build", [fix(2, H2)])];
  assert.equal(chainEndHumanOpen(c, roles), false);
  assert.equal(chainEndHumanOpen([...c, human()], roles), true);
});

test("F-08 gilt nur für Ketten mit ci-fix: ohne fix-Marker ist das Ergebnis immer false", () => {
  assert.equal(chainEndHumanOpen([], roles), false);
  assert.equal(chainEndHumanOpen([fac("review:accept"), human()], roles), false);
  assert.equal(chainEndHumanOpen([fac("working:build"), human()], roles), false);
  // fix-Marker in fremdem Kommentar startet keine Kette
  assert.equal(chainEndHumanOpen([com("mallory", `${STD}working:build -->\n${formatCiMarker(fix(1))}`), human()], roles), false);
});

test("F-08 Vergleich über createdAt, bei Gleichstand die Reihenfolge im Array", () => {
  const t = "2026-12-09T10:00:00.000Z";
  const start = com(FACTORY, `${STD}working:build -->\n${formatCiMarker(fix(1))}`, t);
  assert.equal(chainEndHumanOpen([start, com(FACTORY, "gleichzeitig", t)], roles), true);
  assert.equal(chainEndHumanOpen([com(FACTORY, "gleichzeitig", t), start], roles), false);
  // Zeitstempel schlägt Reihenfolge
  assert.equal(chainEndHumanOpen([start, com(FACTORY, "früher", "2026-12-09T09:59:59.000Z")], roles), false);
  assert.equal(chainEndHumanOpen([com(FACTORY, "später", "2026-12-09T10:00:01.000Z"), start], roles), true);
  // unlesbarer Zeitstempel: es gilt die Reihenfolge
  assert.equal(chainEndHumanOpen([start, com(FACTORY, "kaputt", "gestern")], roles), true);
});

test("F-08 nur berechtigte Menschen; ein fremder Claim oder ein früherer Claim schließt nichts", () => {
  const earlyClaim = fac("claimed"); // zuerst erzeugt: älter als alles Weitere
  const start = fac("working:build", [fix(1)]);
  assert.equal(chainEndHumanOpen([start, com("mallory", "hallo")], roles), false);
  const during = human();
  assert.equal(chainEndHumanOpen([start, during, com("mallory", `${STD}claimed -->`)], roles), true);
  assert.equal(chainEndHumanOpen([earlyClaim, start, during], roles), true);
});
