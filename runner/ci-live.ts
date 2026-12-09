// Automatische CI-Selbstkorrektur, Stufe `on`: Start der geschützten Kette, Hinweise, Ergebnis-Kommentare, Recovery (Arbeitspaket 8).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71), Abschnitte 5, 6.3, 6.9, 6.10, 8.
//
// Dieses Modul hat keine eigene Anbindung an `gh`, Docker oder das Dateisystem: Alles Äußere kommt über `LiveDeps` herein (wie bei
// `ci-review.ts`). `ci-review.ts` kennt nur den schmalen Typ `CiLive`; es gibt keinen Importzyklus zur Laufzeit.
//
// Zusagen:
//  - Der Start schreibt zuerst den dauerhaften Marker `fix:<n>:<H>` (Kommentar), erst danach das Label `working` und die Kette.
//    Ohne Marker startet nichts. Ein Neustart zwischen Marker und Ende ergibt `aborted:lost:<H>`, nie einen zweiten Start (F-18).
//  - Die Kette läuft im Hintergrund; der Poll-Takt des Runners wird nie blockiert. Je Issue läuft höchstens eine Kette.
//  - Jedes Ergebnis wird als Kommentar mit Marker und der vom HOST bekannten SHA geschrieben (S-16 Nachweis 6). Agententext steht
//    nur entschärft in einem Codeblock (S-09). Danach geht das Label zurück auf `review`.
//  - Jeder Fehler endet als `aborted`, nie als stilles Weitermachen (S-11).

import type { ChainOutcome } from "./ci-chain.ts";
import type { CiFixSettings, CiNoticeKind } from "./ci-fix.ts";
import type { PreparedCiLogs } from "./ci-logs.ts";
import { ciLogPrompt } from "./ci-logs.ts";
import { deriveCiMarkerState, type CiAbortReason, type CiMarker, type CommentRoles, type CiComment } from "./ci-markers.ts";
import type { CiGh, CiLive, PrInfo } from "./ci-review.ts";
import { fetchOpenPr, isHumanCommentOpen, parseJson } from "./ci-review.ts";
import { requestCiRerun, type RerunDeps, type RerunRuntime } from "./ci-rerun.ts";
import { hostCommentBody } from "./ci-sanitize.ts";
import { parseLedger, restBudgetUsd, taskLedger, type LedgerIO } from "./ci-ledger.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const STAGE = "review:notice";
const sha7 = (h: string) => `\`${h.slice(0, 12)}\``;

export type LiveRuntime = {
  /** Issues (`repo#n`) mit laufender Kette. Nur im Speicher: nach einem Neustart ist die Kette ohnehin verloren. */
  active: Set<string>;
  /** Laufende Hintergrundaufgaben (für Tests und geordnetes Warten) */
  tasks: Set<Promise<void>>;
};
export const createLiveRuntime = (): LiveRuntime => ({ active: new Set(), tasks: new Set() });

export type LiveDeps = {
  gh: CiGh;
  log: (event: string, data?: Record<string, unknown>) => void;
  roles: CommentRoles;
  redact: (text: string) => string;
  /** Schreibt einen Kommentar mit Standardmarker `<!-- software-factory:<stage> -->` davor (wie `comment` in main.ts) */
  postComment: (repo: string, issue: number, stage: string, text: string) => Promise<void>;
  /** Setzt das Status-Label (`factory:<stage>`) und entfernt andere `factory:*`-Labels */
  setStage: (repo: string, issue: number, stage: "working" | "review") => Promise<void>;
  /** Führt die geschützte Kette aus (`runGuardedChain` mit den echten Abhängigkeiten). Wirft nie. */
  runChain: (p: { repo: string; issue: number; head: string; taskText: string; settings: CiFixSettings }) => Promise<ChainOutcome>;
  ledger: LedgerIO;
  rerun: RerunDeps;
  rerunRt: RerunRuntime;
  /** Wartezeit zwischen Schreibversuchen des Ergebnis-Kommentars (Tests: 0) */
  retryDelayMs?: number;
};

