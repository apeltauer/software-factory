# Verifizierte Gleichheitsregeln der Anbieter-Zuordnung

Diese Datei ist die menschenlesbare Fassung der maschinenlesbaren Registry
`backend/app/provider_link_rules.json`. Sie beschreibt, wann das Management eine
Zuordnung aus `provider.generation_link` als `confirmed` speichern darf.

Grundlage: [ADR 0021](../../../adr/0021-vorbereitung-der-openrouter-zuordnung.md)
und die Spezifikation
[Live-Monitoring auf der Tasks-Seite, Abschnitt 11](../../../specs/live-monitoring-tasks.md)
(Regeln 1–6). Das Management hat keinen Anbieterschlüssel; es nimmt nur das
ausdrückliche Ereignis an.

## Bedingung für `confirmed`

`confirmed` entsteht **nur**, wenn alle folgenden Punkte erfüllt sind:

1. Die Regelkennung (`rule`) des Ereignisses steht in der verifizierten
   Registry.
2. Der Registry-Eintrag ist vollständig und wohlgeformt: Regelkennung,
   Feldpaar, Stichprobengröße, Datum und die verifizierende Person sind
   hinterlegt.
3. Die Werte des genannten Feldpaars stimmen überein. Diesen
   Gleichheitsnachweis führt die Engine; das Management prüft ihn nicht selbst.
4. Je `provider_generation_id` ist noch keine andere Anfrage bestätigt, und je
   Anfrage ist noch keine Bestätigung vorhanden.

Fehlt eine dieser Bedingungen, bleibt die Zuordnung `candidate`. Eine
unbekannte Regel bestätigt niemals. Zeitliche oder statistische Ähnlichkeit
(Zeit, Modell, Tokens) ergibt höchstens `candidate`; eine Session-ID allein
ordnet nie zu.

## Format der Registry

`backend/app/provider_link_rules.json` ist ein JSON-Objekt mit einer Liste
`rules`. Jeder Eintrag beschreibt genau eine verifizierte Regel:

```json
{
  "rules": [
    {
      "id": "example_rule_id",
      "field_pair": ["provider_generation_id", "request_id"],
      "sample_size": 10,
      "verified_on": "2026-12-09",
      "verified_by": "example-verifier"
    }
  ]
}
```

| Feld | Typ | Bedeutung |
|---|---|---|
| `id` | Text, nicht leer | Regelkennung; muss genau der `rule` im Ereignis entsprechen. |
| `field_pair` | Liste aus genau zwei nicht leeren Texten | Feldpaar, dessen Gleichheit die Regel prüft. |
| `sample_size` | ganze Zahl ≥ 1 | Zahl der zur Verifikation herangezogenen Generationen (Abnahme A4: mindestens 10). |
| `verified_on` | Text im Format `JJJJ-MM-TT` | Datum der Verifikation. |
| `verified_by` | Text, nicht leer | Wer die Regel verifiziert hat. |

Ein Eintrag mit fehlendem, falsch typisiertem oder leerem Pflichtfeld ist
**nicht** wohlgeformt und wird ignoriert; er bestätigt nie. Ist die Datei nicht
lesbar oder kein gültiges JSON, gilt die Registry als leer (fail closed) und der
Import läuft weiter.

## Aktueller Stand

**Es ist derzeit keine Regel verifiziert.** Die ausgelieferte Registry ist
leer, deshalb bleibt jede Zuordnung `candidate`. Ein Eintrag wird erst
aufgenommen, wenn die Gleichheitsregel nach Abnahme A4 (mindestens 10
Generationen gegen `request_id`, lesender Zugang) geprüft und hier mit Datum
und verifizierender Person dokumentiert ist. Diese Datei und die JSON-Registry
werden dann gemeinsam geändert.
