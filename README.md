# Untis → Notion Sync

Synced Vertretungsplan-Änderungen von WebUntis in eine Notion-Datenbank.

## Setup

### GitHub Secrets

| Secret | Beschreibung |
|--------|-------------|
| `UNTIS_SCHOOL` | Schulname in WebUntis |
| `UNTIS_USER` | WebUntis Benutzername |
| `UNTIS_PASSWORD` | WebUntis Passwort |
| `UNTIS_SERVER` | WebUntis Server (z. B. `xyz.webuntis.com`) |
| `NOTION_TOKEN` | Notion Integration Token |
| `NOTION_DATABASE_ID` | Notion Datenbank-ID (UUID) |

### Notion Datenbank

Die Datenbank muss folgende Properties haben:

| Property | Typ | Hinweis |
|----------|-----|---------|
| `Name` | title | |
| `Datum` | date | |
| `Lehrer` | select | Optionen werden automatisch angelegt |
| `Raum` | select | Optionen werden automatisch angelegt |
| `Typ` | multi_select | Optionen: Entfall, Vertretung, Lehreränderung, Raumwechsel, Ersatz |
| `Notiz / Info` | rich_text | |

Das Script legt automatisch eine zusätzliche `Untis ID` Property (rich_text) an, die für Deduplizierung genutzt wird.

### Zeitplan

Der Workflow hat keinen GitHub-`schedule` mehr, weil der oft Stunden zu spät kam oder ausfiel. Gestartet wird er vom Cloudflare Worker **schul-sync** (Code: [`trigger-worker/worker.js`](trigger-worker/worker.js)). Der Worker läuft alle 30 Minuten, rechnet in deutscher Zeit (Sommer-/Winterzeit automatisch) und startet den Workflow per `workflow_dispatch` auf `main`:

- **Mo–Fr:** 6:00, 6:30, 7:00, 7:30, dann stündlich 8:00–18:00 und 20:00
- **So:** 18:00 und 20:00

Derselbe Worker startet auch [iserv-to-notion](https://github.com/Name2456/iserv-to-notion) und [moodle-to-notion](https://github.com/Name2456/moodle-to-notion) (Mo–Fr 8:00, 12:00, 16:00). Er braucht das Secret `GITHUB_TOKEN`: ein fine-grained Token nur für diese drei Repos mit der Permission *Actions: Read and write*. Manuell starten geht weiterhin unter *Actions → Run workflow*.