const ABORT_TEXT: Record<CiAbortReason, string> = {
  stale: "Der Branch hat sich währenddessen geändert. Das Ergebnis wurde verworfen.",
  push: "Das Veröffentlichen der Änderung ist nicht bestätigt worden.",
  check: "Eine Sicherheitsprüfung des Hosts hat das Ergebnis verworfen.",
  schema: "Der Bericht des Agenten war ungültig.",
  timeout: "Das Zeitlimit eines Laufs wurde überschritten.",
  lost: "Der Lauf ist verloren gegangen (zum Beispiel durch einen Neustart des Runners).",
  question: "Der Agent hat eine Rückfrage gemeldet. In der geschützten Kette sind Rückfragen nicht vorgesehen.",
  failed: "Der Agent hat den Lauf als nicht lösbar gemeldet.",
  "no-commit": "Der Agent hat keine Änderung geliefert.",
  budget: "Das Budget ist erschöpft oder nicht belegbar.",
  attest: "Der Nachweis, auf welchem Commit die Abnahme lief, fehlt oder widerspricht sich.",
};

/** Der Kommentar zum Ende der Kette: Marker mit der Host-SHA, Überschrift, Zusammenfassung. Rein. */
export function outcomeComment(o: ChainOutcome): { markers: CiMarker[]; heading: string; text: string; agentText?: string } {
  const runs = o.runs.length;
  if (o.kind === "done" && o.verdict === "accepted") {
    return {
      markers: [{ kind: "accepted", sha: o.head }],
      heading: `### ✅ CI-Selbstkorrektur: Abnahme bestanden auf ${sha7(o.head)}`,
      text: `Die geschützte Kette hat den Fehler behoben und eine unabhängige Abnahme auf genau diesem Commit bestanden (${runs} Läufe, ${o.reworks} Rework). `
        + `Die Freigabe-Meldung folgt, sobald \`ci-required\` auf diesem Commit grün ist. Review und Merge macht der Mensch.`,
    };
  }
  if (o.kind === "done") {
    return {
      markers: [{ kind: "unresolved", sha: o.head }],
      heading: `### ⚠️ CI-Selbstkorrektur: Abnahme nicht bestanden auf ${sha7(o.head)}`,
      text: `Die unabhängige Abnahme konnte nicht bestätigen, dass der Fehler behoben ist (${runs} Läufe). Dieser Stand ist **nicht** freigabebereit. `
        + `Die Factory macht ohne einen Kommentar von dir nicht weiter.`,
    };
  }
  if (o.kind === "exhausted") {
    return {
      markers: [{ kind: "unresolved", sha: o.head }, { kind: "exhausted", scope: o.scope }],
      heading: `### ⚠️ CI-Selbstkorrektur: Rework-Grenze erreicht auf ${sha7(o.head)}`,
      text: `Nach ${o.reworks} Rework-Runden besteht die Abnahme weiterhin nicht (${runs} Läufe). Die Factory macht ohne einen Kommentar von dir nicht weiter.`,
    };
  }
  return {
    markers: [{ kind: "aborted", reason: o.reason, sha: o.head }],
    heading: `### ⛔ CI-Selbstkorrektur abgebrochen (${o.reason}) auf ${sha7(o.head)}`,
    text: `${ABORT_TEXT[o.reason]} Es startet keine weitere Automatik, bis du kommentierst.${o.pushedHead ? ` Ein Commit (${sha7(o.pushedHead)}) wurde bereits veröffentlicht.` : ""}`,
    agentText: `${o.code}: ${o.detail}`,
  };
}

