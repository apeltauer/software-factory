# Provenienz des Ereignisvertrags v1.0

Dieser Ordner ist **unverändert** aus dem Management-Repository übernommen (Ticket E-2.1, Issue #163):

- **Herkunft:** `Apeltauer-Org/software-factory-management`, Pfad `docs/contracts/live-events/v1/`
- **Stand:** Commit `f09c16ec4af78f0f36cf703a7a75a4655e7a97cb` (2026-12-15)
- **Umfang:** `README.md`, `event.schema.json`, `factory-events.schema.json`, `source-structure.md`,
  `provider-link-rules.md` sowie der vollständige Korpus (`corpus/`, 63 Quell↔Golden-Paare,
  129 Manifestfälle, Inhaltsbeispiele).
- **Änderung:** keine. Bis auf diese Provenienzdatei sind alle Dateien byte-gleich.

Der Korpus ist die verbindliche Prüfgrundlage aller E-2-Tickets. Der Vertragstest des Managements
bleibt maßgeblich; im Fork prüft `runner/live-corpus.test.ts` dieselben Artefakte (Manifest,
Paar-Konsistenz, `content_id`, Inhaltsdateien) und schickt jeden Quellfall durch die Zuordnung.

## Bekannte Unstimmigkeiten im übernommenen Korpus

Bei der Übernahme wurden wenige Stellen gefunden, an denen ein Golden nicht aus seiner Quelle
ableitbar ist. Sie werden **nicht** stillschweigend geglättet, sondern in
`runner/live-corpus.ts` (`FIXTURE_QUIRKS`, `caseRunOptions`) benannt:

- `turn_no_explicit` trägt `turn_no: 2`, die Quelle enthält keine Turn-Angabe (Vertrag: nur ausdrücklich).
- `forbidden_source_fields_not_copied` trägt `duration_ms: 100`, die Quelle keinen `thinking_duration_ms`-Wert.
- `secret_json_form` nennt 52 Bytes, der Quelltext hat 44 (Inhalt ist gesperrt, die Größe ohne Aussage).
- `replay_same_source_key` enthält das Wiederholungsereignis doppelt; geprüft wird es einmal.
- Einige Goldens führen `occurred_at`, andere desselben Quelltyps nicht. Der Vergleich prüft
  `occurred_at` deshalb separat (Engine-Tests), nicht im Paarvergleich.
- `run_*`-Goldens sind auf Aufruf/Lebenszyklus fokussiert; Zuordnungsereignisse fehlen dort und
  werden als Zusatzereignisse zugelassen.
- Die Kürzungsvorschau im Korpus ist eine gerenderte Kopf/Ende-Vorschau; geprüft werden Datei,
  Größe und Kürzungsmarker.
