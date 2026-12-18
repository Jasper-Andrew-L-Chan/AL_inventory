'use strict';
const crypto = require('crypto');
const L = require('./_lib');

/**
 * POST /api/mutate   { ops: [ ... ] }
 *
 * Every change made on any PC is sent here as small, per-record operations —
 * never a whole-database overwrite — so two pharmacists working at the same
 * time cannot erase each other's work:
 *   - stock changes are atomic +/- steps, not "set" values
 *   - each stock/receipt operation carries a unique opId, so a retried
 *     request after a network drop is applied only once
 *   - editing, refunding or deleting a sale (txn.change) is accepted only if nobody changed
 *     the sale meanwhile, and its stock steps (`after`) count only if it was accepted
 *   - receipt numbers are reserved centrally, so they can never duplicate
 *   - edits send only the fields that were changed (item.patch / txn.patch), so
 *     saving one field never puts back an old value of another field
 */

const MAX_OPS = 200;

const PERMS = {
  'item.put': ['inventory'],
  'item.patch': ['inventory'],
  'item.del': ['inventory'],
  'item.delMany': ['inventory'],
  'item.clear': ['inventory'],
  'stock.set': ['inventory'],
  'stock.adj': ['inventory', 'transactions'],
  'txn.add': ['transactions'],
  'txn.put': ['transactions'],
  'txn.patch': ['transactions'],
  'txn.change': ['transactions'],
  'txn.del': ['transactions'],
  'settings.put': ['settings'],
  'settings.patch': ['settings'],
  'drawer.put': ['cashdrawer'],
  'drawer.change': ['cashdrawer']
};

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const isId = v => typeof v === 'string' && v.length > 0 && v.length < 200 && !v.includes('|');

async function reserveReceipt(txnId, wanted, auto) {
  const existing = await L.rcmd('GET', 'al:rcptfor:' + txnId);
  if (existing) return existing;
  let rn = String(wanted || '').trim();
  if (rn && !auto) {
    // The staff typed this receipt number: keep it exactly as entered, never replace it.
    await L.rcmd('SADD', L.K.receipts, rn);
    await L.rcmd('SET', 'al:rcptfor:' + txnId, rn, 'EX', '604800');
    return rn;
  }
  if (!rn) rn = String(await L.rcmd('INCR', L.K.rcptCounter));
  // Several PCs often suggest the same next number: move on to the first free one.
  const m = /^(.*?)(\d+)$/.exec(rn);
  for (let next = Number(m ? m[2] : 0); Number(await L.rcmd('SADD', L.K.receipts, rn)) !== 1;) {
    next++;
    rn = (m ? m[1] : rn + '-') + next;
  }
  await L.rcmd('SET', 'al:rcptfor:' + txnId, rn, 'EX', '604800');
  return rn;
}

// Write a record only if nobody changed it since it was read; an empty new value deletes it.
// KEYS[3] = hash (ARGV[1] = field) or, when ARGV[1] is empty, a plain value.
const SWAP = L.TOUCH_FN + `local cur
if ARGV[1] == '' then cur = redis.call('GET', KEYS[3]) else cur = redis.call('HGET', KEYS[3], ARGV[1]) end
if (cur or '') ~= ARGV[2] then return 0 end
if ARGV[1] == '' then redis.call('SET', KEYS[3], ARGV[3])
elseif ARGV[3] == '' then redis.call('HDEL', KEYS[3], ARGV[1])
else redis.call('HSET', KEYS[3], ARGV[1], ARGV[3]) end
touch({ARGV[4]})
return 1`;

