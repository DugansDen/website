import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installFakeTurso } from './helpers/fake-turso.mjs';
import {
  legacyDb, platformDb, platformRowsFromLegacy, uuid, setEnv, GET,
  LEGACY_ENV, PLATFORM_ENV, LEGACY_HOST, PLATFORM_HOST, JPEG_A, JPEG_B,
} from './helpers/fixtures.mjs';
import { handler } from '../inventory.js';

// Output of the functions as they were at 37982b1, before this change,
// for the synthetic legacy fixture (captured by running that code).
const baseline = JSON.parse(readFileSync(new URL('./fixtures/legacy-baseline.json', import.meta.url), 'utf8'));
const baseBody = JSON.parse(baseline.inventory.body);

let fake;
beforeEach(() => { mock.timers.enable({ apis: ['Date'], now: new Date(baseline.clock) }); });
afterEach(() => { mock.timers.reset(); fake?.restore(); fake = null; });

const run = async (hosts, env, event = GET()) => {
  setEnv(env);
  fake = installFakeTurso(hosts);
  const res = await handler(event);
  return { res, json: JSON.parse(res.body), calls: fake.calls };
};
const sqlOf = calls => calls.flatMap(c => c.sql).join('\n');

test('legacy: output is the pre-change output, plus the source fields at the end', async () => {
  const { res, calls } = await run({ [LEGACY_HOST]: legacyDb() }, LEGACY_ENV);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.headers, baseline.inventory.headers);
  // Byte for byte: the old body, with only the two new fields appended.
  assert.equal(res.body, baseline.inventory.body.slice(0, -1) + ',"source":"legacy","image_source":"legacy"}');
  // One round trip to the legacy database, and the image bytes are never asked for.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].host, LEGACY_HOST);
  assert.equal(calls[0].sql.length, 2);
  assert.doesNotMatch(sqlOf(calls), /image_bytes/);
});

test('legacy: DEN_SOURCE=legacy is the same as leaving it unset', async () => {
  const { res } = await run({ [LEGACY_HOST]: legacyDb() }, { ...LEGACY_ENV, DEN_SOURCE: ' Legacy ' });
  assert.equal(res.body, baseline.inventory.body.slice(0, -1) + ',"source":"legacy","image_source":"legacy"}');
});

test('legacy: a slab with a database image points at the image function, the rest keep the static path', async () => {
  const db = legacyDb({ images: [['10000001', JPEG_A], ['10000003', JPEG_B], ['P0001', JPEG_B], ['77777777', JPEG_B]] });
  const { json } = await run({ [LEGACY_HOST]: db }, LEGACY_ENV);
  const by = Object.fromEntries(json.graded.map(g => [g.cert_number, g.slab_image]));
  assert.deepEqual(by, {
    '10000001': `/.netlify/functions/item-image?id=10000001&v=${JPEG_A.length}`,
    '10000002': 'card_images/slab_10000002.jpg',
    '10000004': 'card_images/slab_10000004.jpg',
  });
  // Nothing else moved.
  const strip = j => ({ ...j, graded: j.graded.map(({ slab_image, ...g }) => g) });
  assert.deepEqual(strip(json), strip({ ...baseBody, source: 'legacy', image_source: 'legacy' }));
});

test('legacy: if the image table cannot be read, the feed still works with static paths', async () => {
  const db = legacyDb({ images: [['10000001', JPEG_A]] });
  db.exec('DROP TABLE item_images');
  const { res } = await run({ [LEGACY_HOST]: db }, LEGACY_ENV);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, baseline.inventory.body.slice(0, -1) + ',"source":"legacy","image_source":"legacy"}');
});

test('legacy: a cert that is not a safe id keeps the static path', async () => {
  const db = legacyDb();
  db.prepare('INSERT INTO items (id, item_class, name, data) VALUES (?,?,?,?)')
    .run('AB 12/3', 'Graded', 'Odd Cert', JSON.stringify({ id: 'AB 12/3', name: 'Odd Cert', grading_company: 'PSA', grade: '10' }));
  db.prepare('INSERT INTO item_images (item_id, image_bytes, size_bytes) VALUES (?,?,?)').run('AB 12/3', JPEG_A, JPEG_A.length);
  const { json } = await run({ [LEGACY_HOST]: db }, LEGACY_ENV);
  assert.equal(json.graded.find(g => g.name === 'Odd Cert').slab_image, 'card_images/slab_AB 12/3.jpg');
});

test('platform: the same inventory maps to the same public fields, for every class', async () => {
  const { res, json, calls } = await run({ [PLATFORM_HOST]: platformDb() }, PLATFORM_ENV);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.headers, baseline.inventory.headers);
  assert.deepEqual(json.singles, baseBody.singles);
  assert.deepEqual(json.graded, baseBody.graded);
  assert.deepEqual(json.sealed, baseBody.sealed);
  assert.equal(json.generated, baseBody.generated);
  assert.equal(json.source, 'platform');
  assert.equal(json.image_source, 'platform');
  assert.deepEqual(Object.keys(json), [...Object.keys(baseBody), 'source', 'image_source']);
  // Only the platform database is contacted, once, with the platform token.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].host, PLATFORM_HOST);
  assert.equal(calls[0].auth, 'Bearer test-platform');
});

