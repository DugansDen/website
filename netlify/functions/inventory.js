/**
 * Netlify Function: /.netlify/functions/inventory
 *
 * Returns the public inventory as JSON: { generated, singles, graded,
 * sealed, source, image_source }. Reads the legacy (desktop) database or
 * the platform database, chosen by DEN_SOURCE; the JSON shape is the
 * same either way, so the pages do not care which.
 *
 * Only a price BAND ever leaves this function. Cost, acquisition, market
 * price and the exact list price are never returned; on the platform
 * database they are never selected either, apart from the one price the
 * band is worked out from.
 *
 * A graded card's `slab_image` points at the item-image function when
 * the database holds an image for it, and otherwise at the static file
 * card_images/slab_<cert>.jpg (which the page already handles when it
 * is missing).
 *
 * Settings: see netlify/functions/README.md.
 */

import { resolveConfig, pipeline, errorResponse } from '../lib/turso.js';
import {
  legacyPublicWhere, PLATFORM_PUBLIC_WHERE,
  legacyPublicData, legacySealedQuantity, itemImageUrl, isValidImageId,
} from '../lib/public-items.js';

// ── Price band tables (must match _export_inventory_preview.py) ───────────────
const BANDS_SINGLES = [
  [    10, 'Under $10'],
  [    20, '$10\u201320'],
  [    50, '$20\u201350'],
  [   100, '$50\u2013$100'],
  [   250, '$100\u2013$250'],
  [  null, '$250+'],
];

const BANDS_GRADED = [
  [   100, 'Under $100'],
  [   250, '$100\u2013$250'],
  [   500, '$250\u2013$500'],
  [  1000, '$500\u20131,000'],
  [  null, '$1,000+'],
];

const BANDS_SEALED = [
  [    50, 'Under $50'],
  [   150, '$50\u2013$150'],
  [   500, '$150\u2013$500'],
  [  null, '$500+'],
];

function priceBand(price, cls) {
  if (!price || price <= 0) return null;
  const table = cls === 'Graded' ? BANDS_GRADED : cls === 'Sealed' ? BANDS_SEALED : BANDS_SINGLES;
  for (const [ceiling, label] of table) {
    if (ceiling === null || price < ceiling) return label;
  }
  return table[table.length - 1][1];
}

const text = v => (v === null || v === undefined ? '' : String(v));

function staticSlabPath(cert) {
  return cert ? `card_images/slab_${cert}.jpg` : null;
}

function sealedImagePath(name) {
  const sealedSlug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  return sealedSlug ? `card_images/sealed_${sealedSlug}.jpg` : null;
}

function need(result, what) {
  if (result.error) throw new Error(`Turso error (${what}): ${result.error}`);
  return result.rows;
}

// The image index is a list of ids and sizes, never the bytes. If it
// cannot be read the feed still works: every slab gets its static path.
function imageIndex(result) {
  const index = new Map();
  if (result.error) {
    console.error('inventory: image index unavailable, using static slab paths:', result.error);
    return index;
  }
  for (const r of result.rows) index.set(String(r.item_id), r.size_bytes ?? 0);
  return index;
}

// ── Legacy (desktop) database ─────────────────────────────────────────────────
async function loadLegacy(cfg) {
  const [itemsResult, imagesResult] = await pipeline(cfg.db, [
    // SELECT only item_class (for filtering) and the data blob (source of truth).
    // Sensitive fields like cost, market_price, list_price, pct_market, id,
    // acquisition_* live in the blob and are filtered out below before
    // anything leaves the server.
    { sql: `
      SELECT item_class, data
      FROM items
      WHERE ${legacyPublicWhere()}
    ` },
    // Which slabs have an image in the database: ids and sizes only.
    { sql: `
      SELECT m.item_id, m.size_bytes
      FROM item_images m
      JOIN items i ON i.id = m.item_id
      WHERE i.item_class = 'Graded'
    ` },
  ]);
  const rows = need(itemsResult, 'items');
  const images = imageIndex(imagesResult);

  const singles = [];
  const graded  = [];
  const sealed  = [];

  for (const row of rows) {
    const cls = row.item_class;

    // The shared public rule: parses the blob, and drops sold/internal,
    // hidden and sold-out items.
    const d = legacyPublicData(row);
    if (!d) continue;

    // Price band — prefer list_price, fall back to market_price. Exact value discarded.
    const rawPrice = parseFloat(d.list_price || d.market_price || 0);
    const band = priceBand(rawPrice, cls);

    const name    = (d.name     || '').trim();
    const set     = (d.set_name || '').trim();
    const number  = (d.number   || '').trim();
    const variant = (d.variant  || '').trim();

    if (cls === 'Singles') {
      singles.push({
        name,
        set,
        number,
        variant,
        language:     d.language || 'English',
        condition:    (d.grade || 'NM').trim(),
        price_band:   band,
        featured:     Boolean(d.featured),
        tcgplayer_url: (d.source_url || '').trim() || null,
      });
    } else if (cls === 'Graded') {
      const cert = String(d.id || '').trim();
      graded.push({
        name,
        set,
        number,
        variant,
        language:        d.language || 'English',
        grading_company: (d.grading_company || '').trim().toUpperCase(),
        grade:           (d.grade || '').trim(),
        price_band:      band,
        featured:        Boolean(d.featured),
        cert_number:     cert || null,
        slab_image:      (images.has(cert) && itemImageUrl(cert, images.get(cert))) || staticSlabPath(cert),
      });
    } else if (cls === 'Sealed') {
      sealed.push({
        name,
        language:    d.language || 'English',
        quantity:    legacySealedQuantity(d),
        price_band:  band,
        featured:    Boolean(d.featured),
        sealed_image: sealedImagePath(name),
      });
    }
  }
  return { singles, graded, sealed };
}

