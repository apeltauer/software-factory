# Provider und Modell aus dem Management (optional)

Die Engine kann Zugang (Abo, Anthropic-API-Schlüssel oder OpenRouter) und Modell vor jedem Run aus der Weboberfläche des
Software Factory Managements holen (ADR 0026 dort). Ohne die beiden Einstellungen unten ändert sich nichts: Zugang und Modell
kommen wie bisher aus `secrets.env` und `config.json`.

## Einstellung (in `secrets.env`, wird beim Start gelesen)

| Variable | Bedeutung |
| --- | --- |
| `SF_MANAGEMENT_TOKEN` | Dienst-Token (mindestens 32 Zeichen), identisch mit `SFM_ENGINE_SERVICE_TOKEN` im Management. Fehlt es, wird nichts abgefragt. |
| `SF_MANAGEMENT_URL` | Optional. Standard `http://127.0.0.1:8001` (interner Listener des Managements, nur lokal). |

## Verhalten

- Je Run ein Aufruf `GET /internal/factory/provider/current` (Zeitlimit 3 s, genau eine Wiederholung bei Netz-/5xx-Fehlern).
- Die Antwort wird streng geprüft (Art, Modellname, nur die zur Art gehörenden Variablen). Jede Abweichung, jeder Fehler und jede
  Antwort ohne Auswahl führt zum Rückfall auf `secrets.env`/`config.json`; der Run wird nie wegen des Managements abgebrochen.
- Protokolliert werden nur `provider:applied` (Art, Modell, Version, Profil-ID) und `provider:fallback` (fester Grundcode).
  Schlüssel, Token und Antwortinhalt werden nie geloggt. Die Schlüssel stehen nur in der Prozessumgebung von `docker run`,
  nie in der Kommandozeile.
- Ein Abo- oder API-Schlüssel-Profil bekommt nie die `ANTHROPIC_BASE_URL` des Runners; OpenRouter bringt seine eigene mit.

## Geschützte CI-Selbstkorrektur-Kette

Auch die Läufe der geschützten Kette (`ci-wire.ts`) holen sich Zugang und Modell einmal je Kette aus dem Management und fallen bei jedem
Fehler auf `secrets.env`/`config.json` zurück. Das Modell muss dieselbe enge Zeichenmenge einhalten wie die geschützten Container
(`[A-Za-z0-9._:/-]`), sonst wird es nicht verwendet. Die Schlüssel gehen nur über die Umgebung des `docker`-Aufrufs hinein
(`dockerExec` mit `opts.env`), nie als Wert in die Argumente. Eine Kette, die länger läuft, behält ihr Profil bis zu ihrem Ende.
