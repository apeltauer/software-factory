// Automatische CI-Selbstkorrektur: CI-Rerun (Arbeitspaket 5, Abschnitt 6.4, F-05, F-05.1).
// Spezifikation: Management-Repo, docs/specs/automatische-ci-selbstkorrektur.md (Issue #71).
//
// Vor dem ersten `ci-fix` für H führt der Runner HÖCHSTENS EINMAL je H `gh run rerun --failed` aus. Der Rerun zählt nicht als
// Versuch. Dieses Modul wird erst von der Stufe `on` aufgerufen, die noch nicht aktiviert ist; `tickRepo` ruft es heute nicht auf.
//
// Höchstens einmal, auch nach einem Neustart: Der Marker `rerun:<H>:<runId>:<runAttempt>` wird zuerst geschrieben (er ist die
// dauerhafte Sperre), erst danach wird der Rerun angefordert. Ein Absturz dazwischen kostet im schlimmsten Fall den Rerun,
// nie einen zweiten. Schlägt die Anforderung selbst fehl, bleibt der Marker stehen: Es gibt keinen automatischen zweiten Versuch.
//
// Fail-closed: Jeder Fehler VOR dem Marker (Lesen von Issue, PR, Check-Runs, Workflow-Lauf) ergibt keinen Rerun und keinen Marker.

import { deriveCiMarkerState, formatCiMarker, type CiComment, type CommentRoles } from "./ci-markers.ts";
import { evaluateCiRequired, parseActionsUrl } from "./ci-status.ts";
import { fetchOpenPr, isHumanCommentOpen, isRateLimitError, parseJson, CiUnknown, type CiGh } from "./ci-review.ts";

const SHA_RE = /^[0-9a-f]{40}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type RerunDeps = {
  gh: CiGh;
  log: (event: string, data?: Record<string, unknown>) => void;
  roles: CommentRoles;
  /** Schreibt einen Issue-Kommentar mit Standardmarker `<!-- software-factory:<stage> -->` */
  postComment: (repo: string, issue: number, stage: string, text: string) => Promise<void>;
};

/** Flüchtiger Schutz gegen gleichzeitige und wiederholte Aufrufe im selben Prozess (zusätzlich zum Marker im Issue) */
export type RerunRuntime = { claimed: Set<string> };
export const createRerunRuntime = (): RerunRuntime => ({ claimed: new Set() });

export type RerunRequest = { repo: string; issue: number; head: string; runId: string };

export type RerunOutcome =
  | { outcome: "requested"; runAttempt: number }
  | { outcome: "skipped"; reason: string }
  | { outcome: "unknown"; reason: string; markerWritten: boolean }
  | { outcome: "paused"; markerWritten: boolean };

const skipped = (reason: string): RerunOutcome => ({ outcome: "skipped", reason });

/**
 * Führt den einen Rerun für H aus, wenn alle Voraussetzungen jetzt noch gelten. Wirft nie.
 * `runId` ist der Workflow-Lauf, aus dem `ci-required` auf H stammt.
 */
