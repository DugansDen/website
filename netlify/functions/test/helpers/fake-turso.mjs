// A stand-in for Turso's HTTP pipeline API (/v2/pipeline), for tests only.
//
// It replaces global fetch, and answers each pipeline request by running
// the statements against an in-memory SQLite database (node:sqlite), then
// encoding the rows the way libSQL's HTTP API does: integers as strings,
// BLOBs as { type: "blob", base64 }. So the functions' real SQL runs,
// with no network, no real database and no credentials.
import { DatabaseSync } from 'node:sqlite';

function encode(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'bigint') return { type: 'integer', value: String(v) };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
  }
  if (typeof v === 'string') return { type: 'text', value: v };
  if (v instanceof Uint8Array) return { type: 'blob', base64: Buffer.from(v).toString('base64').replace(/=+$/, '') };
  throw new Error('fake-turso: cannot encode ' + typeof v);
}

function decodeArg(a) {
  if (!a || a.type === 'null') return null;
  if (a.type === 'integer') return Number(a.value);
  if (a.type === 'float') return Number(a.value);
  if (a.type === 'text') return String(a.value);
  if (a.type === 'blob') return Buffer.from(a.base64, 'base64');
  throw new Error('fake-turso: cannot decode arg ' + JSON.stringify(a));
}

/**
 * @param {Record<string, DatabaseSync>} hosts  host name -> database
 * @returns {{ calls: Array<{host, auth, sql: string[], args: any[][]}>, restore(): void }}
 */
export function installFakeTurso(hosts) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const db = hosts[u.host];
    const body = JSON.parse(init.body || '{}');
    const auth = (init.headers || {}).Authorization || '';
    const stmts = (body.requests || []).filter(r => r.type === 'execute').map(r => r.stmt);
    calls.push({ host: u.host, path: u.pathname, auth, sql: stmts.map(s => s.sql), args: stmts.map(s => s.args || []) });
    if (!db || u.pathname !== '/v2/pipeline') {
      return new Response('not found', { status: 404 });
    }
    const results = [];
    for (const req of body.requests || []) {
      if (req.type === 'close') { results.push({ type: 'ok', response: { type: 'close' } }); continue; }
      try {
        const st = db.prepare(req.stmt.sql);
        const args = (req.stmt.args || []).map(decodeArg);
        const cols = st.columns().map(c => ({ name: c.name }));
        const rows = st.all(...args).map(r => cols.map(c => encode(r[c.name])));
        results.push({ type: 'ok', response: { type: 'execute', result: { cols, rows } } });
      } catch (e) {
        results.push({ type: 'error', error: { message: String(e.message || e) } });
      }
    }
    return new Response(JSON.stringify({ results }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return { calls, restore() { globalThis.fetch = realFetch; } };
}

export function memoryDb() {
  return new DatabaseSync(':memory:');
}
