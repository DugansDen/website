import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeTurso } from './helpers/fake-turso.mjs';
import {
  legacyDb, platformDb, platformRowsFromLegacy, uuid, setEnv, GET,
  LEGACY_ENV, PLATFORM_ENV, LEGACY_HOST, PLATFORM_HOST, JPEG_A, JPEG_B,
} from './helpers/fixtures.mjs';
import { handler } from '../item-image.js';
import { handler as inventory } from '../inventory.js';

let fake;
afterEach(() => { fake?.restore(); fake = null; });

const run = async (hosts, env, query) => {
  setEnv(env);
  fake = installFakeTurso(hosts);
  const res = await handler(GET(query));
  return { res, calls: fake.calls };
};
const bytesOf = res => Buffer.from(res.body, 'base64');
const assert404 = res => {
  assert.equal(res.statusCode, 404);
  assert.equal(res.body, 'Not found');
  assert.equal(res.isBase64Encoded, undefined);
  assert.equal(res.headers['Cache-Control'], 'public, max-age=60');
  assert.equal(res.headers['Netlify-CDN-Cache-Control'], undefined);
};

// Every legacy item gets an image row, public or not, so a 404 below is
// the public rule at work and not a missing image.
const legacyAllImages = () => legacyDb({
  images: [
    ['10000001', JPEG_A], ['10000003', JPEG_B], ['S0001', JPEG_B], ['S0003', JPEG_B], ['S0004', JPEG_B],
    ['P0001', JPEG_B], ['P0002', JPEG_B], ['P0004', JPEG_B], ['X0001', JPEG_B], ['S0998', JPEG_B],
    ['S0999', JPEG_B], ['77777777', JPEG_B],
  ],
});

test('legacy: a listed slab returns its bytes (BLOB), type and year-long cache headers', async () => {
  const { res, calls } = await run({ [LEGACY_HOST]: legacyAllImages() }, LEGACY_ENV, { id: '10000001', v: '13' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.isBase64Encoded, true);
  assert.deepEqual(bytesOf(res), JPEG_A);
  assert.equal(res.body.length % 4, 0, 'base64 is padded (libSQL sends it unpadded)');
  assert.deepEqual(res.headers, {
    'Content-Type': 'image/jpeg',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Netlify-CDN-Cache-Control': 'public, durable, max-age=31536000, immutable',
    'Netlify-Vary': 'query=id|v',
    'X-Content-Type-Options': 'nosniff',
  });
  // One round trip, one statement, the id bound and not written into the SQL.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sql.length, 1);
  assert.deepEqual(calls[0].args[0], [{ type: 'text', value: '10000001' }]);
  assert.ok(!calls[0].sql[0].includes('10000001'));
});

test('legacy: public singles and sealed items are served too (the feed lists them)', async () => {
  for (const id of ['S0001', 'P0001']) {
    const { res } = await run({ [LEGACY_HOST]: legacyAllImages() }, LEGACY_ENV, { id });
    fake.restore();
    assert.equal(res.statusCode, 200, id);
    assert.deepEqual(bytesOf(res), JPEG_B);
  }
});

test('legacy: hidden, sold, sold-out, non-public-class, broken, orphaned and unknown ids all get the same 404', async () => {
  const cases = {
    '10000003': 'hidden slab', 'S0003': 'hidden single', 'S0004': 'sold (skip_value_in_total)',
    'P0002': 'sealed with quantity 0', 'P0004': 'hidden sealed', 'X0001': 'not a public class',
    'S0998': 'broken blob', 'S0999': 'null blob', '77777777': 'image with no item (sold card)',
    '10000002': 'listed slab with no image', '99999999': 'unknown id',
  };
  for (const [id, why] of Object.entries(cases)) {
    const { res } = await run({ [LEGACY_HOST]: legacyAllImages() }, LEGACY_ENV, { id });
    fake.restore();
    assert404(res);
    assert.ok(why);
  }
});

test('a malformed id is a 404 and never reaches the database', async () => {
  const bad = [undefined, '', ' ', '10000001 ', "1' OR '1'='1", '10000001;--', '../x', 'a/b', 'a.b', 'a_b',
    '%31', 'é', 'x'.repeat(65), '1\n2', ['10000001'], { id: 1 }];
  for (const id of bad) {
    const { res, calls } = await run({ [LEGACY_HOST]: legacyAllImages() }, LEGACY_ENV, id === undefined ? {} : { id });
    fake.restore();
    assert404(res);
    assert.equal(calls.length, 0, JSON.stringify(id));
  }
  setEnv(LEGACY_ENV);
  assert404(await handler({ httpMethod: 'GET' }));
  assert404(await handler({ httpMethod: 'GET', queryStringParameters: null }));
});

test('platform: a listed slab returns its bytes (base64 text column)', async () => {
  const id = platformRowsFromLegacy().find(r => r.legacy_id === '10000001').id;
  const db = platformDb({ images: [{ item_id: id, bytes: JPEG_A, content_type: 'image/png' }] });
  const { res, calls } = await run({ [PLATFORM_HOST]: db }, PLATFORM_ENV, { id, v: '13' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.isBase64Encoded, true);
  assert.deepEqual(bytesOf(res), JPEG_A);
  assert.equal(res.headers['Content-Type'], 'image/png');
  assert.equal(res.headers['Netlify-CDN-Cache-Control'], 'public, durable, max-age=31536000, immutable');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].host, PLATFORM_HOST);
  assert.deepEqual(calls[0].args[0], [{ type: 'text', value: id }]);
  assert.doesNotMatch(calls[0].sql[0], /cost|price|acquired/i);
});