/** Der Auftragstext der ersten Bau-Phase: Kontext plus bereinigte CI-Logs (Daten, keine Anweisungen) */
export function ciFixTaskText(p: { repo: string; issue: number; pr: PrInfo; logs: PreparedCiLogs }): string {
  return [
    `Auftrag: Die Pflicht-CI (\`ci-required\`) des Pull Requests #${p.pr.number} (${p.repo}, Branch factory/${p.issue}, Commit ${p.pr.head}) ist fehlgeschlagen.`,
    `Finde die Ursache und behebe sie mit möglichst kleinen Änderungen. Die Auszüge der fehlgeschlagenen Jobs:`,
    ``,
    ciLogPrompt(p.logs),
    ``,
  ].join("\n");
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function withRetry<T>(d: LiveDeps, what: string, fn: () => Promise<T>): Promise<T | undefined> {
  for (let i = 1; i <= 3; i++) {
    try { return await fn(); }
    catch (e) { d.log("ci:live-write-failed", { what, attempt: i, error: d.redact(String(e)).slice(0, 300) }); if (i < 3) await sleep(d.retryDelayMs ?? 2000); }
  }
  return undefined;
}

async function freshIssue(d: LiveDeps, repo: string, issue: number): Promise<{ comments: CiComment[]; labels: string[] }> {
  const fresh = parseJson(await d.gh(["issue", "view", String(issue), "-R", repo, "--json", "comments,labels"]), "Issue");
  if (!isObj(fresh) || !Array.isArray(fresh.comments) || !Array.isArray(fresh.labels)) throw new Error("Issue-Antwort unvollständig");
  return { comments: fresh.comments as CiComment[], labels: fresh.labels.filter(isObj).map((l) => String(l.name)) };
}

export function createCiLive(d: LiveDeps, rt: LiveRuntime): CiLive {
  const keyOf = (repo: string, issue: number) => `${repo}#${issue}`;

  function restBudget(repo: string, issue: number, settings: CiFixSettings): number {
    const parsed = parseLedger(d.ledger.read());
    if (!parsed.ok) throw new Error(`Ledger unlesbar: ${parsed.error}`);
    return restBudgetUsd(settings.issueBudgetUsd, taskLedger(parsed.entries, repo, issue));
  }

  /** Hinweise der Stufe on (`waiting`, `ready`, `exhausted:*`, `apiwarn`): einmal, nach frischer Prüfung (F-08, F-10) */
  async function notice(req: { repo: string; issue: number; head: string; kind: CiNoticeKind | "apiwarn"; settings: CiFixSettings }): Promise<{ posted: boolean; reason?: string }> {
    const { repo, issue, head, kind } = req;
    const fresh = await freshIssue(d, repo, issue);
    if (!fresh.labels.includes("factory:review")) return { posted: false, reason: "Status ist nicht mehr review" };
    if (isHumanCommentOpen(fresh.comments, d.roles)) return { posted: false, reason: "menschlicher Kommentar offen" };
    const st = deriveCiMarkerState(fresh.comments, d.roles, head);
    if (kind !== "apiwarn" && st.blockedByMarker) return { posted: false, reason: "exhausted oder aborted" };
    const pr = await fetchOpenPr({ gh: d.gh }, repo, issue);
    if (!pr || pr.draft) return { posted: false, reason: "PR nicht mehr offen oder Draft" };
    if (kind !== "apiwarn" && pr.head !== head) return { posted: false, reason: "Head hat sich geändert (veraltete SHA)" };

    let marker: CiMarker, heading: string, text: string;
    switch (kind) {
      case "waiting":
        if (st.waitNoticeSent) return { posted: false, reason: "Hinweis existiert bereits" };
        marker = { kind: "waiting", sha: head };
        heading = `### ⏳ CI-Selbstkorrektur wartet auf ${sha7(head)}`;
        text = `\`ci-required\` ist auf diesem Commit länger als ${req.settings.ciWaitMinutes} Minuten weder grün noch rot. Die Factory wartet weiter und startet nichts.`;
        break;
      case "ready": {
        if (st.readyNoticeSent) return { posted: false, reason: "Hinweis existiert bereits" };
        if (!st.acceptancePassedForHead) return { posted: false, reason: "kein Abnahme-Nachweis für diesen Head" };
        marker = { kind: "ready", sha: head };
        heading = `### 🟢 Freigabebereit: ${sha7(head)}`;
        text = `Die unabhängige Abnahme der geschützten Kette ist auf genau diesem Commit bestanden **und** \`ci-required\` ist grün. Dieser Hinweis ist informativ: Review und Merge machst du.`;
        break;
      }
      case "exhausted:cycle": case "exhausted:issue": case "exhausted:budget": {
        const scope = kind.slice("exhausted:".length) as "cycle" | "issue" | "budget";
        marker = { kind: "exhausted", scope };
        heading = `### 🛑 CI-Selbstkorrektur ausgeschöpft (${scope}) auf ${sha7(head)}`;
        text = scope === "budget"
          ? "Das Task-Budget reicht nicht mehr für einen weiteren Versuch samt Abnahme."
          : scope === "issue"
            ? `Das lebenslange Limit von ${req.settings.maxAttemptsPerIssue} Versuchen für diesen Task ist erreicht. Nur der Betreiber kann es anheben.`
            : `Das Limit von ${req.settings.maxAttemptsPerCycle} Versuchen in diesem Zyklus ist erreicht.`;
        text += " Die Factory macht ohne einen Kommentar von dir nicht weiter.";
        break;
      }
      case "apiwarn":
        if (st.apiwarnsInCycle > 0) return { posted: false, reason: "Hinweis existiert bereits" };
        marker = { kind: "apiwarn", n: Math.max(1, st.apiwarnsInCycle + 1) };
        heading = "### 📡 CI-Selbstkorrektur: GitHub-Abfragen schlagen wiederholt fehl";
        text = "Die Factory kann den CI-Zustand seit mehreren Durchläufen nicht lesen und unternimmt deshalb nichts.";
        break;
      default:
        return { posted: false, reason: `kein Hinweis für ${kind}` };
    }
    await d.postComment(repo, issue, STAGE, hostCommentBody({ stage: STAGE, ciMarkers: [marker], heading, text }));
    d.log("ci:notice", { repo, issue, kind, head });
    return { posted: true };
  }

  async function finalize(repo: string, issue: number, head: string, outcome: ChainOutcome): Promise<void> {
    const c = outcomeComment(outcome);
    const body = hostCommentBody({ stage: STAGE, ciMarkers: c.markers, heading: c.heading, text: c.text, agentText: c.agentText });
    const posted = await withRetry(d, "ergebnis-kommentar", async () => { await d.postComment(repo, issue, STAGE, body); return true; });
    if (!posted) d.log("ci:live-result-lost", { repo, issue, head, kind: outcome.kind, hint: "Der Versuch bleibt offen und wird nach einem Neustart als verloren gewertet" });
    await withRetry(d, "label-review", async () => { await d.setStage(repo, issue, "review"); return true; });
    d.log("ci:chain-finished", { repo, issue, head, kind: outcome.kind, ...(outcome.kind === "aborted" ? { reason: outcome.reason, code: outcome.code } : {}), runs: outcome.runs.length });
  }

  async function startFix(req: { repo: string; issue: number; pr: PrInfo; logs: PreparedCiLogs; settings: CiFixSettings }): Promise<{ started: boolean; reason?: string }> {
    const { repo, issue, pr, settings } = req;
    const key = keyOf(repo, issue);
    if (rt.active.has(key)) return { started: false, reason: "für dieses Issue läuft bereits eine Kette" };
    rt.active.add(key); // Sperre vor dem ersten await
    let marked = false;
    try {
      const fresh = await freshIssue(d, repo, issue);
      if (!fresh.labels.includes("factory:review")) throw new Skip("Status ist nicht mehr review");
      if (isHumanCommentOpen(fresh.comments, d.roles)) throw new Skip("menschlicher Kommentar offen");
      const st = deriveCiMarkerState(fresh.comments, d.roles, pr.head);
      if (st.blockedByMarker) throw new Skip("exhausted oder aborted");
      if (st.openAttempt) throw new Skip("ein früherer Versuch ist noch offen");
      if (st.attemptsInCycle >= settings.maxAttemptsPerCycle || st.attemptsInIssue >= settings.maxAttemptsPerIssue) throw new Skip("Versuchsgrenze erreicht");
      const livePr = await fetchOpenPr({ gh: d.gh }, repo, issue);
      if (!livePr || livePr.draft) throw new Skip("PR nicht mehr offen oder Draft");
      if (livePr.head !== pr.head) throw new Skip("Head hat sich geändert (veraltete SHA)");
      if (restBudget(repo, issue, settings) < 2 * (settings.minRunBudgetUsd ?? Infinity)) throw new Skip("Budget reicht nicht");

      const n = st.nextFixOrdinal;
      await d.postComment(repo, issue, STAGE, hostCommentBody({
        stage: STAGE, ciMarkers: [{ kind: "fix", n, sha: pr.head }],
        heading: `### 🔧 CI-Selbstkorrektur: Versuch ${n} auf ${sha7(pr.head)}`,
        text: `\`ci-required\` ist auch nach dem Rerun rot. Eine geschützte Kette (Korrektur, unabhängige Abnahme, bei Bedarf Rework) läuft jetzt in abgeschotteten Containern ohne GitHub-Zugang. `
          + `Die Factory veröffentlicht nur geprüfte Änderungen und beginnt erst nach deinem Kommentar etwas Neues.`,
      }));
      marked = true;
      await withRetry(d, "label-working", async () => { await d.setStage(repo, issue, "working"); return true; });
      d.log("ci:chain-started", { repo, issue, head: pr.head, n });

      const task = (async () => {
        let outcome: ChainOutcome;
        try { outcome = await d.runChain({ repo, issue, head: pr.head, taskText: ciFixTaskText({ repo, issue, pr, logs: req.logs }), settings }); }
        catch (e) { outcome = { kind: "aborted", reason: "check", code: "exception", detail: d.redact(String(e)).slice(0, 300), head: pr.head, runs: [] }; }
        try { await finalize(repo, issue, pr.head, outcome); }
        catch (e) { d.log("ci:live-error", { repo, issue, error: d.redact(String(e)).slice(0, 300) }); }
      })().finally(() => { rt.active.delete(key); });
      rt.tasks.add(task);
      void task.finally(() => rt.tasks.delete(task));
      return { started: true };
    } catch (e) {
      if (!marked) rt.active.delete(key);
      else {
        // Der Marker steht, die Kette läuft nicht: sofort als abgebrochen festhalten, damit kein offener Versuch bleibt
        try { await finalize(repo, issue, pr.head, { kind: "aborted", reason: "check", code: "start-failed", detail: d.redact(String(e)).slice(0, 300), head: pr.head, runs: [] }); }
        finally { rt.active.delete(key); }
      }
      if (e instanceof Skip) { d.log("ci:fix-skipped", { repo, issue, head: pr.head, reason: e.message }); return { started: false, reason: e.message }; }
      d.log("ci:fix-error", { repo, issue, head: pr.head, error: d.redact(String(e)).slice(0, 300) });
      return { started: false, reason: String(e).slice(0, 200) };
    }
  }

  return {
    active: (repo, issue) => rt.active.has(keyOf(repo, issue)),
    restBudgetUsd: restBudget,
    rerun: (req) => requestCiRerun(d.rerun, d.rerunRt, req),
    notice,
    startFix,
  };
}

class Skip extends Error {}

/**
 * Recovery (F-18): Ein Issue steht in `working` oder `accepting`, der neueste Versuch hat kein Ende-Marker und es läuft keine Kette in
 * diesem Prozess. Dann ist der Versuch verloren (Neustart): `aborted:lost:<H>` und zurück nach `review`. Nie ein zweiter Start.
 * Gibt `true` zurück, wenn das Issue dadurch behandelt wurde (der bestehende Ablauf darf es nicht anfassen).
 */
export async function recoverLostAttempt(d: LiveDeps, rt: LiveRuntime, p: { repo: string; issue: number; comments: readonly CiComment[]; status: string }): Promise<boolean> {
  if (p.status !== "working" && p.status !== "accepting") return false;
  if (rt.active.has(`${p.repo}#${p.issue}`)) return true; // läuft noch: nichts anfassen
  const st = deriveCiMarkerState(p.comments, d.roles);
  if (!st.openAttempt) return false; // kein Versuch der Kette: der bestehende Ablauf ist zuständig
  const sha = st.openAttempt.sha;
  const body = hostCommentBody({
    stage: STAGE, ciMarkers: [{ kind: "aborted", reason: "lost", sha }],
    heading: `### ⛔ CI-Selbstkorrektur: Versuch ${st.openAttempt.n} verloren auf ${sha7(sha)}`,
    text: `${ABORT_TEXT.lost} Die Factory startet ihn nicht erneut. Kommentiere, wenn sie es neu versuchen soll.`,
  });
  await d.postComment(p.repo, p.issue, STAGE, body);
  await d.setStage(p.repo, p.issue, "review");
  d.log("ci:attempt-lost", { repo: p.repo, issue: p.issue, n: st.openAttempt.n, head: sha });
  return true;
}
