/**
 * Netlify Function: /.netlify/functions/item-image?id=<item id>&v=<size>
 *
 * Returns the front image the inventory app stored for one item, from
 * the database's item_images table. The inventory feed emits these URLs
 * as a graded card's `slab_image`.
 *
 * What it will serve: an image for an item the inventory feed would
 * itself list right now (same rule, from ../lib/public-items.js), and
 * nothing else. A hidden, sold, retired, deleted or unknown item, a
 * malformed id, or an item with no image all get the same bare 404.
 *
 * `id` is the item's id in the database the feed reads: the cert number
 * or sticker code on the legacy database, the item's uuid on the
 * platform database. `v` is not read here; it is in the URL so that a
 * replaced image gets a new URL, because the response for any one URL
 * is cached for a year by the CDN and the browser.
 *
 * Request input reaches the database only as a bound parameter.
 *
 * Settings: see netlify/functions/README.md.
 */

import { resolveConfig, query, errorResponse } from '../lib/turso.js';
import {
  legacyPublicWhere, PLATFORM_PUBLIC_WHERE,
  legacyPublicData, isValidImageId,
} from '../lib/public-items.js';

const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

// A function response tops out near 6 MB once base64-encoded. Stored
// images are resized by the app to a few hundred KB at most; anything
// that would not fit is treated as not there.
const MAX_BASE64_LENGTH = 5_500_000;

const YEAR = 31536000;

function notFound() {
  return {
    statusCode: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      // Brief, so an item that is un-hidden, or gets an image, shows up soon.
      'Cache-Control': 'public, max-age=60',
      'Netlify-Vary': 'query=id|v',
    },
    body: 'Not found',
  };
}

// A legacy BLOB arrives as { base64 } (libSQL leaves the padding off);
// the platform column is base64 text already.
function toBase64(value) {
  const raw = value && typeof value === 'object' ? value.base64 : value;
  if (typeof raw !== 'string' || !raw) return null;
  const b64 = raw.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (!b64 || !/^[A-Za-z0-9+/]+$/.test(b64)) return null;
  return b64 + '='.repeat((4 - (b64.length % 4)) % 4);
}

// ── Where the bytes are, by source ────────────────────────────────────────────
async function legacyImage(cfg, id) {
  const rows = await query(cfg.db, `
      SELECT i.item_class, i.data, m.image_bytes AS bytes, m.content_type
      FROM items i
      JOIN item_images m ON m.item_id = i.id
      WHERE i.id = ?
        AND ${legacyPublicWhere('i.')}
      LIMIT 1
    `, [id]);
  const row = rows[0];
  return row && legacyPublicData(row) ? row : null;
}

async function platformImage(cfg, id) {
  const rows = await query(cfg.db, `
      SELECT m.image_bytes_b64 AS bytes, m.content_type
      FROM items i
      JOIN item_images m ON m.item_id = i.id
      WHERE i.id = ?
        AND ${PLATFORM_PUBLIC_WHERE}
        AND m.deleted_at IS NULL
      LIMIT 1
    `, [id]);
  return rows[0] || null;
}

// Platform inventory, images still in the legacy database: the platform
// decides whether the item is public, the legacy database has the bytes
// under the id the desktop app knew the card by.
async function platformItemLegacyImage(cfg, id) {
  const items = await query(cfg.db, `
      SELECT i.legacy_id, i.cert
      FROM items i
      WHERE i.id = ?
        AND ${PLATFORM_PUBLIC_WHERE}
      LIMIT 1
    `, [id]);
  if (!items[0]) return null;
  const key = String(items[0].legacy_id ?? '').trim() || String(items[0].cert ?? '').trim();
  if (!isValidImageId(key)) return null;
  const rows = await query(cfg.imageDb, `
      SELECT image_bytes AS bytes, content_type
      FROM item_images
      WHERE item_id = ?
      LIMIT 1
    `, [key]);
  return rows[0] || null;
}

// ── Handler ───────────────────────────────────────────────────────────────────
export async function handler(event) {
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'HEAD') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  try {
    const cfg = resolveConfig();

    const id = event.queryStringParameters?.id;
    if (!isValidImageId(id)) return notFound();

    const row = cfg.source === 'legacy' ? await legacyImage(cfg, id)
      : cfg.imageSource === 'platform' ? await platformImage(cfg, id)
        : await platformItemLegacyImage(cfg, id);
    if (!row) return notFound();

    const body = toBase64(row.bytes);
    const type = String(row.content_type || 'image/jpeg').trim().toLowerCase();
    if (!body || body.length > MAX_BASE64_LENGTH || !ALLOWED_TYPES.has(type)) return notFound();

    return {
      statusCode: 200,
      headers: {
        'Content-Type': type,
        // An item's image does not change under one URL (the feed puts the
        // stored size in `v`), so both the browser and the CDN keep it for
        // a year. `durable` shares the CDN copy between edge locations, so
        // most visitors never reach this function or the database.
        'Cache-Control': `public, max-age=${YEAR}, immutable`,
        'Netlify-CDN-Cache-Control': `public, durable, max-age=${YEAR}, immutable`,
        // Only id and v pick the response; other query strings (utm_ and
        // the like) must not create new cache entries.
        'Netlify-Vary': 'query=id|v',
        'X-Content-Type-Options': 'nosniff',
      },
      body,
      isBase64Encoded: true,
    };

  } catch (err) {
    console.error('item-image function error:', err);
    return errorResponse(err, 'Failed to load image');
  }
}