test('platform: private columns are never selected, and no exact price is returned', async () => {
  const { res, calls } = await run({ [PLATFORM_HOST]: platformDb() }, PLATFORM_ENV);
  const sql = sqlOf(calls);
  assert.doesNotMatch(sql, /cost|acquired|acquisition|pct_market|trade_value|fmv|alt_url|cl_url|meta|image_bytes_b64\s*(,|AS)|SELECT\s+\*/i);
  // Prices appear once, inside the band expression, and nowhere else.
  assert.equal((sql.match(/list_price/g) || []).length, 1);
  assert.equal((sql.match(/market_price/g) || []).length, 1);
  for (const leak of ['1200', '149.99', '99.99', '9.99', 'band_price', 'list_price', 'market_price', 'legacy_id', uuid(1)]) {
    assert.ok(!res.body.includes(leak), `body must not contain ${leak}`);
  }
});

test('platform: hidden, sold, retired, pc, lost, deleted and zero-quantity items are not listed', async () => {
  const base = { item_class: 'Graded', grader: 'PSA', grade: '10', list_price: 50 };
  const items = [
    { ...base, id: uuid(1), name: 'Listed', cert: '1' },
    { ...base, id: uuid(2), name: 'Hidden', cert: '2', hide_from_website: 1 },
    { ...base, id: uuid(3), name: 'Skipped', cert: '3', skip_value_in_total: 1 },
    { ...base, id: uuid(4), name: 'Retired', cert: '4', status: 'retired' },
    { ...base, id: uuid(5), name: 'Personal', cert: '5', status: 'pc' },
    { ...base, id: uuid(6), name: 'Lost', cert: '6', status: 'lost' },
    { ...base, id: uuid(7), name: 'Deleted', cert: '7', deleted_at: '2026-07-01T00:00:00.000Z' },
    { ...base, id: uuid(8), name: 'Zero', cert: '8', quantity: 0 },
    { ...base, id: uuid(9), name: 'Other class', item_class: 'Supplies' },
    { id: uuid(10), name: 'Zero Sealed', item_class: 'Sealed', quantity: 0 },
    { id: uuid(11), name: 'Hidden Single', item_class: 'Singles', hide_from_website: 1 },
  ];
  const { json } = await run({ [PLATFORM_HOST]: platformDb({ items }) }, PLATFORM_ENV);
  assert.deepEqual(json.graded.map(g => g.name), ['Listed']);
  assert.deepEqual(json.singles, []);
  assert.deepEqual(json.sealed, []);
});

test('platform: slab image URL carries the item uuid; deleted or empty image rows do not count', async () => {
  const rows = platformRowsFromLegacy();
  const id = legacy => rows.find(r => r.legacy_id === legacy).id;
  const images = [
    { item_id: id('10000001'), bytes: JPEG_A },
    { item_id: id('10000002'), bytes: JPEG_B, deleted_at: '2026-07-01T00:00:00.000Z' },
    { item_id: id('10000004'), bytes: null },
    { item_id: id('10000003'), bytes: JPEG_B },   // hidden slab
  ];
  const { json, calls } = await run({ [PLATFORM_HOST]: platformDb({ images }) }, PLATFORM_ENV);
  const by = Object.fromEntries(json.graded.map(g => [g.cert_number, g.slab_image]));
  assert.deepEqual(by, {
    '10000001': `/.netlify/functions/item-image?id=${id('10000001')}&v=${JPEG_A.length}`,
    '10000002': 'card_images/slab_10000002.jpg',
    '10000004': 'card_images/slab_10000004.jpg',
  });
  assert.equal(calls.length, 1);
});

test('platform: cert number falls back to legacy_id; null text and language get the legacy defaults', async () => {
  const items = [
    { id: uuid(1), item_class: 'Graded', name: 'No Cert Column', legacy_id: '555', grader: 'cgc', grade: ' 9 ', market_price: 120 },
    { id: uuid(2), item_class: 'Graded', name: 'Nothing', grader: null, grade: null },
    { id: uuid(3), item_class: 'Singles', name: 'Bare Single' },
    { id: uuid(4), item_class: 'Sealed', name: '  ', quantity: 2 },
  ];
  const { json } = await run({ [PLATFORM_HOST]: platformDb({ items }) }, PLATFORM_ENV);
  assert.deepEqual(json.graded, [
    { name: 'No Cert Column', set: '', number: '', variant: '', language: 'English', grading_company: 'CGC', grade: '9',
      price_band: '$100\u2013$250', featured: false, cert_number: '555', slab_image: 'card_images/slab_555.jpg' },
    { name: 'Nothing', set: '', number: '', variant: '', language: 'English', grading_company: '', grade: '',
      price_band: null, featured: false, cert_number: null, slab_image: null },
  ]);
  assert.deepEqual(json.singles, [
    { name: 'Bare Single', set: '', number: '', variant: '', language: 'English', condition: 'NM', price_band: null, featured: false, tcgplayer_url: null },
  ]);
  assert.deepEqual(json.sealed, [
    { name: '', language: 'English', quantity: 2, price_band: null, featured: false, sealed_image: null },
  ]);
});

