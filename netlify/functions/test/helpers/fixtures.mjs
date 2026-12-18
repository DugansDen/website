// Small synthetic databases in the two real shapes. Nothing here is the
// owner's data: names, certs, prices and events are invented.
import { memoryDb } from './fake-turso.mjs';

// A tiny valid JPEG header is enough: the functions never decode images.
export const JPEG_A = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 0xff, 0xd9]);
export const JPEG_B = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9, 0xff, 0xd9]);

// ── Legacy shape (desktop app): items.data is a JSON blob ──────────────────
export const LEGACY_ITEMS = [
  ['S0001', 'Singles', { id: 'S0001', name: ' Arcanine ', set_name: 'Base Set', number: '23', variant: 'Holo', grade: 'LP', language: 'Japanese', list_price: 15, market_price: 400, featured: true, source_url: ' https://www.tcgplayer.com/product/1234/x ', cost: 3.21, acquisition_date: '01/02/2026' }],
  ['S0002', 'Singles', { id: 'S0002', name: 'Zapdos', set_name: 'Fossil', number: '15', variant: '', list_price: 0, market_price: 9.99, cost: 1 }],
  ['S0003', 'Singles', { id: 'S0003', name: 'Hidden Single', set_name: 'Jungle', number: '1', list_price: 60, hide_from_website: true }],
  ['S0004', 'Singles', { id: 'S0004', name: 'Sold Single', set_name: 'Jungle', number: '2', list_price: 60, skip_value_in_total: true }],
  ['S0005', 'Singles', { id: 'S0005', name: 'No Price', set_name: 'Jungle', number: '3' }],
  ['S0006', 'Singles', { id: 'S0006', name: 'Big Single', set_name: 'Jungle', number: '4', list_price: '250.00', grade: ' NM ' }],
  ['10000001', 'Graded', { id: '10000001', name: 'CHARIZARD-HOLO', set_name: 'POKEMON GAME', number: '4', variant: '1ST EDITION', grading_company: ' psa ', grade: ' MINT 9 ', list_price: 1200, featured: 1, cost: 500 }],
  ['10000002', 'Graded', { id: '10000002', name: 'Blastoise', set_name: 'POKEMON GAME', number: '2', variant: '', grading_company: 'CGC', grade: '8.5', language: 'Japanese', list_price: 99.99 }],
  ['10000003', 'Graded', { id: '10000003', name: 'Hidden Slab', set_name: 'X', number: '1', grading_company: 'BGS', grade: '9.5', list_price: 300, hide_from_website: true }],
  ['10000004', 'Graded', { id: '10000004', name: 'Venusaur', set_name: 'POKEMON GAME', number: '15', grading_company: 'BGS', grade: '9', market_price: 500 }],
  ['P0001', 'Sealed', { id: 'P0001', name: 'Gem Pack Vol. 2 Booster Box', language: 'Chinese', quantity: 3, list_price: 149.99, featured: true }],
  ['P0002', 'Sealed', { id: 'P0002', name: 'Sold Out Tin', quantity: 0, list_price: 30 }],
  ['P0003', 'Sealed', { id: 'P0003', name: 'Elite Trainer Box', list_price: 500 }],
  ['P0004', 'Sealed', { id: 'P0004', name: 'Hidden Box', quantity: 2, list_price: 80, hide_from_website: true }],
  ['X0001', 'Supplies', { id: 'X0001', name: 'Not a public class', list_price: 5 }],
];