test('platform: hidden, sold, retired, pc, lost, deleted, zero-quantity and unknown items get a 404', async () => {
  const base = { item_class: 'Graded', grader: 'PSA', grade: '10' };
  const items = [
    { ...base, id: uuid(1), name: 'Listed', cert: '1' },
    { ...base, id: uuid(2), name: 'Hidden', hide_from_website: 1 },
    { ...base, id: uuid(3), name: 'Skipped', skip_value_in_total: 1 },
    { ...base, id: uuid(4), name: 'Retired', status: 'retired' },
    { ...base, id: uuid(5), name: 'Personal', status: 'pc' },
    { ...base, id: uuid(6), name: 'Lost', status: 'lost' },
    { ...base, id: uuid(7), name: 'Deleted', deleted_at: '2026-07-01T00:00:00.000Z' },
    { ...base, id: uuid(8), name: 'Zero', quantity: 0 },
    { ...base, id: uuid(9), name: 'Other class', item_class: 'Supplies' },
    { ...base, id: uuid(10), name: 'Image deleted' },
    { ...base, id: uuid(11), name: 'Image empty' },
    { ...base, id: uuid(12), name: 'No image' },
  ];
  const images = items.slice(0, 11).map((it, i) => ({
    item_id: it.id, bytes: i === 10 ? null : JPEG_A, deleted_at: i === 9 ? '2026-07-01T00:00:00.000Z' : null,
  }));
  const make = () => platformDb({ items, images });
  let r = await run({ [PLATFORM_HOST]: make() }, PLATFORM_ENV, { id: uuid(1) });
  assert.equal(r.res.statusCode, 200);
  fake.restore();
  for (let n = 2; n <= 13; n++) {
    r = await run({ [PLATFORM_HOST]: make() }, PLATFORM_ENV, { id: uuid(n) });
    fake.restore();
    assert404(r.res);
  }
  // A cert number is not a platform id.
  r = await run({ [PLATFORM_HOST]: make() }, PLATFORM_ENV, { id: '1' });
  assert404(r.res);
});

test('platform inventory with legacy images: public check on the platform, bytes from the legacy database', async () => {
  const rows = platformRowsFromLegacy();
  const id = l => rows.find(r => r.legacy_id === l).id;
  const hosts = () => ({ [PLATFORM_HOST]: platformDb(), [LEGACY_HOST]: legacyAllImages() });
  const env = { ...PLATFORM_ENV, ...LEGACY_ENV, DEN_IMAGE_SOURCE: 'legacy' };

  let r = await run(hosts(), env, { id: id('10000001') });
  assert.equal(r.res.statusCode, 200);
  assert.deepEqual(bytesOf(r.res), JPEG_A);
  assert.deepEqual(r.calls.map(c => c.host), [PLATFORM_HOST, LEGACY_HOST]);
  assert.deepEqual(r.calls[1].args[0], [{ type: 'text', value: '10000001' }]);
  assert.deepEqual(r.calls.map(c => c.auth), ['Bearer test-platform', 'Bearer test-legacy']);
  fake.restore();

  // Hidden on the platform: the legacy database is never asked.
  r = await run(hosts(), env, { id: id('10000003') });
  assert404(r.res);
  assert.deepEqual(r.calls.map(c => c.host), [PLATFORM_HOST]);
  fake.restore();

  // Listed, but no image in the legacy database.
  r = await run(hosts(), env, { id: id('10000002') });
  assert404(r.res);
  fake.restore();

  // The legacy id itself is not accepted when the platform is the source.
  r = await run(hosts(), env, { id: '10000001' });
  assert404(r.res);
});

