'use strict';
/**
 * Local preview server. NEVER touches live data.
 *
 *   node scripts/dev-server.js [port]      (default 3000)
 *
 * - Serves the static site from the project root.
 * - Runs the real api/*.js handlers, backed by a tiny in-memory fake of Upstash Redis.
 * - Starts with an empty database: sign in as  admin / admin123  (you will be asked to
 *   change the password; any value is fine). Everything resets when the server stops.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.argv[2]) || 3000;

// ── Fake Redis (in memory) ──────────────────────────────────────────────────
const db = new Map();          // key -> string | Map(hash) | Set
const expiry = new Map();      // key -> ms timestamp

function alive(key) {
  const e = expiry.get(key);
  if (e && e < Date.now()) { db.delete(key); expiry.delete(key); }
  return db.has(key);
}
function hash(key, create) {
  if (!alive(key)) { if (!create) return null; db.set(key, new Map()); }
  return db.get(key);
}

function exec(cmd) {
  const [name, key, ...a] = cmd;
  switch (String(name).toUpperCase()) {
    case 'GET': return alive(key) ? db.get(key) : null;
    case 'SET': {
      const nx = a.slice(1).some(x => String(x).toUpperCase() === 'NX');
      if (nx && alive(key)) return null;
      db.set(key, String(a[0])); expiry.delete(key);
      const i = a.findIndex(x => String(x).toUpperCase() === 'EX');
      if (i >= 0) expiry.set(key, Date.now() + Number(a[i + 1]) * 1000);
      return 'OK';
    }
    case 'DEL': return alive(key) && db.delete(key) ? 1 : 0;
    case 'EXPIRE': if (!alive(key)) return 0; expiry.set(key, Date.now() + Number(a[0]) * 1000); return 1;
    case 'INCR': { const v = (Number(alive(key) ? db.get(key) : 0) || 0) + 1; db.set(key, String(v)); return v; }
    case 'HGET': { const h = hash(key); return h && h.has(a[0]) ? h.get(a[0]) : null; }
    case 'HMGET': { const h = hash(key); return a.map(f => (h && h.has(f) ? h.get(f) : null)); }
    case 'HGETALL': { const h = hash(key); return h ? [].concat(...[...h.entries()]) : []; }
    case 'HLEN': { const h = hash(key); return h ? h.size : 0; }
    case 'HEXISTS': { const h = hash(key); return h && h.has(a[0]) ? 1 : 0; }
    case 'HSET': { const h = hash(key, true); let n = 0; for (let i = 0; i < a.length; i += 2) { if (!h.has(a[i])) n++; h.set(a[i], String(a[i + 1])); } return n; }
    case 'HSETNX': { const h = hash(key, true); if (h.has(a[0])) return 0; h.set(a[0], String(a[1])); return 1; }
    case 'HDEL': { const h = hash(key); let n = 0; if (h) a.forEach(f => { if (h.delete(f)) n++; }); return n; }
    case 'HINCRBY':
    case 'HINCRBYFLOAT': {
      const h = hash(key, true);
      const v = (Number(h.get(a[0])) || 0) + Number(a[1]);
      h.set(a[0], String(v));
      return String(name).toUpperCase() === 'HINCRBY' ? v : String(v);
    }
    case 'SADD': {
      if (!alive(key)) db.set(key, new Set());
      const s = db.get(key); let n = 0;
      a.forEach(m => { if (!s.has(m)) { s.add(m); n++; } });
      return n;
    }
    case 'ZADD': { // kept as a plain hash name -> score
      const h = hash(key, true); const n = h.has(a[1]) ? 0 : 1; h.set(a[1], Number(a[0])); return n;
    }
    case 'ZRANGEBYSCORE': { // only used as "(min +inf"
      const h = hash(key); const min = Number(String(a[0]).slice(1));
      return h ? [...h].filter(([, v]) => v > min).sort((x, y) => x[1] - y[1]).map(([k]) => k) : [];
    }
    case 'EVAL': return runScript(key, a.slice(1, 1 + Number(a[0])), a.slice(1 + Number(a[0])));
    default: throw new Error('Fake Redis: unsupported command ' + name);
  }
}

// JavaScript twins of the Lua scripts in api/_lib.js (TOUCH) and api/mutate.js (SWAP, ADJUST).
// Change both together.
function runScript(source, KEYS, ARGV) {
  const call = (...c) => exec(c);
  const touch = names => {
    const v = call('HINCRBY', KEYS[0], 'ver', 1);
    const last = call('HGET', KEYS[0], 'logVer');
    if (last === null || Number(last) !== v - 1) call('HSET', KEYS[0], 'logFrom', v - 1);
    call('HSET', KEYS[0], 'logVer', v);
    names.forEach(n => (n === '*' ? call('HSET', KEYS[0], 'logFrom', v) : call('ZADD', KEYS[1], v, n)));
    return v;
  };
  if (source.includes('return touch(ARGV)')) return touch(ARGV);
  if (source.includes('touch({ARGV[4]})')) {
    const [field, before, after, name] = ARGV;
    const cur = field === '' ? call('GET', KEYS[2]) : call('HGET', KEYS[2], field);
    if ((cur || '') !== before) return 0;
    if (field === '') call('SET', KEYS[2], after);
    else if (after === '') call('HDEL', KEYS[2], field);
    else call('HSET', KEYS[2], field, after);
    touch([name]);
    return 1;
  }
  if (source.includes("return 'duplicate'")) {
    const id = ARGV[0], d = Number(ARGV[1]), isReturn = ARGV[2] === '1';
    if (!call('HEXISTS', KEYS[3], id)) return 'skipped';
    if (call('GET', KEYS[5]) === 'no') return 'refused';
    if (!call('SET', KEYS[4], '1', 'NX', 'EX', '172800')) { touch(['i:' + id]); return 'duplicate'; }
    const read = f => Number(call('HGET', KEYS[2], id + f)) || 0;
    const write = (f, n) => call('HSET', KEYS[2], id + f, Number(n.toPrecision(12)));
    const now = read('|c') + d;
    write('|c', Math.max(0, now));
    if (d < 0) write('|d', read('|d') - d);
    else if (isReturn) write('|d', Math.max(0, read('|d') - d));
    else write('|a', read('|a') + d);
    touch(['i:' + id]);
    return 'ok:' + Number(Math.max(0, -now).toPrecision(12));
  }
  throw new Error('Fake Redis: unknown script');
}

function startFakeRedis() {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => (body += c));
      req.on('end', () => {
        const out = JSON.parse(body || '[]').map(c => {
          try { return { result: exec(c) }; } catch (e) { return { error: e.message }; }
        });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(out));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
  });
}

// ── Static + API server ─────────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf'
};

(async () => {
  const redisPort = await startFakeRedis();
  process.env.KV_REST_API_URL = 'http://127.0.0.1:' + redisPort;
  process.env.KV_REST_API_TOKEN = 'local-dev-token';
  delete process.env.ADMIN_PASSWORD;

  http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);

    if (pathname.startsWith('/api/')) {
      const name = pathname.slice(5).replace(/\/$/, '');
      if (!/^[a-z0-9-]+$/i.test(name) || name.startsWith('_') || !fs.existsSync(path.join(ROOT, 'api', name + '.js'))) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end('{"error":"Not found"}');
      }
      let raw = '';
      req.on('data', c => (raw += c));
      req.on('end', async () => {
        req.body = raw;
        req.query = Object.fromEntries(url.searchParams);
        res.status = code => { res.statusCode = code; return res; };
        res.json = obj => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
        try { await require(path.join(ROOT, 'api', name + '.js'))(req, res); }
        catch (e) { console.error(e); if (!res.writableEnded) res.status(500).json({ error: e.message }); }
      });
      return;
    }

    const file = path.resolve(ROOT, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('404 Not Found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  }).listen(PORT, () => {
    console.log('Local preview (fake in-memory database, live data is NOT used)');
    console.log('  http://localhost:' + PORT + '   sign in: admin / admin123');
  });
})();
