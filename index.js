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

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Kurze Aussetzer (WebUntis setzt die Verbindung zurück, Notion 429/5xx, Timeouts)
// sollen nicht den ganzen Lauf scheitern lassen. Falsches Passwort o. Ä. scheitert sofort.
const TRANSIENT = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|timeout|rate_limited|service_unavailable|internal_server_error|conflict_error|status code 5\d\d|status code 429/i;

function isTransient(err) {
  const status = err?.status ?? err?.response?.status;
  if (status === 429 || status === 409 || status >= 500) return true;
  return TRANSIENT.test(String(err?.code || '')) || TRANSIENT.test(String(err?.message || ''));
}

async function retry(label, fn, attempts = 4, baseWait = 5000) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts || !isTransient(err)) throw err;
      const wait = baseWait * i;
      console.log(`${label}: ${err.code || err.status || err.message} – neuer Versuch in ${wait / 1000}s (${i}/${attempts - 1})`);
      await sleep(wait);
    }
  }
}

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
  // Lehrer "---" (oder leer) heißt: keine Lehrkraft da -> eigenverantwortliches Arbeiten, kein Lehrerwechsel
  const noTeacher = c => c.key === 'te' && (!c.to || /^-+$/.test(c.to.trim()));
  if (changes.some(noTeacher)) types.add('EVA/EVA-HA');
  if (changes.some(c => c.key === 'te' && !noTeacher(c))) types.add('Lehreränderung');
  if (changes.some(c => c.key === 'ro')) types.add('Raumwechsel');
  if (changes.some(c => c.key === 'su')) types.add('Ersatz');

  if (period.activityType && period.activityType !== 'Unterricht') types.add(period.activityType);

  const text = getTexts(period).join(' ').toLowerCase();
  if (/klausur|klassenarbeit|kursarbeit|lernkontrolle|prüfung|pruefung|\btest\b/.test(text)) types.add('Klausur');
  if (/\beva\b|eva-ha|eigenverantwort/.test(text)) types.add('EVA/EVA-HA');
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

// --- Notion: vorhandene Einträge lesen ---

// Liest alle Seiten der Datenbank. Seiten mit angekreuztem „Ignorieren" bleiben unangetastet;
// ihre Untis IDs werden gesammelt, damit diese Stunden nicht neu angelegt werden.
// Alle anderen Seiten werden über ihre Untis ID wiedererkannt und später aktualisiert
// statt gelöscht und neu angelegt — so ist die Tabelle nie zwischendurch leer.
async function loadExistingPages() {
  const ignoredIds = new Set();
  const byKey = new Map();
  const duplicates = [];
  let cursor;

  do {
    const res = await retry('Notion', () => notion.databases.query({
      database_id: databaseId,
      start_cursor: cursor,
      page_size: 100,
    }));

    for (const page of res.results) {
      const key = (page.properties['Untis ID']?.rich_text || []).map(t => t.plain_text).join('').trim();
      if (page.properties['Ignorieren']?.checkbox) {
        for (const id of key.split(',')) if (id.trim()) ignoredIds.add(id.trim());
      } else if (!key || byKey.has(key)) {
        duplicates.push(page.id);
      } else {
        byKey.set(key, page.id);
      }
    }
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);

  return { ignoredIds, byKey, duplicates };
}

async function archivePage(pageId) {
  try {
    await retry('Notion', () => notion.pages.update({ page_id: pageId, archived: true }));
    return true;
  } catch (err) {
    console.error(`Konnte Seite ${pageId} nicht archivieren:`, err.message);
    return false;
  }
}

// --- Notion: Schema-Management ---

async function ensureUntisIdProperty() {
  try {
    const db = await retry('Notion', () => notion.databases.retrieve({ database_id: databaseId }));
    if (!db.properties['Untis ID']) {
      console.log('Füge "Untis ID" Property zur Datenbank hinzu...');
      await retry('Notion', () => notion.databases.update({
        database_id: databaseId,
        properties: { 'Untis ID': { rich_text: {} } },
      }));
    }
  } catch (err) {
    console.error('Konnte "Untis ID" Property nicht hinzufügen:', err.message);
  }
}

async function ensureIgnorierenProperty() {
  try {
    const db = await retry('Notion', () => notion.databases.retrieve({ database_id: databaseId }));
    if (!db.properties['Ignorieren']) {
      console.log('Füge "Ignorieren" Property zur Datenbank hinzu...');
      await retry('Notion', () => notion.databases.update({
        database_id: databaseId,
        properties: { 'Ignorieren': { checkbox: {} } },
      }));
    }
  } catch (err) {
    console.error('Konnte "Ignorieren" Property nicht hinzufügen:', err.message);
  }
}