export function legacyDb({ images = [] } = {}) {
  const db = memoryDb();
  db.exec(`
    CREATE TABLE items (id TEXT PRIMARY KEY, item_class TEXT, name TEXT, market_price REAL, data TEXT);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, event_date TEXT,
      starting_cash REAL, data TEXT, show_on_website INTEGER DEFAULT 0);
    CREATE TABLE item_images (item_id TEXT PRIMARY KEY, image_bytes BLOB,
      content_type TEXT DEFAULT 'image/jpeg', size_bytes INTEGER);
  `);
  const ins = db.prepare('INSERT INTO items (id, item_class, name, market_price, data) VALUES (?,?,?,?,?)');
  for (const [id, cls, d] of LEGACY_ITEMS) ins.run(id, cls, d.name, d.market_price ?? null, JSON.stringify(d));
  ins.run('S0998', 'Singles', 'Broken JSON', null, '{not json');
  ins.run('S0999', 'Singles', 'Null blob', null, null);

  const ev = db.prepare('INSERT INTO events (name, event_date, data, show_on_website) VALUES (?,?,?,?)');
  const E = (d, show) => ev.run(d.name, d.start_date || d.date || '', JSON.stringify(d), show ? 1 : 0);
  E({ name: 'Past Show', start_date: '06/06/2026', end_date: '06/07/2026', address: 'Old Hall', city: 'Waco', state: 'TX' }, true);
  E({ name: ' Ends Today Show ', start_date: '07/14/2026', end_date: '07/15/2026', address: ' Main Hall ', city: 'Dallas', state: 'TX' }, true);
  E({ name: 'Month Spanning Show', start_date: '07/31/2026', end_date: '08/02/2026', address: '', city: 'Austin', state: '' }, true);
  E({ name: 'ISO Show', start_date: '2026-09-05', end_date: '2026-09-05', city: '', state: '' }, true);
  E({ name: 'One Day Show', date: '08/15/2026', address: 'Expo', city: 'Belton', state: 'TX' }, true);
  E({ name: 'Not On Website', start_date: '08/20/2026', end_date: '08/21/2026' }, false);
  E({ name: 'No Dates' }, true);
  ev.run('Broken', '', '{nope', 1);

  const im = db.prepare('INSERT INTO item_images (item_id, image_bytes, content_type, size_bytes) VALUES (?,?,?,?)');
  for (const [id, bytes, type] of images) im.run(id, bytes, type || 'image/jpeg', bytes.length);
  return db;
}

// ── Platform shape: real columns, soft deletes, uuid ids ───────────────────
const PLATFORM_DDL = `
  CREATE TABLE items (
    id TEXT PRIMARY KEY, legacy_id TEXT, last_modified TEXT, client_id TEXT, deleted_at TEXT,
    item_class TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'live', name TEXT NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 1, market_price REAL, list_price REAL,
    skip_value_in_total INTEGER NOT NULL DEFAULT 0, cost_basis REAL, acquired_for REAL,
    set_name TEXT, number TEXT, variant TEXT, printing TEXT, language TEXT,
    grader TEXT, grade TEXT, cert TEXT, condition TEXT, source_url TEXT,
    hide_from_website INTEGER NOT NULL DEFAULT 0, featured INTEGER NOT NULL DEFAULT 0, meta TEXT);
  CREATE TABLE item_images (
    id TEXT PRIMARY KEY, legacy_id TEXT, last_modified TEXT, client_id TEXT, deleted_at TEXT,
    item_id TEXT NOT NULL, image_bytes_b64 TEXT, content_type TEXT NOT NULL DEFAULT 'image/jpeg',
    size_bytes INTEGER, role TEXT, sha256 TEXT, storage_key TEXT);
  CREATE UNIQUE INDEX uq_item_images_item ON item_images(item_id);
  CREATE TABLE events (
    id TEXT PRIMARY KEY, legacy_id TEXT, last_modified TEXT, client_id TEXT, deleted_at TEXT,
    name TEXT NOT NULL, start_date TEXT, end_date TEXT, venue TEXT, address TEXT, city TEXT,
    state TEXT, metro TEXT, show_on_website INTEGER NOT NULL DEFAULT 0, starting_cash REAL);
`;

export const uuid = n => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

