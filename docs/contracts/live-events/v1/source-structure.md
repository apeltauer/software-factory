# Strukturbefund der Quelle `claude.jsonl` (bereinigt)

> **Zweck:** Verbindliche, bereinigte Beschreibung der **tatsächlich beobachteten** Zeilenstruktur der Engine-Quelle. Grundlage für den [Ereignisvertrag v1.0](../../../specs/live-events-v1.md) und den Testkorpus von E-1 (#75). **Enthält nur Schlüsselnamen, Werttypen, Formate, Häufigkeiten und Größen. Keine Prompts, Antworten, Befehle, Pfade, Dateiinhalte, Werkzeugeingaben oder Geheimnisse.**

## 1. Herkunft und Grenzen des Befunds

| Angabe | Wert |
|---|---|
| Erhoben am | 2026-12-09, **nur lesend**, auf dem Factory-VPS (Engine-Stand `f788896`) |
| Werkzeug | Strukturblock `block_struct.sh` (Python, nur Schlüsselpfade, Typen, Formate und feste Vokabulare; Maskierung bekannter Geheimnismuster) |
| Umfang | 7 Dateien `claude.jsonl` (die neuesten), **12 237 Zeilen**, höchstens 4 000 Zeilen je Datei gelesen |
| Fehler | 0 nicht parsebare Zeilen, 0 Nicht-Objekte, 0 Zeilen über 4 MB |
| Modelle | `deepseek/deepseek-v4.1-flash-1017` (616 Assistant-Zeilen, 6 Dateien) und `claude-opus-5-5` (5 Assistant-Zeilen, 1 Datei) |

**Was der Befund nicht enthält:** Werte (Tokenzahlen, `subagent_type`, `status` außer den festen Vokabularen, Zeitstempelformat, Fehlertexte) und Zeilen, die in diesen 7 Dateien nicht vorkamen (siehe Abschnitt 8). Alles Weitere ist **nicht beobachtet** und im Vertrag mit Status **O** vorläufig.

Kennungen wie im Vertrag: **B** = in diesem Befund beobachtet. Nicht beobachtetes wird nicht als beobachtet geführt.

## 2. Zeilenarten (`type`/`subtype`)

| Art | Zeilen | Median (Bytes) | Maximum (Bytes) |
|---|---:|---:|---:|
| `system/thinking_tokens` | 11 015 | 194 | 197 |
| `assistant` | 621 | 1 115 | 12 181 |
| `user` | 386 | 3 266 | 58 700 |
| `system/task_started` | 54 | 383 | 2 693 |
| `system/task_notification` | 51 | 395 | 3 389 |
| `system/task_progress` | 51 | 465 | 528 |
| `tool_progress` (ohne `subtype`) | 37 | 372 | 412 |
| `system/init` | 7 | 4 174 | 4 174 |
| `system/background_tasks_changed` | 6 | 372 | 535 |
| `system/task_updated` | 4 | 289 | 297 |
| `system/vcs_state_changed` | 2 | 243 | 243 |
| `system/code_change_published` | 1 | 366 | 366 |
| `rate_limit_event` (ohne `subtype`) | 1 | 513 | 513 |
| `result/success` | 1 | 3 021 | 3 021 |

- **90 % der Zeilen sind `system/thinking_tokens`** (11 015 von 12 237). Das bestimmt Volumen und Aufbereitung (Abschnitt 4.6).
- Die größte beobachtete Zeile ist 58 700 Bytes (`user`, Werkzeugergebnis). Eine Zeile über 64 KB wurde in diesen 7 Dateien **nicht** beobachtet; sie gilt aus der früheren Diagnose (Zusammenfassung) weiter als vorkommend.

## 3. Reihenfolge

- Erste Zeile jeder Datei: `system/init` (7 von 7). **Je Datei genau ein `system/init` und genau eine `session_id`** (B). Mehrere Aufrufe je Datei (`invocation_no` > 1) wurden **nicht** beobachtet; sie folgen aus dem Quelltext der Engine (Q) und bleiben im Korpus synthetisch.
- Letzte Zeile je Datei: `system/thinking_tokens` (3), `user` (1), `tool_progress` (1), `assistant` (1), `result/success` (1). **Nur 1 von 7 Dateien hat eine `result`-Zeile.** Ob die anderen laufende oder abgebrochene Läufe sind, ist aus der Struktur nicht erkennbar. **Fehlendes `result` ist daher ein normaler Zustand**, kein Fehler.
- Häufigste Folgen: `thinking_tokens`→`thinking_tokens` (10 778), `assistant`→`assistant` (288), `assistant`→`user` (265), `thinking_tokens`→`assistant` (232), `user`→`thinking_tokens` (228).
- **53 Zeitstempel-Rücksprünge** in Dateireihenfolge (Auswertung über `timestamp` bzw. `written_at`, je nach Zeilenart gemischt). Siehe 4.5.

## 4. Befunde zu den Besonderheiten

### 4.1 Unterschiedliche Modell- und Providerformate

- `assistant.message.model` und `system/init.model`: zwei Modelle, siehe Abschnitt 1.
- `assistant.message.provider` (Zeichenkette) steht auf **616 von 621** Assistant-Zeilen (DeepSeek/OpenRouter), nicht auf den 5 Claude-Zeilen. Das ist die einzige ausdrückliche Providerangabe im Stream (Wert nicht erhoben). Sie wird als `provider_reported` übernommen, **nie** aus dem Modellnamen abgeleitet.
- `message.usage` hat je nach Modell unterschiedliche Form: bei den 616 DeepSeek-Zeilen sind `cache_creation`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `inference_geo`, `output_tokens_details`, `server_tool_use` **`null`**; bei den 5 Claude-Zeilen sind `cache_creation` (mit `ephemeral_1h_input_tokens`, `ephemeral_5m_input_tokens`), `cache_creation_input_tokens`, `cache_read_input_tokens` und `inference_geo` belegt. `input_tokens` und `output_tokens` stehen auf **allen** 621 Zeilen als Ganzzahl.
- Nur 5 Claude-Zeilen tragen `message.input_transformations` (Container) und `message.diagnostics` (null). Beides wird nicht übernommen.
- Das Ergebnis (`result`) führt `modelUsage` **je Modell** (Schlüssel = Modellname, enthält Punkte und Schrägstriche) mit `inputTokens`, `outputTokens`, `cacheReadInputTokens`, `thinkingTokens`, `webSearchRequests`, `costUSD`, `costBasis`, `canonicalModel`, `contextWindow`, `maxOutputTokens`, `provider`. Zusätzlich `model_usage_since_last_result` gleicher Form.

### 4.2 Wiederholte Nachrichten (eine Anfrage, mehrere Zeilen)

- Jede `assistant`-Zeile enthält **genau einen** Inhaltsblock: 3 × `text`, 232 × `thinking`, 386 × `tool_use` = 621 Zeilen (B). Eine Modellantwort (`message.id`) besteht deshalb aus **mehreren Zeilen mit gleicher `message.id` und gleichem `request_id`**. Jede Zeile trägt einen eigenen `usage`-Container.
- Folgen für den Vertrag: (a) `message_id` ist **nicht** je Zeile eindeutig; die Anfrage ist je `(run_id, invocation_no, message_id)` zu führen; (b) `usage` darf über Zeilen derselben `message_id` **nicht addiert** werden (Doppelzählung); die letzte Zeile gewinnt; (c) „text“-Blöcke sind selten (3 von 621), die meisten Antworten bestehen nur aus `thinking` und `tool_use`; ein `agent.message` darf deshalb **nicht** vom Vorhandensein eines Textblocks abhängen.
- `stop_reason`, `stop_sequence`, `stop_details`, `context_management`, `container` sind auf **allen** Assistant-Zeilen `null`. Ein Stoppgrund steht erst im `result` (`stop_reason`, `terminal_reason`).

### 4.3 Fehlende oder optionale Tokenwerte

- Tokenzähler sind strukturell vorhanden (Ganzzahlen), die Werte wurden **nicht** erhoben. Die frühere Diagnose meldete bei DeepSeek **keine verwertbaren Tokenzahlen**: ein vorhandenes Feld heißt also **nicht**, dass die Zahl belegt ist. Eine Ausgabe `0` bei einer echten Antwort ist **nicht verfügbar**, nicht „null Verbrauch“ (Regel im Vertrag, Abschnitt 11.4, Status O bis zur Wertprüfung).
- Optional (Auftreten): `cache_*` (nur 5 Zeilen), `usage.service_tier` (125 Zeilen, Wert `standard`), `usage.speed` (621, Zeichenkette), `usage.inference_geo` (5).
- `system/thinking_tokens`: `estimated_tokens`, `estimated_tokens_delta` (beide Ganzzahl, geschätzt).
- `system/task_progress.usage` und `system/task_notification.usage`: `duration_ms`, `tool_uses`, `total_tokens` (Ganzzahlen; bei `task_notification` nur 1 von 51 Zeilen).

### 4.4 Unteragenten

- Unteragent-Zeilen sind **`assistant`/`user`-Zeilen mit `agent_id` (17 Hexzeichen) und `parent_tool_use_id` (Zeichenkette)**: 51 von 621 Assistant-Zeilen, 53 von 386 User-Zeilen. **Beide Felder stehen immer gemeinsam.** Dieselben Zeilen tragen `subagent_type` und `task_description` (Freitext, **Inhalt**).
- Hauptagent-Zeilen (`assistant`/`user`) haben **`parent_tool_use_id` ausdrücklich als `null`** (570 von 621, 333 von 386) und kein `agent_id`. Der ausdrückliche `null` ist der Beleg für „Hauptagent“; eine **fehlende** Angabe belegt nichts.
- `system/*`-Zeilen und `system/thinking_tokens` tragen **weder `agent_id` noch `parent_tool_use_id`**: Sie sind **nicht einer Agenteninstanz zuordenbar** (Vertrag: `unattributed`, nie `main`). `tool_progress` und `task_progress` tragen `parent_tool_use_id` bzw. `tool_use_id`.
- Aufgabenzeilen: `task_started` 54, `task_progress` 51, `task_notification` 51 (`status` = `completed` 49, `failed` 2), `task_updated` 4 (`patch.status` = `completed` 3). Feld **`run_id` in diesen Zeilen ist die Aufgaben-Laufkennung von Claude Code und hat nichts mit dem Factory-`run_id` zu tun**; sie darf nicht in `run_id` landen.
- Verknüpfung Aufgabe ↔ Unteragent: `task_progress.tool_use_id` hat dieselben Formate und Häufigkeiten wie `parent_tool_use_id` der Unteragent-Zeilen (27 und 24); dass beide **gleich** sind, ist **nicht belegt** (Status O). `task_started.tool_use_id` hat teils ein anderes Format.

### 4.5 Zeitstempel und Rücksprünge

| Quelle | `timestamp` | `written_at` | beides fehlt |
|---|---|---|---|
| `assistant`, `user` | alle (621, 386) | – | – |
| `system/init`, `task_*`, `background_tasks_changed`, `vcs_state_changed`, `code_change_published`, `tool_progress`, `rate_limit_event`, `result` | – | alle | – |
| **`system/thinking_tokens`** | – | – | **alle 11 015** |

- Die 53 Rücksprünge entstehen, weil Zeilen mit `timestamp` und mit `written_at` in Dateireihenfolge gemischt sind und weil bei `thinking_tokens` jede Angabe fehlt. **Zeit ist nie Sortierkriterium**; die Dateireihenfolge gilt. Ein Rücksprung ist **kein Fehler**.
- Das Format der Zeitwerte (Zeichenkette) wurde nicht erhoben. Die Engine wandelt in RFC 3339 UTC; ist das nicht eindeutig möglich, **fehlt `occurred_at`** und die Zeile wird gezählt. Keine Schätzung, keine Übernahme aus Nachbarzeilen.

### 4.6 Volumen (`system/thinking_tokens`)

- 11 015 von 12 237 Zeilen, je 194 Bytes im Median, **ohne** Zeitangabe und **ohne** Agentenzuordnung. Einzeln als Ereignis ist das unverhältnismäßig (Spec 4.7: Ziel 200 Ereignisse je Minute). Der Vertrag erlaubt deshalb, **aufeinanderfolgende `thinking_tokens`-Zeilen zu einem `agent.thinking`-Ereignis zusammenzufassen** (`lines_coalesced`); die Summe von `estimated_tokens_delta` bleibt erhalten.
- Das Thinking-Ereignis trägt nie Text. Der Gedankentext (`message.content[thinking].thinking`) und `signature` werden **nie** übernommen; übernommen werden nur `thinking_duration_ms` und die Blockart.

### 4.7 Werkzeugkennungen (`tool_use_id`)

Beobachtete Formen (nur die häufigsten je Feld ausgewertet): `toolu_…` (Anthropic), `chatcmpl-…` (OpenRouter/DeepSeek), `call_…`, `call-…` (uuid-ähnlich); in `tool_progress` zusätzlich mit Endung (`…-<Buchstaben>-<Ziffer>`), teils über 48 Zeichen. **Kennungen sind undurchsichtig (opak) und anbieterabhängig; kein Präfix ist zugesichert.** Gültigkeitsmuster im Vertrag: `^[A-Za-z0-9_.:-]{1,128}$`. Eindeutigkeit gilt nur je `(run_id, invocation_no)`.

Weitere Formate: `message.id` = `msg_…`; `request_id` = `gen-<Ziffern>-<alphanumerisch>` (B, DeepSeek); `session_id` und `uuid` = UUID; `agent_id` = 17 Hexzeichen.

### 4.8 Fehlendes `result`

6 von 7 Dateien enden ohne `result`. Die Engine liest nur die letzte Zeile als Ergebnis (Q). Für den Vertrag folgt: `invocation.result` ist **optional**; Ende, Erfolg und Fehler eines Runs bestimmt der **Runner** (`run.finished`), nie das Vorhandensein einer `result`-Zeile. Eine synthetische Ergebniszeile (`factory-total`) wurde **nicht beobachtet** (Status O).

### 4.9 Provenienz und Geheimnisschutz

- Alle Zeilen von `claude.jsonl` sind **agentenbeschreibbar** und haben die Provenienz `agent_stream` (ADR 0017). Runner-eigene Fakten (Lebenszyklus, Exit-Code) stammen nie aus dieser Datei.
- **Dynamische Schlüssel mit Werkzeugkennungen** (`wire_ingest_context`, `wire_tool_inputs`: Schlüssel = `tool_use_id`, Unterfelder `cwd` und `command`) enthalten Verzeichnisse und Befehle. Sie sind **nie** zu übernehmen.
- Weitere nie zu übernehmende Felder: siehe Abschnitt 6.
- Der Befund selbst enthält keine Werte; Kennungen im Befund sind Formen, keine echten IDs.

## 5. Felder je Zeilenart und Behandlung

Behandlung: **M** = als Metadatum in ein Ereignis, **I** = Inhalt (nur Inhaltskanal, bereinigt), **K** = Kontrollwert (nur gespeichert und gekennzeichnet, nie verrechnet), **–** = nie übernommen.

### 5.1 `assistant` (621)

| Feld | Typ / Vorkommen | Behandlung |
|---|---|---|
| `type`, `uuid`, `session_id`, `timestamp` | str / uuid / uuid / str; alle 621 | M (`source_uuid`, `session_id`, `occurred_at`) |
| `message.id`, `request_id` | `msg_…`, `gen-…`; alle | M |
| `message.model`, `message.provider` | str; 621 / 616 | M (`model`, `provider_reported`) |
| `message.role`, `message.type` | `assistant`, `message` | – (Konstanten) |
| `message.content[text].text` | 3 | I (`message_text`) |
| `message.content[text].citations` | 1 Container | – |
| `message.content[thinking].thinking`, `.signature` | 232 | – (nie) |
| `message.content[thinking]` Blockart, `thinking_duration_ms` (int, 232), `thinking_display` (str, 232) | | M (nur `duration_ms`) |
| `message.content[tool_use].id`, `.name`, `.type`, `.caller.type` | 386 (`caller.type` = `direct`) | M (`tool_use_id`, `tool_name`) |
| `message.content[tool_use].input` | Container, 386 | I (`tool_input`) oder gesperrt; Inhalt nie in Metadaten |
| `message.usage.*` | siehe 4.3 | M (`usage_raw` nur numerisch), `usage_state` |
| `message.stop_reason` u. a. | immer `null` | M (`stop_reason`, wenn belegt) |
| `agent_id`, `parent_tool_use_id` | 51 / `null`:570, str:51 | M (`agent_instance_id`) |
| `subagent_type` (str, 51) | | M (≤ 60 Zeichen, `^[A-Za-z0-9_.:-]{1,60}$`; sonst verworfen) |
| `task_description` (str, 51) | | I (`task_description`) |
| `wire_ingest_context`, `wire_tool_inputs` | je 2 | **–** (Pfade, Befehle) |
| `message.container`, `context_management`, `diagnostics`, `input_transformations`, `stop_details`, `stop_sequence` | null bzw. Container | – |

### 5.2 `user` (386)

| Feld | Typ / Vorkommen | Behandlung |
|---|---|---|
| `type`, `uuid`, `session_id`, `timestamp`, `message.role` | alle | M |
| `message.content[text].text` | 3 | I (`prompt`) |
| `message.content[tool_result]` | 383 | M/I |
| ↳ `tool_use_id` | opak (4.7) | M |
| ↳ `is_error` (bool) | **nur 325 von 383** | M (fehlend = nicht gemeldet, **nicht** `false`) |
| ↳ `content` | meist Zeichenkette (382), einmal Liste mit `text` | I (`tool_output`) |
| `tool_use_result` (Container 319, Zeichenkette 13) | | **–** (Rohdaten der Werkzeuge) |
| `tool_result_meta[]` (383): `id`, `permission_decision.{decision, reason_type, source}`, `remedy.{kind, long_sleep}` (1) | | M (nur Zeichenketten-Vokabulare ≤ 40, sonst verworfen) |
| `isSynthetic` (bool, 1) | | M (`is_synthetic`) |
| `agent_id` (53), `parent_tool_use_id` (`null` 333, str 53), `subagent_type` (53), `task_description` (53) | | wie 5.1 |

### 5.3 `system/thinking_tokens` (11 015)

`estimated_tokens` (int), `estimated_tokens_delta` (int), `session_id` (uuid), `uuid`, `subtype`, `type`. **Kein** Zeitstempel, **keine** Agentenzuordnung. → M (`agent.thinking`, Zusammenfassung erlaubt).

### 5.4 `system/init` (7)

Übernommen: `model` (M, `model_reported`), `claude_code_version` (M), `session_id`, `uuid`, `written_at`. **Nie übernehmen:** `apiKeySource` (Hinweis auf die Anmeldeart), `permissionMode`, `cwd`, `original_cwd`, `memory_paths`, `messaging_socket_path`, `tools`, `mcp_servers`, `slash_commands`, `skills`, `agents`, `plugins`, `additional_directories`, `capabilities`, `terminal_slash_commands` (Umgebungs- und Pfadangaben).

### 5.5 `system/task_started` (54), `task_progress` (51), `task_notification` (51), `task_updated` (4), `background_tasks_changed` (6)

| Zeilenart | Übernommen (M) | Inhalt (I) | Nie |
|---|---|---|---|
| `task_started` | `task_id`, `tool_use_id`, `task_type`, `is_backgrounded`, `spawn_depth`, `subagent_type` | `description`, `prompt` | `run_id` (Claude-Aufgabenlauf, kein Factory-Run) |
| `task_progress` | `task_id`, `tool_use_id`, `last_tool_name`, `usage.{duration_ms, tool_uses, total_tokens}`, `subagent_type` | `description` | `run_id` |
| `task_notification` | `task_id`, `tool_use_id`, `status`, `duration_ms`, `usage` (1) | `summary` | `output_file` (Pfad), `run_id` |
| `task_updated` | `task_id`, `patch.status`, `patch.is_backgrounded` | – | `patch.end_time`, `run_id` |
| `background_tasks_changed` | nur `subtype` (`stream.other`) | `tasks[].description` | `tasks[]` übrige Felder |

### 5.6 `tool_progress` (37)

`tool_name` (str), `tool_use_id` (opak, mit Endung), `parent_tool_use_id`, `elapsed_time_seconds` (int), `heartbeat` (bool), `description` (str), `session_id`, `uuid`, `written_at`. → `stream.other` (Untertyp `tool_progress`) in Version 1.0; die Felder gehen nicht verloren, sobald ein eigener Typ eingeführt wird (Vorschlag in Abschnitt 7).

### 5.7 `rate_limit_event` (1), `system/vcs_state_changed` (2), `system/code_change_published` (1)

- `rate_limit_event`: `rate_limit_info.status` (Wert `allowed`, Aufzählung), `rateLimitType`, `resetsAt` (int), `isUsingOverage`, `overageStatus`, `unifiedWindows.{five_hour, seven_day}.{status, resetsAt, utilization (float)}`. **Eine tatsächliche Begrenzung (`status` ≠ `allowed`) wurde nicht beobachtet.** Version 1.0: `stream.other`.
- `vcs_state_changed`: `branch`, `cwd`, `kind`; `code_change_published`: `action`, `identifier`, `provider`, `repo`, `url` → Version 1.0: `stream.other`, **Felder nicht übernommen** (`cwd` Pfad; Rest nicht benötigt).

### 5.8 `result/success` (1)

| Feld | Behandlung |
|---|---|
| `subtype` (`success`), `is_error`, `terminal_reason` (`completed`), `stop_reason` (`end_turn`), `num_turns` | M (`num_turns` = **Kontrollwert**) |
| `duration_ms`, `duration_api_ms`, `time_to_request_ms`, `ttft_ms`, `first_content_frame_ms` | M (nur die beiden ersten) |
| `total_cost_usd`, `modelUsage.*.costUSD`, `model_usage_since_last_result.*.costUSD`, `costBasis` | **K** (Kontrollwert der Quelle, kein Kostenbetrag; nie addiert, nie als Kosten angezeigt) |
| `usage.*`, `modelUsage.*` (Token) | M (`usage_raw`, `model_usage`) numerisch |
| `usage.iterations[message].*` | M (numerische Anteile; Zusammenfassung erlaubt) |
| `permission_denials`, `subagent_stats.*`, `queued_turn_count`, `safety_stops`, `api_error_status`, `result_index` | – in 1.0 (nicht benötigt) |
| `result` (Zeichenkette, Endtext) | **I** → in 1.0 **nicht** übernommen (kein Inhaltskanal-Typ vorgesehen) |
| `session_id`, `uuid`, `written_at` | M |

### 5.9 Weitere Quellen (nur Schlüsselnamen)

| Quelle | Beobachtete Schlüssel | Anmerkung |
|---|---|---|
| `jobs/*/status.json` (3 Dateien) | `status`, `step`, `phase`, `summary`, `question`, `pr`, `unresolved`, `at` | `summary` und `question` = Freitext (**Inhalt**); `step`-Werte nicht erhoben |
| `jobs/*/factory-events.jsonl` | – (0 Dateien) | erwartungsgemäß; neu in E-3 |
| `runs/*.json` (32 Dateien) | `repo`, `issue`, `phase`, `mode`, `exitCode`, `status`, `problem`, `reported`, `result`, `turns`, `costUsd`, `errTail` | keine `runId`; `problem`, `reported`, `errTail` = Freitext (**Inhalt**) |
| `metrics.jsonl` (1 Datei, 32 Zeilen) | `t`, `repo`, `issue`, `phase`, `mode`, `status`, `exitCode`, `seconds`, `turns`, `costUsd`, `model` | keine `runId` (→ E-2) |

## 6. Nie zu übernehmende Felder (Pflichtliste für Korpus und Test)

`cwd`, `original_cwd`, `memory_paths`, `messaging_socket_path`, `tools`, `mcp_servers`, `slash_commands`, `skills`, `agents`, `plugins`, `additional_directories`, `capabilities`, `terminal_slash_commands`, `apiKeySource`, `wire_ingest_context`, `wire_tool_inputs`, `tool_use_result`, `output_file`, `thinking` (Text), `signature`, `result` (Endtext), `run_id` aus `task_*`-Zeilen, `patch.end_time`, `tasks[]` (außer `description` als Inhalt). Ein Golden-Ereignis des Korpus enthält keines dieser Felder und keinen Wert daraus.

## 7. Folgen und Vorschläge (keine Entscheidung dieses Dokuments)

1. **Anfrage ≠ Zeile:** Mehrere Assistant-Zeilen je `message_id` (4.2). Im Vertrag gelöst (letzte Zeile gewinnt, Zähleinheit je `message_id`).
2. **Nachweis je Agenteninstanz:** `thinking_tokens` (90 % der Zeilen) ist nicht zuordenbar. Der Nachweis zählt für den **Run**, nicht für eine Agenteninstanz. Folge für die Aktivitätsanzeige (Spec 6.6): Hauptagent-Aktivität kann nur aus Assistant-/User-/Task-Zeilen nachgewiesen werden. Das ist mit der Spezifikation vereinbar, sollte aber in M-3 beachtet werden.
3. **Vorschlag Version 1.1 (additiv, nicht in 1.0):** eigener Typ `agent.tool_progress` (aus `tool_progress`: `tool_use_id`, `tool_name`, `elapsed_time_seconds`, `heartbeat`) und `limit.status` (aus `rate_limit_event`: `status`, `resets_at`, Auslastung).
4. **Tokenwerte prüfen:** Eine Werteauswertung der Tokenfelder (ohne Inhalte) ist ein kleiner, eigener Nachweis (Status O) und für die Regel `usage_state` nötig.

## 8. Nicht beobachtet

`factory-events.jsonl`; synthetische Ergebniszeile `factory-total`; mehrere Aufrufe je Datei; Fehlerzeilen (Ratenbegrenzung mit `status` ≠ `allowed`, Nutzungslimit, Zeitüberschreitung, Verbindungsfehler); `result`-Zeilen mit `is_error: true` oder anderem `subtype`; Zeilen über 64 KB; Zeilenarten, die in diesen 7 Dateien nicht vorkamen. **Für diese Fälle enthält der Korpus synthetische Zeilen nach dem dokumentierten Format (Status D bzw. S), ausdrücklich nicht als beobachtet gekennzeichnet.**

## 9. Nachweisaufträge der Spezifikation (Stand nach diesem Befund)

| Nr | Frage | Ergebnis |
|---|---|---|
| N-1 | Turn-Grenze im Stream erkennbar? | **Nein.** Keine Zeile trägt eine Turn-Nummer oder -Grenze; `num_turns` steht nur im `result`. Folge: `turn_no` bleibt leer, „Nutzung je Turn“ = „nicht verfügbar“ |
| N-5 | Werkzeugfeld `description` brauchbar? | **Teilweise.** `tool_use.input` ist ein Container (Inhalt, nicht ausgewertet); `description` bei `tool_progress`/`task_*` vorhanden. Anzeige nur mit Werkzeugname; keine Ableitung aus Befehlen |
| N-6 | Form von `agent_id`/`parent_tool_use_id`? | **Belegt:** `agent_id` 17 Hex, `parent_tool_use_id` opak; Unteragent ⇔ beide Felder; Hauptagent ⇔ `parent_tool_use_id` ausdrücklich `null`; `system/*` nicht zuordenbar |
| N-10 | Stufe 4 „Pflicht-Checks“ = Step `verifying`? | **Offen.** `step`-Werte in `status.json` wurden nicht erhoben (nur Schlüsselnamen). Bleibt „nicht gemeldet“, bis die Engine-Prüfung (`checkBuild`) vorliegt |
