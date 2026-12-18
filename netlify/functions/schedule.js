/**
 * Netlify Function: /.netlify/functions/schedule
 *
 * Returns the upcoming show schedule as JSON: { generated, shows, source }.
 * Only events marked "show on website" that have not ended are included.
 * Each show has the shape of the static schedule.json the pages fall
 * back to (month, monthShort, dateRange, startDay, endDay, year,
 * monthNum, name, venue, city).
 *
 * Reads the legacy (desktop) database or the platform database, chosen
 * by DEN_SOURCE. Settings: see netlify/functions/README.md.
 */

import { resolveConfig, query, errorResponse } from '../lib/turso.js';

const MONTHS = [
  '', 'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

// ── Date helpers ──────────────────────────────────────────────────────────────
function parseDate(s) {
  if (!s) return null;
  // MM/DD/YYYY (CardInventory app convention)
  const mdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (mdy) return new Date(parseInt(mdy[3]), parseInt(mdy[1]) - 1, parseInt(mdy[2]));
  // YYYY-MM-DD (ISO fallback)
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) return new Date(parseInt(iso[1]), parseInt(iso[2]) - 1, parseInt(iso[3]));
  return null;
}

function buildDateRange(start, end) {
  if (!start || !end) return '';
  if (start.getMonth() === end.getMonth() && start.getFullYear() === end.getFullYear()) {
    return `${start.getDate()}–${end.getDate()}`;
  }
  const sm = MONTHS[start.getMonth() + 1].slice(0, 3).toUpperCase();
  const em = MONTHS[end.getMonth() + 1].slice(0, 3).toUpperCase();
  return `${sm} ${start.getDate()} – ${em} ${end.getDate()}`;
}

// ── Legacy (desktop) database ─────────────────────────────────────────────────
async function loadLegacy(cfg) {
  // Pull all show_on_website events. Filter end_date >= today in JS
  // because the date is stored as MM/DD/YYYY in the blob, not ISO.
  const rows = await query(cfg.db, `
    SELECT data
    FROM events
    WHERE show_on_website = 1
      AND data IS NOT NULL
  `);

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const shows = [];
  for (const row of rows) {
    let d = {};
    try { d = JSON.parse(row.data || '{}'); } catch { continue; }

    const startDate = parseDate(d.start_date || d.date);
    const endDate   = parseDate(d.end_date || d.start_date || d.date);

    if (!startDate || !endDate) continue;
    if (endDate < today) continue;

    const monthNum = startDate.getMonth() + 1;
    const month    = MONTHS[monthNum];
    const venue    = (d.address || '').trim();
    const city     = [d.city, d.state].filter(Boolean).join(', ');

    shows.push({
      month,
      monthShort: month.slice(0, 3).toUpperCase(),
      dateRange:  buildDateRange(startDate, endDate),
      startDay:   startDate.getDate(),
      endDay:     endDate.getDate(),
      year:       startDate.getFullYear(),
      monthNum,
      name:       (d.name || '').trim(),
      venue,
      city,
    });
  }
  return shows;
}

// ── Platform database ─────────────────────────────────────────────────────────
// Platform dates are ISO (YYYY-MM-DD, possibly with a time after it), but
// an event carried over from the desktop may still read MM/DD/YYYY.
function parsePlatformDate(s) {
  const v = String(s ?? '').trim();
  const iso = /^(\d{4}-\d{2}-\d{2})(?:[T ].*)?$/.exec(v);
  return parseDate(iso ? iso[1] : v);
}

// Midnight today on the calendar in America/Chicago, where the shows are,
// built the same way parseDate builds a date so the two compare cleanly.
function todayInChicago() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: 'numeric', day: 'numeric',
  }).formatToParts(new Date());
  const n = type => parseInt(parts.find(p => p.type === type).value, 10);
  return new Date(n('year'), n('month') - 1, n('day'));
}

async function loadPlatform(cfg) {
  const rows = await query(cfg.db, `
    SELECT name, start_date, end_date, venue, address, city, state
    FROM events
    WHERE show_on_website = 1
      AND deleted_at IS NULL
  `);

  const today = todayInChicago();
  const str = v => String(v ?? '').trim();

  const shows = [];
  for (const r of rows) {
    const startDate = parsePlatformDate(r.start_date);
    // No end date: a one-day show, over when its start date has passed.
    const endDate   = parsePlatformDate(r.end_date) || startDate;

    if (!startDate || !endDate) continue;
    if (endDate < today) continue;

    const monthNum = startDate.getMonth() + 1;
    const month    = MONTHS[monthNum];

    shows.push({
      month,
      monthShort: month.slice(0, 3).toUpperCase(),
      dateRange:  buildDateRange(startDate, endDate),
      startDay:   startDate.getDate(),
      endDay:     endDate.getDate(),
      year:       startDate.getFullYear(),
      monthNum,
      name:       str(r.name),
      // The desktop kept the hall in "address"; the platform has a venue
      // field as well. Use the venue name when there is one.
      venue:      str(r.venue) || str(r.address),
      city:       [str(r.city), str(r.state)].filter(Boolean).join(', '),
    });
  }
  return shows;
}

// ── Handler ───────────────────────────────────────────────────────────────────
export async function handler(event) {
  if (event.httpMethod !== 'GET') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  try {
    const cfg = resolveConfig();
    const shows = cfg.source === 'platform' ? await loadPlatform(cfg) : await loadLegacy(cfg);

    shows.sort((a, b) => {
      const da = new Date(a.year, a.monthNum - 1, a.startDay);
      const db = new Date(b.year, b.monthNum - 1, b.startDay);
      return da - db;
    });

    const generated = new Date().toLocaleString('en-US', {
      month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', hour12: true,
      timeZone: 'America/Chicago',
    });

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, s-maxage=300, max-age=60, stale-while-revalidate=600',
      },
      // `source` says which database this came from; the pages ignore it.
      body: JSON.stringify({ generated, shows, source: cfg.source }),
    };

  } catch (err) {
    console.error('schedule function error:', err);
    return errorResponse(err, 'Failed to load schedule');
  }
}
