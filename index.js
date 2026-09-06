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

    // Für den Alltag rufen wir ab jetzt standardmäßig heute und die nächsten Tage ab (oder hier flexibel anpassen)
    const startDate = new Date('2026-09-02');
    const endDate = new Date('2026-09-04');

    console.log(`Rufe Stundenplan ab...`);
    let timetables = [];
    try {
      timetables = await untis.getOwnTimetableForRange(startDate, endDate);
    } catch (e) {
      console.log('Hinweis: Konnte Range nicht laden.');
    }
    
    console.log(`${timetables.length} Gesamteinträge von WebUntis erhalten. Filtere nach Änderungen...`);

    for (const period of timetables) {
      // Prüfen, ob die Stunde eine Änderung ist (Entfall, Vertretung, Raumänderung, Irregulär etc.)
      const isCancelled = period.code === 'cancelled' || period.stat === 'cancelled';
      const isIrregular = period.code === 'irregular' || period.stat === 'irregular';
      const hasSubstText = period.lsttext && period.lsttext.trim() !== ''; // Vertretungstext vorhanden

      // Wenn es eine ganz normale Stunde ohne Auffälligkeiten ist, überspringen wir sie
      if (!isCancelled && !isIrregular && !hasSubstText) {
        continue;
      }

      const startTime = String(period.startTime).padStart(4, '0');
      const dateStr = String(period.date);
      const formattedDate = `${dateStr.substring(0, 4)}-${dateStr.substring(4, 6)}-${dateStr.substring(6, 8)}`;
      
      let subject = 'Unterricht';
      if (period.su && period.su[0] && (period.su[0].longName || period.su[0].name)) {
        subject = period.su[0].longName || period.su[0].name;
      }

      // Präfix je nach Art der Änderung
      if (isCancelled) {
        subject = '[ENTFALL] ' + subject;
      } else if (hasSubstText || isIrregular) {
        subject = '[VERTRETUNG/ÄNDERUNG] ' + subject;
      }

      const teacher = period.te && period.te[0] ? period.te[0].name : '';
      const room = period.ro && period.ro[0] ? period.ro[0].name : '';

      await notion.pages.create({
        parent: { database_id: databaseId },
        properties: {
          Name: {
            title: [{ text: { content: subject } }]
          },
          Datum: {
            date: { start: `${formattedDate}T${startTime.substring(0,2)}:${startTime.substring(2,4)}:00` }
          },
          Lehrer: {
            rich_text: [{ text: { content: teacher } }]
          },
          Raum: {
            rich_text: [{ text: { content: room } }]
          }
        }
      });
    }

    console.log('Nur die relevanten Änderungen wurden erfolgreich synchronisiert!');
    await untis.logout();
  } catch (error) {
    console.error('Fehler bei der Synchronisation:', error);
    process.exit(1);
  }
}

sync();
