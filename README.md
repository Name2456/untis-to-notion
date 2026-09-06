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

### Schedule

Läuft Mo-Fr um 4:00, 5:00 und 6:00 UTC (≈ 6-8 Uhr MESZ) via GitHub Actions. Manueller Trigger via `workflow_dispatch`.
