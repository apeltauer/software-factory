# Ereignisvertrag Live-Monitoring, Version 1.0 — maschinenlesbare Artefakte

Dieser Ordner macht den [Ereignisvertrag v1.0](../../../specs/live-events-v1.md)
maschinenlesbar und prüfbar. Er enthält **nur Vertrag und Testkorpus**:
keine Engine, keinen Backend-Anwendungscode, kein Frontend, keine Migration
(Ticket E-1, #75).

## Dateien

| Datei | Inhalt |
|---|---|
| `event.schema.json` | JSON Schema Draft 2020-12 für die Engine-Ausgabe (Umschlag nach Abschnitt 4, `payload` je Typ nach Abschnitt 11, `content` nach Abschnitt 12, `usage_raw`-Allowlist nach 11.4). Strikt: `additionalProperties: false` in Umschlag, `payload`, `content` und `usage_raw`. |
| `factory-events.schema.json` | Zeilenschema der Quelle `factory-events.jsonl` (Abschnitt 11.9). |
| `source-structure.md` | Bereinigter Strukturbefund der beobachteten Quelle (nur Schlüssel, Typen, Formate; keine Inhalte). **Nur lesen, nicht ändern.** |
| `corpus/manifest.json` | Fälle mit `id`, `file`, `profile`, `expect`, ggf. `reason_code`; Paare zusätzlich mit `source`. |
| `corpus/events/` | Synthetische Engine-Ausgabe (Metadaten-Ereignisse, eine JSON-Zeile je Ereignis). |
| `corpus/source/` | Synthetische Quellzeilen in der beobachteten Stream-Form. |
| `corpus/golden/` | Erwartete Engine-Ausgabe zu `corpus/source/`. |
| `corpus/factory-events/` | Synthetische Zeilen der Quelle `factory-events.jsonl`. |
| `corpus/content/` | Bereinigte Beispielinhalte, Dateiname = `content_id`. |

## Prüfaufruf

Der verbindliche Prüfweg ist der Backend-Check der CI:

```bash
bash scripts/factory/check-backend.sh
```

Er führt Ruff (Format und Lint), Mypy strict und Pytest mit Abdeckung aus.
Der Vertragstest ist `backend/tests/test_live_events_contract.py`; er braucht
weder Marke `keycloak` noch Netz, Datenbank, Docker oder Umgebungsvariablen.

## Bezug zu Vertrag und Strukturbefund

- Verbindliche Beschreibung: [`docs/specs/live-events-v1.md`](../../../specs/live-events-v1.md).
  Maßgeblich bleiben die Abschnitte 4.7, 6 und 8 der
  [Spezifikation L9](../../../specs/live-monitoring-tasks.md).
- Beobachtete Quellstruktur: [`source-structure.md`](source-structure.md),
  Stand 2026-12-09 (7 Dateien, 12 237 Zeilen; keine Inhalte).
- Der Strukturbefund ist **nicht** zu ändern. Felder mit Status **O** bleiben
  vorläufig; bestätigte Felder tragen `x-status: provisional` nicht mehr.

## Auslegung A (Entscheidung des Menschen, Issue #75)

Zwischen Vertrag und Strukturbefund blieben zwei Auslegungsfragen. Umgesetzt
ist die vom Menschen gewählte **Auslegung A**:

1. **Payload-Tabellen sind maßgeblich.** Die mit **M** gekennzeichneten
   Quellfelder des Befunds (`uuid` → `source_uuid` an Assistant-Zeilen,
   `subagent_type` an Assistant-/User-Zeilen, `task_progress`, `task_id`,
   `patch.status`, `patch.is_backgrounded` aus `task_updated`) bleiben
   Quellklassifikation. Sie werden in 1.0 **nicht** als zusätzliche
   Pflichtfelder aufgenommen; `stream.other` trägt aus `task_updated` nur
   `subtype`.
2. **`source_key` und `content_id` nach Abschnitt 11.4.** Je `assistant`-Zeile
   entsteht ein `agent.message` mit dem `source_key` der Zeile; das
   Zusatzereignis (Tool-Aufruf oder Thinking) trägt das Suffix `#1`. Bei
   mehreren Blöcken einer `user`-Zeile trägt `agent.tool_result` den
   Blockindex ab `#0`. Die `content_id` ist
   `sha256(source_key + ":" + Elementindex).hexdigest()[:32]` über den
   **vollständigen** `source_key`; bei genau einem Inhaltselement ist der
   Index 0.

Diese Abweichungen ändern keine Entscheidung der Spezifikation. Sie sind hier
und im Pull Request benannt.

## Feldstatus (Stand nach dem Strukturbefund)

**Bestätigt (B) und ohne Kennung:** Umschlag und Kennungsformen aus Abschnitt 4
und 5 (`run_id`, `event_id`, `stream_id`, `seq`, `type`, `provenance`,
`source_key`, `observed_at`, `late`, `synthetic`, `is_error`, `code`/`exit_code`
des Lebenszyklus), `message_id` (`msg_…`), `request_id` bei DeepSeek (`gen-…`),
opake `tool_use_id` (`toolu_…`, `chatcmpl-…`, `call_…`, `call-…`),
`agent_instance_id` (`main` nur bei ausdrücklichem `parent_tool_use_id: null`,
`agent:<17 Hex>`, `tool:<id>`, `unattributed`), `provider_reported`,
`block_type`, `stop_reason = null`, `subagent.finished.status`
(`completed`/`failed`).

**Vorläufig (`x-status: provisional`, Status O):** `occurred_at` (Zeitformat
nicht erhoben), `usage_state` (Regel bis zur Wertprüfung), `usage_raw`
(Tokenwerte nicht erhoben), `subagent_type` (Werte nicht erhoben),
`step.changed.step` und `previous_step` (`step`-Werte aus `status.json` nicht
erhoben, N-10).

**Gegenüber dem Befund geändert:** nichts. Die Abweichungen nach Auslegung A
sind Auslassungen (M-Felder), keine Änderung eines bestätigten Feldes.

## Inhaltskanal (`content`) und Grenzen

Das `content`-Objekt bildet Abschnitt 12 ab: `content_id` (strikt 32
Hexzeichen), `kind`, `bytes_original`, `bytes_stored` (≤ `bytes_original`,
≤ 1 048 576), `state` (`stored`/`truncated`/`blocked`/`omitted`),
`block_class` nur bei `blocked`, `preview` optional (≤ 2 048 Bytes, nicht bei
`blocked`, bei `tool_output` das Ende). `additionalProperties: false`.
`blocked` erzwingt `bytes_stored: 0` und schließt `preview` aus; die
Größenrelation `bytes_stored ≤ bytes_original` prüft der Vertragstest, weil
JSON Schema keine Feldvergleiche kennt.

Fälle: `corpus/events/` enthält `content_id_invalid` und `content_missing`;
die Paare `content_*` und `tool_output_preview_is_tail` liegen unter
`corpus/source/` und `corpus/golden/`. Gespeicherte/gekürzte Inhalte haben
eine Datei `corpus/content/<content_id>.txt`; `blocked` und `omitted` haben
weder Datei noch Vorschau.

## Künstliche Geheimnisfälle

Die neun `secret_*`-Fälle stehen **nur** in der Quelle; ihr Golden enthält
`content.state = blocked` mit `block_class = secret_pattern`, keine
Inhaltsdatei und keine Vorschau. Alle Werte sind offensichtlich synthetisch
(Platzhalter `EXAMPLE-NOT-A-SECRET`, Länge und Muster passend, keine echten
Präfixe mit echter Entropie). `secret_passes_stage1_blocked_stage2` belegt
AK-R13: ein Fall, den Stufe 1 nicht erkennt (Freitext-Zuweisung) und den die
unabhängige Stufe 2 sperrt; das Manifest führt dazu `stage1: pass` und
`stage2: blocked`.

## Korpus

- Alle Werte sind **erfunden**. Platzhalter wie `EXAMPLE-NOT-A-SECRET`; keine
  echten Präfixe mit echter Entropie, keine Namen, Hosts, Pfade, Prompts oder
  Antworten aus echten Läufen.
- Künstliche Geheimnisse stehen **nur** in Fällen mit `secret_`-ID und sind
  offensichtlich synthetisch.
- Nicht beobachtete Quellzeilen (mehrere Aufrufe je Datei, `factory-total`,
  Fehlerzeilen, `factory-events.jsonl`) tragen im Manifest `synthetic_note` und
  `observed: false`; sie werden nirgends als beobachtet bezeichnet.
- Jede Korpusdatei ist UTF-8, endet mit `\n`, und jede Ereigniszeile ist
  höchstens 8 192 Bytes lang (`factory-events` höchstens 4 096 Bytes).