test('platform inventory with legacy images: URL has the uuid, the index comes from the legacy database by bound ids', async () => {
  const rows = platformRowsFromLegacy();
  const legacy = legacyDb({ images: [['10000001', JPEG_A], ['10000003', JPEG_B], ['10000004', JPEG_B]] });
  const { json, calls } = await run(
    { [PLATFORM_HOST]: platformDb(), [LEGACY_HOST]: legacy },
    { ...PLATFORM_ENV, ...LEGACY_ENV, DEN_IMAGE_SOURCE: 'legacy' });
  const id = l => rows.find(r => r.legacy_id === l).id;
  const by = Object.fromEntries(json.graded.map(g => [g.cert_number, g.slab_image]));
  assert.deepEqual(by, {
    '10000001': `/.netlify/functions/item-image?id=${id('10000001')}&v=${JPEG_A.length}`,
    '10000002': 'card_images/slab_10000002.jpg',
    '10000004': `/.netlify/functions/item-image?id=${id('10000004')}&v=${JPEG_B.length}`,
  });
  assert.equal(json.source, 'platform');
  assert.equal(json.image_source, 'legacy');
  assert.deepEqual(calls.map(c => c.host), [PLATFORM_HOST, LEGACY_HOST]);
  // Only the listed slabs are asked about (the hidden one is not), as bound parameters.
  assert.deepEqual([...calls[1].args[0].map(a => a.value)].sort(), ['10000001', '10000002', '10000004']);
  assert.doesNotMatch(calls[1].sql[0], /1000000|image_bytes/);
  assert.deepEqual(json.singles, baseBody.singles);
  assert.deepEqual(json.sealed, baseBody.sealed);
});

test('platform inventory with legacy images: legacy database down still lists the inventory', async () => {
  const { res, json } = await run({ [PLATFORM_HOST]: platformDb() }, { ...PLATFORM_ENV, ...LEGACY_ENV, DEN_IMAGE_SOURCE: 'legacy' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(json.graded, baseBody.graded);
});

test('settings: DEN_SOURCE=platform without its variables is a plain 500, and legacy is never read instead', async () => {
  for (const env of [
    { DEN_SOURCE: 'platform', ...LEGACY_ENV },
    { DEN_SOURCE: 'platform', ...LEGACY_ENV, DEN_PLATFORM_URL: PLATFORM_ENV.DEN_PLATFORM_URL },
    { DEN_SOURCE: 'platform', ...LEGACY_ENV, DEN_PLATFORM_TOKEN: 'test-platform' },
  ]) {
    const { res, json, calls } = await run({ [LEGACY_HOST]: legacyDb(), [PLATFORM_HOST]: platformDb() }, env);
    fake.restore();
    assert.equal(res.statusCode, 500);
    assert.equal(json.error, 'DEN_SOURCE is "platform" but DEN_PLATFORM_URL and DEN_PLATFORM_TOKEN are not both set');
    assert.equal(calls.length, 0);
    assert.ok(!res.body.includes('test-'));
  }
});

test('settings: an unknown DEN_SOURCE, or legacy images asked for without the legacy variables, is a 500', async () => {
  let r = await run({ [LEGACY_HOST]: legacyDb() }, { ...LEGACY_ENV, DEN_SOURCE: 'plataform' });
  assert.equal(r.res.statusCode, 500);
  assert.equal(r.json.error, 'DEN_SOURCE must be "legacy" or "platform"');
  assert.equal(r.calls.length, 0);
  fake.restore();
  r = await run({ [PLATFORM_HOST]: platformDb() }, { ...PLATFORM_ENV, DEN_IMAGE_SOURCE: 'legacy' });
  assert.equal(r.res.statusCode, 500);
  assert.match(r.json.error, /DEN_IMAGE_SOURCE/);
  assert.equal(r.calls.length, 0);
});

test('a database failure is a 500 with no detail; a platform query never reaches the legacy database', async () => {
  const { res, json, calls } = await run({ [LEGACY_HOST]: legacyDb() }, { ...PLATFORM_ENV, ...LEGACY_ENV });
  assert.equal(res.statusCode, 500);
  assert.deepEqual(json, { error: 'Failed to load inventory' });
  assert.deepEqual(calls.map(c => c.host), [PLATFORM_HOST]);
});

test('only GET is allowed', async () => {
  setEnv(LEGACY_ENV); const res = await handler({ httpMethod: "POST" });
  assert.equal(res.statusCode, 405);
});