// One stock step: applied once per opId, never below zero, and only if the sale change it
// belongs to was accepted. KEYS: meta, log, stock, items, opId marker, outcome of that change
const ADJUST = L.TOUCH_FN + `local id, d, isReturn = ARGV[1], tonumber(ARGV[2]), ARGV[3] == '1'
if redis.call('HEXISTS', KEYS[4], id) == 0 then return 'skipped' end
if redis.call('GET', KEYS[6]) == 'no' then return 'refused' end
if not redis.call('SET', KEYS[5], '1', 'NX', 'EX', '172800') then
  touch({'i:' .. id})
  return 'duplicate'
end
local function read(f) return tonumber(redis.call('HGET', KEYS[3], id .. f) or '0') or 0 end
local function write(f, n) redis.call('HSET', KEYS[3], id .. f, string.format('%.12g', n)) end
local now, short = read('|c') + d, 0
if now < 0 then short = -now; now = 0 end
write('|c', now)
if d < 0 then write('|d', read('|d') - d)
elseif isReturn then write('|d', math.max(0, read('|d') - d))
else write('|a', read('|a') + d) end
touch({'i:' .. id})
return 'ok:' .. string.format('%.12g', short)`;

/**
 * Read-change-write one stored record without losing a simultaneous change.
 * change(current) returns the new record, DELETE, or an { error } to refuse it.
 * Resolves to null when the record no longer exists. Settings and the cash drawer
 * have no id; for those, `initial` is used when nothing is stored yet.
 */
const DELETE = { deleted: true };
async function updateRecord(key, id, change, initial) {
  const name = { [L.K.items]: 'i:' + id, [L.K.txns]: 't:' + id, [L.K.settings]: 'settings', [L.K.drawer]: 'drawer' }[key];
  for (let i = 0; i < 12; i++) {
    const before = (id ? await L.rcmd('HGET', key, id) : await L.rcmd('GET', key)) || '';
    if (!before && !initial) return null;
    const next = change(before ? JSON.parse(before) : initial);
    if (next.error) return next;
    const after = next === DELETE ? '' : JSON.stringify(next);
    if (after === before) return next;
    if (Number(await L.rcmd('EVAL', SWAP, '3', L.K.meta, L.K.log, key, id, before, after, name)) === 1) return next;
    await new Promise(r => setTimeout(r, Math.random() * 40 * (i + 1)));
  }
  throw new Error('This record is being changed on several PCs at once. Please try again.');
}

const PRICE_FIELDS = {
  unitPrice: 'Unit Price', netPrice: 'Net Price', sellingPrice: 'Selling Price',
  congUnitPrice: "Cong's Unit", congPrice: "Cong's Price"
};
const priceOf = (item, f) =>
  Number(f === 'unitPrice' && item.unitPrice === undefined ? item.costPrice : item[f]) || 0;

/** Name of the first price another PC changed after this user opened the medicine, if any. */
function priceConflict(current, set, was) {
  return Object.keys(PRICE_FIELDS).find(f => {
    if (set[f] === undefined || !isObj(was) || was[f] === undefined) return false;
    const now = priceOf(current, f);
    return now !== (Number(was[f]) || 0) && now !== (Number(set[f]) || 0);
  });
}

const withoutRev = ({ _rev, ...rest }) => JSON.stringify(Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : 1)));

// Names staff add from the In-Out Logs dropdowns. They are only ever added to, so two PCs
// adding a name at the same time keep both.
const SHARED_LISTS = ['checkers', 'insulinTypes'];

function checkPermission(op, user) {
  const type = op && op.type;
  let need = PERMS[type];
  if (!need) return { ok: false, error: 'Unknown operation' };
  if (type === 'settings.patch' && isObj(op.set) && Object.keys(op.set).every(k => SHARED_LISTS.includes(k))) {
    need = ['settings', 'transactions'];
  }
  return L.hasPerm(user, need) ? null : { ok: false, error: 'You do not have permission for this action.' };
}

