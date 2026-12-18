window.fmtMoney = function (n) {
  return (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

/**
 * AffordaLabs Pharmacy POS & Inventory System
 * Data Store & State Management
 *
 * The CENTRAL database (Upstash Redis behind /api/*) is the single source of truth.
 * This store keeps a per-device *cache* of it so the screens stay instant:
 *   - every change is applied locally right away AND queued as a small operation
 *     (the "outbox") that is sent to the central database (/api/mutate)
 *   - every few seconds the store checks the central version (/api/sync) and
 *     downloads only the records that other PCs changed since the last check
 * If the connection drops, changes stay in the outbox and upload when it returns.
 */

const STORAGE_KEYS = {
  ITEMS: 'al_cache_items',
  TRANSACTIONS: 'al_cache_transactions',
  SETTINGS: 'al_cache_settings',
  STAFF: 'al_cache_staff',
  DRAWER: 'al_cache_drawer',
  OUTBOX: 'al_outbox_v1'
};

const INITIAL_MEDICINES = [];

const INITIAL_TRANSACTIONS = [];

const INITIAL_SETTINGS = {
  pharmacyName: 'AffordaLabs Pharmacy',
  tagline: 'Your Trusted Community Drugstore',
  branch: 'Pampang - Angeles City',
  address: 'Pampang, Angeles City, Pampanga',
  tin: '302-841-925-000',
  pharmacistInCharge: 'Jasper Andrew Chan, RPh',
  prcLicense: 'PRC-0089142',
  birAccreditation: 'BIR-RR7-2024-00981',
  phone: '(02) 8642-9912 / 0917-123-4567',
  currency: 'PHP',
  currencySymbol: '₱',
  seniorDiscountRate: 20, // 20% Senior / PWD
  vatRate: 12,
  vatExemptSenior: true
};

const INITIAL_STAFF = [
  { id: 'stf-1', name: 'Jasper Andrew Chan', role: 'Owner', level: 'Owner', license: 'PRC-0089142', phone: '0917-123-4567', status: 'Active' },
  { id: 'stf-2', name: 'Lionel Santos', role: 'Staff Pharmacist', level: 'Staff', license: 'PRC-0092144', phone: '0918-234-5678', status: 'Active' },
  { id: 'stf-3', name: 'Sarah Dela Cruz', role: 'Pharmacy Assistant', level: 'Staff', license: 'TESDA NC-III', phone: '0922-345-6789', status: 'Active' },
  { id: 'stf-4', name: 'Mark Ramos', role: 'Inventory Specialist', level: 'Staff', license: '-', phone: '0919-456-7890', status: 'Active' }
];

const INITIAL_DRAWER = {
  shiftDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()),
  openedAt: '08:00 AM',
  openedBy: 'Staff Pharmacist',
  openingFloat: 0.00,
  currentCashInDrawer: 0.00,
  expectedCash: 0.00,
  discrepancy: 0.00,
  cashOutTotal: 0.00,
  adjustments: [],
  excludedTxnIds: [],
  resetAt: 0,
  v2FreshClean: true,
  status: 'Open'
};

/** Last day of a month as YYYY-MM-DD. */
function monthEnd(year, month) {
  return year + '-' + String(month).padStart(2, '0') + '-' + new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** One expiry written MONTH/YEAR (or MONTH/DAY/YEAR). Null when it cannot be read. */
function readOneExpiry(text) {
  const m = /^(\d{1,2})(?:[/-](\d{1,2}))?[/-](\d{4}|\d{2})$/.exec(text);
  if (!m) return null;
  const month = Number(m[1]);
  const day = m[2] === undefined ? 1 : Number(m[2]);
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 2026 || year > 2036) return null;
  return monthEnd(year, month);
}

/** Reads a cell that may list several expiry dates; the earliest one wins. */
function readExpiryText(text) {
  const one = readOneExpiry(text);
  if (one) return one;
  for (let i = 1; i < text.length - 1; i++) {
    if (!'-/, '.includes(text[i])) continue;
    const first = readOneExpiry(text.slice(0, i).trim());
    const rest = first && readExpiryText(text.slice(i + 1).trim());
    if (rest) return first < rest ? first : rest;
  }
  return null;
}

/** Expiry used on screen. The stored text is left as it is when it cannot be read. */
function readExpiryDate(item) {
  const stored = String(item.expiryDate || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(stored)) {
    // Records from the old files saved "05/27" (May 2027) as 2026-05-27.
    const broken = /^(branded|generic)_r\d+$/.test(item.id) &&
      /^2026-\d{2}-(2[7-9]|3[01])$/.test(stored) &&
      (!item.excelExpiryDisplay || item.excelExpiryDisplay === stored);
    return broken ? monthEnd(2000 + Number(stored.slice(8)), Number(stored.slice(5, 7))) : stored;
  }
  const text = stored.replace(/\.$/, '').replace(/\/{2,}/g, '/');
  return readExpiryText(text) || item.expiryDate;
}

const PRICE_FIELDS = ['unitPrice', 'netPrice', 'sellingPrice', 'congUnitPrice', 'congPrice'];
const STOCK_FIELDS = ['beginningStock', 'addedStock', 'deductedStock', 'currentStock'];
const BACKUP_PREFIX = 'al_pharmacy_items_backup_';
const OP_PREFIX = 'al_op_';

/** The fields of `after` that differ from `before`. */
function changedFields(before, after) {
  return Object.fromEntries(Object.entries(after).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k])));
}

/**
 * What the user did to the cash drawer, rather than the whole drawer, so cash entries made on
 * two PCs at the same time are both kept. Applied by changeDrawer in api/mutate.js.
 */
function drawerChange(before, after) {
  const list = v => (Array.isArray(v) ? v : []);
  const set = changedFields(before, after);
  delete set.adjustments;
  delete set.excludedTxnIds;
  if (set.resetAt !== undefined) return { reset: true, set };

  const oldAdj = list(before.adjustments), newAdj = list(after.adjustments);
  const add = newAdj.filter(a => !oldAdj.some(b => b.id === a.id));
  const removed = oldAdj.filter(a => !newAdj.some(b => b.id === a.id));
  const change = {
    set, add,
    remove: removed.map(a => a.id),
    exclude: list(after.excludedTxnIds).filter(id => !list(before.excludedTxnIds).includes(id))
  };
  if (set.openingFloat !== undefined && [...add, ...removed].some(a => a.type === 'in')) {
    change.floatDelta = Number(after.openingFloat || 0) - Number(before.openingFloat || 0);
    delete set.openingFloat;
  }
  return change;
}

class PharmacyStore {
  constructor() {
    this._data = {};            // this page's working copy of the shared data
    this._unsaved = new Set();  // parts of it not yet copied to browser storage
    this._persistTimer = null;
    this._unstoredOps = [];     // waiting changes that did not fit in browser storage
    this.serverVersion = -1;
    this.isSyncing = false;
    this.isFlushing = false;
    this.localSeq = 0;          // bumps on every local change (guards against stale poll responses)
    this._itemsCache = null;
    this._txnsCache = null;
    this.pollTimer = null;
    this.flushTimer = null;
    this.lastUsed = Date.now(); // last click or key press (see pollDelay)
    this.failures = 0;          // failed connections in a row
    this.status = { state: 'idle', message: '', at: null };
    this.init();
    this.outbox = this.loadOutbox();
    this.bindLifecycle();
    if (window.authStore && window.authStore.isLoggedIn()) {
      this.startSync();
    }
  }

