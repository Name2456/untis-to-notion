const { WebUntis } = require('webuntis');
const { Client } = require('@notionhq/client');

const notion = new Client({ auth: process.env.NOTION_TOKEN });
const databaseId = process.env.NOTION_DATABASE_ID;

// Notion Select-Farben für neue Optionen
const COLORS = ['default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'];

// Properties, deren Select-Optionen nicht automatisch angelegt werden konnten
const failedSelectProps = new Set();

// --- Hilfsfunktionen ---

function formatDate(dateNum) {
  const s = String(dateNum);
  return `${s.substring(0, 4)}-${s.substring(4, 6)}-${s.substring(6, 8)}`;
}

function formatTime(timeNum) {
  const s = String(timeNum).padStart(4, '0');
  return `${s.substring(0, 2)}:${s.substring(2, 4)}`;
}

function detectTypes(period) {
  const types = [];

  if (period.code === 'cancelled') {
    types.push('Entfall');
    return types;
  }

  // Versuche, aus den Textfeldern den Änderungstyp zu erkennen
  const text = `${period.substText || ''} ${period.info || ''} ${period.lsttext || ''}`.toLowerCase();

  if (text.includes('raum')) types.push('Raumwechsel');
  if (text.includes('vertret') || text.includes('lehrer')) types.push('Lehreränderung');
  if (text.includes('ersatz')) types.push('Ersatz');

  // Wenn kein spezifischer Typ erkannt wurde: generische Vertretung
  if (types.length === 0) types.push('Vertretung');

  return types;
}

function buildNote(period) {
  const parts = [];
  if (period.substText) parts.push(period.substText);
  if (period.lsttext) parts.push(period.lsttext);
  if (period.info) parts.push(period.info);
  return parts.join(' | ');
}

// --- Notion: Schema-Management ---

async function ensureUntisIdProperty() {
  try {
    const db = await notion.databases.retrieve({ database_id: databaseId });
    if (!db.properties['Untis ID']) {
      console.log('Füge "Untis ID" Property zur Datenbank hinzu...');
      await notion.databases.update({
        database_id: databaseId,
        properties: { 'Untis ID': { rich_text: {} } },
      });
    }
  } catch (err) {
    console.error('Konnte "Untis ID" Property nicht hinzufügen:', err.message);
  }
}

async function ensureSelectOptions(propertyName, names) {
  if (!names || names.length === 0) return;

  try {
    const db = await notion.databases.retrieve({ database_id: databaseId });
    const prop = db.properties[propertyName];

    if (!prop || prop.type !== 'select') return;

    const existing = new Set(prop.select.options.map(o => o.name));
    const newOptions = names.filter(n => !existing.has(n));

    if (newOptions.length === 0) return;

    console.log(`Füge ${newOptions.length} neue Optionen zu "${propertyName}" hinzu: ${newOptions.join(', ')}`);

    const allOptions = [
      ...prop.select.options.map(o => ({ name: o.name, color: o.color })),
      ...newOptions.map((name, i) => ({
        name,
        color: COLORS[(existing.size + i) % COLORS.length],
      })),
    ];

    await notion.databases.update({
      database_id: databaseId,
      properties: { [propertyName]: { select: { options: allOptions } } },
    });
  } catch (err) {
    console.error(`Konnte Select-Optionen für "${propertyName}" nicht aktualisieren:`, err.message);
    failedSelectProps.add(propertyName);
  }
}

// --- Notion: Deduplizierung ---

async function queryExistingEntries() {
  const existing = new Map();

  try {
    let hasMore = true;
    let cursor = undefined;

    while (hasMore) {
      const res = await notion.databases.query({
        database_id: databaseId,
        start_cursor: cursor,
        page_size: 100,
      });

      for (const page of res.results) {
        const prop = page.properties['Untis ID'];
        if (prop?.rich_text?.length > 0 && prop.rich_text[0].plain_text) {
          existing.set(prop.rich_text[0].plain_text, page.id);
        }
      }

      hasMore = res.has_more;
      cursor = res.next_cursor;
    }

    console.log(`${existing.size} existierende Einträge gefunden.`);
  } catch (err) {
    console.error('Konnte existierende Einträge nicht abfragen:', err.message);
  }

  return existing;
}

// --- Notion: Page Properties bauen ---

