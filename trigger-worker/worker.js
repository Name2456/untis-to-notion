// schul-sync: Cloudflare Worker, der die Sync-Workflows pünktlich per
// workflow_dispatch startet (der GitHub-Zeitplan kommt oft Stunden zu spät).
//
// Cron Trigger: "*/30 * * * *" (UTC). Der Worker rechnet in deutscher Zeit
// (Europe/Berlin, Sommer-/Winterzeit automatisch) und entscheidet pro Slot,
// welche Repos gestartet werden.
// Secret: GITHUB_TOKEN (fine-grained, nur untis-, iserv- und moodle-to-notion,
// Permission "Actions: Read and write").

const OWNER = "Name2456";
const WORKFLOW = "sync.yml";
const REF = "main";

// Wochentag: 0 = So, 1 = Mo, ... 6 = Sa. Zeit als Minuten seit Mitternacht.
const SCHEDULES = {
  "untis-to-notion": ({ wd, h, m }) => {
    const werktag = wd >= 1 && wd <= 5;
    if (werktag && (h === 6 || h === 7)) return true;              // 6:00, 6:30, 7:00, 7:30
    if (werktag && m === 0 && h >= 8 && h <= 18) return true;      // stündlich 8–18 Uhr
    if (werktag && m === 0 && h === 20) return true;               // 20:00
    if (wd === 0 && m === 0 && (h === 18 || h === 20)) return true; // So 18:00, 20:00
    return false;
  },
  "iserv-to-notion": ({ wd, h, m }) => {
    const werktag = wd >= 1 && wd <= 5;
    if (werktag && h >= 7 && (h < 21 || (h === 21 && m === 0))) return true; // 7:00–21:00
    if ((wd === 0 || wd === 6) && m === 0 && (h === 9 || h === 18)) return true;
    return false;
  },
  "moodle-to-notion": ({ wd, h, m }) => {
    const werktag = wd >= 1 && wd <= 5;
    return werktag && m === 0 && (h === 8 || h === 12 || h === 16); // Mo–Fr 8:00, 12:00, 16:00
  },
};

const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/Berlin", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function berlinSlot(ms) {
  const slot = Math.round(ms / 1_800_000) * 1_800_000; // auf :00/:30 runden
  const p = Object.fromEntries(fmt.formatToParts(new Date(slot)).map((x) => [x.type, x.value]));
  return { wd: WD[p.weekday], h: Number(p.hour), m: Number(p.minute) };
}

export function reposFor(ms) {
  const t = berlinSlot(ms);
  return Object.keys(SCHEDULES).filter((repo) => SCHEDULES[repo](t));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function dispatch(repo, token) {
  const url = `https://api.github.com/repos/${OWNER}/${repo}/actions/workflows/${WORKFLOW}/dispatches`;
  let last = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "schul-sync-worker",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: REF }),
      });
      if (res.status === 204 || res.status === 200) return { repo, ok: true, attempt };
      last = `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`;
      if (res.status < 500 && res.status !== 429) break; // Auth-/Konfigfehler: Wiederholen hilft nicht
    } catch (e) {
      last = String(e);
    }
    if (attempt < 3) await sleep(attempt * 3000);
  }
  return { repo, ok: false, error: last };
}

export default {
  async scheduled(event, env, ctx) {
    const t = berlinSlot(event.scheduledTime);
    const label = `${["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"][t.wd]} ${String(t.h).padStart(2, "0")}:${String(t.m).padStart(2, "0")}`;
    const repos = reposFor(event.scheduledTime);
    if (!repos.length) return console.log(`${label}: nichts zu tun`);
    if (!env.GITHUB_TOKEN) throw new Error(`${label}: Secret GITHUB_TOKEN fehlt, nichts gestartet`);
    const results = await Promise.all(repos.map((r) => dispatch(r, env.GITHUB_TOKEN)));
    for (const r of results) console.log(`${label}: ${r.repo} ${r.ok ? `gestartet (Versuch ${r.attempt})` : `FEHLER ${r.error}`}`);
    if (results.some((r) => !r.ok)) throw new Error(`${label}: mindestens ein Start fehlgeschlagen`);
  },

  // Nur Anzeige, löst nichts aus: zeigt die deutsche Zeit und was im aktuellen Slot liefe.
  async fetch(request, env) {
    const now = Date.now();
    return Response.json({
      worker: "schul-sync",
      berlin: berlinSlot(now),
      slotRepos: reposFor(now),
      tokenGesetzt: Boolean(env.GITHUB_TOKEN),
    });
  },
};
