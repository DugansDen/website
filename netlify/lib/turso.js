/**
 * Shared database access for the site's Netlify Functions.
 *
 * The site reads ONE of two Turso (libSQL) databases, chosen by the
 * DEN_SOURCE environment variable:
 *
 *   legacy   (default)  the desktop app's cloud   TURSO_URL / TURSO_TOKEN
 *   platform            the platform app's cloud  DEN_PLATFORM_URL / DEN_PLATFORM_TOKEN
 *
 * These functions only ever read. A missing or misspelled setting is a
 * ConfigError, which the functions turn into a 500 with a plain message.
 * There is deliberately NO fallback from platform to legacy: after the
 * cutover the legacy cloud stops changing, and a stale feed that looks
 * fine is the failure this design exists to prevent.
 *
 * See netlify/functions/README.md for what to set in Netlify.
 */

export class ConfigError extends Error {}

function cleanSource(raw, name) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === '' || v === 'legacy' || v === 'platform') return v;
  throw new ConfigError(`${name} must be "legacy" or "platform"`);
}

function connection(kind, env) {
  const [urlName, tokenName] = kind === 'platform'
    ? ['DEN_PLATFORM_URL', 'DEN_PLATFORM_TOKEN']
    : ['TURSO_URL', 'TURSO_TOKEN'];
  const url = (env[urlName] || '').trim();
  const token = (env[tokenName] || '').trim();
  if (!url || !token) {
    throw new ConfigError(
      kind === 'platform'
        ? 'DEN_SOURCE is "platform" but DEN_PLATFORM_URL and DEN_PLATFORM_TOKEN are not both set'
        : 'TURSO_URL and TURSO_TOKEN environment variables are required'
    );
  }
  return { kind, url, token };
}

/**
 * Which database the feeds read, and which one item images come from.
 *
 * DEN_IMAGE_SOURCE is optional and defaults to DEN_SOURCE. Its one use:
 * DEN_SOURCE=platform with DEN_IMAGE_SOURCE=legacy, which lists the
 * platform's inventory but serves the slab images the desktop app
 * already put in the legacy cloud (the platform app does not sync its
 * item_images table to its cloud yet).
 */
export function resolveConfig(env = process.env) {
  const source = cleanSource(env.DEN_SOURCE, 'DEN_SOURCE') || 'legacy';
  const imageSource = cleanSource(env.DEN_IMAGE_SOURCE, 'DEN_IMAGE_SOURCE') || source;
  if (source === 'legacy' && imageSource === 'platform') {
    throw new ConfigError('DEN_IMAGE_SOURCE "platform" needs DEN_SOURCE "platform"');
  }
  const db = connection(source, env);
  let imageDb = db;
  if (imageSource !== source) {
    try {
      imageDb = connection(imageSource, env);
    } catch {
      throw new ConfigError('DEN_IMAGE_SOURCE is "legacy" but TURSO_URL and TURSO_TOKEN are not both set');
    }
  }
  return { source, imageSource, db, imageDb };
}

function endpointFor(rawUrl) {
  let url = rawUrl;
  // Accept libsql:// or https:// — the HTTP pipeline API always needs https://
  if (url.startsWith('libsql://')) url = 'https://' + url.slice('libsql://'.length);
  else if (!url.startsWith('https://') && !url.startsWith('http://')) url = 'https://' + url;
  return url.replace(/\/$/, '') + '/v2/pipeline';
}

// libSQL's HTTP API types every value. Integers arrive as strings, and a
// BLOB arrives as { type: "blob", base64 } with no `value` at all.
function decode(cell) {
  if (!cell || cell.type === 'null') return null;
  if (cell.type === 'blob') return { base64: cell.base64 || '' };
  if (cell.type === 'integer') return Number(cell.value);
  return cell.value ?? null;
}

function encodeArg(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'number' && Number.isInteger(v)) return { type: 'integer', value: String(v) };
  if (typeof v === 'number') return { type: 'float', value: v };
  return { type: 'text', value: String(v) };
}

/**
 * Run statements in ONE HTTP round trip. Request input must only ever be
 * passed through `args` (bound parameters), never built into `sql`.
 *
 * @param {{url: string, token: string}} conn
 * @param {Array<{sql: string, args?: any[]}>} statements
 * @returns {Promise<Array<{rows: object[]} | {error: string}>>} one entry per statement
 */
export async function pipeline(conn, statements) {
  const res = await fetch(endpointFor(conn.url), {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${conn.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requests: [
        ...statements.map(s => ({
          type: 'execute',
          stmt: s.args && s.args.length ? { sql: s.sql, args: s.args.map(encodeArg) } : { sql: s.sql },
        })),
        { type: 'close' },
      ],
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Turso HTTP ${res.status}: ${text}`);
  }

  const body = await res.json();
  return statements.map((_, i) => {
    const result = body.results?.[i];
    if (result?.type !== 'ok') return { error: JSON.stringify(result ?? null) };
    const cols = result.response.result.cols.map(c => c.name);
    return {
      rows: result.response.result.rows.map(row =>
        Object.fromEntries(cols.map((col, j) => [col, decode(row[j])]))
      ),
    };
  });
}

/** One statement; throws if it failed. */
export async function query(conn, sql, args) {
  const [r] = await pipeline(conn, [{ sql, args }]);
  if (r.error) throw new Error(`Turso error: ${r.error}`);
  return r.rows;
}

/** A 500 that says what is wrong with the settings, and nothing else. */
export function errorResponse(err, fallbackMessage) {
  return {
    statusCode: 500,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify({ error: err instanceof ConfigError ? err.message : fallbackMessage }),
  };
}
