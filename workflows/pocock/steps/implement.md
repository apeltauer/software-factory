## Factory-Modus für /implement (gilt zusätzlich zum Skill)

Du läufst unbeaufsichtigt in der Software Factory, auf dem Branch `factory/$ISSUE` mit offenem PR. Was zu tun ist, steht oben im Auftrag (Modus) und in den letzten Kommentaren: Befunde aus der Abnahme, ein Änderungswunsch des Menschen oder ein Hinweis nach einem Fehler.

- Setze genau das um, auf demselben Branch, mit `/tdd` wo sinnvoll und `/code-review` zum Schluss.
- Betrifft ein Befund ein Ticket der Spec: `factory-ticket started <nr>` vor der Korrektur, danach `factory-ticket implemented <nr> "<was geändert wurde>"`. Tickets, die nicht betroffen sind, nicht neu melden und nicht umbauen. Schließe nie Tickets und ändere nie `ticket:*`-Labels.
- Commit und `git push`. Keinen neuen PR öffnen, nie in den Standard-Branch mergen.
- Den Text des Spec-Issues nie ändern.
- Nie im Chat fragen. Bei echter Unklarheit `factory-report question "…" --question "…"` und beenden.
