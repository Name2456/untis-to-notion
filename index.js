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

// Check if a period has any modification or special content.
// Excludes only completely regular lessons (no code, no text, no special activity).
function isModified(period) {
  // Any status code (cancelled, irregular, or other)
  if (period.code) return true;
  // Any substitution/lesson/info text
  if (period.substText && period.substText.trim()) return true;
  if (period.lsttext && period.lsttext.trim()) return true;
  if (period.info && period.info.trim()) return true;
  // Non-standard activity type (exams, tests, etc.)
  if (period.activityType && period.activityType !== 'Unterricht') return true;
  return false;
}

function detectTypes(period) {
  const types = [];

  if (period.code === 'cancelled') {
    types.push('Entfall');
    return types;
  }

  const text = `${period.substText || ''} ${period.info || ''} ${period.lsttext || ''}`.toLowerCase();

  if (text.includes('raum')) types.push('Raumwechsel');
  if (text.includes('vertret') || text.includes('lehrer')) types.push('Lehreränderung');
  if (text.includes('ersatz')) types.push('Ersatz');

  // Non-standard activity type (exam, test, etc.)
  if (period.activityType && period.activityType !== 'Unterricht') {
    types.push(period.activityType);
  }

  return types;
}

function buildNote(period) {
  const parts = [];
  if (period.substText) parts.push(period.substText);
  if (period.lsttext) parts.push(period.lsttext);
  if (period.info) parts.push(period.info);
  return parts.join(' | ');
}

// --- Notion: Alle Einträge löschen ---

async function deleteAllPages() {
  console.log('Lösche existierende Einträge...');
  let hasMore = true;
  let cursor = undefined;
  let count = 0;

  while (hasMore) {
    const res = await notion.databases.query({
      database_id: databaseId,
      start_cursor: cursor,
      page_size: 100,
    });

    for (const page of res.results) {
      try {
        await notion.pages.update({ page_id: page.id, archived: true });
        count++;
      } catch (err) {
        console.error(`Konnte Seite ${page.id} nicht archivieren:`, err.message);
      }
    }

    hasMore = res.has_more;
    cursor = res.next_cursor;
  }

  console.log(`${count} existierende Einträge gelöscht.`);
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

  const props = {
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
    'Untis ID': {
      rich_text: [{ text: { content: String(period.id) } }],
    },
  };

  // Only set Typ if there are actual changes (Entfall, Vertretung, etc.)
  if (types.length > 0) {
    props.Typ = { multi_select: types.map(t => ({ name: t })) };
  }

  return props;
}

// --- Debug: Field summary across all periods ---

function debugFieldSummary(periods) {
  console.log('\n=== DEBUG: Field summary across all ' + periods.length + ' periods ===');
  const fields = ['code', 'activityType', 'substText', 'lsttext', 'info', 'sg'];
  for (const f of fields) {
    const nonEmpty = periods.filter(p => p[f] !== undefined && p[f] !== null && p[f] !== '');
    console.log(`  ${f}: ${nonEmpty.length}/${periods.length} non-empty`);
    if (nonEmpty.length > 0 && nonEmpty.length <= 10) {
      const vals = nonEmpty.map(p => `${formatDate(p.date)} ${formatTime(p.startTime)}: ${JSON.stringify(p[f])}`);
      console.log(`    Values: ${vals.join(' | ')}`);
    }
  }
  // Also check su names for any containing A or B
  const withAorB = periods.filter(p => p.su?.some(s => (s.name || '').includes('A') || (s.name || '').includes('B') || (s.alternateName || '').includes('A') || (s.alternateName || '').includes('B')));
  console.log(`  su with A/B in name: ${withAorB.length}/${periods.length}`);
  if (withAorB.length > 0) {
    for (const p of withAorB) {
      console.log(`    ${formatDate(p.date)} ${formatTime(p.startTime)}: su=${JSON.stringify(p.su)}`);
    }
  }
  console.log('=== END DEBUG ===\n');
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

    // Alle existierenden Einträge löschen vor dem Sync
    await deleteAllPages();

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

    console.log(`${timetables.length} Gesamteinträge erhalten.`);

    // Debug: field summary
    debugFieldSummary(timetables);

    // Only sync modified/special lessons, not completely regular ones
    const changes = timetables.filter(isModified);

    console.log(`${changes.length} modifizierte Einträge gefunden.`);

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

    let created = 0, errors = 0;

    for (const period of changes) {
      try {
        const props = buildProperties(period);
        await notion.pages.create({ parent: { database_id: databaseId }, properties: props });
        created++;

        // Rate Limiting (~3 req/s)
        await new Promise(r => setTimeout(r, 350));
      } catch (err) {
        console.error(`Fehler bei Period ${period.id} (${formatDate(period.date)} ${formatTime(period.startTime)}):`, err.message);
        errors++;
      }
    }

    console.log(`\nSync abgeschlossen: ${created} erstellt, ${errors} Fehler.`);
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
