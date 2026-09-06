const { WebUntis } = require('webuntis');
const { Client } = require('@notionhq/client');

const notion = new Client({ auth: process.env.NOTION_TOKEN });
const databaseId = process.env.NOTION_DATABASE_ID;

async function sync() {
  const untis = new WebUntis(
    process.env.UNTIS_SCHOOL,
    process.env.UNTIS_USER,
    process.env.UNTIS_PASSWORD,
    process.env.UNTIS_SERVER
  );

  try {
    await untis.login();
    console.log('Erfolgreich bei WebUntis eingeloggt.');

    const startDate = new Date();
    const endDate = new Date();
    endDate.setDate(startDate.getDate() + 7);

    console.log(`Rufe Stundenplan ab...`);
    
    let timetables = [];
    try {
      timetables = await untis.getOwnTimetableForRange(startDate, endDate);
    } catch (e) {
      console.log('Hinweis: Konnte Range nicht laden.');
    }
    
    console.log(`${timetables.length} Gesamteinträge erhalten. Filtere nach Änderungen...`);

    for (const period of timetables) {
      const isCancelled = period.code === 'cancelled' || period.stat === 'cancelled';
      const isIrregular = period.code === 'irregular' || period.stat === 'irregular';
      const hasSubstText = period.lsttext && period.lsttext.trim() !== '';

      // Nur Änderungen berücksichtigen
      if (!isCancelled && !isIrregular && !hasSubstText) {
        continue;
      }

      const rawTime = String(period.startTime).padStart(4, '0');
      const hours = rawTime.substring(0, 2);
      const minutes = rawTime.substring(2, 4);

      const dateStr = String(period.date);
      const formattedDate = `${dateStr.substring(0, 4)}-${dateStr.substring(4, 6)}-${dateStr.substring(6, 8)}`;
      
      let subject = 'Unterricht';
      if (period.su && period.su[0]) {
        subject = period.su[0].longName || period.su[0].name || 'Unterricht';
      }

      // Wir sammeln alle passenden Typen in einer Liste für das Multi-select Feld
      let typesList = [];
      if (isCancelled) {
        typesList.push({ name: 'Entfall' });
      } else {
        // Wenn es nicht entfällt, aber geändert ist, schauen wir, was zutrifft
        typesList.push({ name: 'Vertretung' });
        
        // Optional: Falls du im WebUntis-Text Hinweise auf Raumwechsel oder Lehreränderung findest,
        // kannst du das hier verfeinern. Standardmäßig setzen wir es als Vertretung/Änderung.
        if (period.ro && period.ro.length > 0) {
          // Beispiel: Wenn ein Raum zugewiesen ist
          // typesList.push({ name: 'Raumwechsel' });
        }
      }

      const teacher = period.te && period.te[0] ? period.te[0].name : '';
      const room = period.ro && period.ro[0] ? period.ro[0].name : '';
      const note = period.lsttext || '';

      await notion.pages.create({
        parent: { database_id: databaseId },
        properties: {
          Name: {
            title: [{ text: { content: subject } }]
          },
          Datum: {
            date: { start: `${formattedDate}T${hours}:${minutes}:00` }
          },
          Lehrer: {
            select: teacher ? { name: teacher } : null
          },
          Raum: {
            select: room ? { name: room } : null
          },
          "Notiz / Info": {
            rich_text: [{ text: { content: note } }]
          },
          // Hier übergeben wir das Ganze als Multi-select (Mehrfachauswahl)
          "Typ": {
            multi_select: typesList
          }
        }
      });
    }

    console.log('Multi-select Synchronisation erfolgreich abgeschlossen!');
    await untis.logout();
  } catch (error) {
    console.error('Fehler bei der Synchronisation:', error);
    process.exit(1);
  }
}

sync();
