#!/usr/bin/env bash
# Startet einen Factory-Job: Repo holen, Branch auschecken, Claude Code mit Playbook laufen lassen.
# Erwartet: REPO, ISSUE, BRANCH, MODEL, WORKFLOW, GH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN (oder ANTHROPIC_API_KEY)
# und /work/prompt.md (vom Runner geschrieben).
set -euo pipefail

log() { echo "[factory] $*"; }

: "${REPO:?}" "${ISSUE:?}" "${BRANCH:?}"
# REPO ist das Repository mit dem Code (Branch, Pull Request). Das Issue liegt standardmäßig dort, bei einem Ziel-Repository im Issue-Repository.
ISSUE_REPO="${ISSUE_REPO:-$REPO}"
if [ "$ISSUE_REPO" = "$REPO" ]; then ISSUE_REF="#$ISSUE"; ISSUE_REPO_PREFIX=""; else ISSUE_REF="$ISSUE_REPO#$ISSUE"; ISSUE_REPO_PREFIX="$ISSUE_REPO"; fi
MODEL="${MODEL:-opus}"
export PHASE="${PHASE:-build}"   # check = prüfen, build = entwickeln, accept = unabhängige Abnahme
WORKFLOW="${WORKFLOW:-starter-kit}"
# --- GUARDED BEGIN ---
# Geschützte Kette (CI-Selbstkorrektur, Issue #71, Abschnitt 7.3 und 8): kein GitHub-Zugang, genau ein claude-Aufruf, Ergebnis nur als Dateien.
# Der Pfad ohne GUARDED=1 (alles unterhalb dieses Blocks) ist unverändert.
if [ "${GUARDED:-}" = "1" ]; then
  FH="${FACTORY_HOME:-/factory}"          # Werkzeuge, Playbooks, Workflows
  W="${FACTORY_WORK_DIR:-/work}"          # frischer Klon des Hosts; das Verzeichnis selbst ist das Repo
  OUTDIR="$W/.factory/out"
  cd "$W"
  # S-16 Nachweis 2: erste Zeile auf stdout, vor jeder anderen Ausgabe und vor dem claude-Aufruf
  HEAD_SHA=$(git rev-parse HEAD) && TREE_SHA=$(git rev-parse 'HEAD^{tree}') || { echo "[factory] git rev-parse fehlgeschlagen" >&2; exit 3; }
  echo "SF-ATTEST start head=$HEAD_SHA tree=$TREE_SHA"
  mkdir -p "$OUTDIR" || exit 3
  [ -f "$W/.factory/in/run.json" ] || { log "run.json fehlt"; exit 3; }
  RUN_PHASE=$(jq -r '.phase // empty' "$W/.factory/in/run.json"); RUN_BASE=$(jq -r '.base // empty' "$W/.factory/in/run.json")
  RUN_MODE=$(jq -r '.mode // empty' "$W/.factory/in/run.json"); BUDGET=$(jq -r '.budgetUsd // empty' "$W/.factory/in/run.json")
  [ "$RUN_PHASE" = "$PHASE" ] || { log "run.json passt nicht zur Phase"; exit 3; }
  case "$PHASE" in build|accept) ;; *) log "ungültige Phase $PHASE"; exit 3 ;; esac
  case "$RUN_MODE" in ci-fix|rework|accept) ;; *) log "ungültiger Modus $RUN_MODE"; exit 3 ;; esac
  case "$BUDGET" in ''|*[!0-9.]*) log "ungültiges Budget"; exit 3 ;; esac
  # L-12: ohne --max-budget-usd gibt es keinen Aufruf
  claude --help 2>&1 | grep -q -- '--max-budget-usd' || { log "claude kennt --max-budget-usd nicht: kein Aufruf"; exit 4; }

  mkdir -p "$HOME/.claude/skills"
  [ -d "$FH/workflows/$WORKFLOW/skills" ] && cp -r "$FH/workflows/$WORKFLOW/skills/." "$HOME/.claude/skills/"
  export GIT_AUTHOR_NAME="Software Factory" GIT_AUTHOR_EMAIL="software-factory@users.noreply.github.com"
  export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
  export FACTORY_REPORT_MODE=file FACTORY_REPORT_FILE="$OUTDIR/result.json" FACTORY_WORK="$W" FACTORY_DEFAULT_BRANCH="${FACTORY_DEFAULT_BRANCH:-main}"

  if [ -f .factory/setup.json ]; then
    INSTALL=$(jq -r '.install // empty' .factory/setup.json)
    [ -n "$INSTALL" ] && { bash -lc "$INSTALL" > "$OUTDIR/setup.log" 2>&1 || log "Setup fehlgeschlagen, siehe setup.log"; }
  fi

  PLAYBOOK="$FH/workflows/guarded/playbook.md"
  STEP="$FH/workflows/guarded/steps/$RUN_MODE.md"
  [ -f "$PLAYBOOK" ] && [ -f "$STEP" ] || { log "geschützte Anweisungen fehlen"; exit 3; }
  PROMPT="$(cat "$W/.factory/in/task.md")