/** Apply a cash drawer change (see drawerChange in js/store.js) to the drawer as it is now. */
function changeDrawer(cur, c) {
  const list = v => (Array.isArray(v) ? v : []);
  const next = { ...cur, ...(isObj(c.set) ? c.set : {}) };
  if (c.reset) return { ...next, adjustments: [], excludedTxnIds: [] };
  const entries = list(cur.adjustments);
  const added = list(c.add).filter(a => !entries.some(e => e.id === a.id));
  const kept = entries.filter(e => !list(c.remove).includes(e.id));
  // Already applied: a retry, or the same entry removed on another PC
  if ((list(c.add).length && !added.length) || (list(c.remove).length && kept.length === entries.length)) return cur;
  next.adjustments = [...added, ...kept];
  next.excludedTxnIds = [...new Set([...list(cur.excludedTxnIds), ...list(c.exclude)])];
  if (Number(c.floatDelta)) next.openingFloat = Math.max(0, (Number(cur.openingFloat) || 0) + Number(c.floatDelta));
  return next;
}

/**
 * Changes that need one trip to the database are sent together, so a sale with many
 * medicines takes the same time as a sale with one. Returns null for any other change.
 */
function singleTrip(op) {
  if (op.type === 'stock.adj') {
    const d = Number(op.delta);
    if (!isId(op.id) || !Number.isFinite(d) || d === 0) return { cmds: [], read: () => ({ ok: false, error: 'Invalid adjustment' }) };
    const opKey = 'al:op:' + String(op.opId || crypto.randomUUID());
    return {
      cmds: [['EVAL', ADJUST, '6', L.K.meta, L.K.log, L.K.stock, L.K.items, opKey, 'al:out:' + String(op.after || 'none'),
        op.id, d, op.isReturn ? '1' : '0']],
      read: ([r]) => {
        const short = /^ok:(.+)$/.exec(String(r));
        return short ? (Number(short[1]) > 0 ? { ok: true, short: Number(short[1]) } : { ok: true }) : { ok: true, [r]: true };
      }
    };
  }
  if (op.type === 'item.put' && op.stockMode !== 'none' && isObj(op.item) && isId(op.item.id)) {
    const { rest, stock } = L.splitItem(op.item);
    const cmds = [['HSET', L.K.items, rest.id, JSON.stringify(rest)]];
    if (op.stockMode === 'init' || op.stockMode === 'set') cmds.push(...L.stockCmds(rest.id, stock, op.stockMode));
    cmds.push(L.touchCmd('i:' + rest.id));
    return { cmds, read: () => ({ ok: true }) };
  }
  return null;
}

