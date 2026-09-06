const { WebUntisAuth } = require('webuntis');
const { Client } = require('@notionhq/client');

const notion = new Client({ auth: process.env.NOTION_TOKEN });
const databaseId = process.env.NOTION_DATABASE_ID;

async function sync() {
  const untis = new WebUntisAuth(
    process.env.UNTIS_SCHOOL,
    process.env.UNTIS_USER,
    process.env.UNTIS_PASSWORD,
    process.env.UNTIS_SERVER
  );

  try {
    await untis.login();
    console.log('Erfolgreich bei WebUntis eingeloggt.');

    const timetables = await untis.getOwnTimetableForToday();
    
    for (const period of timetables) {
      const startTime = String(period.startTime).padStart(4, '0');
      const endTime = String(period.endTime).padStart(4, '0');
      const dateStr = String(period.date);
      
      const formattedDate = `${dateStr.substring(0, 4)}-${dateStr.substring(4, 6)}-${dateStr.substring(6, 8)}`;
      const subject = period.su && period.su[0] ? period.su[0].longName : 'Unterricht';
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

    console.log('Stundenplan erfolgreich synchronisiert!');
    await untis.logout();
  } catch (error) {
    console.error('Fehler bei der Synchronisation:', error);
    process.exit(1);
  }
}

sync();