$(sed -e 's/\$ISSUE/'"$ISSUE"'/g' "$STEP")"

  : > "$OUTDIR/claude.jsonl"
  set +e
  # L-06: genau ein Aufruf
  claude -p "$PROMPT" \
    --append-system-prompt-file "$PLAYBOOK" \
    --add-dir "$FH/workflows" \
    --model "$MODEL" \
    --max-budget-usd "$BUDGET" \
    --dangerously-skip-permissions \
    --output-format stream-json --verbose \
    > "$OUTDIR/claude.jsonl" 2> "$OUTDIR/claude.err" < /dev/null
  CODE=$?
  set -e
  log "Claude Code beendet mit Exit-Code $CODE"

  # Übergabe (Abschnitt 8.3, Schritt 3): Bundle base..HEAD, nur im Bau. Der Host behandelt es als nicht vertrauenswürdig.
  if [ "$PHASE" = "build" ] && [ -n "$RUN_BASE" ]; then
    git bundle create "$OUTDIR/candidate.bundle" "factory/$ISSUE" "^$RUN_BASE" >/dev/null 2>&1 || log "kein Bundle (keine neuen Commits?)"
  fi
  # Ergebnis-Ereignisse nur als zweite Angabe (L-11), nie als Beleg
  grep '"type":"result"' "$OUTDIR/claude.jsonl" 2>/dev/null | tail -n 3 || true
  exit $CODE
fi
# --- GUARDED END ---

# Workflow-Skills als Nutzer-Skills bereitstellen (landen nicht im Ziel-Repo)
mkdir -p "$HOME/.claude/skills"
if [ -d "/factory/workflows/$WORKFLOW/skills" ]; then
  cp -r "/factory/workflows/$WORKFLOW/skills/." "$HOME/.claude/skills/"
fi

gh auth setup-git >/dev/null
GH_LOGIN=$(gh api user --jq .login)
GH_ID=$(gh api user --jq .id)
git config --global user.name "$GH_LOGIN (Software Factory)"
git config --global user.email "${GH_ID}+${GH_LOGIN}@users.noreply.github.com"
git config --global init.defaultBranch main

cd /work
if [ ! -d repo/.git ]; then
  log "Klone $REPO"
  gh repo clone "$REPO" repo -- --quiet
fi
cd repo
git fetch --quiet origin
DEFAULT_BRANCH=$(gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name)
if git ls-remote --exit-code --heads origin "$BRANCH" >/dev/null 2>&1; then
  git checkout --quiet -B "$BRANCH" "origin/$BRANCH"
  # Die Abnahme startet immer mit genau dem gepushten Stand, ohne Reste früherer Läufe
  if [ "$PHASE" = "accept" ]; then git reset --quiet --hard "origin/$BRANCH" && git clean -ffdxq; fi
else
  git checkout --quiet -B "$BRANCH" "origin/$DEFAULT_BRANCH"
fi

# Abhängigkeiten installieren (zum Entwickeln und für die Abnahme nötig)
if [ "$PHASE" != "check" ] && [ -f .factory/setup.json ]; then
  INSTALL=$(jq -r '.install // empty' .factory/setup.json)
  if [ -n "$INSTALL" ]; then
    log "Setup: $INSTALL"
    bash -lc "$INSTALL" > /work/setup.log 2>&1 || log "Setup fehlgeschlagen (siehe /work/setup.log), der Agent kümmert sich"
  fi
fi

export FACTORY_DEFAULT_BRANCH="$DEFAULT_BRANCH"
MODE="${MODE:-new}"

# Playbook: eigenes pro Workflow, sonst das allgemeine
PLAYBOOK="/factory/workflows/$WORKFLOW/playbook.md"
[ -f "$PLAYBOOK" ] || PLAYBOOK=/factory/playbook.md

