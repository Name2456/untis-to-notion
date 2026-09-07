const { WebUntis } = require('webuntis');
const { Client } = require('@notionhq/client');

const notion = new Client({ auth: process.env.NOTION_TOKEN });
const databaseId = process.env.NOTION_DATABASE_ID;

const TIME_ZONE = 'Europe/Berlin';
const DAYS_AHEAD = 7;

// Notion Select-Farben für neue Optionen
const COLORS = ['default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'];

// Properties, deren Select-Optionen nicht automatisch angelegt werden konnten
const failedSelectProps = new Set();

// Felder, die bei JEDER Stunde vorkommen und daher KEIN Hinweis auf eine Änderung sind
const REGULAR_KEYS = new Set(['id', 'date', 'startTime', 'endTime', 'kl', 'te', 'su', 'ro', 'lsnumber', 'activityType', 'sg', 'statflags']);

// Text-Felder, die WebUntis liefern kann.
// WICHTIG: Der Unterrichtstext ("Information zur Stunde" in der App) heißt in der API `lstext` (EIN t).
// `lsttext` war ein Tippfehler im alten Code — wir prüfen zur Sicherheit beide Schreibweisen.
const TEXT_KEYS = ['lstext', 'lsttext', 'info', 'substText', 'bkText', 'bkRemark'];

// --- Hilfsfunktionen ---

function formatDate(dateNum) {
  const s = String(dateNum);
  return `${s.substring(0, 4)}-${s.substring(4, 6)}-${s.substring(6, 8)}`;
}

function formatTime(timeNum) {
  const s = String(timeNum).padStart(4, '0');
  return `${s.substring(0, 2)}:${s.substring(2, 4)}`;
}

function toMinutes(timeNum) {
  const s = String(timeNum).padStart(4, '0');
  return parseInt(s.substring(0, 2), 10) * 60 + parseInt(s.substring(2, 4), 10);
}

