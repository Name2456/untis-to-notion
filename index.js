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
    
    console.log(`${timetables.length} Gesamteinträge von WebUntis erhalten. Filtere nach Änderungen...`);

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
      if (period.su && period.su[0] && (period.su[0].longName || period.su[0].name)) {
        subject = period.su[0].longName || period.su[0].name;
      }

      let statusType = 'Änderung';
      if (isCancelled) {
        subject = '[ENTFALL] ' + subject;
        statusType = 'Entfall';
      } else if (hasSubstText || isIrregular) {
        subject = '[VERTRETUNG] ' + subject;
        statusType = 'Vertretung';
      }

      const teacher = period.te && period.te[0] ? period.te[0].name : '';
      const room = period.ro && period.ro[0] ? period.ro[0].name : '';
      
      // Hier holen wir den Vertretungstext / die Notiz der Lehrer ab (falls vorhanden)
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
            rich_text: [{ text: { content: teacher } }]
          },
          Raum: {
            rich_text: [{ text: { content: room } }]
          },
          // Falls du die Spalten in Notion angelegt hast, werden sie hierbefüllt:
          ...(databaseId && {
            "Notiz / Info": {
              rich_text: [{ text: { content: note } }]
            },
            "Typ": {
              select: { name: statusType }
            }
          })
        }
      });
    }

    console.log('Alle Attribute und Änderungen erfolgreich synchronisiert!');
    await untis.logout();
  } catch (error) {
    console.error('Fehler bei der Synchronisation:', error);
    process.exit(1);
  }
}

sync();