# Ein Claude-Code-Aufruf. Alle Aufrufe eines Laufs landen hintereinander in /work/claude.jsonl.
run_claude() {
  claude -p "$1" \
    --append-system-prompt-file "$PLAYBOOK" \
    --add-dir "/factory/workflows" \
    --model "$MODEL" \
    --dangerously-skip-permissions \
    --output-format stream-json --verbose \
    >> /work/claude.jsonl 2>> /work/claude.err < /dev/null
}

# Hat der Agent schon einen Endstand gemeldet (Rückfrage, Fehlschlag …)? Dann keinen weiteren Schritt starten.
reported_end() {
  local st; st=$(jq -r '.status // empty' /work/status.json 2>/dev/null || true)
  case "$st" in question|failed|rejected|approved|accepting|review) return 0 ;; esac
  return 1
}

# #175 (E-3.2): Nach erfolgreichem /to-tickets die erzeugten Tickets als genau eine Zeile melden.
# Quelle ist die strukturierte JSON-Abfrage der Sub-Issues (number/title), nie eine Textableitung aus
# Ausgaben, Commits oder Branches. Grenzen aus E-1: höchstens 100 Tickets, Titel 1–120 Zeichen,
# number Integer ≥ 1, Zeile ≤ 4096 Bytes. Fehler der Abfrage schreiben keine Zeile („nicht gemeldet“)
# und lassen den Job nie scheitern.
write_tickets_created() {
  local issue=$1 repo=$2 dir="${3:-${FACTORY_WORK:-/work}}"
  local query='[.subIssues.nodes // [] | .[] | select((.number|type)=="number" and (.number|floor)==.number and .number>=1) | {number: .number, title: ((.title // "")|tostring)} | select(.title != "") | .title |= .[0:120]] | .[0:100]'
  local raw total
  if ! raw=$(gh issue view "$issue" -R "$repo" --json subIssues --jq "$query" 2>/dev/null); then
    log "Ticketliste nicht gemeldet: subIssues-Abfrage fehlgeschlagen"
    return 0
  fi
  if [ -z "$raw" ]; then
    log "Ticketliste nicht gemeldet: leere Abfrage"
    return 0
  fi
  if ! jq -e 'type == "array"' >/dev/null 2>&1 <<<"$raw" || ! total=$(jq 'length' <<<"$raw" 2>/dev/null); then
    log "Ticketliste nicht gemeldet: ungültige Abfrageausgabe"
    return 0
  fi
  case "$total" in
    ''|*[!0-9]*) log "Ticketliste nicht gemeldet: ungültige Abfrageausgabe"; return 0 ;;
  esac
  if [ "$total" -eq 0 ]; then
    log "Ticketliste nicht gemeldet: keine Tickets"
    return 0
  fi
  local written_at line
  if ! written_at=$(date -u +%Y-%m-%dT%H:%M:%SZ); then
    log "Ticketliste nicht gemeldet: Zeitstempel fehlgeschlagen"
    return 0
  fi
  line=$(jq -c --arg at "$written_at" '{kind:"tickets_created", written_at:$at, tickets:.}' <<<"$raw" 2>/dev/null) || {
    log "Ticketliste nicht gemeldet: Zeile konnte nicht gebaut werden"; return 0;
  }
  # 4096-Byte-Grenze der Quelle: Tickets von hinten kürzen, bis die Zeile passt (weiter schema-gültig).
  while [ "$total" -gt 0 ] && [ "$(printf '%s' "$line" | wc -c)" -gt 4096 ]; do
    total=$((total - 1))
    line=$(jq -c --arg at "$written_at" --argjson n "$total" '{kind:"tickets_created", written_at:$at, tickets:(.[0:$n])}' <<<"$raw" 2>/dev/null) || {
      log "Ticketliste nicht gemeldet: Zeile konnte nicht gekürzt werden"; return 0;
    }
  done
  if [ "$total" -eq 0 ] || [ "$(printf '%s' "$line" | wc -c)" -gt 4096 ]; then
    log "Ticketliste nicht gemeldet: Zeile überschreitet 4096 Bytes"
    return 0
  fi
  # Wie factory-report: das Verzeichnis kann fehlen (z. B. eigener FACTORY_WORK); ein Fehler schreibt keine Zeile.
  if ! mkdir -p "$dir" 2>/dev/null; then
    log "Ticketliste nicht gemeldet: Verzeichnis nicht anlegbar"
    return 0
  fi
  if ! printf '%s\n' "$line" >> "$dir/factory-events.jsonl" 2>/dev/null; then
    log "Ticketliste nicht gemeldet: Datei nicht schreibbar"
    return 0
  fi
  log "Ticketliste gemeldet: $total Tickets"
  return 0
}

