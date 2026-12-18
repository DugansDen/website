/**
 * The one definition of "this item is public on the website".
 *
 * Both the inventory feed and the image function use it, so an image is
 * served for exactly the items the feed lists and for nothing else.
 *
 * Legacy (desktop) database: `items` holds only what is in stock (sold,
 * personal-collection and lost cards live in other tables), and the
 * flags are inside the `data` JSON blob, so the rule is part SQL, part
 * a check on the parsed blob.
 *
 * Platform database: one `items` table with a status and real columns,
 * so the whole rule is SQL.
 */

export const PUBLIC_CLASSES = ['Singles', 'Graded', 'Sealed'];
const CLASS_LIST = PUBLIC_CLASSES.map(c => `'${c}'`).join(', ');

// ── Legacy ──────────────────────────────────────────────────────────────────
// `alias` is the items table's alias with its dot ("i."), or nothing.
export const legacyPublicWhere = (alias = '') => `${alias}item_class IN (${CLASS_LIST})
        AND ${alias}data IS NOT NULL`;

export function legacySealedQuantity(d) {
  let qty = 1;
  try { qty = parseInt(d.quantity ?? 1, 10); } catch { qty = 1; }
  return qty;
}

/** @returns the parsed blob when the row is public, otherwise null. */
export function legacyPublicData(row) {
  if (!row || !PUBLIC_CLASSES.includes(row.item_class)) return null;
  let d = {};
  try { d = JSON.parse(row.data || '{}'); } catch { return null; }
  if (d === null || typeof d !== 'object') return null;
  // Skip items marked as sold/internal
  if (d.skip_value_in_total) return null;
  // Skip items the owner has flagged as hidden from the website
  if (d.hide_from_website) return null;
  // Sealed: sold out
  if (row.item_class === 'Sealed' && legacySealedQuantity(d) <= 0) return null;
  return d;
}

// ── Platform ────────────────────────────────────────────────────────────────
// For a query whose items table is aliased `i`.
export const PLATFORM_PUBLIC_WHERE = `i.item_class IN (${CLASS_LIST})
        AND i.status = 'live'
        AND i.deleted_at IS NULL
        AND i.quantity > 0
        AND COALESCE(i.hide_from_website, 0) = 0
        AND COALESCE(i.skip_value_in_total, 0) = 0`;

// ── Image ids and URLs ──────────────────────────────────────────────────────
// A cert number or sticker code (legacy) or a uuid (platform). Anything
// else never reaches the database.
const IMAGE_ID = /^[A-Za-z0-9-]{1,64}$/;
export const isValidImageId = id => typeof id === 'string' && IMAGE_ID.test(id);

/**
 * The URL the feed emits for an item's database image. `version` (the
 * stored size in bytes) is in the URL so that a replaced image gets a new
 * URL: the response for any one URL is cached for a year.
 */
export function itemImageUrl(id, version) {
  if (!isValidImageId(id)) return null;
  const v = Number.isFinite(Number(version)) ? Math.max(0, Math.trunc(Number(version))) : 0;
  return `/.netlify/functions/item-image?id=${id}&v=${v}`;
}
