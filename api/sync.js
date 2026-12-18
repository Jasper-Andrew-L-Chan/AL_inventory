'use strict';
const L = require('./_lib');

/**
 * GET /api/sync?v=<lastSeenVersion>[&d=1]
 * Cheap change-detection poll. Returns
 *   { unchanged: true }   nothing changed since v
 *   { delta: true, ... }  (d=1) only the records changed since v, plus removed ids
 *   everything            first load, a big change, or a page from before d=1 existed
 */
const MAX_DELTA = 400;      // more changed records than this: a full download is simpler

// While the version stays the same no account can have changed either, so a warm
// server answers repeated polls with a single database read.
let userCache = { ver: -1, users: new Map() };

const parse = s => { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } };
const byOrder = (a, b) => (Number(b._ord) || 0) - (Number(a._ord) || 0);

function buildItem(json, stock) {
  const it = parse(json);
  if (!it) return null;
  it.beginningStock = Number(stock.b) || 0;
  it.addedStock = Number(stock.a) || 0;
  it.deductedStock = Number(stock.d) || 0;
  it.currentStock = Number(stock.c) || 0;
  return it;
}

async function readChanges(since) {
  const names = await L.rcmd('ZRANGEBYSCORE', L.K.log, '(' + since, '+inf');
  if (!names.length || names.length > MAX_DELTA) return null;
  const idsOf = prefix => names.filter(n => n.startsWith(prefix)).map(n => n.slice(2));
  const itemIds = idsOf('i:'), txnIds = idsOf('t:');

  const cmds = [], read = [];
  const ask = (cmd, fn) => { cmds.push(cmd); read.push(fn); };
  const out = { delta: true };
  if (itemIds.length) {
    let jsons;
    ask(['HMGET', L.K.items, ...itemIds], r => { jsons = r; });
    ask(['HMGET', L.K.stock, ...itemIds.flatMap(id => ['b', 'a', 'd', 'c'].map(f => id + '|' + f))], s => {
      out.items = itemIds.map((id, i) => buildItem(jsons[i], { b: s[i * 4], a: s[i * 4 + 1], d: s[i * 4 + 2], c: s[i * 4 + 3] })).filter(Boolean);
      out.removedItems = itemIds.filter((id, i) => !jsons[i]);
    });
  }
  if (txnIds.length) {
    ask(['HMGET', L.K.txns, ...txnIds], r => {
      out.transactions = r.map(parse).filter(Boolean);
      out.removedTransactions = txnIds.filter((id, i) => !r[i]);
    });
  }
  if (names.includes('settings')) ask(['GET', L.K.settings], r => { out.settings = parse(r); });
  if (names.includes('drawer')) ask(['GET', L.K.drawer], r => { out.drawer = parse(r); });
  if (cmds.length) (await L.rpipeline(cmds)).forEach((r, i) => read[i](r));
  if (names.includes('users')) out.users = (await L.getAllUsers()).map(L.sanitizeUser);
  return out;
}

async function readEverything() {
  const [itemsH, stockH, txnsH, settingsJ, drawerJ, usersH] = await L.rpipeline([
    ['HGETALL', L.K.items],
    ['HGETALL', L.K.stock],
    ['HGETALL', L.K.txns],
    ['GET', L.K.settings],
    ['GET', L.K.drawer],
    ['HGETALL', L.K.users]
  ]);
  const stock = L.toObj(stockH);
  return {
    items: Object.entries(L.toObj(itemsH))
      .map(([id, s]) => buildItem(s, { b: stock[id + '|b'], a: stock[id + '|a'], d: stock[id + '|d'], c: stock[id + '|c'] }))
      .filter(Boolean).sort(byOrder),
    transactions: Object.values(L.toObj(txnsH)).map(parse).filter(Boolean).sort(byOrder),
    settings: parse(settingsJ),
    drawer: parse(drawerJ),
    users: Object.values(L.toObj(usersH)).map(parse).filter(Boolean).map(L.sanitizeUser)
  };
}

module.exports = L.handler(async (req, res) => {
  if (req.method !== 'GET') return L.send(res, 405, { error: 'Method not allowed' });

  const userId = L.verifyToken(req);
  if (!userId) return L.send(res, 401, { error: 'Not signed in' });

  // The version is read before the data: a change arriving in between is sent again next time, never missed.
  const [m0, m1, m2, logFrom, logVer] = await L.rcmd('HMGET', L.K.meta, 'ver', 'shift', 'seedVer', 'logFrom', 'logVer');
  let ver = Number(m0) || 0;
  const seedVer = m2 || '';

  if (userCache.ver !== ver) userCache = { ver, users: new Map() };
  const cache = userCache;
  let user = cache.users.get(userId);
  if (!user) {
    user = parse(await L.rcmd('HGET', L.K.users, userId));
    if (user) cache.users.set(userId, user);
  }
  if (!user || !L.isActive(user)) return L.send(res, 401, { error: 'Account disabled or removed' });

  const shiftId = L.currentShiftId();
  let rolled = false;
  if (m1 !== shiftId) {
    const newVer = await L.rollShift(shiftId);
    if (newVer !== null) { ver = newVer; rolled = true; }
  }

  const since = req.query && req.query.v !== undefined ? Number(req.query.v) : NaN;
  if (since === ver) return L.send(res, 200, { unchanged: true, version: ver, seedVer });

  const canDelta = req.query.d === '1' && !rolled && since > 0 && since < ver &&
    logFrom !== null && since >= Number(logFrom) && Number(logVer) === ver;
  const data = (canDelta && await readChanges(since)) || await readEverything();
  L.sendLarge(req, res, { version: ver, seedVer, ...data, me: L.sanitizeUser(user) });
});