# Zeile nur nach erfolgreichem /to-tickets (CODE 0) und ohne gemeldeten Endstand (Rückfrage/Fehler).
# Im geschützten Pfad (GUARDED=1/Dateimodus) gibt es keinen gh-Aufruf und keine Zeile (#175).
maybe_write_tickets_created() {
  local code=$1
  [ "${FACTORY_REPORT_MODE:-}" = file ] && return 0
  if [ "$code" -ne 0 ]; then return 0; fi
  if reported_end; then return 0; fi
  write_tickets_created "$2" "$3" "${4:-${FACTORY_WORK:-/work}}"
}

# Anweisungen eines Schritts mit den Werten dieses Laufs
step_text() { sed -e 's/\$FACTORY_DEFAULT_BRANCH/'"$DEFAULT_BRANCH"'/g' -e 's|\$ISSUE_REPO_PREFIX|'"$ISSUE_REPO_PREFIX"'|g' -e 's|#\$ISSUE|'"$ISSUE_REF"'|g' -e 's/\$ISSUE/'"$ISSUE"'/g' "/factory/workflows/$WORKFLOW/steps/$1.md"; }

: > /work/claude.jsonl; : > /work/claude.err
set +e
if [ "$WORKFLOW" = "pocock" ] && [ "$PHASE" = "build" ]; then
  # Matt Pococks Skills dürfen nur per /befehl gestartet werden: die Factory ruft sie nacheinander auf, jeder Schritt mit frischem Kontext.
  ISSUE_URL="https://github.com/$ISSUE_REPO/issues/$ISSUE"
  CODE=0
  if [ "$MODE" = "new" ] || [ "$MODE" = "retry" ]; then
    SUBS=$(gh issue view "$ISSUE" -R "$ISSUE_REPO" --json subIssues --jq '.subIssues.totalCount' 2>/dev/null || echo 0)
    if [ "${SUBS:-0}" = "0" ]; then
      log "Schritt 1: /to-tickets"
      factory-report architecture "Spec wird in Tickets zerlegt (/to-tickets)" >/dev/null
      run_claude "/to-tickets $ISSUE_URL

$(step_text to-tickets)

$(cat /work/prompt.md)"; CODE=$?
      # #175: Direkt nach dem erfolgreichen /to-tickets melden, bevor Schritt 2 startet. Nie im geschützten Pfad.
      maybe_write_tickets_created "$CODE" "$ISSUE" "$ISSUE_REPO" "${FACTORY_WORK:-/work}"
    fi
    if [ $CODE -eq 0 ] && ! reported_end; then
      log "Schritt 2: /implement-spec"
      factory-report implementing "Tickets werden umgesetzt (/implement-spec)" >/dev/null
      run_claude "/implement-spec $ISSUE_URL

$(step_text implement-spec)

$(cat /work/prompt.md)"; CODE=$?
    fi
  else
    log "Schritt 2: /implement ($MODE)"
    factory-report implementing "Befunde bzw. Änderungswunsch werden umgesetzt (/implement)" >/dev/null
    run_claude "/implement $ISSUE_URL

$(step_text implement)

$(cat /work/prompt.md)"; CODE=$?
  fi
  if [ $CODE -eq 0 ] && ! reported_end; then
    log "Schritt 3: Abschluss"
    run_claude "$(cat /work/prompt.md)

$(step_text finish)"; CODE=$?
  fi
  # Eine Gesamtzeile für den Runner: Kosten, Schritte und Dauer aller Aufrufe zusammen
  jq -s -c '[.[] | select(.type == "result")] | {type: "result", subtype: "factory-total",
      is_error: (map(.is_error // false) | any), num_turns: (map(.num_turns // 0) | add // 0),
      duration_ms: (map(.duration_ms // 0) | add // 0), total_cost_usd: (map(.total_cost_usd // 0) | add // 0),
      result: (last.result // "")}' /work/claude.jsonl >> /work/claude.jsonl 2>/dev/null
else
  log "Starte Claude Code ($MODEL, Phase: $PHASE, Workflow: $WORKFLOW) für $ISSUE_REPO#$ISSUE auf $BRANCH in $REPO"
  run_claude "$(cat /work/prompt.md)"; CODE=$?
fi
set -e
log "Claude Code beendet mit Exit-Code $CODE"
tail -n 1 /work/claude.jsonl | jq -r '"Ergebnis: " + ((.result // "-") | tostring | .[0:500])' 2>/dev/null || true
exit $CODE
