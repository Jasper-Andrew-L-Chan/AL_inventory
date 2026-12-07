'use strict';
/**
 * Replace the medicine inventory with the contents of a stock CSV.
 * Only medicines and their stock figures are touched: users, transactions,
 * settings and the cash drawer are left alone.
 *
 *   node scripts/import-inventory.js prepare "<file.csv>"          build + check, changes nothing
 *   node scripts/import-inventory.js apply   <site-url>            back up, replace, verify
 *   node scripts/import-inventory.js restore <site-url> <backup>   put a backup back
 *
 * Output goes to data/import/ (git-ignored, never deployed).
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'import');
const ITEMS_FILE = path.join(OUT, 'items.json');

// The seed version old copies of the app already carry. Keeping the server on it
// stops a PC with an old tab open from pushing the old medicines back.
const OLD_SEED_VERSION = '20261119_branded_generic_v2';

const COLUMNS = ['GENERIC NAME', 'BRAND NAME', 'DOSAGE', 'DOSAGE FORM', 'INITIAL QTY.', 'EXPIRY DATE',
  'UNIT PRICE', 'NET PRICE', 'QTY/BOX', 'CONGS UNIT PRICE', 'CONGS PRICE', 'UNIT TOTAL',
  'CONGS UNIT TOTAL', 'CONGS SELLING TOTAL', 'COMPANY'];

// Excel column -> [numeric field, display-text field]
const NUMERIC = {
  'INITIAL QTY.': ['initialQty', 'rawInitialQty'],
  'UNIT PRICE': ['unitPrice', 'rawUnitPrice'],
  'NET PRICE': ['netPrice', 'rawNetPrice'],
  'QTY/BOX': ['qtyPerBox', 'rawQtyPerBox'],
  'CONGS UNIT PRICE': ['congUnitPrice', 'rawCongUnitPrice'],
  'CONGS PRICE': ['congPrice', 'rawCongPrice'],
  'UNIT TOTAL': ['unitTotal', 'rawUnitTotal'],
  'CONGS UNIT TOTAL': ['congUnitTotal', 'rawCongUnitTotal'],
  'CONGS SELLING TOTAL': ['congSellingTotal', 'rawCongSellingTotal']
};

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const norm = s => String(s || '').toUpperCase().replace(/\s+/g, '');
const isNumber = s => /^-?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(s);

/** Only formats with one possible reading are converted; everything else is kept as typed. */
function readExpiry(raw) {
  const m = /^(\d{1,2})[/-](\d{2}|\d{4})$/.exec(raw.trim());
  if (!m) return null;
  const month = Number(m[1]);
  const year = m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2]);
  if (month < 1 || month > 12 || year < 2026 || year > 2036) return null;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${last}`;
}

/** Generic/Branded as recorded in the previous BRANDED and GENERIC files. Null when they don't say. */
function previousCategories() {
  const file = path.join(OUT, 'previous-categories.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  global.window = {};
  require(path.join(ROOT, 'js', 'inventory_seed.js'));
  const seed = global.window.IMPORTED_MEDICINES_SEED || [];
  if (!seed.length) throw new Error('No previous category list found.');
  const map = {};
  seed.forEach(i => {
    for (const key of [[i.genericName, i.brandName, i.dosage, i.dosageForm], [i.genericName, i.brandName]]) {
      const k = key.map(norm).join('|');
      const c = i.category === 'GENERIC' ? 'Generic' : 'Branded';
      map[k] = map[k] && map[k] !== c ? 'Mixed' : c;
    }
  });
  fs.writeFileSync(file, JSON.stringify(map));
  return map;
}

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

const csvCell = v => `"${String(v).replace(/"/g, '""')}"`;
const writeCsv = (name, rows) =>
  fs.writeFileSync(path.join(OUT, name), '﻿' + rows.map(r => r.map(csvCell).join(',')).join('\r\n'));

