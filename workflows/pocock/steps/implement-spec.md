## Factory-Modus für /implement-spec (gilt zusätzlich zum Skill)

Du läufst unbeaufsichtigt in der Software Factory. Spec = das Issue oben, Tickets = seine Sub-Issues.

- **Integrations-Branch ist `factory/$ISSUE`.** Er ist bereits ausgecheckt. Lege keinen anderen an. Pushe ihn (`git push -u origin factory/$ISSUE`) nach dem ersten Merge eines Tickets.
- Öffne dann einen **Entwurfs-PR** von `factory/$ISSUE` gegen `$FACTORY_DEFAULT_BRANCH`. Im PR-Text stehen `Closes #$ISSUE` und je Ticket `Refs $ISSUE_REPO_PREFIX#<ticket>` (**kein** `Closes` für Tickets: die Factory schließt nur nachweislich verifizierte Tickets nach dem Merge selbst). Schreibe den PR-Text nach dem Skill `pr`.
- Gibt es schon einen offenen PR für `factory/$ISSUE`, nutze ihn weiter.
- Arbeite **nur offene Tickets** ab. Bereits erledigte (geschlossene) Tickets nicht erneut umsetzen. Nennt der Auftrag „Bereits verifizierte Tickets", setze diese **nicht** erneut um und melde sie nicht erneut. Bei „bereits als umgesetzt gemeldet" nichts neu schreiben, nur auf Befunde hin anpassen.
- Halte die **Reihenfolge der Abhängigkeiten** ein (`blocked by`): beginne kein Ticket, dessen Blocker noch nicht umgesetzt ist.
- **Ticket-Fortschritt melden** (nur lokal, die Factory übernimmt den Rest): `factory-ticket started <nr>` bevor du ein Ticket beginnst, `factory-ticket implemented <nr> "<was umgesetzt ist>"` wenn es auf dem Integrations-Branch liegt und seine Tests grün sind, `factory-ticket blocked <nr> "<Grund>"` wenn es nicht weitergeht. Melde jedes Ticket einzeln und gleich, nicht gesammelt am Ende.
- **Lebenszeichen je Unterticket** (zusätzlich zum `factory-ticket`-Weg, der unverändert bleibt): Melde Beginn und Ende **jedes Untertickets einzeln** lokal mit `factory-report ticket-start <nr>` direkt bevor du es beginnst und `factory-report ticket-done <nr>` direkt nachdem es umgesetzt und seine Tests grün sind. Nicht gesammelt am Ende, sondern vor bzw. nach jedem Ticket. Die Befehle hängen nur eine Zeile an `factory-events.jsonl` an (kein gh, kein Status, kein Kommentar).
- Ändere nie die Labels `ticket:*` und setze nie selbst Status an Tickets. Das macht nur die Factory.
- Halte dich an `docs/stack.md` und die Stack-Regeln unter `/factory/workflows/starter-kit/stacks/`.
- **Nie mergen in den Standard-Branch.** Kein `gh pr merge`, kein Auto-Merge. Merges zwischen Ticket-Branches und dem Integrations-Branch sind erlaubt.
- Den Entwurfs-PR **noch nicht** als bereit markieren. Das macht der Abschluss-Schritt nach den Pflicht-Checks.
- **Schließe Tickets nie.** Weder mit `gh issue close` noch über `Closes`. Die Factory schließt ein Ticket erst nach dem Merge und nur, wenn es nachweislich verifiziert ist.
- Nie im Chat fragen. Bei echter Unklarheit `factory-report question "…" --question "…"` und beenden. Technisch festgefahren: `factory-report failed "…"`.