function buildProperties(period) {
  const timeStr = formatTime(period.startTime);
  const dateStr = formatDate(period.date);
  const rawTime = String(period.startTime).padStart(4, '0');

  let subject = 'Unterricht';
  if (period.su?.[0]) {
    subject = period.su[0].longName || period.su[0].name || 'Unterricht';
  }

  const teacher = period.te?.[0]?.name || '';
  const room = period.ro?.[0]?.name || '';
  const note = buildNote(period);
  const types = detectTypes(period);

  return {
    Name: {
      title: [{ text: { content: `${subject} (${timeStr})` } }],
    },
    Datum: {
      date: { start: `${dateStr}T${rawTime.substring(0, 2)}:${rawTime.substring(2, 4)}:00` },
    },
    Lehrer: {
      select: (teacher && !failedSelectProps.has('Lehrer')) ? { name: teacher } : null,
    },
    Raum: {
      select: (room && !failedSelectProps.has('Raum')) ? { name: room } : null,
    },
    'Notiz / Info': {
      rich_text: [{ text: { content: note } }],
    },
    Typ: {
      multi_select: types.map(t => ({ name: t })),
    },
    'Untis ID': {
      rich_text: [{ text: { content: String(period.id) } }],
    },
  };
}

// --- Main ---

async function sync() {
  const untis = new WebUntis(
    process.env.UNTIS_SCHOOL,
    process.env.UNTIS_USER,
    process.env.UNTIS_PASSWORD,
    process.env.UNTIS_SERVER,
  );

  try {
    await untis.login();
    console.log('Erfolgreich bei WebUntis eingeloggt.');

    const startDate = new Date();
    const endDate = new Date();
    endDate.setDate(startDate.getDate() + 7);

    console.log('Rufe Stundenplan ab (heute bis +7 Tage)...');

    let timetables = [];
    try {
      timetables = await untis.getOwnTimetableForRange(startDate, endDate, {
        showInfo: true,
        showSubstText: true,
        showLsText: true,
      });
    } catch (e) {
      console.error('Konnte Stundenplan nicht laden:', e.message);
      throw e;
    }

    console.log(`${timetables.length} Gesamteinträge erhalten. Filtere nach Änderungen...`);

    const changes = timetables.filter(p => {
      return (
        p.code === 'cancelled' ||
        p.code === 'irregular' ||
        (p.substText && p.substText.trim()) ||
        (p.lsttext && p.lsttext.trim()) ||
        (p.info && p.info.trim())
      );
    });

    console.log(`${changes.length} Änderungen gefunden.`);

    if (changes.length === 0) {
      console.log('Keine Änderungen — Sync abgeschlossen.');
      return;
    }

    // Schema vorbereiten
    await ensureUntisIdProperty();

    // Select-Optionen für Lehrer und Raum sicherstellen
    const teacherNames = new Set();
    const roomNames = new Set();
    for (const p of changes) {
      if (p.te?.[0]?.name) teacherNames.add(p.te[0].name);
      if (p.ro?.[0]?.name) roomNames.add(p.ro[0].name);
    }
    await ensureSelectOptions('Lehrer', [...teacherNames]);
    await ensureSelectOptions('Raum', [...roomNames]);

    // Existierende Einträge für Deduplizierung abfragen
    const existing = await queryExistingEntries();

    let created = 0, updated = 0, errors = 0;

    for (const period of changes) {
      try {
        const props = buildProperties(period);
        const existingPageId = existing.get(String(period.id));

        if (existingPageId) {
          await notion.pages.update({ page_id: existingPageId, properties: props });
          updated++;
        } else {
          await notion.pages.create({ parent: { database_id: databaseId }, properties: props });
          created++;
        }

        // Rate Limiting (~3 req/s)
        await new Promise(r => setTimeout(r, 350));
      } catch (err) {
        console.error(`Fehler bei Period ${period.id} (${formatDate(period.date)} ${formatTime(period.startTime)}):`, err.message);
        errors++;
      }
    }

    console.log(`\nSync abgeschlossen: ${created} neu, ${updated} aktualisiert, ${errors} Fehler.`);
  } catch (error) {
    console.error('Fehler bei der Synchronisation:', error);
    process.exit(1);
  } finally {
    try {
      await untis.logout();
      console.log('Bei WebUntis ausgeloggt.');
    } catch {}
  }
}

sync();