function prepare(csvPath) {
  fs.mkdirSync(OUT, { recursive: true });
  const text = fs.readFileSync(csvPath, 'utf8').replace(/^﻿/, '');
  if (text.includes('�')) throw new Error('The file is not valid UTF-8.');
  const rows = parseCsv(text);
  const header = rows[0].slice(0, 15).map(h => h.trim());
  if (header.join('|') !== COLUMNS.join('|')) throw new Error('Unexpected columns: ' + header.join(', '));

  const categories = previousCategories();
  const items = [], skipped = [], issues = [];
  const genericNames = new Set(rows.slice(1).map(r => norm(r[0])));

  rows.slice(1).forEach((r, idx) => {
    const excelRow = idx + 2;
    if (!r.slice(0, 4).some(v => v.trim())) {
      if (r.some(v => v.trim())) skipped.push({ excelRow, reason: 'No medicine name (totals row)', cells: r.filter(v => v) });
      return;
    }
    const excel = {};
    COLUMNS.forEach((c, i) => { excel[c] = r[i] || ''; });
    const flags = [];
    const category = categories[[r[0], r[1], r[2], r[3]].map(norm).join('|')] ||
      categories[[r[0], r[1]].map(norm).join('|')];
    const item = {
      id: 'pas1207-r' + excelRow,
      _ord: 1000000 - excelRow,
      sourceFile: path.basename(csvPath).replace(/^[0-9a-f]{8}-/, ''),
      sourceSheet: 'COMBINATION',
      excelRow,
      excel,
      category: category === 'Generic' || category === 'Branded' ? category : 'Unclassified',
      genericName: excel['GENERIC NAME'],
      brandName: excel['BRAND NAME'],
      dosage: excel.DOSAGE,
      dosageForm: excel['DOSAGE FORM'],
      unit: excel['DOSAGE FORM'],
      company: excel.COMPANY,
      supplier: excel.COMPANY,
      batchLot: '',
      reorderLevel: 0,
      isRx: false,
      sellingPrice: 0,
      rawSellingPrice: '',
      flags
    };

    for (const [col, [num, rawField]] of Object.entries(NUMERIC)) {
      const t = excel[col].trim();
      const ok = isNumber(t);
      item[num] = ok ? Number(t.replace(/,/g, '')) : 0;
      item[rawField] = ok ? t.replace(/,/g, '') : t;
      if (t && !ok) flags.push(`${col} is not a number: "${t}"`);
      if (!t) flags.push(`Blank ${col}`);
    }
    item.costPrice = item.unitPrice;
    item.beginningStock = item.currentStock = item.initialQty;
    item.addedStock = item.deductedStock = 0;

    const rawExpiry = excel['EXPIRY DATE'];
    const iso = readExpiry(rawExpiry);
    item.rawExpiry = item.excelExpiryDisplay = rawExpiry;
    item.expiryDate = iso || rawExpiry;
    if (!rawExpiry.trim()) flags.push('Blank EXPIRY DATE');
    else if (!iso) flags.push(`Unclear Expiry Date: "${rawExpiry}"`);
    else if (iso < '2026-12-07') flags.push(`Expiry Date already passed: "${rawExpiry}"`);

    for (const col of ['GENERIC NAME', 'BRAND NAME', 'DOSAGE', 'DOSAGE FORM', 'COMPANY']) {
      if (!excel[col].trim()) flags.push('Blank ' + col);
    }
    if (excel.DOSAGE.trim() === '-' || /^-+$/.test(excel.DOSAGE.trim())) flags.push('DOSAGE is only a dash');
    if (/(MG|MCG|ML)\d{3,}/i.test(excel.DOSAGE)) flags.push(`DOSAGE looks garbled: "${excel.DOSAGE}"`);
    if (/\d\s*(MG|MCG|ML)\b/i.test(excel['GENERIC NAME'])) flags.push('GENERIC NAME contains a dosage');
    if (excel['BRAND NAME'].trim() && genericNames.has(norm(excel['BRAND NAME'])) &&
      norm(excel['BRAND NAME']) !== norm(excel['GENERIC NAME'])) {
      flags.push('BRAND NAME is used as a generic name on other rows');
    }
    if (r.slice(15).some(v => v.trim())) flags.push(`Text outside the 15 columns (not imported): "${r.slice(15).join('').trim()}"`);

    const has = col => isNumber(excel[col].trim());
    const mismatch = (col, expected, tolerance) => {
      const n = item[NUMERIC[col][0]];
      if (has(col) && Math.abs(n - expected) > tolerance) {
        flags.push(`${col} is ${excel[col].trim()} but the other columns give ${expected.toFixed(2)}`);
      }
    };
    if (has('UNIT PRICE') && has('QTY/BOX')) mismatch('NET PRICE', item.unitPrice * item.qtyPerBox, item.qtyPerBox * 0.006 + 0.5);
    if (has('INITIAL QTY.')) {
      const q = item.initialQty, tol = q * 0.006 + 1;
      if (has('UNIT PRICE')) mismatch('UNIT TOTAL', q * item.unitPrice, tol);
      if (has('CONGS UNIT PRICE')) mismatch('CONGS UNIT TOTAL', q * item.congUnitPrice, tol);
      if (has('CONGS PRICE')) mismatch('CONGS SELLING TOTAL', q * item.congPrice, tol);
    }
    if (has('UNIT PRICE') && has('CONGS UNIT PRICE') && item.congUnitPrice < item.unitPrice) {
      flags.push(`CONGS UNIT PRICE (${item.congUnitPrice}) is below UNIT PRICE (${item.unitPrice})`);
    }
    if (item.category === 'Unclassified') flags.push('Generic/Branded not known');

    item.name = item.brandName.trim()
      ? `${item.brandName.trim()} (${[item.genericName.trim(), item.dosage.trim()].filter(Boolean).join(' ')})`
      : [item.genericName.trim(), item.dosage.trim()].filter(Boolean).join(' ');
    items.push(item);
  });

  // Duplicates: reported, never removed.
  const group = keyOf => {
    const m = new Map();
    items.forEach(i => { const k = keyOf(i); (m.get(k) || m.set(k, []).get(k)).push(i); });
    return [...m.values()].filter(g => g.length > 1);
  };
  const exact = group(i => COLUMNS.map(c => i.excel[c]).join('\u0001'));
  const sameMedicine = group(i => [i.genericName, i.brandName, i.dosage, i.dosageForm].map(norm).join('|'));
  sameMedicine.forEach(g => g.forEach(i => i.flags.push('Same generic, brand, dosage and form as row(s) ' +
    g.filter(o => o !== i).map(o => o.excelRow).join(', '))));

  items.forEach(i => i.flags.forEach(f => issues.push([i.excelRow, i.genericName, i.brandName, i.dosage, i.dosageForm, f])));
  writeCsv('review-flags.csv', [['Excel row', 'Generic name', 'Brand name', 'Dosage', 'Form', 'What to check'], ...issues]);

  const counts = values => values.reduce((m, v) => m.set(v, (m.get(v) || 0) + 1), new Map());
  const generics = [...counts(items.map(i => i.genericName.trim()))];
  const similar = [];
  generics.forEach(([a, na], x) => generics.slice(x + 1).forEach(([b, nb]) => {
    if (Math.min(a.length, b.length) >= 6 && Math.abs(a.length - b.length) <= 2 && editDistance(a, b) <= 2) similar.push([a, na, b, nb]);
  }));
  writeCsv('review-similar-names.csv', [['Generic name A', 'Rows', 'Generic name B', 'Rows'], ...similar]);
  writeCsv('review-companies.csv', [['Company as written', 'Rows'], ...[...counts(items.map(i => i.company))].sort()]);

  // Independent read-back: every stored value must equal its CSV cell.
  fs.writeFileSync(ITEMS_FILE, JSON.stringify(items));
  const stored = JSON.parse(fs.readFileSync(ITEMS_FILE, 'utf8'));
  let wrong = 0;
  stored.forEach(i => COLUMNS.forEach((c, n) => { if (i.excel[c] !== (rows[i.excelRow - 1][n] || '')) wrong++; }));

  const flagged = re => items.filter(i => i.flags.some(f => re.test(f))).length;
  const totals = ['unitTotal', 'congUnitTotal', 'congSellingTotal']
    .map(f => items.reduce((s, i) => s + i[f], 0).toFixed(2));
  console.log({
    medicineRows: items.length,
    skippedRows: skipped,
    cellsDifferentFromFile: wrong,
    category: Object.fromEntries(counts(items.map(i => i.category))),
    rowsWithBrandName: items.filter(i => i.brandName.trim()).length,
    rowsWithoutBrandName: items.filter(i => !i.brandName.trim()).length,
    rowsWithABlankCell: items.filter(i => COLUMNS.some(c => !i.excel[c].trim())).length,
    blankCells: Object.fromEntries(COLUMNS.map(c => [c, items.filter(i => !i.excel[c].trim()).length])),
    exactDuplicateGroups: exact.map(g => g.map(i => i.excelRow)),
    sameMedicineGroups: sameMedicine.length,
    rowsInSameMedicineGroups: sameMedicine.reduce((s, g) => s + g.length, 0),
    unclearExpiry: flagged(/^Unclear Expiry/),
    expired: flagged(/already passed/),
    netPriceMismatch: flagged(/^NET PRICE is .* but/),
    totalMismatch: flagged(/TOTAL is .* but/),
    belowCost: flagged(/is below UNIT PRICE/),
    rowsFlagged: items.filter(i => i.flags.length).length,
    similarGenericNamePairs: similar.length,
    columnSums_unit_congUnit_congSelling: totals,
    uploadBytes: fs.statSync(ITEMS_FILE).size
  });
  console.log('\nSaved to ' + OUT);
}