test('the URL the feed emits is one the image function serves, in every mode', async () => {
  const rows = platformRowsFromLegacy();
  const pid = rows.find(r => r.legacy_id === '10000001').id;
  const modes = [
    [{ [LEGACY_HOST]: () => legacyDb({ images: [['10000001', JPEG_A]] }) }, LEGACY_ENV],
    [{ [PLATFORM_HOST]: () => platformDb({ images: [{ item_id: pid, bytes: JPEG_A }] }) }, PLATFORM_ENV],
    [{ [PLATFORM_HOST]: () => platformDb(), [LEGACY_HOST]: () => legacyDb({ images: [['10000001', JPEG_A]] }) },
      { ...PLATFORM_ENV, ...LEGACY_ENV, DEN_IMAGE_SOURCE: 'legacy' }],
  ];
  for (const [makers, env] of modes) {
    setEnv(env);
    fake = installFakeTurso(Object.fromEntries(Object.entries(makers).map(([h, f]) => [h, f()])));
    const feed = JSON.parse((await inventory(GET())).body);
    const url = feed.graded.find(g => g.cert_number === '10000001').slab_image;
    assert.match(url, /^\/\.netlify\/functions\/item-image\?id=[A-Za-z0-9-]+&v=13$/);
    const q = Object.fromEntries(new URL(url, 'https://example.invalid').searchParams);
    const res = await handler(GET(q));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(bytesOf(res), JPEG_A);
    fake.restore();
  }
});

test('a stored type that is not an image type, or an image too large to return, is a 404', async () => {
  let r = await run({ [LEGACY_HOST]: legacyDb({ images: [['10000001', JPEG_A, 'text/html']] }) }, LEGACY_ENV, { id: '10000001' });
  assert404(r.res);
  fake.restore();
  const big = Buffer.alloc(4_200_000, 7);   // 5.6 MB as base64
  r = await run({ [LEGACY_HOST]: legacyDb({ images: [['10000001', big]] }) }, LEGACY_ENV, { id: '10000001' });
  assert404(r.res);
  fake.restore();
  const realistic = Buffer.alloc(335_008, 7);   // the largest stored image today
  r = await run({ [LEGACY_HOST]: legacyDb({ images: [['10000001', realistic]] }) }, LEGACY_ENV, { id: '10000001' });
  assert.equal(r.res.statusCode, 200);
  assert.equal(bytesOf(r.res).length, 335_008);
});

test('settings and methods: missing platform variables is a plain 500 with no database call; POST is a 405', async () => {
  let r = await run({ [LEGACY_HOST]: legacyAllImages() }, { DEN_SOURCE: 'platform', ...LEGACY_ENV }, { id: '10000001' });
  assert.equal(r.res.statusCode, 500);
  assert.equal(JSON.parse(r.res.body).error, 'DEN_SOURCE is "platform" but DEN_PLATFORM_URL and DEN_PLATFORM_TOKEN are not both set');
  assert.equal(r.res.headers['Cache-Control'], 'no-store');
  assert.equal(r.calls.length, 0);
  fake.restore();
  // Database unreachable: 500, no detail.
  r = await run({}, LEGACY_ENV, { id: '10000001' });
  assert.equal(r.res.statusCode, 500);
  assert.deepEqual(JSON.parse(r.res.body), { error: 'Failed to load image' });
  setEnv(LEGACY_ENV);
  assert.equal((await handler({ httpMethod: 'POST', queryStringParameters: { id: '10000001' } })).statusCode, 405);
});