function nonEmpty(v) {
  if (v === undefined || v === null) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

// Alle Texte einer Stunde (Unterrichtstext, Info, Vertretungstext, Buchungstext)
function getTexts(period) {
  const out = [];
  for (const key of TEXT_KEYS) {
    if (nonEmpty(period[key])) out.push(String(period[key]).trim());
  }
  return [...new Set(out)];
}

// WebUntis markiert Vertretungen über orgid/orgname am Element (te = Lehrer, ro = Raum, su = Fach, kl = Klasse)
function changedElements(period) {
  const res = [];
  for (const key of ['te', 'ro', 'su', 'kl']) {
    for (const el of period[key] || []) {
      if (el && (el.orgid !== undefined || el.orgname !== undefined)) {
        res.push({ key, from: el.orgname || (el.orgid !== undefined ? String(el.orgid) : ''), to: el.name || el.longname || '' });
      }
    }
  }
  return res;
}

// Eine Stunde gilt als "modifiziert", wenn sie irgendetwas hat, was eine ganz normale Stunde nicht hat.
function isModified(period) {
  if (nonEmpty(period.code)) return true;                                       // cancelled / irregular / sonstiges
  if (getTexts(period).length > 0) return true;                                 // Unterrichtstext, Info, Vertretungstext ...
  if (period.activityType && period.activityType !== 'Unterricht') return true; // Klausur, Exkursion, ...
  if (changedElements(period).length > 0) return true;                          // Lehrer-/Raum-/Fachwechsel
  // Generisch: jedes weitere, unbekannte, nicht-leere Feld zählt ebenfalls als Änderung
  for (const [k, v] of Object.entries(period)) {
    if (REGULAR_KEYS.has(k) || TEXT_KEYS.includes(k) || k === 'code') continue;
    if (nonEmpty(v)) return true;
  }
  return false;
}

function detectTypes(period) {
  if (period.code === 'cancelled') return ['Entfall'];

  const types = new Set();
  const changes = changedElements(period);
  if (changes.some(c => c.key === 'te')) types.add('Lehreränderung');
  if (changes.some(c => c.key === 'ro')) types.add('Raumwechsel');
  if (changes.some(c => c.key === 'su')) types.add('Ersatz');

  if (period.activityType && period.activityType !== 'Unterricht') types.add(period.activityType);

  const text = getTexts(period).join(' ').toLowerCase();
  if (/klausur|klassenarbeit|kursarbeit|lernkontrolle|prüfung|pruefung|\btest\b/.test(text)) types.add('Klausur');
  if (/raum/.test(text)) types.add('Raumwechsel');
  if (/vertret/.test(text)) types.add('Vertretung');
  if (/ersatz/.test(text)) types.add('Ersatz');
  if (/entf[aä]ll|ausfall|fällt aus|faellt aus/.test(text)) types.add('Entfall');

  if (period.code === 'irregular' && types.size === 0) types.add('Vertretung');
  if (types.size === 0) types.add('Info'); // z.B. nur Unterrichtstext wie "A" / "B"
  return [...types];
}

function buildNote(period) {
  const parts = getTexts(period);
  for (const c of changedElements(period)) {
    const label = c.key === 'te' ? 'Lehrer' : c.key === 'ro' ? 'Raum' : c.key === 'su' ? 'Fach' : 'Klasse';
    parts.push(`${label}: ${c.from || '?'} → ${c.to || '?'}`);
  }
  if (period.code === 'cancelled') parts.unshift('Entfall');
  return parts.join(' | ').slice(0, 1900);
}

// Doppelstunden zusammenfassen: gleiche Stunde (Fach/Lehrer/Raum/Texte/Code) direkt hintereinander (max. 15 Min. Pause)
function mergeKey(p) {
  return [
    p.date,
    p.lsnumber ?? '',
    p.code || '',
    (p.su || []).map(s => s.name).join(','),
    (p.te || []).map(t => t.name).join(','),
    (p.ro || []).map(r => r.name).join(','),
    getTexts(p).join('|'),
    p.activityType || '',
  ].join('#');
}

function mergeConsecutive(periods) {
  const sorted = [...periods].sort((a, b) => a.date - b.date || a.startTime - b.startTime);
  const merged = [];
  for (const p of sorted) {
    const last = merged[merged.length - 1];
    if (last && mergeKey(last) === mergeKey(p)) {
      const gap = toMinutes(p.startTime) - toMinutes(last.endTime);
      if (gap >= 0 && gap <= 15) {
        last.endTime = p.endTime;
        last.ids.push(p.id);
        continue;
      }
    }
    merged.push({ ...p, ids: [p.id] });
  }
  return merged;
}

// --- Debug: Welche Felder liefert WebUntis überhaupt? ---

function debugFieldSummary(periods) {
  const counts = {};
  const samples = {};
  let orgCount = 0;
  for (const p of periods) {
    for (const [k, v] of Object.entries(p)) {
      if (!nonEmpty(v)) continue;
      counts[k] = (counts[k] || 0) + 1;
      if (!REGULAR_KEYS.has(k)) {
        (samples[k] = samples[k] || new Set()).add(typeof v === 'string' ? v : JSON.stringify(v));
      }
    }
    if (changedElements(p).length > 0) orgCount++;
  }
  console.log(`Feld-Übersicht (${periods.length} Stunden): ` + Object.entries(counts).map(([k, c]) => `${k}=${c}`).join(', '));
  for (const [k, s] of Object.entries(samples)) {
    console.log(`  ${k}: ${[...s].slice(0, 10).join(' / ')}`);
  }
  console.log(`  Stunden mit Lehrer-/Raum-/Fachwechsel (orgid): ${orgCount}`);
}

// --- Notion: Ignorierte Seiten verwalten ---

// Löscht alle nicht-ignorierten Seiten und sammelt die Untis IDs der ignorierten.
// Ignorierte Seiten bleiben in der DB (mit „Ignorieren" angekreuzt), damit der Sync
// weiß, dass er diese Stunden nicht neu anlegen soll.
async function deleteNonIgnoredPages() {
  console.log('Lösche existierende Einträge (außer ignorierte)...');
  let hasMore = true;
  let cursor = undefined;
  let deletedCount = 0;
  const ignoredIds = new Set();

  while (hasMore) {
    const res = await notion.databases.query({
      database_id: databaseId,
      start_cursor: cursor,
      page_size: 100,
    });

    for (const page of res.results) {
      const ignored = page.properties['Ignorieren']?.checkbox || false;
      if (ignored) {
        // Untis IDs von ignorierten Seiten sammeln
        const idProp = page.properties['Untis ID'];
        if (idProp?.rich_text) {
          for (const t of idProp.rich_text) {
            if (t.plain_text) {
              for (const id of t.plain_text.split(',')) {
                ignoredIds.add(id.trim());
              }
            }
          }
        }
      } else {
        try {
          await notion.pages.update({ page_id: page.id, archived: true });
          deletedCount++;
        } catch (err) {
          console.error(`Konnte Seite ${page.id} nicht archivieren:`, err.message);
        }
      }
    }

    hasMore = res.has_more;
    cursor = res.next_cursor;
  }

  console.log(`${deletedCount} existierende Einträge gelöscht, ${ignoredIds.size} ignorierte IDs behalten.`);
  return ignoredIds;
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

async function ensureIgnorierenProperty() {
  try {
    const db = await notion.databases.retrieve({ database_id: databaseId });
    if (!db.properties['Ignorieren']) {
      console.log('Füge "Ignorieren" Property zur Datenbank hinzu...');
      await notion.databases.update({
        database_id: databaseId,
        properties: { 'Ignorieren': { checkbox: {} } },
      });
    }
  } catch (err) {
    console.error('Konnte "Ignorieren" Property nicht hinzufügen:', err.message);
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
  const dateStr = formatDate(period.date);
  const startStr = formatTime(period.startTime);
  const endStr = formatTime(period.endTime);

  // API liefert `longname` (klein geschrieben), nicht `longName`
  const subj = period.su?.[0];
  const subject = (subj && (subj.longname || subj.longName || subj.name)) || 'Unterricht';

  const teacher = period.te?.[0]?.name || '';
  const room = period.ro?.[0]?.name || '';
  const note = buildNote(period);
  const types = detectTypes(period);
  const ids = period.ids || [period.id];

  const props = {
    Name: {
      title: [{ text: { content: `${subject} (${startStr}–${endStr})` } }],
    },
    Datum: {
      date: {
        start: `${dateStr}T${startStr}:00`,
        end: `${dateStr}T${endStr}:00`,
        time_zone: TIME_ZONE,
      },
    },
    Lehrer: {
      select: (teacher && !failedSelectProps.has('Lehrer')) ? { name: teacher } : null,
    },
    Raum: {
      select: (room && !failedSelectProps.has('Raum')) ? { name: room } : null,
    },
    'Notiz / Info': {
      rich_text: note ? [{ text: { content: note } }] : [],
    },
    'Untis ID': {
      rich_text: [{ text: { content: ids.join(',') } }],
    },
  };

  if (types.length > 0) {
    props.Typ = { multi_select: types.map(t => ({ name: t })) };
  }

  return props;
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
    endDate.setDate(startDate.getDate() + DAYS_AHEAD);

    console.log(`Rufe Stundenplan ab (heute bis +${DAYS_AHEAD} Tage)...`);

    const timetables = await untis.getOwnTimetableForRange(startDate, endDate);

    console.log(`${timetables.length} Gesamteinträge erhalten.`);
    debugFieldSummary(timetables);

    const changes = timetables.filter(isModified);
    console.log(`${changes.length} modifizierte Einträge gefunden.`);

    const merged = mergeConsecutive(changes);
    if (merged.length !== changes.length) {
      console.log(`${changes.length} Einzelstunden zu ${merged.length} Einträgen zusammengefasst.`);
    }

    // Properties sicherstellen
    await ensureUntisIdProperty();
    await ensureIgnorierenProperty();

    // Erst NACH erfolgreichem Abruf löschen — bei Untis-Ausfall bleibt der alte Stand erhalten
    // Ignorierte Seiten bleiben stehen, der Rest wird gelöscht.
    const ignoredIds = await deleteNonIgnoredPages();

    // Ignorierte Einträge herausfiltern
    const filtered = merged.filter(p => {
      const ids = p.ids || [p.id];
      return !ids.some(id => ignoredIds.has(String(id)));
    });

    if (filtered.length === 0) {
      console.log('Keine neuen Einträge (ignorierte herausgefiltert) — Sync abgeschlossen.');
      return;
    }

    console.log(`${filtered.length} Einträge nach Filterung.`);

    const teacherNames = new Set();
    const roomNames = new Set();
    for (const p of filtered) {
      if (p.te?.[0]?.name) teacherNames.add(p.te[0].name);
      if (p.ro?.[0]?.name) roomNames.add(p.ro[0].name);
    }
    await ensureSelectOptions('Lehrer', [...teacherNames]);
    await ensureSelectOptions('Raum', [...roomNames]);

    let created = 0, errors = 0;

    for (const period of filtered) {
      try {
        const props = buildProperties(period);
        await notion.pages.create({ parent: { database_id: databaseId }, properties: props });
        created++;
        console.log(`  + ${formatDate(period.date)} ${formatTime(period.startTime)}–${formatTime(period.endTime)} ${props.Name.title[0].text.content} [${detectTypes(period).join(', ')}] ${buildNote(period)}`);

        await new Promise(r => setTimeout(r, 350));
      } catch (err) {
        console.error(`Fehler bei Period ${period.id} (${formatDate(period.date)} ${formatTime(period.startTime)}):`, err.message);
        errors++;
      }
    }

    console.log(`\nSync abgeschlossen: ${created} erstellt, ${errors} Fehler.`);
  } catch (error) {
    console.error('Fehler bei der Synchronisation:', error);
    process.exitCode = 1;
  } finally {
    try {
      await untis.logout();
      console.log('Bei WebUntis ausgeloggt.');
    } catch {}
  }
}

sync();