// ── Platform database ─────────────────────────────────────────────────────────
// Only the columns the public feed needs. `band_price` is the one price
// read (list price, else market price), and only its band is returned.
const PLATFORM_ITEMS_SQL = `
      SELECT i.id, i.item_class, i.name, i.set_name, i.number, i.variant,
             i.language, i.condition, i.grader, i.grade, i.cert, i.legacy_id,
             i.quantity, i.featured, i.source_url,
             COALESCE(NULLIF(i.list_price, 0), NULLIF(i.market_price, 0), 0) AS band_price
      FROM items i
      WHERE ${PLATFORM_PUBLIC_WHERE}
    `;

const PLATFORM_IMAGE_INDEX_SQL = `
      SELECT m.item_id, m.size_bytes
      FROM item_images m
      JOIN items i ON i.id = m.item_id
      WHERE i.item_class = 'Graded'
        AND ${PLATFORM_PUBLIC_WHERE}
        AND m.deleted_at IS NULL
        AND m.image_bytes_b64 IS NOT NULL
    `;

// The key a platform item's image has in the LEGACY database: the id the
// desktop app knew the card by (the cert number, for a slab).
export const legacyImageKey = r => text(r.legacy_id).trim() || text(r.cert).trim();

async function loadPlatform(cfg) {
  let rows;
  let images;      // key -> size
  let keyOf;       // item row -> its key in `images`

  if (cfg.imageSource === 'platform') {
    const [itemsResult, imagesResult] = await pipeline(cfg.db, [
      { sql: PLATFORM_ITEMS_SQL },
      { sql: PLATFORM_IMAGE_INDEX_SQL },
    ]);
    rows = need(itemsResult, 'items');
    images = imageIndex(imagesResult);
    keyOf = r => text(r.id);
  } else {
    // Images still live in the legacy database, keyed by the legacy id.
    const [itemsResult] = await pipeline(cfg.db, [{ sql: PLATFORM_ITEMS_SQL }]);
    rows = need(itemsResult, 'items');
    keyOf = legacyImageKey;
    const keys = [...new Set(rows.filter(r => r.item_class === 'Graded').map(keyOf).filter(isValidImageId))];
    images = new Map();
    if (keys.length) {
      try {
        const [imagesResult] = await pipeline(cfg.imageDb, [{
          sql: `SELECT item_id, size_bytes FROM item_images WHERE item_id IN (${keys.map(() => '?').join(', ')})`,
          args: keys,
        }]);
        images = imageIndex(imagesResult);
      } catch (err) {
        console.error('inventory: legacy image index unavailable, using static slab paths:', err);
      }
    }
  }

  const singles = [];
  const graded  = [];
  const sealed  = [];

  for (const r of rows) {
    const cls = r.item_class;
    const band = priceBand(parseFloat(r.band_price || 0), cls);

    const name    = text(r.name).trim();
    const set     = text(r.set_name).trim();
    const number  = text(r.number).trim();
    const variant = text(r.variant).trim();
    const language = text(r.language) || 'English';
    const featured = Boolean(Number(r.featured));

    if (cls === 'Singles') {
      singles.push({
        name,
        set,
        number,
        variant,
        language,
        condition:    (text(r.condition) || 'NM').trim(),
        price_band:   band,
        featured,
        tcgplayer_url: text(r.source_url).trim() || null,
      });
    } else if (cls === 'Graded') {
      const cert = text(r.cert).trim() || text(r.legacy_id).trim();
      const key = keyOf(r);
      graded.push({
        name,
        set,
        number,
        variant,
        language,
        grading_company: text(r.grader).trim().toUpperCase(),
        grade:           text(r.grade).trim(),
        price_band:      band,
        featured,
        cert_number:     cert || null,
        // The URL carries the platform item id either way; the image
        // function works out where the bytes are.
        slab_image:      (images.has(key) && itemImageUrl(text(r.id), images.get(key))) || staticSlabPath(cert),
      });
    } else if (cls === 'Sealed') {
      sealed.push({
        name,
        language,
        quantity:    Number(r.quantity),
        price_band:  band,
        featured,
        sealed_image: sealedImagePath(name),
      });
    }
  }
  return { singles, graded, sealed };
}

// ── Handler ───────────────────────────────────────────────────────────────────
export async function handler(event) {
  // Only allow GET
  if (event.httpMethod !== 'GET') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  try {
    const cfg = resolveConfig();
    const { singles, graded, sealed } = cfg.source === 'platform'
      ? await loadPlatform(cfg)
      : await loadLegacy(cfg);

    // Sort alphabetically by name
    const byName = (a, b) => (a.name || '').localeCompare(b.name || '');
    singles.sort(byName);
    graded.sort(byName);
    sealed.sort(byName);

    const generated = new Date().toLocaleString('en-US', {
      month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', hour12: true,
      timeZone: 'America/Chicago',
    });

    // `source` says which database this came from. The pages ignore it;
    // it is there so the owner can check after changing DEN_SOURCE.
    const payload = {
      generated, singles, graded, sealed,
      source: cfg.source, image_source: cfg.imageSource,
    };

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        // Live-show friendly: short CDN cache so sold items disappear from
        // the public site within seconds of a transaction completing on the
        // app side. stale-while-revalidate keeps things snappy by serving
        // the previous payload while a fresh one is fetched in the background.
        'Cache-Control': 'public, s-maxage=20, max-age=10, stale-while-revalidate=30',
      },
      body: JSON.stringify(payload),
    };

  } catch (err) {
    console.error('inventory function error:', err);
    return errorResponse(err, 'Failed to load inventory');
  }
}