export async function requestCiRerun(deps: RerunDeps, rt: RerunRuntime, req: RerunRequest): Promise<RerunOutcome> {
  const { repo, issue, head, runId } = req;
  if (!SHA_RE.test(String(head)) || !/^[1-9][0-9]{0,19}$/.test(String(runId)) || !Number.isInteger(issue) || issue <= 0 || typeof repo !== "string" || repo === "") {
    return skipped("ungültige Eingabe");
  }
  // Sperre im Speicher, bevor irgendein `await` stattfindet: Zwei gleichzeitige Aufrufe können nicht beide weiterlaufen.
  const key = `${repo}#${issue}@${head}`;
  if (rt.claimed.has(key)) return skipped("für diesen Head bereits angefordert oder in Arbeit");
  rt.claimed.add(key);

  let markerWritten = false;
  try {
    // 1. Frisch lesen: Status, Kommentare, Marker
    const fresh = parseJson(await deps.gh(["issue", "view", String(issue), "-R", repo, "--json", "comments,labels"]), "Issue");
    if (!isObj(fresh) || !Array.isArray(fresh.comments) || !Array.isArray(fresh.labels)) throw new CiUnknown("Issue-Antwort unvollständig");
    if (!fresh.labels.filter(isObj).some((l) => l.name === "factory:review")) { rt.claimed.delete(key); return skipped("Status ist nicht mehr review"); }
    const comments = fresh.comments as CiComment[];
    if (isHumanCommentOpen(comments, deps.roles)) { rt.claimed.delete(key); return skipped("menschlicher Kommentar offen"); }
    const state = deriveCiMarkerState(comments, deps.roles, head);
    if (state.rerunDoneForHead) return skipped("für diesen Head wurde bereits ein Rerun durchgeführt"); // Sperre bleibt
    if (state.blockedByMarker) { rt.claimed.delete(key); return skipped("exhausted oder aborted"); }

    // 2. PR offen, kein Draft, Head ist H (kein Rerun für eine veraltete SHA)
    const pr = await fetchOpenPr(deps, repo, issue);
    if (!pr || pr.draft) { rt.claimed.delete(key); return skipped("PR nicht offen oder Draft"); }
    if (pr.head !== head) { rt.claimed.delete(key); return skipped("Head hat sich geändert (veraltete SHA)"); }

    // 3. ci-required auf H ist weiterhin rot (failure) und stammt aus diesem Lauf
    const checks = parseJson(await deps.gh(["api", `repos/${repo}/commits/${head}/check-runs?per_page=100`]), "Check-Runs");
    if (!isObj(checks) || !Array.isArray(checks.check_runs)) throw new CiUnknown("Check-Runs: Antwort ohne Liste");
    if (typeof checks.total_count === "number" && checks.total_count > checks.check_runs.length) throw new CiUnknown("Check-Runs: Liste unvollständig");
    const check = evaluateCiRequired(checks.check_runs, head);
    if (check.state !== "red") { rt.claimed.delete(key); return skipped(`ci-required ist nicht mehr rot (${check.state})`); }
    const parsed = parseActionsUrl(check.run?.detailsUrl);
    if (!parsed || parsed.runId !== runId || `${parsed.owner}/${parsed.repo}`.toLowerCase() !== repo.toLowerCase()) {
      rt.claimed.delete(key);
      return skipped("ci-required stammt nicht aus dem erwarteten Lauf");
    }

    // 4. Der Workflow-Lauf selbst: gehört zu H, ist beendet, Konklusion failure; aktueller Versuch für den Marker
    const run = parseJson(await deps.gh(["api", `repos/${repo}/actions/runs/${runId}`]), "Workflow-Lauf");
    if (!isObj(run) || typeof run.run_attempt !== "number" || !Number.isInteger(run.run_attempt) || run.run_attempt < 1) throw new CiUnknown("Workflow-Lauf ohne run_attempt");
    if (run.head_sha !== head) { rt.claimed.delete(key); return skipped("Workflow-Lauf gehört nicht zu H"); }
    if (run.status !== "completed" || run.conclusion !== "failure") { rt.claimed.delete(key); return skipped("Workflow-Lauf ist nicht mit failure beendet"); }
    const runAttempt = run.run_attempt;

    // 5. Dauerhafte Sperre zuerst: der Marker. Kommt er nicht an, gibt es keinen Rerun.
    const marker = formatCiMarker({ kind: "rerun", sha: head, runId, runAttempt });
    await deps.postComment(repo, issue, "review:notice",
      `${marker}\n### 🔁 CI wird wiederholt\n\n\`ci-required\` ist auf \`${head.slice(0, 12)}\` fehlgeschlagen. Die Factory wiederholt einmal die fehlgeschlagenen Jobs (Lauf ${runId}, Versuch ${runAttempt}), bevor sie selbst etwas ändert. Das zählt nicht als Korrekturversuch.`);
    markerWritten = true;

    // 6. Der Rerun selbst, genau einmal
    await deps.gh(["run", "rerun", runId, "--failed", "-R", repo]);
    deps.log("ci:rerun", { repo, issue, head, runId, runAttempt });
    return { outcome: "requested", runAttempt };
  } catch (e) {
    if (!markerWritten) rt.claimed.delete(key); // nichts passiert: der nächste Tick darf es erneut versuchen
    const reason = e instanceof CiUnknown ? e.message : String(e);
    deps.log("ci:rerun-error", { repo, issue, head, runId, markerWritten, error: reason.slice(0, 300) });
    if (isRateLimitError(e)) return { outcome: "paused", markerWritten };
    return { outcome: "unknown", reason, markerWritten };
  }
}