// ── Talking to the live site ───────────────────────────────────────────────
async function call(base, route, { token, body } = {}) {
  const res = await fetch(base + route, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${route}: ${(data && data.error) || res.status}`);
  return data;
}

function ask(question, hidden) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise(resolve => {
    rl.question(question, a => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a); });
    if (hidden) rl._writeToOutput = () => {};
  });
}

async function replaceInventory(url, items, label) {
  const base = url.replace(/\/+$/, '');
  if (!/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)/.test(base)) throw new Error('Use the https:// address of the site.');
  const username = process.env.AL_USER || await ask('Admin username: ');
  const password = process.env.AL_PASS || await ask('Password: ', true);
  const { token } = await call(base, '/api/login', { body: { username, password } });

  const before = await call(base, '/api/sync?v=-1', { token });
  fs.mkdirSync(OUT, { recursive: true });
  const backup = path.join(OUT, `backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(backup, JSON.stringify(before, null, 1));
  console.log(`Backup saved: ${backup}`);
  console.log(`Site now has ${before.items.length} medicines and ${before.transactions.length} transactions.`);
  console.log(`They will be replaced by ${items.length} medicines from ${label}.`);
  const answer = process.env.AL_CONFIRM || await ask('Type REPLACE to continue: ');
  if (answer !== 'REPLACE') return console.log('Cancelled. Nothing was changed.');

  await call(base, '/api/migrate', {
    token,
    body: { items, replaceItems: true, seedVersion: OLD_SEED_VERSION, forceSeed: true }
  });

  const after = await call(base, '/api/sync?v=-1', { token });
  const byId = new Map(after.items.map(i => [i.id, i]));
  const problems = [];
  items.forEach(want => {
    const got = byId.get(want.id);
    if (!got) return problems.push(`${want.id}: missing`);
    Object.keys(want).forEach(k => {
      if (k !== '_ord' && JSON.stringify(got[k]) !== JSON.stringify(want[k])) problems.push(`${want.id}: ${k} differs`);
    });
  });
  if (after.items.length !== items.length) problems.push(`Site has ${after.items.length} medicines, expected ${items.length}`);
  if (after.transactions.length < before.transactions.length) problems.push('Transaction count went down');
  if (after.users.length !== before.users.length) problems.push('User count changed');

  if (problems.length) {
    console.log(`FAILED: ${problems.length} problem(s)\n` + problems.slice(0, 20).join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`Verified: all ${items.length} medicines match field by field. ` +
      `Transactions (${after.transactions.length}) and users (${after.users.length}) are still there.`);
  }
}

(async () => {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'prepare' && a) return prepare(a);
  if (cmd === 'apply' && a) return replaceInventory(a, JSON.parse(fs.readFileSync(ITEMS_FILE, 'utf8')), 'the new file');
  if (cmd === 'restore' && a && b) return replaceInventory(a, JSON.parse(fs.readFileSync(b, 'utf8')).items, 'the backup');
  console.log('Usage: prepare <file.csv> | apply <site-url> | restore <site-url> <backup.json>');
})().catch(e => { console.error('Error: ' + e.message); process.exitCode = 1; });
