## Auftrag: CI-Fehler beheben (geschützt)

Die Pflicht-CI des Pull Requests für Issue #$ISSUE ist fehlgeschlagen. Die Auszüge der fehlgeschlagenen Jobs stehen oben im Auftrag.

1. Ermittle die Ursache anhand der Auszüge und des Codes. Reproduziere den Fehler lokal, wo möglich.
2. Behebe die Ursache auf dem ausgecheckten Branch, mit `/tdd` wo sinnvoll. Committe lokal (ein oder wenige Commits).
3. Führe die betroffenen Tests und `factory-verify` aus.
4. Melde: `factory-report built "<1–2 Sätze: Ursache und Korrektur>"`.
5. Ist der Fehler nicht lösbar, oder liegt er außerhalb dessen, was du ändern darfst: `factory-report failed "<Grund>"`.

Kein `git push`, kein `gh`. Danach beenden.
