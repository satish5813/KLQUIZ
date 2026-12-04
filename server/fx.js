// US dollar → rupee rate for the AI cost reports, fetched automatically every day.
//
// The rate of each IST day is kept in fx_rates and that day's AI spend is converted at it, so an old day's cost does
// not change when the dollar moves. Today's rate is refreshed every 6 hours (ECB reference rate via frankfurter.app,
// else open.er-api.com); past days that have AI spend but no rate yet are filled in from the ECB history. A day without
// a rate uses the nearest earlier day, else the rate in Admin → Settings. No candidate data is ever sent anywhere:
// the requests carry only the currency pair and a date.
const { all, get, run } = require('./db');

const FALLBACK = () => {
  const row = get("SELECT value FROM settings WHERE key = 'usd_inr'");
  return Number(row && row.value) || Number(process.env.USD_INR) || 93.32;
};
const istDay = (d = new Date()) => new Date(d.getTime() + 330 * 60e3).toISOString().slice(0, 10);

let cache = null; // [{ day, usd_inr, source }] sorted by day
const rows = () => (cache ||= all('SELECT day, usd_inr, source FROM fx_rates ORDER BY day'));

// The rate for an IST day ('YYYY-MM-DD'): that day's, else the latest earlier one, else the earliest known, else the
// Settings rate.
function rateOn(day) {
  const r = rows();
  let best = null;
  for (const x of r) { if (x.day <= day) best = x; else break; }
  return (best || r[0] || { usd_inr: FALLBACK() }).usd_inr;
}
const inrOn = (usd, day) => Math.round((usd || 0) * rateOn(day) * 100) / 100;
// IST day of a stored timestamp (ISO with Z, or SQLite's 'YYYY-MM-DD HH:MM:SS' UTC).
const dayOf = (ts) => (ts ? istDay(new Date(/Z$|[+-]\d\d:\d\d$/.test(ts) ? ts : `${String(ts).replace(' ', 'T')}Z`)) : istDay());

function save(day, rate, source) {
  if (!(rate > 1 && rate < 1000)) throw new Error(`implausible rate ${rate}`);
  run(`INSERT INTO fx_rates (day, usd_inr, source, fetched_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET usd_inr = excluded.usd_inr, source = excluded.source, fetched_at = excluded.fetched_at`,
  day, Math.round(rate * 10000) / 10000, source, new Date().toISOString());
  cache = null;
}

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
// The ECB rate in force on a date (the last business day on or before it); 'latest' for today.
async function ecb(date) {
  const j = await getJson(`https://api.frankfurter.app/${date}?from=USD&to=INR`);
  return { rate: Number(j.rates && j.rates.INR), source: `ECB ${j.date}` };
}

async function refreshToday() {
  const day = istDay();
  try {
    const x = await ecb('latest');
    save(day, x.rate, x.source);
  } catch (e1) {
    try {
      const j = await getJson('https://open.er-api.com/v6/latest/USD');
      save(day, Number(j.rates && j.rates.INR), `open.er-api.com ${String(j.time_last_update_utc || '').slice(5, 16)}`);
    } catch (e2) {
      console.error(`fx: could not fetch today's dollar rate (${e1.message}; ${e2.message}); using the last known rate`);
    }
  }
}

// Past days with AI spend (or exams) but no rate: fill from the ECB history, at most 60 per run.
async function backfill() {
  const today = istDay();
  const have = new Set(rows().map((r) => r.day));
  const days = all("SELECT DISTINCT date(datetime(at), '+330 minutes') d FROM ai_usage ORDER BY d DESC LIMIT 400")
    .map((r) => r.d).filter((d) => d && d < today && !have.has(d)).slice(0, 60);
  for (const d of days) {
    try { const x = await ecb(d); save(d, x.rate, x.source); } catch (e) { console.error(`fx: no rate for ${d}: ${e.message}`); break; }
  }
}

let timer = null;
function start() {
  if (process.env.FX_AUTO === '0' || timer) return;
  const go = () => refreshToday().then(backfill).catch((e) => console.error('fx:', e.message));
  setTimeout(go, 15000).unref();
  timer = setInterval(go, 6 * 3600e3);
  timer.unref();
}

const today = () => {
  const day = istDay();
  const r = rows().filter((x) => x.day <= day).pop();
  return r ? { day: r.day, usd_inr: r.usd_inr, source: r.source, current: r.day === day } : { day, usd_inr: FALLBACK(), source: 'Settings', current: false };
};

module.exports = { start, rateOn, inrOn, dayOf, istDay, today, refreshToday, backfill, FALLBACK };
