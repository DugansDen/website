import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installFakeTurso } from './helpers/fake-turso.mjs';
import {
  legacyDb, platformDb, setEnv, GET, LEGACY_ENV, PLATFORM_ENV, LEGACY_HOST, PLATFORM_HOST,
} from './helpers/fixtures.mjs';
import { handler } from '../schedule.js';

// Netlify runs functions in UTC. Run these the same way, so a test of the
// America/Chicago boundary cannot pass just because this machine is in Chicago.
process.env.TZ = 'UTC';

const baseline = JSON.parse(readFileSync(new URL('./fixtures/legacy-baseline.json', import.meta.url), 'utf8'));

let fake;
afterEach(() => { mock.timers.reset(); fake?.restore(); fake = null; });

const run = async (hosts, env, now) => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  setEnv(env);
  fake?.restore();
  fake = installFakeTurso(hosts);
  const res = await handler(GET());
  return { res, json: JSON.parse(res.body), calls: fake.calls };
};
const names = json => json.shows.map(s => s.name);
const platform = (events, now) => run({ [PLATFORM_HOST]: platformDb({ items: [], events }) }, PLATFORM_ENV, now);

test('legacy: output is the pre-change output, plus "source" at the end', async () => {
  const { res, calls } = await run({ [LEGACY_HOST]: legacyDb() }, LEGACY_ENV, baseline.clock);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.headers, baseline.schedule.headers);
  assert.equal(res.body, baseline.schedule.body.slice(0, -1) + ',"source":"legacy"}');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].host, LEGACY_HOST);
});

test('platform: same shape as the legacy feed; ISO, ISO with a time, and MM/DD/YYYY dates all read', async () => {
  const { res, json, calls } = await platform([
    { name: ' ISO Show ', start_date: '2026-07-18', end_date: '2026-07-19', venue: ' Expo Hall ', address: '1 Main St', city: ' Dallas ', state: 'TX' },
    { name: 'Desktop Dates', start_date: '07/31/2026', end_date: '8/2/2026', address: 'Old Hall', city: 'Austin', state: '' },
    { name: 'Timestamped', start_date: '2026-09-05T00:00:00.000Z', end_date: '2026-09-06 00:00:00', city: '', state: 'TX' },
    { name: 'Unreadable Date', start_date: 'next week', end_date: 'soon' },
    { name: 'No Dates' },
  ], '2026-07-15T17:00:00Z');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.headers, baseline.schedule.headers);
  assert.deepEqual(json, {
    generated: 'Jul 15, 2026, 12:00 PM',
    shows: [
      { month: 'July', monthShort: 'JUL', dateRange: '18\u201319', startDay: 18, endDay: 19, year: 2026, monthNum: 7,
        name: 'ISO Show', venue: 'Expo Hall', city: 'Dallas, TX' },
      { month: 'July', monthShort: 'JUL', dateRange: 'JUL 31 \u2013 AUG 2', startDay: 31, endDay: 2, year: 2026, monthNum: 7,
        name: 'Desktop Dates', venue: 'Old Hall', city: 'Austin' },
      { month: 'September', monthShort: 'SEP', dateRange: '5\u20136', startDay: 5, endDay: 6, year: 2026, monthNum: 9,
        name: 'Timestamped', venue: '', city: 'TX' },
    ],
    source: 'platform',
  });
  // Same keys, in the same order, as a legacy show.
  assert.deepEqual(Object.keys(json.shows[0]), Object.keys(JSON.parse(baseline.schedule.body).shows[0]));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].host, PLATFORM_HOST);
  assert.doesNotMatch(calls[0].sql[0], /starting_cash|logistics|notes|organizer|\*/);
});

test('platform: a show stays listed through its last day in America/Chicago, and drops at Chicago midnight', async () => {
  const events = [
    { name: 'Ends The 15th', start_date: '2026-07-14', end_date: '2026-07-15' },
    { name: 'One Day The 15th', start_date: '2026-07-15' },
    { name: 'Starts The 16th', start_date: '2026-07-16', end_date: '2026-07-17' },
  ];
  // 23:30 on the 15th in Chicago is already 04:30 UTC on the 16th.
  let r = await platform(events, '2026-07-16T04:30:00Z');
  assert.deepEqual(names(r.json), ['Ends The 15th', 'One Day The 15th', 'Starts The 16th']);
  assert.deepEqual(r.json.shows[1].dateRange, '15\u201315');
  // 00:30 on the 16th in Chicago.
  r = await platform(events, '2026-07-16T05:30:00Z');
  assert.deepEqual(names(r.json), ['Starts The 16th']);
  // Winter (CST, UTC-6): 23:30 on Dec 19 in Chicago is 05:30 UTC on Dec 20.
  const winter = [{ name: 'December Show', start_date: '2026-12-19', end_date: '2026-12-19' }];
  r = await platform(winter, '2026-12-20T05:30:00Z');
  assert.deepEqual(names(r.json), ['December Show']);
  r = await platform(winter, '2026-12-20T06:30:00Z');
  assert.deepEqual(names(r.json), []);
});

test('platform: shows that are not flagged for the website, or are deleted, are left out; the rest sort by start', async () => {
  const { json } = await platform([
    { name: 'Later', start_date: '2026-10-03', end_date: '2026-10-04' },
    { name: 'Flag Off', start_date: '2026-08-01', end_date: '2026-08-02', show_on_website: false },
    { name: 'Deleted', start_date: '2026-08-08', end_date: '2026-08-09', deleted_at: '2026-07-01T00:00:00.000Z' },
    { name: 'Sooner', start_date: '2026-08-15', end_date: '2026-08-16' },
    { name: 'Next Year', start_date: '2027-01-09', end_date: '2027-01-10' },
  ], '2026-07-15T17:00:00Z');
  assert.deepEqual(names(json), ['Sooner', 'Later', 'Next Year']);
});

test('settings: DEN_SOURCE=platform without its variables is a plain 500, and legacy is never read instead', async () => {
  const { res, json, calls } = await run({ [LEGACY_HOST]: legacyDb() }, { DEN_SOURCE: 'platform', ...LEGACY_ENV }, baseline.clock);
  assert.equal(res.statusCode, 500);
  assert.equal(json.error, 'DEN_SOURCE is "platform" but DEN_PLATFORM_URL and DEN_PLATFORM_TOKEN are not both set');
  assert.equal(calls.length, 0);
});

test('a database failure is a 500 with no detail; only GET is allowed', async () => {
  const { res, json } = await run({}, PLATFORM_ENV, baseline.clock);
  assert.equal(res.statusCode, 500);
  assert.deepEqual(json, { error: 'Failed to load schedule' });
  assert.equal((await handler({ httpMethod: 'POST' })).statusCode, 405);
});