  init() {
    const ensure = (key, value) => {
      if (!localStorage.getItem(key)) this.write(key, value);
    };
    const seedItems = Array.isArray(window.IMPORTED_MEDICINES_SEED) ? window.IMPORTED_MEDICINES_SEED : [];
    ensure(STORAGE_KEYS.ITEMS, seedItems);
    ensure(STORAGE_KEYS.TRANSACTIONS, []);
    ensure(STORAGE_KEYS.SETTINGS, INITIAL_SETTINGS);
    ensure(STORAGE_KEYS.STAFF, INITIAL_STAFF);
    ensure(STORAGE_KEYS.DRAWER, INITIAL_DRAWER);
    this._itemsCache = null;
    this._txnsCache = null;
  }

  // The working copy lives in memory. Browser storage only keeps it for the next page load, so
  // it is written in the background: saving thousands of medicines on every change froze slow
  // PCs, and storage is limited to about 5 MB, where a failed save used to lose the edit.
  read(key) {
    if (this._data[key] === undefined) {
      try { this._data[key] = JSON.parse(localStorage.getItem(key)); } catch (e) { this._data[key] = null; }
    }
    return this._data[key];
  }

  write(key, value) {
    this._data[key] = value;
    this._unsaved.add(key);
    if (!this._persistTimer) this._persistTimer = setTimeout(() => this.persist(), 3000);
  }

  persist() {
    clearTimeout(this._persistTimer);
    this._persistTimer = null;
    this._unsaved.forEach(key => {
      const text = JSON.stringify(this._data[key]);
      try {
        try {
          localStorage.setItem(key, text);
        } catch (full) {
          this.pruneBackups(0);
          localStorage.setItem(key, text);
        }
      } catch (e) {
        console.warn('[AffordaLabs Sync] Browser storage is full; ' + key + ' will be downloaded again next time:', e.message);
      }
    });
    this._unsaved.clear();
  }

  /** Every Excel import stores a full copy of the inventory; only the newest ones are worth the space. */
  pruneBackups(keep) {
    Object.keys(localStorage).filter(k => k.startsWith(BACKUP_PREFIX)).sort().reverse().slice(keep)
      .forEach(k => localStorage.removeItem(k));
  }

  /** Forget this device's copy of the shared data (called on logout). */
  resetCache() {
    this._data = {};
    this._unsaved.clear();
    [STORAGE_KEYS.ITEMS, STORAGE_KEYS.TRANSACTIONS, STORAGE_KEYS.SETTINGS, STORAGE_KEYS.STAFF, STORAGE_KEYS.DRAWER, 'al_inventory_seed_ver']
      .forEach(k => localStorage.removeItem(k));
    this.serverVersion = -1;
    this._itemsCache = null;
    this._txnsCache = null;
    this.init();
  }

  // ── Central database sync ────────────────────────────────────────────────

