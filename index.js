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

    const startDate = new Date('2026-09-02');
    const endDate = new Date('2026-09-04');

    console.log(`Rufe Stundenplan ab von ${startDate.toISOString().split('T')[0]} bis ${endDate.toISOString().split('T')[0]}...`);
    
    let timetables = [];
    try {
      timetables = await untis.getOwnTimetableForRange(startDate, endDate);
    } catch (e) {
      console.log('Hinweis: Konnte Range nicht komplett laden.');
    }
    
    console.log(`${timetables.length} Einträge von WebUntis erhalten.`);

    for (const period of timetables) {
      const startTime = String(period.startTime).padStart(4, '0');
      const dateStr = String(period.date);
      const formattedDate = `${dateStr.substring(0, 4)}-${dateStr.substring(4, 6)}-${dateStr.substring(6, 8)}`;
      
      // Sicherer Fallback, falls kein Fachname existiert
      let subject = 'Unterricht';
      if (period.su && period.su[0] && (period.su[0].longName || period.su[0].name)) {
        subject = period.su[0].longName || period.su[0].name;
      }
      
      if (period.code === 'cancelled' || period.stat === 'cancelled') {
        subject = '[ENTFALL] ' + subject;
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

    console.log('Synchronisation erfolgreich abgeschlossen!');
    await untis.logout();
  } catch (error) {
    console.error('Fehler bei der Synchronisation:', error);
    process.exit(1);
  }
}

sync();