async function ensureSelectOptions(propertyName, names) {
  if (!names || names.length === 0) return;

  try {
    const db = await retry('Notion', () => notion.databases.retrieve({ database_id: databaseId }));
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

    await retry('Notion', () => notion.databases.update({
      database_id: databaseId,
      properties: { [propertyName]: { select: { options: allOptions } } },
    }));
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
    const startDate = new Date();
    const endDate = new Date();
    endDate.setDate(startDate.getDate() + DAYS_AHEAD);

    console.log(`Rufe Stundenplan ab (heute bis +${DAYS_AHEAD} Tage)...`);

    // Login und Abruf zusammen wiederholen: nach einem Verbindungsabbruch ist auch die Sitzung weg.
    // WebUntis fällt gern für ein paar Minuten aus, daher länger warten (15/30/45/60 s).
    let timetables;
    try {
      timetables = await retry('WebUntis', async () => {
        await untis.login();
        try {
          return await untis.getOwnTimetableForRange(startDate, endDate);
        } finally {
          try { await untis.logout(); } catch {}
        }
      }, 5, 15000);
    } catch (err) {
      if (!isTransient(err)) throw err;
      // Ausfall bei WebUntis, nicht bei uns: kein roter Lauf (und keine Fehler-Mail),
      // der nächste Lauf in 30–60 Minuten holt alles nach. Falsches Passwort o. Ä. scheitert weiter.
      console.log(`::warning::WebUntis nicht erreichbar (${err.code || err.status || err.message}). Übersprungen, der nächste Lauf holt es nach.`);
      return;
    }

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

    // Vorhandene Einträge lesen (nichts wird vorab gelöscht)
    const { ignoredIds, byKey, duplicates } = await loadExistingPages();

    // Ignorierte Einträge herausfiltern
    const filtered = merged.filter(p => {
      const ids = p.ids || [p.id];
      return !ids.some(id => ignoredIds.has(String(id)));
    });

    console.log(`${filtered.length} Einträge nach Filterung, ${byKey.size} bereits in Notion, ${ignoredIds.size} ignorierte IDs.`);

    const teacherNames = new Set();
    const roomNames = new Set();
    for (const p of filtered) {
      if (p.te?.[0]?.name) teacherNames.add(p.te[0].name);
      if (p.ro?.[0]?.name) roomNames.add(p.ro[0].name);
    }
    await ensureSelectOptions('Lehrer', [...teacherNames]);
    await ensureSelectOptions('Raum', [...roomNames]);

    let created = 0, updated = 0, archived = 0, errors = 0;
    const seen = new Set();

    for (const period of filtered) {
      const key = (period.ids || [period.id]).join(',');
      seen.add(key);
      try {
        const props = buildProperties(period);
        const pageId = byKey.get(key);
        if (pageId) {
          await retry('Notion', () => notion.pages.update({ page_id: pageId, properties: props }));
          updated++;
        } else {
          await retry('Notion', () => notion.pages.create({ parent: { database_id: databaseId }, properties: props }));
          created++;
          console.log(`  + ${formatDate(period.date)} ${formatTime(period.startTime)}–${formatTime(period.endTime)} ${props.Name.title[0].text.content} [${detectTypes(period).join(', ')}] ${buildNote(period)}`);
        }
        await sleep(350);
      } catch (err) {
        console.error(`Fehler bei Period ${period.id} (${formatDate(period.date)} ${formatTime(period.startTime)}):`, err.message);
        errors++;
      }
    }

    // Was Untis nicht mehr meldet (vorbei oder zurückgenommen), wird archiviert
    const stale = [...duplicates, ...[...byKey].filter(([key]) => !seen.has(key)).map(([, id]) => id)];
    for (const pageId of stale) {
      if (await archivePage(pageId)) archived++; else errors++;
    }

    console.log(`\nSync abgeschlossen: ${created} neu, ${updated} aktualisiert, ${archived} entfernt, ${errors} Fehler.`);
    if (errors > 0) process.exitCode = 1;
  } catch (error) {
    // Bei Netzwerkfehlern nur Code und Meldung ausgeben: das volle Fehlerobjekt enthält die
    // ganze Anfrage samt Zugangsdaten, und das Log dieses öffentlichen Repos ist für alle lesbar.
    console.error('Fehler bei der Synchronisation:', error?.isAxiosError ? `${error.code || ''} ${error.message}`.trim() : error);
    process.exitCode = 1;
  }
}

sync();
