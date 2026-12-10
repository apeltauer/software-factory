# Ziel-Repository: Issue in einem Repository, Code in einem anderen

Normalerweise liegen Issue, Branch `factory/<n>` und Pull Request im selben Repository. Mit einem **Ziel-Repository** bleibt das Issue (Status, Kommentare, Tickets) im Issue-Repository, während Code, Branch und Pull Request in einem anderen, ausdrücklich erlaubten Repository liegen. Der Anlass: Ein Tracking-Issue im Management-Repository steuert eine Änderung an der Engine im Fork, in dem es keine Issues gibt.

## Wann gilt ein Ziel?

Alle vier Bedingungen müssen erfüllt sein, sonst startet das Issue nicht (Status `rejected`, ein Kommentar, keine Änderung):

1. Der Issue-Text enthält am Zeilenanfang genau eine Zeile `Ziel-Repository: owner/name`.
2. Das Issue wurde von einer berechtigten Person angelegt (`allowedUsers` oder der Login der Factory).
3. Das Ziel steht in der Allowlist `targetRepos` der Runner-Konfiguration, und zwar für genau dieses Issue-Repository.
4. Der Runner darf im Ziel schreiben (`WRITE`, `MAINTAIN` oder `ADMIN`, nicht archiviert). Jeder Lesefehler zählt als „nein“.

Es gibt keinen Rückfall auf das eigene Repository: Ein Issue mit Ziel-Zeile wird nie im Issue-Repository gebaut.

## Konfiguration (`/etc/software-factory/config.json`)

```json
{
  "repos": ["apeltauer/software-factory-management"],
  "targetRepos": {
    "apeltauer/software-factory-management": ["apeltauer/software-factory"]
  }
}
```

- Das Issue-Repository muss in `repos` stehen. Das eigene Repository gehört nicht in die Liste.
- Eine ungültige Allowlist verhindert den Start des Runners.
- Ohne `targetRepos` ändert sich nichts.

## Was sich ändert, wenn ein Ziel gilt

| Teil | Verhalten |
|---|---|
| Container, Job-Verzeichnis, Zustandsdateien | nach Issue-Repository und Nummer benannt, zusätzlich Label `sf.work=<Ziel>` |
| Klonen, Branch, Push, Pull Request, Prüfungen | im Ziel (`REPO` im Container) |
| Status-Label, Kommentare, Tickets | im Issue-Repository (`ISSUE_REPO` im Container) |
| Pull-Request-Text | `Closes owner/issue-repo#<n>`; ein Merge im Ziel schließt das Issue |
| Image | `.factory/Dockerfile` des Ziels, sonst das Standard-Image |
| Vorschau, CI-Selbstkorrektur | nur im eigenen Repository, nicht für Ziel-Issues |

Gemergt wird weiter nur von Menschen. Der Runner ändert nie den Upstream.