async function applyOp(op) {
  switch (op.type) {
    case 'item.put': {
      if (!isObj(op.item) || !isId(op.item.id)) return { ok: false, error: 'Invalid item' };
      const { rest } = L.splitItem(op.item);
      // Whole-record edit from a page opened before item.patch existed. Its copy may be
      // old, so accept it only if it is based on the record as it is now.
      const r = await updateRecord(L.K.items, rest.id, cur => {
        if (withoutRev(cur) === withoutRev(rest)) return cur;
        if ((Number(cur._rev) || 0) !== (Number(rest._rev) || 0)) {
          return { error: `"${cur.name || 'This medicine'}" was already changed on another PC. Refresh this page (Ctrl+F5), check it, then edit it again.` };
        }
        return { ...rest, _rev: (Number(cur._rev) || 0) + 1 };
      });
      if (!r) return { ok: false, error: 'This medicine was deleted on another PC.' };
      return r.error ? { ok: false, error: r.error } : { ok: true };
    }

    case 'item.patch': {
      if (!isId(op.id) || !isObj(op.set)) return { ok: false, error: 'Invalid item' };
      const { rest: set } = L.splitItem(op.set);
      delete set.id;
      delete set._rev;
      const r = await updateRecord(L.K.items, op.id, cur => {
        const f = priceConflict(cur, set, op.was);
        if (f) {
          return { error: `The ${PRICE_FIELDS[f]} of "${cur.name || 'this medicine'}" was changed on another PC to ${priceOf(cur, f)} ` +
            `while you were editing it. Your change (${Number(set[f]) || 0}) was not saved. Check the price, then edit it again if needed.` };
        }
        const next = { ...cur, ...set };
        return JSON.stringify(next) === JSON.stringify(cur) ? cur : { ...next, _rev: (Number(cur._rev) || 0) + 1 };
      });
      if (!r) return { ok: false, error: 'This medicine was deleted on another PC.' };
      return r.error ? { ok: false, error: r.error } : { ok: true };
    }

    case 'item.del': {
      if (!isId(op.id)) return { ok: false, error: 'Invalid id' };
      await L.rpipeline([
        ['HDEL', L.K.items, op.id],
        ['HDEL', L.K.stock, op.id + '|b', op.id + '|a', op.id + '|d', op.id + '|c'],
        L.touchCmd('i:' + op.id)
      ]);
      return { ok: true };
    }

    case 'item.delMany': {
      const ids = (Array.isArray(op.ids) ? op.ids : []).filter(isId);
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        const fields = [];
        chunk.forEach(id => fields.push(id + '|b', id + '|a', id + '|d', id + '|c'));
        await L.rpipeline([['HDEL', L.K.items, ...chunk], ['HDEL', L.K.stock, ...fields], L.touchCmd(...chunk.map(id => 'i:' + id))]);
      }
      return { ok: true };
    }

    case 'item.clear': {
      await L.rpipeline([['DEL', L.K.items], ['DEL', L.K.stock], L.touchCmd('*')]);
      return { ok: true };
    }

    case 'stock.set': {
      if (!isId(op.id)) return { ok: false, error: 'Invalid id' };
      const cur = Number(op.current);
      if (!Number.isFinite(cur) || cur < 0) return { ok: false, error: 'Invalid quantity' };
      if (!Number(await L.rcmd('HEXISTS', L.K.items, op.id))) return { ok: true, skipped: true };
      await L.rpipeline([['HSET', L.K.stock, op.id + '|c', cur], L.touchCmd('i:' + op.id)]);
      return { ok: true };
    }

    case 'txn.add': {
      const t = op.txn;
      if (!isObj(t) || !isId(t.id)) return { ok: false, error: 'Invalid transaction' };
      const receiptNo = await reserveReceipt(t.id, t.receiptNo, t.receiptAuto === true);
      const stored = { ...t, receiptNo };
      await L.rpipeline([['HSET', L.K.txns, t.id, JSON.stringify(stored)], L.touchCmd('t:' + t.id)]);
      return { ok: true, receiptNo };
    }

    case 'txn.put': {
      const t = op.txn;
      if (!isObj(t) || !isId(t.id)) return { ok: false, error: 'Invalid transaction' };
      const cmds = [['HSET', L.K.txns, t.id, JSON.stringify(t)]];
      if (t.receiptNo) cmds.push(['SADD', L.K.receipts, String(t.receiptNo)]);
      cmds.push(L.touchCmd('t:' + t.id));
      await L.rpipeline(cmds);
      return { ok: true };
    }

    case 'txn.patch': {
      if (!isId(op.id) || !isObj(op.set)) return { ok: false, error: 'Invalid transaction' };
      const { id, ...set } = op.set;
      const r = await updateRecord(L.K.txns, op.id, cur => ({ ...cur, ...set }));
      return r ? { ok: true } : { ok: false, error: 'This transaction was deleted on another PC.' };
    }

    case 'txn.change': {
      if (!isId(op.id) || !op.opId || !isObj(op.was)) return { ok: false, error: 'Invalid transaction' };
      const outcome = 'al:out:' + String(op.opId);
      const earlier = await L.rcmd('GET', outcome);
      if (earlier === 'ok') return { ok: true, duplicate: true };
      const { id, ...set } = isObj(op.set) ? op.set : {};
      const r = earlier === 'no' ? null : await updateRecord(L.K.txns, op.id, cur => {
        if (cur._change === op.opId) return cur; // saved already, only the reply was lost
        if ((cur.status || '') !== (op.was.status || '') || (cur.editedAt || '') !== (op.was.editedAt || '')) {
          return { error: `Transaction ${cur.receiptNo || ''} was ${cur.status === 'Refunded' ? 'voided' : 'edited'} on another PC while you were working on it. ` +
            'Your change was not saved and stock was not touched. Check the transaction, then try again if needed.' };
        }
        return op.del ? DELETE : { ...cur, ...set, _change: op.opId };
      });
      const accepted = !!r && !r.error;
      const cmds = [['SET', outcome, accepted ? 'ok' : 'no', 'EX', '172800']];
      if (accepted && set.receiptNo) cmds.push(['SADD', L.K.receipts, String(set.receiptNo)]);
      await L.rpipeline(cmds);
      return accepted ? { ok: true } : { ok: false, error: r ? r.error : 'This transaction was deleted or changed on another PC. Your change was not saved.' };
    }

    case 'txn.del': {
      if (!isId(op.id)) return { ok: false, error: 'Invalid id' };
      await L.rpipeline([['HDEL', L.K.txns, op.id], L.touchCmd('t:' + op.id)]);
      return { ok: true };
    }

    case 'settings.put': {
      if (!isObj(op.settings)) return { ok: false, error: 'Invalid settings' };
      // Whole-settings save from a page opened before settings.patch existed: it may not carry the
      // checker / insulin names, so keep every name already stored.
      await updateRecord(L.K.settings, '', cur => {
        const next = { ...op.settings };
        SHARED_LISTS.forEach(k => {
          const names = Array.isArray(cur[k]) ? [...cur[k]] : [];
          (Array.isArray(next[k]) ? next[k] : []).forEach(n => {
            if (!names.some(x => String(x).toLowerCase() === String(n).toLowerCase())) names.push(n);
          });
          if (names.length) next[k] = names; else delete next[k];
        });
        return next;
      }, {});
      return { ok: true };
    }

    case 'settings.patch': {
      if (!isObj(op.set)) return { ok: false, error: 'Invalid settings' };
      await updateRecord(L.K.settings, '', cur => {
        const next = { ...cur, ...op.set };
        SHARED_LISTS.filter(k => Array.isArray(op.set[k])).forEach(k => {
          const names = Array.isArray(cur[k]) ? [...cur[k]] : [];
          op.set[k].forEach(n => { if (!names.some(x => String(x).toLowerCase() === String(n).toLowerCase())) names.push(n); });
          next[k] = names;
        });
        return next;
      }, isObj(op.base) ? op.base : {});
      return { ok: true };
    }

    case 'drawer.put': {
      if (!isObj(op.drawer)) return { ok: false, error: 'Invalid drawer' };
      await L.rpipeline([['SET', L.K.drawer, JSON.stringify(op.drawer)], L.touchCmd('drawer')]);
      return { ok: true };
    }

    case 'drawer.change': {
      if (!isObj(op.change)) return { ok: false, error: 'Invalid drawer' };
      await updateRecord(L.K.drawer, '', cur => changeDrawer(cur, op.change), isObj(op.base) ? op.base : {});
      return { ok: true };
    }
  }
  return { ok: false, error: 'Unknown operation' };
}

module.exports = L.handler(async (req, res) => {
  if (req.method !== 'POST') return L.send(res, 405, { error: 'Method not allowed' });
  const user = await L.authUser(req, res);
  if (!user) return;

  const body = L.readBody(req);
  const ops = Array.isArray(body.ops) ? body.ops : [];
  if (ops.length === 0) return L.send(res, 200, { ok: true, results: [] });
  if (ops.length > MAX_OPS) return L.send(res, 400, { error: 'Too many operations in one request.' });

  const results = [];
  let waiting = []; // consecutive single-trip changes, sent together
  const sendWaiting = async () => {
    const group = waiting;
    waiting = [];
    const replies = group.some(g => g.cmds.length) ? await L.rpipeline(group.flatMap(g => g.cmds)) : [];
    group.forEach(g => { results[g.index] = g.read(replies.splice(0, g.cmds.length)); });
  };
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index];
    const denied = checkPermission(op, user);
    const trip = denied ? null : singleTrip(op);
    if (trip) {
      waiting.push({ index, ...trip });
      continue;
    }
    await sendWaiting();
    results[index] = denied || await applyOp(op);
  }
  await sendWaiting();
  L.send(res, 200, { ok: true, results });
});