  bindLifecycle() {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.syncFromServer();
    });
    window.addEventListener('online', () => this.syncFromServer(true));
    window.addEventListener('focus', () => this.syncFromServer());

    window.addEventListener('pagehide', () => this.persist());
    ['pointerdown', 'keydown'].forEach(type => window.addEventListener(type, () => {
      const wasIdle = Date.now() - this.lastUsed > 60000;
      this.lastUsed = Date.now();
      if (wasIdle && this.pollTimer) this.syncFromServer();
    }, { capture: true, passive: true }));

    // Another tab of this app on the same computer queued a change, or finished uploading one:
    // in that case fetch it, so both tabs show the same quantities.
    window.addEventListener('storage', (e) => {
      if (e.storageArea !== localStorage || !e.key) return;
      if (e.key !== STORAGE_KEYS.OUTBOX && !e.key.startsWith(OP_PREFIX)) return;
      this.outbox = this.loadOutbox();
      if (e.newValue === null && !document.hidden) {
        clearTimeout(this._tabSyncTimer);
        this._tabSyncTimer = setTimeout(() => this.syncFromServer(), 200);
      }
    });
  }

  /** Begin polling the central database. Resolves after the first full sync. */
  startSync() {
    this.stopSync();
    const next = () => {
      this.pollTimer = setTimeout(async () => {
        const timer = this.pollTimer;
        if (!document.hidden) await this.syncFromServer();
        if (this.pollTimer === timer) next(); // not stopped or restarted meanwhile
      }, this.pollDelay());
    };
    next();
    return this.syncFromServer(true);
  }

  /**
   * Time to the next check for other PCs' changes: about 3 seconds while someone is using this
   * PC, slower when nobody is, and slower still while the connection fails. The random part
   * keeps many PCs from asking at the same moment.
   */
  pollDelay() {
    const unused = Date.now() - this.lastUsed;
    let ms = unused < 60000 ? 3000 : unused < 600000 ? 8000 : 20000;
    if (this.failures) ms = Math.max(ms, Math.min(30000, 3000 * 2 ** this.failures));
    return ms * (0.85 + Math.random() * 0.3);
  }

  stopSync() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.setStatus('idle');
  }

  /**
   * Pull what changed in the shared data (force = download all of it). Skipped while this device still has changes waiting
   * to upload, so a poll can never overwrite what the user just did.
   */
  async syncFromServer(force = false) {
    if (!window.authStore || !window.authStore.isLoggedIn()) return false;
    if (this.outbox.length && !this.isFlushing) {
      await this.flushOutbox();
      return false;
    }
    if (this.isSyncing || this.isFlushing) return false;

    this.isSyncing = true;
    const seq = this.localSeq;
    const since = force ? -1 : this.serverVersion;
    if (since < 0) this.setStatus('syncing');
    try {
      const data = await window.alApi('/api/sync?d=1&v=' + since);
      this.failures = 0;
      if (data.unchanged) {
        this.setStatus('ok');
        return false;
      }
      // Only seed the central database if it is completely empty (0 items).
      // Never overwrite existing server items so user price/detail edits are permanently preserved.
      const seedVer = window.IMPORTED_MEDICINES_VERSION || '';
      const seedItems = Array.isArray(window.IMPORTED_MEDICINES_SEED) ? window.IMPORTED_MEDICINES_SEED : [];
      const existingItems = Array.isArray(data.items) ? data.items : [];
      const needsSeed = !data.delta && seedItems.length > 0 && (
        existingItems.length === 0 ||
        (seedVer && data.seedVer !== seedVer && existingItems.length < seedItems.length)
      );
      if (needsSeed) {
        try {
          const existingIds = new Set(existingItems.map(it => it && it.id).filter(Boolean));
          const pendingItems = existingIds.size > 0
            ? seedItems.filter(it => it && !existingIds.has(it.id))
            : seedItems;
          for (let i = 0; i < pendingItems.length; i += 400) {
            const chunk = pendingItems.slice(i, i + 400);
            const isLast = (i + 400) >= pendingItems.length;
            await window.alApi('/api/migrate', {
              method: 'POST',
              body: { items: chunk, replaceItems: false, seedVersion: isLast ? seedVer : '' }
            });
          }
          if (pendingItems.length === 0 && seedVer && data.seedVer !== seedVer) {
            await window.alApi('/api/migrate', {
              method: 'POST',
              body: { items: [], replaceItems: false, seedVersion: seedVer }
            });
          }
          data.items = existingItems.concat(pendingItems);
          data.seedVer = seedVer;
        } catch (migErr) {
          console.warn('[AffordaLabs Seed] Initial seed sync deferred:', migErr.message);
        }
      }
      // The user changed something while we were fetching: discard, the next poll fetches fresh data.
      if (seq !== this.localSeq || this.outbox.length || this.isFlushing) return false;
      // Changes only make sense on top of the copy they were asked for (signed out meanwhile)
      if (data.delta && this.serverVersion !== since) return false;
      this.applyServerState(data);
      this.serverVersion = data.version;
      this.setStatus('ok');
      return true;
    } catch (err) {
      this.failures++;
      this.setStatus(err.network ? 'offline' : 'error', err.message);
      return false;
    } finally {
      this.isSyncing = false;
    }
  }

  applyServerState(d) {
    const changed = { items: false, txns: false, settings: false, drawer: false, users: false };
    const putList = (key, list, removed) => {
      if (!Array.isArray(list)) return false;
      if (!d.delta) {
        this.write(key, list);
        return true;
      }
      if (!list.length && !(removed || []).length) return false;
      const incoming = new Map(list.map(r => [r.id, r]));
      const gone = new Set(removed);
      const next = (this.read(key) || []).filter(r => !gone.has(r.id)).map(r => {
        const fresh = incoming.get(r.id);
        incoming.delete(r.id);
        return fresh || r;
      });
      if (incoming.size) {
        next.push(...incoming.values());
        next.sort((a, b) => (Number(b._ord) || 0) - (Number(a._ord) || 0));
      }
      this.write(key, next);
      return true;
    };
    const put = (key, value) => {
      if (!value || typeof value !== 'object' || JSON.stringify(value) === JSON.stringify(this.read(key))) return false;
      this.write(key, value);
      return true;
    };

    changed.items = putList(STORAGE_KEYS.ITEMS, d.items, d.removedItems);
    if (changed.items) this._itemsCache = null;
    changed.txns = putList(STORAGE_KEYS.TRANSACTIONS, d.transactions, d.removedTransactions);
    if (changed.txns) this._txnsCache = null;
    changed.settings = put(STORAGE_KEYS.SETTINGS, d.settings);
    changed.drawer = put(STORAGE_KEYS.DRAWER, d.drawer);
    if (window.authStore) changed.users = window.authStore.syncUsersFromRemote(d.users, d.me);

    if (Object.values(changed).some(Boolean)) {
      window.dispatchEvent(new CustomEvent('pharmacy:remote-sync', { detail: changed }));
    }
  }

  // ── Outbox: changes waiting to be written to the central database ────────

  // Each waiting change has its own storage key. Tabs on the same PC share this storage, and
  // with a single shared list one tab would overwrite a change another tab had just queued.
  loadOutbox() {
    const ops = [];
    const add = text => { try { ops.push(JSON.parse(text)); } catch (e) { /* unreadable entry */ } };
    Object.keys(localStorage).filter(k => k.startsWith(OP_PREFIX)).sort().forEach(k => add(localStorage.getItem(k)));
    return [...this.loadOldOutbox(), ...ops, ...this._unstoredOps];
  }

  /** Changes queued by a version of this page that kept them all in one list. */
  loadOldOutbox() {
    try {
      const o = JSON.parse(localStorage.getItem(STORAGE_KEYS.OUTBOX));
      return Array.isArray(o) ? o : [];
    } catch (e) {
      return [];
    }
  }

  storeOp(op) {
    this._opSeq = (this._opSeq || 0) + 1;
    const key = OP_PREFIX + String(Date.now()).padStart(15, '0') + '-' + String(this._opSeq).padStart(7, '0') + '-' + op.opId;
    const text = JSON.stringify(op);
    try {
      try {
        localStorage.setItem(key, text);
      } catch (full) {
        this.pruneBackups(0);
        localStorage.setItem(key, text);
      }
    } catch (e) {
      console.warn('[AffordaLabs Sync] Browser storage is full, keeping a change in memory:', e.message);
      this._unstoredOps.push(op);
    }
  }

  /** Take changes the server has answered off the queue. */
  dropFromOutbox(batch) {
    const done = new Set(batch.map(op => op.opId));
    Object.keys(localStorage)
      .filter(k => k.startsWith(OP_PREFIX) && done.has(k.slice(OP_PREFIX.length + 24)))
      .forEach(k => localStorage.removeItem(k));
    this._unstoredOps = this._unstoredOps.filter(op => !done.has(op.opId));
    const old = this.loadOldOutbox();
    if (old.some(op => done.has(op.opId))) {
      localStorage.setItem(STORAGE_KEYS.OUTBOX, JSON.stringify(old.filter(op => !done.has(op.opId))));
    }
    this.outbox = this.loadOutbox();
  }

  uid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8);
  }

  enqueue(...ops) {
    if (!ops.length) return;
    ops.forEach(op => {
      op.opId = op.opId || this.uid();
      this.outbox.push(op);
      this.storeOp(op);
    });
    this.localSeq++;
    this.renderStatusBadge();
    this.scheduleFlush();
  }

  scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushOutbox();
    }, 50);
  }

  /** Upload the queue. Tabs on one PC take turns, so changes arrive once and in order. */
  async flushOutbox() {
    if (this.isFlushing || !this.outbox.length) return;
    if (!window.authStore || !window.authStore.isLoggedIn()) return;
    this.isFlushing = true;
    let proceed = false;
    try {
      proceed = navigator.locks
        ? await navigator.locks.request('al-outbox', () => this.uploadBatch())
        : await this.uploadBatch();
    } finally {
      this.isFlushing = false;
    }

    if (!proceed) return;
    if (this.outbox.length) this.scheduleFlush();
    else this.syncFromServer();
  }

  /** Send the oldest changes. True when they were answered, false when they must be retried. */
  async uploadBatch() {
    this.outbox = this.loadOutbox();
    if (!this.outbox.length) return true;
    this.setStatus('syncing');
    const batch = this.outbox.slice(0, 100);
    let proceed = false;
    try {
      const res = await window.alApi('/api/mutate', { method: 'POST', body: { ops: batch } });
      this.dropFromOutbox(batch);
      this.failures = 0;
      proceed = true;

      const rejected = [];
      const short = [];
      (res.results || []).forEach((r, i) => {
        if (!r) return;
        if (r.receiptNo && batch[i].type === 'txn.add') this.patchReceipt(batch[i].txn.id, r.receiptNo);
        if (r.ok === false) rejected.push(r.error || 'The server rejected a change.');
        if (r.short) {
          const item = this.getItemById(batch[i].id);
          short.push((item ? item.name : 'A medicine') + ': ' + r.short + ' more than the stock that was left');
        }
      });
      if (short.length) {
        this.alertLater('Your change was saved, but another PC had just used some of the same stock:\n\n' + short.join('\n') +
          '\n\nThe stock is now 0. Please count these medicines.');
      }
      if (rejected.length) {
        this.serverVersion = -1; // this screen shows a change that was refused: download everything again
        this.alertLater('Some changes could not be saved to the shared database:\n\n' + [...new Set(rejected)].slice(0, 10).join('\n\n') +
          (rejected.length > 10 ? '\n\n(' + rejected.length + ' changes in total)' : '') +
          '\n\nThe screen will now refresh to show the current shared data.');
      }
    } catch (err) {
      const clientError = err.status && err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 429;
      if (clientError) {
        // A request the server will never accept: drop it so it cannot block everything behind it.
        this.dropFromOutbox(batch);
        this.serverVersion = -1;
        proceed = true;
        this.alertLater('A change could not be saved: ' + err.message);
      } else {
        this.failures++;
        this.setStatus(err.network ? 'offline' : 'error', err.message);
      }
    }
    return proceed;
  }

  /** alert() freezes the page, so wait until the upload lock shared with other tabs is released. */
  alertLater(message) {
    setTimeout(() => alert(message), 0);
  }

  /** The server may assign a different receipt number if two PCs picked the same one. */
  patchReceipt(txnId, receiptNo) {
    try {
      const txns = this.read(STORAGE_KEYS.TRANSACTIONS) || [];
      const t = txns.find(x => x.id === txnId);
      if (t && t.receiptNo !== receiptNo) {
        t.receiptNo = receiptNo;
        this.write(STORAGE_KEYS.TRANSACTIONS, txns);
        this._txnsCache = null;
        window.dispatchEvent(new CustomEvent('pharmacy:receipt-changed', { detail: { txnId, receiptNo } }));
        window.dispatchEvent(new CustomEvent('pharmacy:txns-updated'));
      }
    } catch (e) { /* ignore */ }
  }

  // ── Sync status badge (bottom-right) ─────────────────────────────────────

  setStatus(state, message = '') {
    this.status = { state, message, at: new Date() };
    this.renderStatusBadge();
    if (typeof window.updateAppVersionDisplay === 'function') {
      window.updateAppVersionDisplay();
    }
  }

  renderStatusBadge() {
    if (!document.body) return;
    let el = document.getElementById('syncStatusBadge');
    if (!window.authStore || !window.authStore.isLoggedIn()) {
      if (el) el.remove();
      return;
    }
    if (!el) {
      el = document.createElement('div');
      el.id = 'syncStatusBadge';
      el.style.cssText = 'position:fixed;right:14px;bottom:12px;z-index:9999;font:600 11px Inter,system-ui,sans-serif;' +
        'padding:5px 11px;border-radius:999px;box-shadow:0 2px 10px rgba(0,0,0,.18);cursor:default;user-select:none;';
      document.body.appendChild(el);
    }
    const pending = this.outbox.length;
    const time = this.status.at ? this.status.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
    let text, bg, fg;
    if (this.status.state === 'offline' || this.status.state === 'error') {
      text = '⚠ ' + (this.status.state === 'offline' ? 'Offline' : 'Sync problem') +
        (pending ? ` – ${pending} change${pending === 1 ? '' : 's'} waiting to upload` : ' – retrying');
      bg = '#fef2f2'; fg = '#b91c1c';
    } else if (this.status.state === 'syncing' || pending) {
      text = '⟳ Syncing' + (pending ? ` (${pending})` : '…');
      bg = '#eff6ff'; fg = '#1d4ed8';
    } else {
      text = '● Shared database · synced ' + time;
      bg = '#ecfdf5'; fg = '#047857';
    }
    el.textContent = text;
    el.title = this.status.message || 'All PCs use the same central database.';
    el.style.background = bg;
    el.style.color = fg;

    const dashSyncEl = document.getElementById('dashboardSyncedAtTime');
    if (dashSyncEl && time) {
      dashSyncEl.textContent = time;
    }
  }

  /**
   * Shift Window Identifier (informational):
   * The pharmacy operating hours are 6:00 AM (06:00) to 9:00 PM (21:00).
   * - 'open' (Day Shift): 06:00 to 20:59:59 (6:00 AM to 9:00 PM)
   * - 'closed' (Night / Closed Period): 21:00 to 05:59:59 (9:00 PM to 6:00 AM next day)
   * The reset of Added / Deducted to 0 at each transition is now performed ONCE,
   * centrally, by the server (api/sync.js) so every PC always agrees.
   */
  getCurrentShiftId(now = new Date()) {
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const dateStr = `${yyyy}-${mm}-${dd}`;
    const hour = now.getHours();

    if (hour >= 6 && hour < 21) {
      return `${dateStr}_open_06_21`;
    } else {
      // If past 9 PM (21:00 - 23:59), it belongs to dateStr closed period
      // If before 6 AM (00:00 - 05:59), it is the night following previous day
      return `${dateStr}_closed_h${hour < 6 ? 'early' : 'late'}`;
    }
  }

  /** Kept for backward compatibility: the shift reset is handled by the server now. */
  checkAndResetShiftStock() {
    return false;
  }

  // --- Medicine Item Methods ---
  _getSeedLookupMap() {
    if (!this._seedLookupMap) {
      this._seedLookupMap = new Map();
      const seedItems = Array.isArray(window.IMPORTED_MEDICINES_SEED) ? window.IMPORTED_MEDICINES_SEED : [];
      seedItems.forEach(s => {
        if (s && s.id) this._seedLookupMap.set(s.id, s);
      });
    }
    return this._seedLookupMap;
  }

  getItems() {
    if (this._itemsCache) return this._itemsCache;
    const items = this.read(STORAGE_KEYS.ITEMS) || [];
    const seedMap = this._getSeedLookupMap();
    this._itemsCache = items.map(item => {
      const seedItem = seedMap.get(item.id);
      const name = this.formatItemName(item);
      const cost = Number(item.unitPrice !== undefined ? item.unitPrice : (item.costPrice || 0));
      const netPrice = Number(item.netPrice !== undefined ? item.netPrice : 0);
      const qtyPerBox = Number(item.qtyPerBox !== undefined ? item.qtyPerBox : 0);
      const sellingPrice = Number(item.sellingPrice || 0);
      const hasCongUnit = item.congUnitPrice !== undefined && item.congUnitPrice !== null && (Number(item.congUnitPrice) > 0 || item.rawCongUnitPrice !== undefined);
      const congUnitPrice = hasCongUnit
        ? Number(item.congUnitPrice || 0)
        : (seedItem ? Number(seedItem.congUnitPrice || 0) : 0);
      const rawCongUnitPrice = item.rawCongUnitPrice !== undefined
        ? item.rawCongUnitPrice
        : (seedItem && seedItem.rawCongUnitPrice !== undefined ? seedItem.rawCongUnitPrice : String(congUnitPrice || ''));
      const congPrice = Number(item.congPrice || 0);
      const expiryDate = readExpiryDate(item);

      return {
        ...item,
        name,
        expiryDate,
        costPrice: cost,
        unitPrice: cost,
        netPrice,
        qtyPerBox,
        sellingPrice,
        congUnitPrice,
        rawCongUnitPrice,
        congPrice
      };
    });
    return this._itemsCache;
  }

  getItemById(id) {
    return this.getItems().find(i => i.id === id);
  }

  /** Write the local cache only (the caller queues the matching server operation). */
  saveItems(items) {
    this._itemsCache = null;
    this.write(STORAGE_KEYS.ITEMS, items);
    window.dispatchEvent(new CustomEvent('pharmacy:items-updated'));
  }

  // Helper to compute a standardized medicine display name (e.g. Biogesic, Lazartan)
  formatItemName(item) {
    if (!item) return 'Unnamed Medicine';
    const brand = (item.brandName || '').trim();
    const generic = (item.genericName || '').trim();
    const dosage = (item.dosage && item.dosage !== 'Standard') ? item.dosage.trim() : '';

    if (brand && generic) {
      const detail = dosage ? `${generic} ${dosage}` : generic;
      return `${brand} (${detail})`;
    }
    if (brand) {
      return dosage ? `${brand} ${dosage}` : brand;
    }
    if (generic) {
      return dosage ? `${generic} ${dosage}` : generic;
    }
    if (item.name && item.name.trim()) {
      return item.name.trim();
    }
    return 'Unnamed Medicine';
  }

  addItem(item) {
    const items = this.getItems();
    const formattedName = this.formatItemName(item);
    const newItem = {
      id: 'med-' + Date.now().toString(36) + Math.random().toString(36).substring(2, 6),
      name: formattedName,
      beginningStock: Number(item.qty !== undefined ? item.qty : item.currentStock || 0),
      addedStock: 0,
      deductedStock: 0,
      currentStock: Number(item.qty !== undefined ? item.qty : item.currentStock || 0),
      reorderLevel: Number(item.reorderLevel || 20),
      batchLot: item.batchLot || 'LOT-' + new Date().getFullYear() + '-01',
      expiryDate: item.expiryDate || '2027-12-31',
      isRx: !!item.isRx,
      costPrice: Number(item.costPrice || 0),
      sellingPrice: Number(item.sellingPrice || 0),
      supplier: item.supplier || 'General Distributor',
      ...item,
      name: formattedName
    };
    newItem._ord = Date.now();
    items.unshift(newItem);
    this.saveItems(items);
    this.enqueue({ type: 'item.put', item: newItem, stockMode: 'init' });
    return newItem;
  }

  /**
   * Save edited fields of one medicine. Only `updates` is sent, so another PC's change to a
   * different field survives. `was` holds the values the user was looking at: if a price has
   * changed on another PC since then, the server refuses the edit and the user is told.
   */
  updateItem(id, updates, was) {
    const items = this.getItems();
    const idx = items.findIndex(i => i.id === id);
    if (idx !== -1) {
      const before = items[idx];
      const merged = { ...before, ...updates };
      merged.name = this.formatItemName(merged);
      items[idx] = merged;
      this.saveItems(items);
      this.enqueue(this.patchOp(id, { ...updates, name: merged.name }, was || before));
      if (updates.currentStock !== undefined && Number(merged.currentStock) !== Number(before.currentStock)) {
        this.enqueue({ type: 'stock.set', id, current: Number(merged.currentStock) });
      }
      return items[idx];
    }
    return null;
  }

  patchOp(id, updates, before) {
    const set = { ...updates };
    STOCK_FIELDS.forEach(f => delete set[f]);
    const was = {};
    PRICE_FIELDS.forEach(f => {
      if (set[f] !== undefined && before[f] !== undefined) was[f] = Number(before[f]) || 0;
    });
    return { type: 'item.patch', id, set, was };
  }

  deleteItem(id) {
    const items = this.getItems();
    const filtered = items.filter(i => i.id !== id);
    if (filtered.length !== items.length) {
      this.saveItems(filtered);
      this.enqueue({ type: 'item.del', id });
      return true;
    }
    return false;
  }

  deleteItems(ids) {
    const idSet = new Set(ids);
    const items = this.getItems();
    const filtered = items.filter(i => !idSet.has(i.id));
    this.saveItems(filtered);
    if (items.length !== filtered.length) {
      this.enqueue({ type: 'item.delMany', ids: Array.from(idSet) });
    }
    return items.length - filtered.length;
  }

  backupItems() {
    const raw = JSON.stringify(this.read(STORAGE_KEYS.ITEMS) || []);
    const backupKey = BACKUP_PREFIX + Date.now();
    this.pruneBackups(0);
    try {
      localStorage.setItem(backupKey, raw);
      localStorage.setItem('al_pharmacy_items_latest_backup', backupKey);
      return backupKey;
    } catch (e) {
      console.warn('[AffordaLabs] No room in browser storage for an import backup:', e.message);
      return null;
    }
  }

  restoreItemsBackup(backupKey) {
    const key = backupKey || localStorage.getItem('al_pharmacy_items_latest_backup');
    if (!key) return false;
    const backupData = localStorage.getItem(key);
    if (!backupData) return false;
    const restored = JSON.parse(backupData);
    this._itemsCache = null;
    this.write(STORAGE_KEYS.ITEMS, restored);
    window.dispatchEvent(new CustomEvent('pharmacy:items-updated'));
    this.enqueue({ type: 'item.clear' });
    restored.forEach(item => this.enqueue({ type: 'item.put', item, stockMode: 'set' }));
    return true;
  }

  bulkImportItems(newItemsList, updateExisting = false) {
    // 1. Automatically create backup before importing
    const backupKey = this.backupItems();

    const currentItems = this.getItems();
    // Index current items for duplicate check
    const makeKey = (brand, generic, dosage, form) => {
      return `${(brand || '').trim().toLowerCase()}|${(generic || '').trim().toLowerCase()}|${(dosage || '').trim().toLowerCase()}|${(form || '').trim().toLowerCase()}`;
    };

    const itemMap = new Map();
    currentItems.forEach(i => {
      itemMap.set(makeKey(i.brandName, i.genericName, i.dosage, i.dosageForm), i);
    });

    let addedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const changedExisting = [];
    const createdItems = [];
    const ordBase = Date.now();

    // duplicateMode can be: 'separate' (import all as separate entries), 'update' (update existing), 'skip' (skip existing)
    const duplicateMode = typeof updateExisting === 'string' 
      ? updateExisting 
      : (updateExisting === true ? 'update' : 'skip');

    newItemsList.forEach(rawItem => {
      const key = makeKey(rawItem.brandName, rawItem.genericName, rawItem.dosage, rawItem.dosageForm);
      const existing = itemMap.get(key);

      if (existing && duplicateMode !== 'separate') {
        if (duplicateMode === 'update') {
          const before = { ...existing };
          // Update prices, expiry, supplier, batch without wiping out currentStock unless specified.
          // A blank, missing or "#REF!" cell in the file keeps the price we already have.
          [['unitPrice', 'rawUnitPrice'], ['netPrice', 'rawNetPrice'], ['sellingPrice', 'rawSellingPrice'],
            ['congUnitPrice', 'rawCongUnitPrice'], ['congPrice', 'rawCongPrice'], ['qtyPerBox', 'rawQtyPerBox']].forEach(([field, rawField]) => {
            const value = field === 'unitPrice' && rawItem.unitPrice === undefined ? rawItem.costPrice : rawItem[field];
            const raw = rawItem[rawField];
            if (value === undefined || (raw !== undefined && !/^[\d.,+\s]*\d[\d.,+\s]*$/.test(String(raw)))) return;
            existing[field] = Number(value) || 0;
            existing[rawField] = raw !== undefined ? raw : String(existing[field]);
          });
          existing.costPrice = existing.unitPrice;
          if (rawItem.company || rawItem.supplier) {
            existing.company = (rawItem.company || rawItem.supplier).trim();
            existing.supplier = (rawItem.company || rawItem.supplier).trim();
          }
          if (rawItem.dosageForm) existing.dosageForm = rawItem.dosageForm.trim();
          if (rawItem.expiryDate) existing.expiryDate = rawItem.expiryDate;
          if (rawItem.batchLot) existing.batchLot = rawItem.batchLot;
          existing.name = this.formatItemName(existing);
          const set = {};
          Object.keys(existing).forEach(k => { if (existing[k] !== before[k]) set[k] = existing[k]; });
          if (Object.keys(set).length) changedExisting.push({ id: existing.id, set, before });
          updatedCount++;
        } else {
          skippedCount++;
        }
      } else {
        const formattedName = this.formatItemName(rawItem);
        const qty = Number(rawItem.initialQty !== undefined ? rawItem.initialQty : (rawItem.qty !== undefined ? rawItem.qty : rawItem.currentStock || 0));
        const newItem = {
          id: rawItem.id || ('med-' + Date.now().toString(36) + Math.random().toString(36).substring(2, 6)),
          name: formattedName,
          brandName: (rawItem.brandName || '').trim(),
          genericName: (rawItem.genericName || '').trim(),
          dosage: (rawItem.dosage || '').trim(),
          dosageForm: (rawItem.dosageForm || '').trim(),
          category: rawItem.category || 'Branded',
          sourceSheet: rawItem.sourceSheet || '',
          excelRow: rawItem.excelRow || null,
          isRx: !!rawItem.isRx,
          unit: (rawItem.unit || rawItem.dosageForm || '').trim(),
          initialQty: qty,
          beginningStock: qty,
          addedStock: 0,
          deductedStock: 0,
          currentStock: qty,
          reorderLevel: Number(rawItem.reorderLevel || 20),
          batchLot: rawItem.batchLot || 'LOT-' + new Date().getFullYear() + '-' + Math.floor(1000 + Math.random() * 9000),
          expiryDate: rawItem.expiryDate !== undefined ? rawItem.expiryDate : '',
          excelExpiryDisplay: rawItem.excelExpiryDisplay || rawItem.expiryDate || '',
          costPrice: Number(rawItem.unitPrice !== undefined ? rawItem.unitPrice : (rawItem.costPrice || 0)),
          unitPrice: Number(rawItem.unitPrice !== undefined ? rawItem.unitPrice : (rawItem.costPrice || 0)),
          netPrice: Number(rawItem.netPrice || 0),
          sellingPrice: Number(rawItem.sellingPrice || 0),
          congUnitPrice: Number(rawItem.congUnitPrice || 0),
          congPrice: Number(rawItem.congPrice || 0),
          qtyPerBox: Number(rawItem.qtyPerBox || 0),
          company: (rawItem.company || rawItem.supplier || '').trim(),
          supplier: (rawItem.company || rawItem.supplier || '').trim(),
          rawInitialQty: rawItem.rawInitialQty !== undefined ? rawItem.rawInitialQty : String(qty),
          rawExpiry: rawItem.rawExpiry !== undefined ? rawItem.rawExpiry : (rawItem.expiryDate || ''),
          rawUnitPrice: rawItem.rawUnitPrice !== undefined ? rawItem.rawUnitPrice : String(rawItem.unitPrice || ''),
          rawNetPrice: rawItem.rawNetPrice !== undefined ? rawItem.rawNetPrice : String(rawItem.netPrice || ''),
          rawQtyPerBox: rawItem.rawQtyPerBox !== undefined ? rawItem.rawQtyPerBox : String(rawItem.qtyPerBox || ''),
          rawSellingPrice: rawItem.rawSellingPrice !== undefined ? rawItem.rawSellingPrice : String(rawItem.sellingPrice || ''),
          rawCongUnitPrice: rawItem.rawCongUnitPrice !== undefined ? rawItem.rawCongUnitPrice : String(rawItem.congUnitPrice || ''),
          rawCongPrice: rawItem.rawCongPrice !== undefined ? rawItem.rawCongPrice : String(rawItem.congPrice || ''),
          flags: Array.isArray(rawItem.flags) ? rawItem.flags : []
        };
        newItem._ord = ordBase + createdItems.length;
        currentItems.unshift(newItem);
        createdItems.push(newItem);
        if (duplicateMode !== 'separate') {
          itemMap.set(key, newItem);
        }
        addedCount++;
      }
    });

    this.saveItems(currentItems);
    this.enqueue(
      ...changedExisting.map(c => this.patchOp(c.id, c.set, c.before)),
      ...createdItems.map(item => ({ type: 'item.put', item, stockMode: 'init' }))
    );
    return {
      success: true,
      backedUp: !!backupKey,
      addedCount,
      updatedCount,
      skippedCount,
      totalProcessed: newItemsList.length
    };
  }

  clearAllItems() {
    this.saveItems([]);
    this.enqueue({ type: 'item.clear' });
  }

  adjustStock(id, changeAmount, reason = 'Adjustment', isReturn = false) {
    const ops = this.applyStock([{ id, amount: Number(changeAmount), reason, isReturn }]);
    this.enqueue(...ops);
    return this.getItemById(id) || null;
  }

  /** Stock steps for the medicines of a sale. sign: -1 = supplied, 1 = returned to stock. */
  stockStepsFor(txn, sign, reason) {
    return (Array.isArray(txn.items) ? txn.items : []).map(item => ({
      id: item.actualInventoryId || item.id,
      amount: sign * Math.abs(Number(item.qty || 0)),
      reason: reason + ' ' + txn.receiptNo,
      isReturn: sign > 0
    }));
  }

  /**
   * Change stock on this screen and return the matching server operations. The server applies
   * them as +/- steps, so PCs adjusting the same medicine never overwrite each other.
   * after: opId of the sale change they belong to; if that is refused, so are they.
   */
  applyStock(steps, after) {
    const items = this.getItems();
    const byId = new Map(items.map(i => [i.id, i]));
    const ops = [];
    steps.forEach(({ id, amount, reason, isReturn }) => {
      const item = byId.get(id);
      if (!item || !amount || !Number.isFinite(amount)) return;
      if (amount < 0) item.deductedStock = (Number(item.deductedStock) || 0) - amount;
      else if (isReturn) item.deductedStock = Math.max(0, (Number(item.deductedStock) || 0) - amount);
      else item.addedStock = (Number(item.addedStock) || 0) + amount;
      item.currentStock = Math.max(0, (Number(item.currentStock) || 0) + amount);
      ops.push({ type: 'stock.adj', id, delta: amount, isReturn: !!isReturn, reason, after });
    });
    if (ops.length) this.saveItems(items);
    return ops;
  }

  // --- Transactions ---
  getTransactions() {
    if (this._txnsCache) return this._txnsCache;
    const rawTxns = this.read(STORAGE_KEYS.TRANSACTIONS) || [];
    // Sanitize any false substitute flags where requested and actual medicines are the exact same item
    const txns = rawTxns.map(t => {
      if (Array.isArray(t.items)) {
        t.items.forEach(item => {
          const req = (item.requestedName || item.name || '').trim().toLowerCase();
          const sup = (item.actualSuppliedName || item.name || '').trim().toLowerCase();
          if (item.isSubstitute && req && sup && req === sup) {
            item.isSubstitute = false;
          }
        });
      }
      return t;
    });

    // Always keep customers who belong to the same Barangay grouped together
    const UNSPEC = 'BARANGAY NOT SPECIFIED';
    this._txnsCache = txns.sort((a, b) => {
      const cleanBrgy = raw => {
        if (!raw || !String(raw).trim()) return UNSPEC;
        const c = String(raw).trim().replace(/\s+/g, ' ');
        return c.replace(/^(barangay|brgy\.?)\s+/i, '').trim().toUpperCase() || UNSPEC;
      };
      const ka = cleanBrgy(a.barangay);
      const kb = cleanBrgy(b.barangay);
      if (ka === kb) return 0;
      if (ka === UNSPEC) return 1;
      if (kb === UNSPEC) return -1;
      return ka.localeCompare(kb, undefined, { numeric: true, sensitivity: 'base' });
    });
    return this._txnsCache;
  }

  /** Write the local cache only (the caller queues the matching server operation). */
  saveTransactions(txns) {
    this._txnsCache = null;
    this.write(STORAGE_KEYS.TRANSACTIONS, txns);
    window.dispatchEvent(new CustomEvent('pharmacy:txns-updated'));
  }

  addTransaction(txnData) {
    const txns = this.getTransactions();
    // Next receipt number = highest existing number + 1 (the server guarantees uniqueness across PCs).
    const highest = txns.reduce((max, t) => {
      const m = /^(?:IO-)?([0-9]+)$/.exec(t.receiptNo || '');
      return m ? Math.max(max, Number(m[1])) : max;
    }, 2759);
    const receiptNum = highest + 1;
    const now = new Date();
    const uniqueSuffix = Math.random().toString(36).substring(2, 8) + '-' + Math.random().toString(36).substring(2, 6);

    const newTxn = {
      id: 'txn-' + Date.now() + '-' + uniqueSuffix,
      _ord: Date.now(),
      receiptNo: txnData.receiptNo || String(receiptNum),
      receiptAuto: !txnData.receiptNo,   // true = system-suggested, server may pick another if taken
      customerName: txnData.customerName || 'Walk-in Customer',
      budget: Number(txnData.budget || 0),
      barangay: txnData.barangay || '',
      date: txnData.date || this.getManilaDateStr(now),
      time: txnData.time || now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      cashier: txnData.encoderName || txnData.cashier || (window.authStore && window.authStore.getSession() ? (window.authStore.getSession().fullName || window.authStore.getSession().username) : 'Staff Pharmacist'),
      encoderName: txnData.encoderName || txnData.cashier || (window.authStore && window.authStore.getSession() ? (window.authStore.getSession().fullName || window.authStore.getSession().username) : 'Staff Pharmacist'),
      encoderLicense: txnData.encoderLicense !== undefined ? txnData.encoderLicense : (window.authStore && window.authStore.getSession() ? (window.authStore.getSession().prcLicense || '') : ''),
      customerType: txnData.customerType || 'Regular',
      customerId: txnData.customerId || '',
      paymentMethod: txnData.paymentMethod || 'Cash',
      items: txnData.items || [],
      subtotal: Number(txnData.subtotal || 0),
      discountAmount: Number(txnData.discountAmount || 0),
      netTotal: Number(txnData.netTotal || 0),
      status: 'Completed'
    };

    txns.unshift(newTxn);
    this.saveTransactions(txns);
    // Deduct stock for each supplied medicine based on actual inventory item used
    this.enqueue(
      { type: 'txn.add', txn: newTxn, opId: newTxn.id },
      ...this.applyStock(this.stockStepsFor(newTxn, -1, 'In-Out Issue'))
    );

    return newTxn;
  }

  /**
   * Edit, void or delete a sale together with its stock. The server accepts it only if nobody
   * changed the sale since this screen loaded it; otherwise neither sale nor stock is touched.
   */
  changeTransaction(old, change, steps) {
    const opId = this.uid();
    this.enqueue(
      { type: 'txn.change', id: old.id, opId, was: { status: old.status || '', editedAt: old.editedAt || '' }, ...change },
      ...this.applyStock(steps, opId)
    );
  }

  updateTransaction(txnId, updatedData) {
    const txns = this.getTransactions();
    const txnIndex = txns.findIndex(t => t.id === txnId);
    if (txnIndex === -1) return null;

    const oldTxn = txns[txnIndex];
    const set = { ...updatedData, status: 'Completed', editedAt: new Date().toISOString() };
    delete set.id;
    // Send the receipt number only when staff changed it: the one shown here may still be a
    // suggestion that the server is about to replace because another PC took it first.
    if (set.receiptNo === undefined || set.receiptNo === oldTxn.receiptNo) delete set.receiptNo;
    const updatedTxn = { ...oldTxn, ...set };
    txns[txnIndex] = updatedTxn;
    this.saveTransactions(txns);

    // Return the previously supplied medicines (unless already refunded), then deduct the new ones
    this.changeTransaction(oldTxn, { set }, [
      ...(oldTxn.status !== 'Refunded' ? this.stockStepsFor(oldTxn, 1, 'Restock before edit') : []),
      ...this.stockStepsFor(updatedTxn, -1, 'Deduct edited')
    ]);
    return updatedTxn;
  }

  /** Save some fields of a transaction; anything another PC changed on it meanwhile is kept. */
  patchTransaction(txnId, set) {
    const txns = this.getTransactions();
    const txn = txns.find(t => t.id === txnId);
    if (!txn) return null;
    Object.assign(txn, set);
    this.saveTransactions(txns);
    this.enqueue({ type: 'txn.patch', id: txnId, set });
    return txn;
  }

  /** Save only the day-of-week label; stock is not touched. */
  setTransactionDay(txnId, weekDay) {
    return this.patchTransaction(txnId, { weekDay });
  }

  /** Save who checked the encoder's work; stock is not touched. */
  setTransactionChecker(txnId, checkedBy) {
    return this.patchTransaction(txnId, { checkedBy: checkedBy || '' });
  }

  /** Save the insulin type for a transaction; stock is not touched. */
  setTransactionInsulin(txnId, insulinType) {
    return this.patchTransaction(txnId, { insulinType: insulinType || '' });
  }

  /** Save the date an order was delivered (YYYY-MM-DD, empty to clear); stock is not touched. */
  setTransactionDelivered(txnId, deliveryDate) {
    return this.patchTransaction(txnId, { deliveryDate: deliveryDate || '' });
  }

  refundTransaction(txnId, reason = 'Void / Return') {
    const txns = this.getTransactions();
    const idx = txns.findIndex(t => t.id === txnId);
    if (idx === -1 || txns[idx].status === 'Refunded') return null;

    const old = txns[idx];
    const set = { status: 'Refunded', refundReason: reason, refundDate: new Date().toISOString() };
    txns[idx] = { ...old, ...set };
    this.saveTransactions(txns);
    this.changeTransaction(old, { set }, this.stockStepsFor(old, 1, 'Restock'));
    return txns[idx];
  }

  deleteTransaction(txnId, restockItems = false) {
    const txns = this.getTransactions();
    const idx = txns.findIndex(t => t.id === txnId);
    if (idx === -1) return false;

    const [txn] = txns.splice(idx, 1);
    this.saveTransactions(txns);
    if (restockItems && txn.status !== 'Refunded') {
      this.changeTransaction(txn, { del: true }, this.stockStepsFor(txn, 1, 'Restock on delete'));
    } else {
      this.enqueue({ type: 'txn.del', id: txnId });
    }
    return true;
  }

  /** Calendar date (YYYY-MM-DD) in Philippine time (Asia/Manila). */
  getManilaDateStr(d = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  }

  getItemCostForSale(sold, itemsLookup) {
    if (!sold) return 0;
    if (Number(sold.unitPrice) > 0) return Number(sold.unitPrice);
    const targetId = sold.actualInventoryId || sold.id;
    const originalItem = itemsLookup instanceof Map
      ? itemsLookup.get(targetId)
      : (Array.isArray(itemsLookup) ? itemsLookup.find(i => i.id === targetId) : null);
    if (originalItem && Number(originalItem.costPrice) > 0) return Number(originalItem.costPrice);
    return 0;
  }

  getTransactionCogs(txn, itemsLookup) {
    if (!txn || txn.status === 'Refunded' || !Array.isArray(txn.items)) return 0;
    return txn.items.reduce((sum, sold) => {
      const qty = Number(sold.qty || 0);
      return sum + (this.getItemCostForSale(sold, itemsLookup) * qty);
    }, 0);
  }

  // --- Financial & Dashboard Aggregates ---
  // dateStr (YYYY-MM-DD, Manila time) limits every figure to that single day (12:00 AM - 11:59 PM).
  /** A transaction's own date + time as 'YYYY-MM-DDTHH:MM' (time defaults to 00:00 when missing). */
  getTxnMoment(t) {
    const date = String((t && t.date) || '').slice(0, 10);
    let hh = 0, mm = 0;
    const m = /(\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(String((t && t.time) || ''));
    if (m) {
      hh = Number(m[1]); mm = Number(m[2]);
      const ap = (m[3] || '').toUpperCase();
      if (ap === 'PM' && hh < 12) hh += 12;
      if (ap === 'AM' && hh === 12) hh = 0;
    }
    return date + 'T' + String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
  }

  // fromStr / toStr: 'YYYY-MM-DD' (whole day) or 'YYYY-MM-DDTHH:MM'. One argument = that single day.
  getDashboardMetrics(fromStr, toStr) {
    const fromIn = fromStr || this.getManilaDateStr();
    const toIn = toStr || fromIn;
    const lo = fromIn.length > 10 ? fromIn.slice(0, 16) : fromIn + 'T00:00';
    const hi = toIn.length > 10 ? toIn.slice(0, 16) : toIn + 'T23:59';
    const day = toIn.slice(0, 10);
    const inRange = t => { const m = this.getTxnMoment(t); return m >= lo && m <= hi; };
    const everyTxn = this.getTransactions();
    const allNonRefunded = everyTxn.filter(t => t.status !== 'Refunded');
    const txns = allNonRefunded.filter(inRange);
    const refundedToday = everyTxn.filter(t => t.status === 'Refunded' && inRange(t));
    const items = this.getItems();
    const itemsLookup = new Map(items.map(i => [i.id, i]));

    let totalNetSales = 0;
    let totalDiscounts = 0;
    let totalItemsDispensed = 0;
    let costOfGoods = 0;

    const paymentTotals = {
      Cash: 0,
      Grab: 0,
      Maya: 0,
      GCash: 0,
      Card: 0,
      FoodPanda: 0
    };

    txns.forEach(t => {
      totalNetSales += Number(t.netTotal || 0);
      totalDiscounts += Number(t.discountAmount || 0);

      const method = t.paymentMethod || 'Cash';
      if (paymentTotals[method] !== undefined) {
        paymentTotals[method] += Number(t.netTotal || 0);
      } else {
        paymentTotals['Cash'] += Number(t.netTotal || 0);
      }

      t.items.forEach(sold => {
        const qty = Number(sold.qty || 0);
        totalItemsDispensed += qty;
        costOfGoods += this.getItemCostForSale(sold, itemsLookup) * qty;
      });
    });

    const grossProfit = totalNetSales - costOfGoods;
    const { lowStockCount, expiringSoonCount } = this.getAlertCounts(items);

    // Items sold log for real-time live feed (reconciled to Cong's Price / transaction subtotal)
    const recentSoldList = [];
    txns.forEach(t => {
      (t.items || []).forEach(item => {
        const qty = Number(item.qty || 0);
        const unitSalePrice = (item.congPrice !== undefined && item.congPrice !== null && Number(item.congPrice) > 0)
          ? Number(item.congPrice)
          : Number(item.price || item.sellingPrice || 0);
        const totalPrice = (item.subtotal !== undefined && item.subtotal !== null)
          ? Number(item.subtotal)
          : qty * unitSalePrice;
        recentSoldList.push({
          time: t.time || '',
          date: t.date || '',
          receiptNo: t.receiptNo || '',
          customerName: t.customerName || 'Walk-in',
          name: item.actualSuppliedName || item.name || 'Medicine',
          qty: qty,
          sellingPrice: unitSalePrice,
          totalPrice: totalPrice,
          isSubstitute: !!item.isSubstitute
        });
      });
    });

    return {
      netSales: totalNetSales,
      discounts: totalDiscounts,
      transactionCount: txns.length,
      costOfGoods: costOfGoods,
      itemsDispensed: totalItemsDispensed,
      grossProfit: grossProfit,
      totalRefunds: refundedToday.reduce((s, t) => s + Number(t.netTotal || 0), 0),
      selectedDate: day,
      lowStockCount,
      expiringSoonCount,
      paymentTotals,
      totalSKUs: items.length,
      recentSold: recentSoldList,
      allCompletedTxns: txns,
      allTxnsAnyDate: allNonRefunded
    };
  }

  getAlertCounts(itemsList) {
    const items = Array.isArray(itemsList) ? itemsList : this.getItems();
    const lowStockCount = items.filter(i => (Number(i.currentStock) || 0) <= (Number(i.reorderLevel) || 10)).length;
    const in90Days = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
    const expiringSoonCount = items.filter(i => {
      if (!i.expiryDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(i.expiryDate).trim())) return false;
      const exp = new Date(String(i.expiryDate).trim() + 'T00:00:00');
      return !isNaN(exp.getTime()) && exp <= in90Days;
    }).length;
    return { lowStockCount, expiringSoonCount, totalAlerts: lowStockCount + expiringSoonCount };
  }

  getLowStockItems() {
    return this.getItems().filter(i => (Number(i.currentStock) || 0) <= (Number(i.reorderLevel) || 10));
  }

  getExpiringItems(daysAhead = 90) {
    const now = new Date();
    const threshold = new Date(now.getTime() + daysAhead * 24 * 60 * 60 * 1000);
    return this.getItems().filter(i => {
      if (!i.expiryDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(i.expiryDate).trim())) return false;
      const exp = new Date(String(i.expiryDate).trim() + 'T00:00:00');
      return !isNaN(exp.getTime()) && exp <= threshold;
    }).sort((a, b) => new Date(String(a.expiryDate).trim() + 'T00:00:00') - new Date(String(b.expiryDate).trim() + 'T00:00:00'));
  }

  // --- Settings ---
  getSettings() {
    const s = structuredClone(this.read(STORAGE_KEYS.SETTINGS) || INITIAL_SETTINGS);
    if (s.branch === 'Main Branch - Pasig City') {
      s.branch = INITIAL_SETTINGS.branch;
      if (s.address === '128 Mabini St, Kapasigan, Pasig City, Metro Manila') {
        s.address = INITIAL_SETTINGS.address;
      }
    }
    return s;
  }

  /** Save the given settings. Only those that differ are sent; any not given are kept. */
  saveSettings(settings) {
    const base = this.getSettings();
    const set = changedFields(base, settings);
    if (!Object.keys(set).length) return;
    this.write(STORAGE_KEYS.SETTINGS, { ...base, ...set });
    window.dispatchEvent(new CustomEvent('pharmacy:settings-updated'));
    this.enqueue({ type: 'settings.patch', set, base: INITIAL_SETTINGS });
  }

  // --- Shared name lists (checkers, insulin types) ---
  // Stored in settings; the server only ever adds to these lists (settings.patch), so a name is never lost.
  getNameList(list) {
    const v = this.getSettings()[list];
    return Array.isArray(v) ? v : [];
  }

  addName(list, name) {
    const clean = String(name || '').trim().replace(/\s+/g, ' ');
    if (!clean) return '';
    const current = this.getNameList(list);
    if (!current.some(n => String(n).toLowerCase() === clean.toLowerCase())) {
      this.saveSettings({ [list]: [...current, clean] });
    }
    return clean;
  }

  // --- Staff ---
  getStaff() {
    if (window.authStore && typeof window.authStore.getUsers === 'function') {
      const authUsers = window.authStore.getUsers();
      if (Array.isArray(authUsers) && authUsers.length > 0) {
        return authUsers.map(u => ({
          id: u.id,
          username: u.username,
          name: u.fullName,
          role: u.role,
          level: u.level || 'Staff',
          permissions: u.permissions || [],
          license: u.prcLicense || '-',
          phone: u.phone || '-',
          status: u.status || 'Active'
        }));
      }
    }
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.STAFF)) || INITIAL_STAFF;
  }

  // --- Cash Drawer ---
  getDrawer() {
    return structuredClone(this.read(STORAGE_KEYS.DRAWER) || INITIAL_DRAWER);
  }

  saveDrawer(drawer) {
    const change = drawerChange(this.getDrawer(), drawer);
    this.write(STORAGE_KEYS.DRAWER, structuredClone(drawer));
    window.dispatchEvent(new CustomEvent('pharmacy:drawer-updated'));
    this.enqueue({ type: 'drawer.change', change, base: INITIAL_DRAWER });
  }
}

// Global instance
window.pharmacyStore = new PharmacyStore();