/** The same inventory as LEGACY_ITEMS, as the importer would write it. */
export function platformRowsFromLegacy() {
  return LEGACY_ITEMS.filter(([, cls]) => cls !== 'Supplies').map(([id, cls, d], i) => ({
    id: uuid(i + 1), legacy_id: id, item_class: cls, status: 'live', name: d.name,
    quantity: d.quantity ?? 1, market_price: d.market_price ?? null,
    list_price: d.list_price == null ? null : Number(d.list_price),
    skip_value_in_total: d.skip_value_in_total ? 1 : 0, cost_basis: d.cost ?? null,
    set_name: d.set_name ?? null, number: d.number ?? null, variant: d.variant ?? null,
    language: d.language ?? null,
    grader: cls === 'Graded' ? d.grading_company : null,
    grade: cls === 'Graded' ? d.grade : null,
    cert: cls === 'Graded' ? id : null,
    condition: cls === 'Singles' ? (d.grade ?? null) : null,
    source_url: d.source_url ?? null,
    hide_from_website: d.hide_from_website ? 1 : 0, featured: d.featured ? 1 : 0,
  }));
}

export function platformDb({ items = platformRowsFromLegacy(), images = [], events = [] } = {}) {
  const db = memoryDb();
  db.exec(PLATFORM_DDL);
  const cols = ['id', 'legacy_id', 'deleted_at', 'item_class', 'status', 'name', 'quantity', 'market_price',
    'list_price', 'skip_value_in_total', 'cost_basis', 'set_name', 'number', 'variant', 'language',
    'grader', 'grade', 'cert', 'condition', 'source_url', 'hide_from_website', 'featured'];
  const ins = db.prepare(`INSERT INTO items (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
  for (const r of items) {
    const row = { deleted_at: null, status: 'live', quantity: 1, skip_value_in_total: 0, hide_from_website: 0, featured: 0, ...r };
    ins.run(...cols.map(c => row[c] ?? null));
  }
  const im = db.prepare('INSERT INTO item_images (id, legacy_id, deleted_at, item_id, image_bytes_b64, content_type, size_bytes) VALUES (?,?,?,?,?,?,?)');
  images.forEach((g, i) => im.run(uuid(9000 + i), g.legacy_id ?? null, g.deleted_at ?? null, g.item_id,
    g.bytes ? g.bytes.toString('base64') : null, g.content_type || 'image/jpeg', g.bytes ? g.bytes.length : null));
  const ev = db.prepare('INSERT INTO events (id, deleted_at, name, start_date, end_date, venue, address, city, state, show_on_website) VALUES (?,?,?,?,?,?,?,?,?,?)');
  events.forEach((e, i) => ev.run(uuid(5000 + i), e.deleted_at ?? null, e.name, e.start_date ?? null, e.end_date ?? null,
    e.venue ?? null, e.address ?? null, e.city ?? null, e.state ?? null, e.show_on_website === false ? 0 : 1));
  return db;
}

// ── Environment and invocation helpers ─────────────────────────────────────
// Host names are placeholders that resolve nowhere; fetch is stubbed anyway.
export const LEGACY_HOST = 'legacy.invalid';
export const PLATFORM_HOST = 'platform.invalid';
const ENV_KEYS = ['DEN_SOURCE', 'DEN_IMAGE_SOURCE', 'TURSO_URL', 'TURSO_TOKEN', 'DEN_PLATFORM_URL', 'DEN_PLATFORM_TOKEN'];

export function setEnv(vars) {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, vars);
}
export const LEGACY_ENV = { TURSO_URL: `libsql://${LEGACY_HOST}`, TURSO_TOKEN: 'test-legacy' };
export const PLATFORM_ENV = { DEN_SOURCE: 'platform', DEN_PLATFORM_URL: `https://${PLATFORM_HOST}/`, DEN_PLATFORM_TOKEN: 'test-platform' };

export const GET = (query = {}) => ({ httpMethod: 'GET', queryStringParameters: query });
