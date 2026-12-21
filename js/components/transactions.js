/**
 * In - Out (Stock Movement & Customer Transactions) Component
 * Features:
 * 1. Customer Transaction Information entry (Customer Name, Budget, Brgy, Date)
 * 2. Multi-medicine item entry with automatic calculation of Unit Totals and Selling Price Totals
 * 3. Automatic inventory deduction upon completing transaction
 * 4. Substitution handling when requested item is out of stock / user picks an alternate inventory item:
 *    - Updates transaction to record actual medicine supplied
 *    - Deducts from actual medicine supplied only
 *    - Validates that stock >= requested quantity (prevents negative inventory)
 * 5. Tabular audit log with search, filters, details, and receipt printing
 */

// Receipt numbers are typed as plain numbers; older records carry an "IO-" prefix that is no longer shown
function fmtReceipt(r) {
  return String(r == null ? '' : r).replace(/^IO-/i, '');
}

function formatDateMMDDYY(dateStr) {
  if (!dateStr) return '';
  const cleanStr = String(dateStr).trim();
  const parts = cleanStr.split('T')[0].split('-');
  if (parts.length === 3) {
    const [y, m, d] = parts;
    return `${m.padStart(2, '0')}//${d.padStart(2, '0')}//${y.slice(-2)}`;
  }
  const dt = new Date(cleanStr);
  if (!isNaN(dt.getTime())) {
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    const yy = String(dt.getFullYear()).slice(-2);
    return `${m}//${d}//${yy}`;
  }
  return cleanStr;
}

let txnSearchFilters = {
  date: '',
  customer: '',
  time: '',
  receipt: '',
  encoder: '',
  items: '',
  total: ''
};
let txnCurrentTab = 'DETAILS';
let txnGroupByBarangay = false; // Toggle to group In-Out transactions by Barangay
let txnDateRange = {
  from: '',
  to: ''
};
let expandedTxnId = null;
let editingTxnId = null; // Track transaction being edited & restocked
let txnHistoryPage = 1;
const TXN_PAGE_SIZE = 20;
let txnVisibleCount = TXN_PAGE_SIZE; // In-Out Logs grow as the user scrolls instead of paging

// Local state for the customer transaction entry form
let currentTxnForm = {
  receiptNo: '',
  customerName: '',
  budget: '',
  barangay: '',
  date: window.pharmacyStore ? window.pharmacyStore.getManilaDateStr() : new Date().toISOString().split('T')[0],
  items: [
    createEmptyMedRow()
  ]
};

function normalizeMedLookupText(str) {
  return String(str || '').trim().replace(/\s+/g, ' ').toUpperCase();
}

function findMatchingExcelInventoryItem(txnItem, inventoryItems) {
  if (!txnItem || !Array.isArray(inventoryItems) || inventoryItems.length === 0) return null;

  const targetId = txnItem.actualInventoryId || txnItem.id || '';
  const rawDesc = txnItem.actualSuppliedName || txnItem.name || txnItem.requestedName || '';
  const normDesc = normalizeMedLookupText(rawDesc);

  let candidates = [];
  if (normDesc) {
    candidates = inventoryItems.filter(inv => {
      const disp = normalizeMedLookupText(getMedicineDisplayName(inv));
      const name = normalizeMedLookupText(inv.name);
      return disp === normDesc || name === normDesc;
    });
  }

  if (targetId) {
    const exactIdItem = inventoryItems.find(inv => inv.id === targetId);
    if (exactIdItem) {
      const exactIdDisp = normalizeMedLookupText(getMedicineDisplayName(exactIdItem));
      if (!normDesc || exactIdDisp === normDesc || normalizeMedLookupText(exactIdItem.name) === normDesc) {
        if (Number(exactIdItem.congUnitPrice || 0) > 0 || candidates.length <= 1) {
          return exactIdItem;
        }
      }
    }
  }

  if (candidates.length > 0) {
    const itemUnit = Number(txnItem.unitPrice || 0);
    const itemCong = Number(txnItem.congPrice || 0);

    if (itemUnit > 0) {
      const unitAndCongUnit = candidates.find(inv =>
        Math.abs(Number(inv.unitPrice || inv.costPrice || 0) - itemUnit) < 0.05 &&
        Number(inv.congUnitPrice || 0) > 0
      );
      if (unitAndCongUnit) return unitAndCongUnit;

      const unitMatch = candidates.find(inv =>
        Math.abs(Number(inv.unitPrice || inv.costPrice || 0) - itemUnit) < 0.05
      );
      if (unitMatch) return unitMatch;
    }

    if (itemCong > 0) {
      const congMatch = candidates.find(inv =>
        Math.abs(Number(inv.congPrice || 0) - itemCong) < 0.05 &&
        Number(inv.congUnitPrice || 0) > 0
      );
      if (congMatch) return congMatch;
    }

    const withCongUnit = candidates.find(inv => Number(inv.congUnitPrice || 0) > 0);
    if (withCongUnit) return withCongUnit;

    return candidates[0];
  }

  if (targetId) {
    const byId = inventoryItems.find(inv => inv.id === targetId);
    if (byId) return byId;
  }

  return null;
}

function createEmptyMedRow() {
  return {
    id: 'row-' + Date.now() + '-' + Math.random().toString(36).substr(2, 4),
    selectedMedId: '',       // original inventory item selected (or 'custom'/'')
    customMedName: '',       // if customer entered a name not in inventory
    searchText: '',          // text typed in the medicine box that is not matched to a medicine yet
    subSearchText: '',       // same, for the substitute box
    selectedLabel: '',       // name of the selected medicine as last shown
    manualPrices: {},        // prices typed by the user: never replaced by the inventory price
    keepPrices: false,       // saved transaction being edited: keep the prices it was sold at
    actualInventoryId: '',   // actual inventory item supplied (could be substitute)
    isSubstitute: false,
    qty: 1,
    unitPrice: 0,            // cost/unit price (reference)
    congUnitPrice: 0,        // Cong's Unit price from Excel inventory
    congPrice: 0,            // cong price (main price used for total amount)
    sellingPrice: 0,         // legacy selling price reference
    totalUnit: 1,            // total unit
    totalSellingPrice: 0     // qty * congPrice (main calculation)
  };
}

function renderTransactionsView(container) {
  const allTxns = window.pharmacyStore.getTransactions();
  const rawInventoryItems = window.pharmacyStore.getItems();

  // Sort medicines alphabetically A-Z, placing out-of-stock items at the bottom
  const inventoryItems = [...rawInventoryItems].sort((a, b) => {
    const stockA = Number(a.currentStock) || 0;
    const stockB = Number(b.currentStock) || 0;
    const aOutOfStock = stockA <= 0;
    const bOutOfStock = stockB <= 0;

    // If one is out of stock and the other is in stock, in-stock comes first
    if (!aOutOfStock && bOutOfStock) return -1;
    if (aOutOfStock && !bOutOfStock) return 1;

    // Both are either in-stock or out-of-stock: sort alphabetically A-Z by display name (or generic/brand)
    const nameA = getMedicineDisplayName(a).toLowerCase();
    const nameB = getMedicineDisplayName(b).toLowerCase();
    return nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
  });

  // Keep the form in step with the inventory. If the list is empty it is still loading: leave the form alone.
  if (inventoryItems.length > 0) {
    const inventoryById = new Map(inventoryItems.map(i => [i.id, i]));
    currentTxnForm.items.forEach(row => {
      if (row.selectedMedId && row.selectedMedId !== '__CUSTOM__' && !inventoryById.has(row.selectedMedId)) {
        // Deleted from inventory: keep its name on screen so the user sees which one to replace
        row.searchText = row.searchText || row.selectedLabel;
        clearRowMedicine(row);
      }
      if (row.actualInventoryId && !inventoryById.has(row.actualInventoryId)) {
        row.actualInventoryId = '';
      }
      const priced = inventoryById.get(row.actualInventoryId || row.selectedMedId);
      if (priced && !row.keepPrices) applyInventoryPrices(row, priced);
    });
  }
  const filteredTxns = allTxns.filter(t => {
    if (t.weekDay && t.status !== 'Refunded') return false; // colored orders live in the Weekly Delivered card
    if (txnSearchFilters.date) {
      const q = txnSearchFilters.date.trim().toLowerCase();
      const rawDate = String(t.date || '').toLowerCase();
      const formattedDate = formatDateMMDDYY(t.date).toLowerCase();
      const singleSlashDate = formattedDate.replace(/\/\//g, '/');
      const rawTime = String(t.time || '').toLowerCase();
      if (!rawDate.includes(q) && !formattedDate.includes(q) && !singleSlashDate.includes(q) && !rawTime.includes(q)) return false;
    }
    if (txnSearchFilters.customer) {
      const qCust = txnSearchFilters.customer.trim().toLowerCase();
      const cName = String(t.customerName || 'Walk-in').toLowerCase();
      const brgy = String(t.barangay || '').toLowerCase();
      const normBrgy = normalizeBarangayName(t.barangay).toLowerCase();
      const budgetStr = t.budget ? String(t.budget).toLowerCase() : '';
      if (!cName.includes(qCust) && !brgy.includes(qCust) && !normBrgy.includes(qCust) && !budgetStr.includes(qCust)) return false;
    }
    if (txnSearchFilters.time && !String(t.time || '').toLowerCase().includes(txnSearchFilters.time.trim().toLowerCase())) return false;
    if (txnSearchFilters.receipt && !String(t.receiptNo || '').toLowerCase().includes(txnSearchFilters.receipt.trim().toLowerCase())) return false;
    if (txnSearchFilters.encoder) {
      const qEnc = txnSearchFilters.encoder.trim().toLowerCase();
      const encName = String(t.encoderName || t.cashier || '').toLowerCase();
      const encLic = String(t.encoderLicense || t.cashierLicense || '').toLowerCase();
      if (!encName.includes(qEnc) && !encLic.includes(qEnc)) return false;
    }
    if (txnSearchFilters.total) {
      const qTot = txnSearchFilters.total.trim().replace(/[₱,\s]/g, '').toLowerCase();
      const rawTot = String(t.netTotal !== undefined ? t.netTotal : '').toLowerCase();
      const fixedTot = Number(t.netTotal || 0).toFixed(2).toLowerCase();
      if (!rawTot.includes(qTot) && !fixedTot.includes(qTot)) return false;
    }
    if (txnSearchFilters.items) {
      const qItems = txnSearchFilters.items.trim().toLowerCase();
      const itemsStr = (t.items || []).map(i => `${i.name || ''} ${i.actualSuppliedName || ''} ${i.requestedName || ''}`).join(' ').toLowerCase();
      if (!itemsStr.includes(qItems)) return false;
    }
    if (txnDateRange.from && t.date && t.date < txnDateRange.from) return false;
    if (txnDateRange.to && t.date && t.date > txnDateRange.to) return false;
    return true;
  });

  // Newest encoded first (the moment it was entered, not the receive date). Records without one keep their order.
  const encodedAt = t => {
    const ok = n => (Number(n) > 1e12 ? Number(n) : 0);
    const m = typeof t.id === 'string' ? /^txn-(\d+)/.exec(t.id) : null;
    return ok(t._ord) || (m ? ok(m[1]) : 0);
  };
  filteredTxns.sort((a, b) => encodedAt(b) - encodedAt(a));

  // Keep customers of the same Barangay together (stable sort preserves order within a barangay)
  if (txnGroupByBarangay) sortTxnsByBarangay(filteredTxns);

  const totalTxnCount = filteredTxns.length;
  const totalTxnPages = 1;
  const startTxnIdx = 0;
  const pageTxns = filteredTxns.slice(0, txnVisibleCount);

  const nowStr = new Date().toISOString().split('T')[0];

  // Calculate live totals for the active customer form
  const formGrandTotalSelling = currentTxnForm.items.reduce((sum, item) => sum + (Number(item.totalSellingPrice) || 0), 0);
  const formGrandTotalQty = currentTxnForm.items.reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
  const customerBudget = Number(currentTxnForm.budget) || 0;
  const isOverBudget = customerBudget > 0 && formGrandTotalSelling > customerBudget;

  let tabContentHtml = '';

  if (txnCurrentTab === 'DETAILS') {
    tabContentHtml = renderDetailsTabHtml(editingTxnId, currentTxnForm, allTxns, inventoryItems, formGrandTotalQty, formGrandTotalSelling, isOverBudget, customerBudget, nowStr);
  } else if (txnCurrentTab === 'IN - OUT LOGS') {
    tabContentHtml = renderLogsTabHtml(filteredTxns, totalTxnCount, totalTxnPages, startTxnIdx, pageTxns, nowStr);
  } else if (txnCurrentTab === 'DELIVERED') {
    tabContentHtml = renderDeliveredTabHtml(allTxns);
  } else if (txnCurrentTab === 'HOURLY') {
    tabContentHtml = renderHourlyTabHtml(allTxns);
  } else if (txnCurrentTab === 'DAILY') {
    tabContentHtml = renderDailyTabHtml(allTxns);
  } else if (txnCurrentTab === 'MONTHLY') {
    tabContentHtml = renderMonthlyTabHtml(allTxns);
  }

  const restoreFocus = rememberFocus(container);
  container.innerHTML = `
    <!-- Top Subtabs -->
    <div class="subtabs-bar">
      ${['DETAILS', 'IN - OUT LOGS', 'DELIVERED', 'HOURLY', 'DAILY', 'MONTHLY'].map(tab => `
        <button class="subtab-btn ${txnCurrentTab === tab ? 'active' : ''}" onclick="switchTxnTab('${tab}')">
          ${tab}
        </button>
      `).join('')}
    </div>

    <!-- Dynamic Tab Content -->
    ${tabContentHtml}
  `;
  restoreFocus();

  if (typeof lucide !== 'undefined') {
    lucide.createIcons();
  }
}

/* -------------------------------------------------------------
 * TAB RENDERERS: DETAILS, IN - OUT LOGS, HOURLY, DAILY, MONTHLY
 * ------------------------------------------------------------- */

function renderDetailsTabHtml(editingTxnId, currentTxnForm, allTxns, inventoryItems, formGrandTotalQty, formGrandTotalSelling, isOverBudget, customerBudget, nowStr) {
  return `
    <!-- 1. Customer Transaction & Stock Out Entry Section -->
    <div class="inout-builder-card" style="${editingTxnId ? 'border: 2px solid #f59e0b; box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.2);' : ''}">
      <div class="inout-builder-header" style="${editingTxnId ? 'background: linear-gradient(135deg, #d97706 0%, #f59e0b 100%);' : ''}">
        <div style="display: flex; align-items: center; gap: 0.65rem;">
          <span style="display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; background: rgba(255,255,255,0.2); border-radius: 8px;">
            <i data-lucide="${editingTxnId ? 'refresh-cw' : 'package-plus'}" style="width: 18px; height: 18px; color: #ffffff;"></i>
          </span>
          <div>
            <h3 style="margin: 0; font-size: 1rem; font-weight: 700; letter-spacing: -0.01em;">
              ${editingTxnId ? 'Edit / Restock Transaction & Item Substitution' : 'Customer Transaction & Stock Out Entry'}
            </h3>
            <p style="margin: 0; font-size: 0.76rem; opacity: 0.95;">
              ${editingTxnId
      ? 'Editing this completed transaction will return previously deducted medicines to inventory and deduct the newly selected substitute medicines.'
      : 'Record customer purchases, handle item substitutions, and automatically deduct from inventory.'}
            </p>
          </div>
        </div>
        <div style="display: flex; gap: 0.5rem; align-items: center;">
          ${editingTxnId ? `
            <button type="button" onclick="cancelEditTxn()" class="btn-outline" style="background: rgba(0,0,0,0.25); color: white; border: 1px solid rgba(255,255,255,0.4); font-size: 0.78rem; padding: 0.35rem 0.75rem; font-weight: 700; display: inline-flex; align-items: center; gap: 0.35rem;">
              <i data-lucide="x" style="width: 14px; height: 14px;"></i>
              <span>Cancel Edit</span>
            </button>
          ` : ''}
          <button type="button" onclick="resetCustomerForm()" class="btn-outline" style="background: rgba(255,255,255,0.15); color: white; border: 1px solid rgba(255,255,255,0.3); font-size: 0.78rem; padding: 0.35rem 0.75rem; display: inline-flex; align-items: center; gap: 0.35rem;">
            <i data-lucide="rotate-ccw" style="width: 13px; height: 13px;"></i>
            <span>Clear Form</span>
          </button>
        </div>
      </div>

      <div class="inout-builder-body">
        <!-- Customer Information Inputs -->
        <div class="inout-form-grid">
          <div class="input-group">
            <label style="font-size: 0.78rem; font-weight: 700; color: var(--brand-charcoal); margin-bottom: 0.3rem;">
              Receipt No.
            </label>
            <input 
              type="text" 
              id="custReceiptNo" 
              value="${escapeHtml(fmtReceipt(currentTxnForm.receiptNo))}" 
              placeholder="e.g. 2760 (or custom)" 
              class="form-input" 
              style="font-family: monospace; font-weight: 600;"
              oninput="updateCustFormField('receiptNo', this.value)"
            />
          </div>

          <div class="input-group">
            <label style="font-size: 0.78rem; font-weight: 700; color: var(--brand-charcoal); margin-bottom: 0.3rem;">
              Customer Name <span style="color: #ef4444;">*</span>
            </label>
            <input 
              type="text" 
              id="custName" 
              value="${escapeHtml(currentTxnForm.customerName)}" 
              placeholder="e.g. JUAN DELA CRUZ" 
              class="form-input" 
              style="text-transform: uppercase;"
              oninput="this.value = this.value.toUpperCase(); updateCustFormField('customerName', this.value);"
            />
          </div>

          <div class="input-group">
            <label style="font-size: 0.78rem; font-weight: 700; color: var(--brand-charcoal); margin-bottom: 0.3rem;">
              GL (₱)
            </label>
            <input 
              type="number" 
              id="custBudget" 
              min="0" 
              step="0.01" 
              value="${currentTxnForm.budget}" 
              placeholder="e.g. 500.00" 
              class="form-input" 
              oninput="updateCustFormField('budget', this.value)"
            />
          </div>

          <div class="input-group">
            <label style="font-size: 0.78rem; font-weight: 700; color: var(--brand-charcoal); margin-bottom: 0.3rem;">
              Barangay
            </label>
            <input 
              type="text" 
              id="custBrgy" 
              value="${escapeHtml(currentTxnForm.barangay)}" 
              placeholder="e.g. Barangay Name" 
              class="form-input" 
              oninput="updateCustFormField('barangay', this.value)"
            />
          </div>

          <div class="input-group">
            <label style="font-size: 0.78rem; font-weight: 700; color: var(--brand-charcoal); margin-bottom: 0.3rem;">
              Date
            </label>
            <input 
              type="date" 
              id="custDate" 
              value="${currentTxnForm.date}" 
              class="form-input" 
              oninput="updateCustFormField('date', this.value)"
            />
          </div>
        </div>

        <!-- Medicines List Entry -->
        <div style="margin-bottom: 1rem;">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.6rem;">
            <div style="font-size: 0.84rem; font-weight: 700; color: var(--text-main); display: inline-flex; align-items: center; gap: 0.4rem;">
              <i data-lucide="clipboard-list" style="width: 16px; height: 16px; color: var(--primary);"></i>
              <span>List of Medicines Purchased</span>
            </div>
            <button 
              type="button" 
              onclick="addMedicineRow()" 
              class="btn-primary" 
              style="padding: 0.35rem 0.75rem; font-size: 0.78rem; background: var(--primary); display: flex; align-items: center; gap: 0.35rem;"
            >
              <i data-lucide="plus" style="width: 14px; height: 14px;"></i>
              <span>Add Another Medicine</span>
            </button>
          </div>

          <div style="overflow-x: auto;">
            <datalist id="sharedPrimaryMedList">
              <option value="+ Custom / Unlisted Medicine...">+ Custom / Unlisted Medicine...</option>
              ${inventoryItems.map(item => {
    const congP = Number(item.congPrice || 0);
    const sellP = Number(item.sellingPrice || 0);
    const displayPrice = congP > 0 ? `Cong: ₱${fmtMoney(congP)}` : `₱${fmtMoney(sellP)}`;
    return `<option value="${escapeHtml(getMedicineLabel(item))}" data-id="${item.id}">[${item.currentStock > 0 ? item.currentStock + ' in stock' : 'OUT OF STOCK'}] ${displayPrice}</option>`;
  }).join('')}
            </datalist>
            <datalist id="sharedSubstituteMedList">
              ${inventoryItems.map(item => {
    const congP = Number(item.congPrice || 0);
    const sellP = Number(item.sellingPrice || 0);
    const priceLabel = congP > 0 ? `Cong: ₱${fmtMoney(congP)}` : `₱${fmtMoney(sellP)}`;
    return `<option value="${escapeHtml(getMedicineLabel(item))}" data-id="${item.id}">(${item.currentStock} in stock, ${priceLabel})</option>`;
  }).join('')}
            </datalist>
            <table class="med-entry-table">
              <thead>
                <tr>
                  <th style="min-width: 240px;">Medicine Selection</th>
                  <th style="width: 100px; text-align: center;">Quantity (QTY)</th>
                  <th style="width: 120px; text-align: right;">Unit Price (Cost)</th>
                  <th style="width: 120px; text-align: right;">Cong's Unit</th>
                  <th style="width: 130px; text-align: right; background: #e0f2fe; color: #0369a1; font-weight: 800;">★ Cong Price (Main)</th>
                  <th style="width: 90px; text-align: center;">Total Unit</th>
                  <th style="width: 130px; text-align: right;">Cong's Total</th>
                  <th style="width: 50px; text-align: center;"></th>
                </tr>
              </thead>
              <tbody>
                ${currentTxnForm.items.map((row, idx) => renderMedRowHtml(row, idx, inventoryItems)).join('')}
              </tbody>
            </table>
          </div>
        </div>

        <!-- Summary & Actions Bar -->
        <div style="background: var(--bg-subtle); border: 1px solid var(--border-color); border-radius: var(--radius-sm); padding: 1rem 1.25rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 1rem;">
          <div style="display: flex; gap: 1.5rem; align-items: center; flex-wrap: wrap;">
            <div>
              <span style="font-size: 0.75rem; color: var(--text-muted); font-weight: 600;">Total Units:</span>
              <span id="formGrandTotalQty" style="font-size: 1rem; font-weight: 800; color: var(--brand-charcoal); margin-left: 0.35rem;">
                ${formGrandTotalQty}
              </span>
            </div>
            <div>
              <span style="font-size: 0.75rem; color: var(--text-muted); font-weight: 600;">Total Amount (Cong's Price):</span>
              <span id="formGrandTotalSelling" style="font-size: 1.15rem; font-weight: 800; color: var(--primary); margin-left: 0.35rem;">
                ₱${fmtMoney(formGrandTotalSelling)}
              </span>
            </div>
            <div id="budgetAlertContainer">
              ${customerBudget > 0 ? `
                <div style="padding: 0.25rem 0.65rem; border-radius: 4px; font-size: 0.76rem; font-weight: 700; display: inline-flex; align-items: center; gap: 0.35rem; ${isOverBudget ? 'background: #fee2e2; color: #b91c1c;' : 'background: #ecfdf5; color: #047857;'}">
                  <i data-lucide="${isOverBudget ? 'alert-triangle' : 'check'}" style="width: 13px; height: 13px;"></i>
                  <span>${isOverBudget
        ? `Over Budget by ₱${fmtMoney((formGrandTotalSelling - customerBudget))}`
        : `Within Budget (₱${fmtMoney((customerBudget - formGrandTotalSelling))} remaining)`}</span>
                </div>
              ` : ''}
            </div>
          </div>

          <div style="display: flex; gap: 0.75rem;">
            <button 
              type="button" 
              onclick="saveCustomerTransaction()" 
              class="btn-primary" 
              style="background: ${editingTxnId ? '#d97706' : 'var(--primary)'}; font-size: 0.88rem; padding: 0.6rem 1.5rem; display: flex; align-items: center; gap: 0.5rem; box-shadow: 0 3px 8px ${editingTxnId ? 'rgba(217, 119, 6, 0.35)' : 'rgba(255, 90, 0, 0.3)'};"
            >
              <i data-lucide="${editingTxnId ? 'refresh-cw' : 'save'}" style="width: 16px; height: 16px;"></i>
              <span>${editingTxnId ? 'Save Changes & Restock / Deduct' : 'Save & Deduct Inventory'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Quick Details Navigation & Instructions Callout -->
    <div style="background: var(--bg-card); border: 1px solid var(--border-color); border-radius: var(--radius-md); padding: 1.25rem 1.5rem; margin-top: 1.5rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 1rem; box-shadow: var(--shadow-sm);">
      <div style="display: flex; align-items: center; gap: 0.85rem;">
        <div style="width: 42px; height: 42px; border-radius: 8px; background: rgba(2, 128, 144, 0.1); color: var(--primary); display: flex; align-items: center; justify-content: center; font-size: 1.2rem;">
          <i data-lucide="layers" style="width: 22px; height: 22px;"></i>
        </div>
        <div>
          <div style="font-weight: 700; color: var(--brand-charcoal); font-size: 0.95rem;">
            Customer Order & Item Substitution Entry
          </div>
          <div style="font-size: 0.78rem; color: var(--text-muted);">
            Record stock-out orders with real-time budget verification and medicine substitution. To view completed audit logs or periodic analytics, explore the tabs above:
          </div>
        </div>
      </div>
      <div style="display: flex; gap: 0.5rem; flex-wrap: wrap;">
        <button type="button" onclick="switchTxnTab('IN - OUT LOGS')" class="btn-primary" style="background: var(--primary); font-size: 0.8rem; padding: 0.45rem 0.95rem; display: inline-flex; align-items: center; gap: 0.35rem;">
          <i data-lucide="file-text" style="width: 14px; height: 14px;"></i>
          <span>View In - Out Logs (${allTxns.length})</span>
        </button>
        <button type="button" onclick="switchTxnTab('HOURLY')" class="btn-outline" style="font-size: 0.8rem; padding: 0.45rem 0.85rem; display: inline-flex; align-items: center; gap: 0.35rem;">
          <i data-lucide="clock" style="width: 14px; height: 14px;"></i>
          <span>Hourly</span>
        </button>
        <button type="button" onclick="switchTxnTab('DAILY')" class="btn-outline" style="font-size: 0.8rem; padding: 0.45rem 0.85rem; display: inline-flex; align-items: center; gap: 0.35rem;">
          <i data-lucide="calendar" style="width: 14px; height: 14px;"></i>
          <span>Daily</span>
        </button>
        <button type="button" onclick="switchTxnTab('MONTHLY')" class="btn-outline" style="font-size: 0.8rem; padding: 0.45rem 0.85rem; display: inline-flex; align-items: center; gap: 0.35rem;">
          <i data-lucide="bar-chart-2" style="width: 14px; height: 14px;"></i>
          <span>Monthly</span>
        </button>
      </div>
    </div>
  `;
}

const WEEK_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function renderLogsTabHtml(filteredTxns, totalTxnCount, totalTxnPages, startTxnIdx, pageTxns, nowStr) {
  return `
    <div id="inOutLogsTabContainer">
    <!-- 2. Date Range, Grouping & Download Toolbar -->
    <div style="display: flex; justify-content: space-between; align-items: flex-end; margin-bottom: 1.25rem; flex-wrap: wrap; gap: 1rem;">
      <div>
        <div style="display: flex; align-items: center; gap: 0.75rem; margin-bottom: 0.35rem; flex-wrap: wrap;">
          ${DateFilter.render('txnLogs', txnDateRange, (from, to) => {
            txnDateRange.from = from;
            txnDateRange.to = to;
            txnHistoryPage = 1;
            txnVisibleCount = TXN_PAGE_SIZE;
            renderTransactionsView(document.getElementById('main-content'));
          })}

          <!-- Group by Barangay Toggle Button -->
          <button 
            type="button" 
            onclick="toggleTxnGroupByBarangay()" 
            class="${txnGroupByBarangay ? 'btn-primary' : 'btn-outline'}" 
            style="margin-top: 1.2rem; font-size: 0.8rem; padding: 0.42rem 0.85rem; font-weight: 700; display: inline-flex; align-items: center; gap: 0.4rem; ${txnGroupByBarangay ? 'background: #028090; color: #ffffff; border-color: #028090;' : ''}"
            title="Group customer logs by Barangay"
          >
            <i data-lucide="${txnGroupByBarangay ? 'check-square' : 'layout-grid'}" style="width: 14px; height: 14px;"></i>
            <span>${txnGroupByBarangay ? 'Grouped by Barangay' : 'Group by Barangay'}</span>
          </button>
        </div>
        <div style="font-size: 0.72rem; color: var(--text-muted);">
          In - Out logs can be viewed for all completed customer stock out transactions. Showing <strong>${filteredTxns.length}</strong> record${filteredTxns.length === 1 ? '' : 's'}${txnGroupByBarangay ? ' (Grouped by Barangay)' : ''}.
        </div>
      </div>

      <div>
        <button onclick="exportTransactionsCSV()" class="btn-primary" style="background: var(--brand-charcoal); display: flex; align-items: center; gap: 0.5rem;">
          <i data-lucide="download" style="width: 15px; height: 15px;"></i>
          <span>Download Excel</span>
        </button>
      </div>
    </div>

    <!-- Data Table of In - Out Transactions -->
    <div style="background: var(--bg-card); border: 1px solid var(--border-color); border-radius: var(--radius-md); box-shadow: var(--shadow-sm); overflow: hidden; margin-bottom: 1.5rem;">
      <div id="inOutTableScrollBox" data-total="${totalTxnCount}" onscroll="handleTxnLogsScroll(this)" style="max-height: 520px; overflow-y: auto; overflow-x: auto;">
        <table class="data-table" style="margin: 0;">
          <thead style="position: sticky; top: 0; z-index: 2; box-shadow: 0 1px 2px rgba(0,0,0,0.05);">
            <tr style="background: var(--bg-subtle); color: var(--text-main); border-bottom: 2px solid var(--border-color);">
              <th style="width: 30px; background: var(--bg-subtle); color: var(--text-muted);"></th>
              <th style="background: var(--bg-subtle); color: var(--brand-charcoal); font-weight: 700;">Date & Ref</th>
              <th style="background: var(--bg-subtle); color: var(--brand-charcoal); font-weight: 700;">Day</th>
              <th style="background: var(--bg-subtle); color: var(--brand-charcoal); font-weight: 700;">Customer / Barangay</th>
              <th style="background: var(--bg-subtle); color: var(--brand-charcoal); font-weight: 700;">Insulin</th>
              <th style="background: var(--bg-subtle); color: var(--brand-charcoal); font-weight: 700;">Receipt No.</th>
              <th style="background: var(--bg-subtle); color: var(--brand-charcoal); font-weight: 700;">Encoder</th>
              <th style="background: var(--bg-subtle); color: var(--brand-charcoal); font-weight: 700;">Medicines Supplied</th>
              <th style="background: var(--bg-subtle); color: var(--brand-charcoal); font-weight: 700; text-align: right;">Total Amount</th>
              <th style="background: var(--bg-subtle); color: var(--brand-charcoal); font-weight: 700; text-align: center;">Action</th>
            </tr>
            <!-- Subheader Column Search -->
            <tr style="background: var(--bg-card);">
              <td></td>
              <td><input type="text" id="txnSearchInput_date" placeholder="Search date..." value="${escapeHtml(txnSearchFilters.date || '')}" oninput="updateTxnFilter('date', this.value)" class="table-search-input" style="width: 100px;" /></td>
              <td></td>
              <td><input type="text" id="txnSearchInput_customer" placeholder="Search customer / brgy..." value="${escapeHtml(txnSearchFilters.customer || '')}" oninput="updateTxnFilter('customer', this.value)" class="table-search-input" style="width: 135px;" /></td>
              <td></td>
              <td><input type="text" id="txnSearchInput_receipt" placeholder="Search ref..." value="${escapeHtml(txnSearchFilters.receipt || '')}" oninput="updateTxnFilter('receipt', this.value)" class="table-search-input" style="width: 100px;" /></td>
              <td><input type="text" id="txnSearchInput_encoder" placeholder="Search encoder..." value="${escapeHtml(txnSearchFilters.encoder || '')}" oninput="updateTxnFilter('encoder', this.value)" class="table-search-input" style="width: 110px;" /></td>
              <td><input type="text" id="txnSearchInput_items" placeholder="Search medicines..." value="${escapeHtml(txnSearchFilters.items || '')}" oninput="updateTxnFilter('items', this.value)" class="table-search-input" style="width: 180px;" /></td>
              <td><input type="text" id="txnSearchInput_total" placeholder="Search ₱..." value="${escapeHtml(txnSearchFilters.total || '')}" oninput="updateTxnFilter('total', this.value)" class="table-search-input" style="width: 80px; text-align: right;" /></td>
              <td style="text-align: center;">
                ${Object.values(txnSearchFilters).some(v => v && String(v).trim() !== '') ? `
                  <button type="button" onclick="clearAllTxnSearchFilters()" class="btn-outline" style="padding: 3px 8px; font-size: 0.7rem; font-weight: 700;" title="Clear all column search filters">
                    Clear
                  </button>
                ` : ''}
              </td>
            </tr>
          </thead>
          <tbody>
            ${totalTxnCount === 0 ? `
              <tr>
                <td colspan="10" style="text-align: center; padding: 3rem 1rem; color: var(--text-muted);">
                  <div style="margin-bottom: 0.5rem; display: flex; justify-content: center;">
                    <i data-lucide="refresh-cw" style="width: 36px; height: 36px; color: var(--border-color);"></i>
                  </div>
                  <div style="font-weight: 700; font-size: 1.05rem; color: var(--text-main); margin-bottom: 0.25rem;">
                    No In - Out stock movement logs found
                  </div>
                  <div style="font-size: 0.84rem; max-width: 420px; margin: 0 auto;">
                    Use the Customer Transaction entry form above to record customer purchases. Stock will automatically deduct from inventory.
                  </div>
                </td>
              </tr>
            ` : (() => {
      // Helper to render an individual transaction row + expanded row
      const renderSingleTxnRow = (t) => {
        const isExpanded = expandedTxnId === t.id;
        const isRefunded = t.status === 'Refunded';
        const encName = t.encoderName || t.cashier || 'Encoder';
        const encLicense = t.encoderLicense !== undefined ? t.encoderLicense : (t.cashierLicense || '');

        return `
                  <tr class="txn-row ${t.weekDay ? 'day-row-' + t.weekDay.toLowerCase() : ''}" style="${isRefunded ? 'opacity: 0.6; background: #fff1f2;' : ''}">
                    <td style="text-align: center; cursor: pointer;" onclick="toggleExpandTxn('${t.id}')">
                      <span style="display: inline-flex; align-items: center; justify-content: center; color: var(--primary);">
                        <i data-lucide="${isExpanded ? 'chevron-down' : 'chevron-right'}" style="width: 16px; height: 16px;"></i>
                      </span>
                    </td>
                    <td>
                      <div style="font-weight: 600; color: var(--text-main); font-size: 0.85rem;">
                        ${formatDateMMDDYY(t.date)}
                      </div>
                      <div style="font-size: 0.72rem; color: var(--text-muted); font-family: monospace;">
                        ${t.time || ''}
                      </div>
                    </td>
                    <td>
                      <select class="day-select ${t.weekDay ? 'day-' + t.weekDay.toLowerCase() : ''}" onchange="handleTxnDayChange('${t.id}', this)" aria-label="Day of the week for receipt ${escapeHtml(t.receiptNo || '')}">
                        <option value="">Select day</option>
                        ${WEEK_DAYS.map(d => `<option class="day-${d.toLowerCase()}" value="${d}" ${t.weekDay === d ? 'selected' : ''}>${d.toUpperCase()}</option>`).join('')}
                      </select>
                    </td>
                    <td>
                      <div style="font-weight: 700; color: var(--brand-charcoal); font-size: 0.86rem;">
                        ${escapeHtml(t.customerName || 'Walk-in')}
                      </div>
                      ${t.barangay ? `
                        <div style="font-size: 0.73rem; color: var(--text-muted); display: inline-flex; align-items: center; gap: 0.25rem; margin-top: 2px;">
                          <i data-lucide="map-pin" style="width: 12px; height: 12px; color: var(--text-light);"></i>
                          <span>Brgy: ${escapeHtml(t.barangay)}</span>
                        </div>
                      ` : ''}
                      ${t.budget > 0 ? `
                        <div style="font-size: 0.7rem; color: var(--primary); font-weight: 600;">
                          GL: ₱${fmtMoney(Number(t.budget))}
                        </div>
                      ` : ''}
                    </td>
                    <td style="vertical-align: top; padding-top: 0.75rem;">
                      <select class="checker-select" style="margin-top: 0;" onchange="handleTxnInsulinChange('${t.id}', this)" aria-label="Insulin type, receipt ${escapeHtml(t.receiptNo || '')}">
                        <option value="">Select insulin…</option>
                        ${getInsulinOptions(t.insulinType).map(n => `<option value="${escapeHtml(n)}" ${t.insulinType === n ? 'selected' : ''}>${escapeHtml(n)}</option>`).join('')}
                        <option value="__add__">+ Add new type…</option>
                      </select>
                    </td>
                    <td style="font-family: monospace; font-weight: 700; color: var(--brand-charcoal);">
                      ${escapeHtml(fmtReceipt(t.receiptNo))}
                    </td>
                    <td style="font-size: 0.82rem; vertical-align: top; padding-top: 0.75rem;">
                      <div style="font-weight: 700; color: var(--text-main); font-size: 0.84rem;">
                        ${escapeHtml(encName)}
                      </div>
                      <div style="font-size: 0.72rem; color: var(--text-muted); margin-top: 2px; font-weight: 500;">
                        ${encLicense ? `PRC License No. ${escapeHtml(encLicense)}` : ''}
                      </div>
                      <select class="checker-select" onchange="handleTxnCheckerChange('${t.id}', this)" aria-label="Checked by, receipt ${escapeHtml(t.receiptNo || '')}">
                        <option value="">Checked by…</option>
                        
                        ${getCheckerOptions(t.checkedBy).map(n => `<option value="${escapeHtml(n)}" ${t.checkedBy === n ? 'selected' : ''}>${escapeHtml(n)}</option>`).join('')}
                      <option value="__add__">+ Add new name…</option>
                      </select>
                      ${t.checkedBy ? `<div style="font-size: 0.72rem; color: var(--text-muted); margin-top: 3px;">Checked by: <strong>${escapeHtml(t.checkedBy)}</strong></div>` : ''}
                    </td>
                    <td style="font-size: 0.82rem; padding: 0.6rem 0.75rem;">
                      <div style="display: flex; flex-direction: column; gap: 4px; font-weight: 500; color: var(--text-main);">
                        ${t.items.map(i => {
          const reqName = i.requestedName || i.name;
          const suppliedName = i.actualSuppliedName || i.name;
          const wasSubstituted = Boolean(i.isSubstitute && reqName && suppliedName && reqName.trim().toLowerCase() !== suppliedName.trim().toLowerCase());
          if (wasSubstituted) {
            return `<div style="display: flex; align-items: flex-start; gap: 6px; line-height: 1.35;">
                                      <span style="color: var(--primary); font-weight: 700; user-select: none;">•</span>
                                      <div>
                                        <strong>${escapeHtml(suppliedName)}</strong> (x${i.qty})
                                        <span style="font-size: 0.7rem; color: #d97706; background: #fef3c7; padding: 1px 5px; border-radius: 3px; margin-left: 4px;">Substituted for ${escapeHtml(reqName)}</span>
                                      </div>
                                    </div>`;
          }
          return `<div style="display: flex; align-items: flex-start; gap: 6px; line-height: 1.35;">
                                    <span style="color: var(--primary); font-weight: 700; user-select: none;">•</span>
                                    <span>${escapeHtml(suppliedName)} (x${i.qty})</span>
                                  </div>`;
        }).join('')}
                      </div>
                    </td>
                    <td style="text-align: right; font-weight: 800; font-size: 0.95rem; color: var(--text-main);">
                      ₱${fmtMoney(Number(t.netTotal))}
                      ${isRefunded ? '<div style="font-size: 0.68rem; color: #ef4444;">VOIDED / RESTOCKED</div>' : ''}
                    </td>
                    <td style="text-align: center;">
                      <div style="display: flex; gap: 0.35rem; justify-content: center; align-items: center; flex-wrap: wrap;">
                        ${!isRefunded ? `
                          <button 
                            onclick="handleStartEditTxn('${t.id}')" 
                            style="background: var(--primary-light); border: 1.5px solid var(--primary); color: var(--primary-dark); border-radius: var(--radius-sm); padding: 4px 10px; font-size: 0.76rem; font-weight: 700; cursor: pointer; transition: all 0.15s ease; display: inline-flex; align-items: center; gap: 0.35rem;"
                            onmouseover="this.style.background='var(--primary)'; this.style.color='#ffffff';"
                            onmouseout="this.style.background='var(--primary-light)'; this.style.color='var(--primary-dark)';"
                            title="Edit this transaction and substitute or restock medicines"
                          >
                            <i data-lucide="edit-3" style="width: 12px; height: 12px;"></i>
                            <span>Edit / Restock</span>
                          </button>
                        ` : `
                          <span style="font-size: 0.75rem; color: var(--text-light); font-weight: 600;">Restocked</span>
                        `}
                        <button 
                          onclick="handleDeleteTxn('${t.id}')" 
                          style="background: #fee2e2; border: 1.5px solid #f87171; color: #b91c1c; border-radius: var(--radius-sm); padding: 5px 8px; font-size: 0.76rem; font-weight: 700; cursor: pointer; transition: all 0.15s ease; display: inline-flex; align-items: center;"
                          onmouseover="this.style.background='#ef4444'; this.style.color='#ffffff';"
                          onmouseout="this.style.background='#fee2e2'; this.style.color='#b91c1c';"
                          title="Remove transaction from history"
                        >
                          <i data-lucide="trash-2" style="width: 13px; height: 13px;"></i>
                        </button>
                      </div>
                    </td>
                  </tr>

                  <!-- Expanded Details Row -->
                  ${isExpanded ? `
                    <tr style="background: var(--bg-subtle);">
                      <td colspan="10" style="padding: 1rem 1.5rem;">
                        <div style="border-left: 3px solid var(--primary); padding-left: 1rem;">
                          <h4 style="font-size: 0.88rem; font-weight: 700; margin-bottom: 0.4rem; color: var(--text-main);">
                            Transaction Breakdown: ${escapeHtml(fmtReceipt(t.receiptNo))} (${formatDateMMDDYY(t.date)} ${t.time})
                          </h4>
                          <div style="font-size: 0.78rem; color: var(--text-muted); margin-bottom: 0.6rem;">
                            <strong>Customer:</strong> ${escapeHtml(t.customerName)} | 
                            <strong>Barangay:</strong> ${escapeHtml(t.barangay || 'N/A')} | 
                            <strong>GL:</strong> ${t.budget ? '₱' + fmtMoney(t.budget) : 'N/A'} |
                            <strong>Encoder:</strong> ${escapeHtml(encName)} ${encLicense ? `<span style="color: var(--text-muted);">(PRC: ${escapeHtml(encLicense)})</span>` : ''}
                          </div>

                          <table style="width: 100%; max-width: 820px; font-size: 0.78rem; border-collapse: collapse; margin-bottom: 0.75rem;">
                            <thead>
                              <tr style="border-bottom: 1px solid var(--border-strong); text-align: left; background: var(--bg-muted);">
                                <th style="padding: 6px 8px;">Medicine Requested</th>
                                <th style="padding: 6px 8px;">Actual Medicine Supplied (Deducted)</th>
                                <th style="padding: 6px 8px; text-align: center;">Qty</th>
                                <th style="padding: 6px 8px; text-align: right;">Unit Cost</th>
                                <th style="padding: 6px 8px; text-align: right;">Cong's Unit</th>
                                <th style="padding: 6px 8px; text-align: right; background: #e0f2fe; color: #0369a1; font-weight: 800;">★ Cong's Price (Main)</th>
                                <th style="padding: 6px 8px; text-align: right;">Congs Unit Total</th>
                                <th style="padding: 6px 8px; text-align: right;">Cong's Total</th>
                              </tr>
                            </thead>
                            <tbody>
                              ${t.items.map(item => {
                                const req = item.requestedName || item.name;
                                const sup = item.actualSuppliedName || item.name;
                                const isSub = Boolean(item.isSubstitute && req && sup && req.trim().toLowerCase() !== sup.trim().toLowerCase());
                                const matchedInv = findMatchingExcelInventoryItem(item, inventoryItems);
                                const resolvedUnit = Number(item.unitPrice || (matchedInv ? (matchedInv.unitPrice || matchedInv.costPrice || 0) : 0));
                                const resolvedCongUnit = (item.congUnitPrice !== undefined && item.congUnitPrice !== null && Number(item.congUnitPrice) > 0)
                                  ? Number(item.congUnitPrice)
                                  : Number(matchedInv ? (matchedInv.congUnitPrice || 0) : 0);
                                const resolvedCong = (item.congPrice !== undefined && Number(item.congPrice) > 0)
                                  ? Number(item.congPrice)
                                  : Number(matchedInv && matchedInv.congPrice > 0 ? matchedInv.congPrice : (item.sellingPrice || item.price || 0));
                                const itemQty = Number(item.qty || 0);
                                return `
                                <tr style="border-bottom: 1px solid var(--border-light);">
                                  <td style="padding: 6px 8px;">${escapeHtml(req)}</td>
                                  <td style="padding: 6px 8px; font-weight: 600; color: var(--primary-dark);">
                                    ${escapeHtml(sup)}
                                    ${isSub ? '<span style="color: #b45309; font-size: 0.7rem;"> (Substitute)</span>' : ''}
                                  </td>
                                  <td style="padding: 6px 8px; text-align: center; font-weight: 700;">${itemQty}</td>
                                  <td style="padding: 6px 8px; text-align: right;">₱${fmtMoney(resolvedUnit)}</td>
                                  <td style="padding: 6px 8px; text-align: right; color: #ea580c; font-weight: 600;">₱${fmtMoney(resolvedCongUnit)}</td>
                                  <td style="padding: 6px 8px; text-align: right; color: #0284c7; font-weight: 600; background: rgba(224, 242, 254, 0.25);">₱${fmtMoney(resolvedCong)}</td>
                                  <td style="padding: 6px 8px; text-align: right; font-weight: 600;">₱${fmtMoney((itemQty * resolvedCongUnit))}</td>
                                  <td style="padding: 6px 8px; text-align: right; font-weight: 700;">₱${fmtMoney((itemQty * resolvedCong))}</td>
                                </tr>
                              `;}).join('')}
                            </tbody>
                            <tfoot>
                              <tr>
                                <td colspan="7" style="text-align: right; font-weight: 700; padding: 6px 8px;">Total:</td>
                                <td style="text-align: right; font-weight: 800; font-size: 0.88rem; color: var(--primary); padding: 6px 8px;">
                                  ₱${fmtMoney(Number(t.netTotal))}
                                </td>
                              </tr>
                            </tfoot>
                          </table>

                          <div style="display: flex; gap: 0.75rem; align-items: center;">
                            <button onclick="window.renderOfficialReceipt(window.pharmacyStore.getTransactions().find(x => x.id === '${t.id}'))" class="btn-outline" style="font-size: 0.75rem; padding: 4px 10px; display: inline-flex; align-items: center; gap: 0.35rem;">
                              <i data-lucide="receipt" style="width: 13px; height: 13px;"></i>
                              <span>View Full Official Receipt</span>
                            </button>
                            <button onclick="handleDeleteTxn('${t.id}')" class="btn-outline" style="font-size: 0.75rem; padding: 4px 10px; color: #b91c1c; border-color: #fca5a5; display: inline-flex; align-items: center; gap: 0.35rem;">
                              <i data-lucide="trash-2" style="width: 13px; height: 13px;"></i>
                              <span>Delete Log Entry</span>
                            </button>
                          </div>
                        </div>
                      </td>
                    </tr>
                  ` : ''}
                `;
      };

      // If Barangay grouping is active, group the page items (or all filtered items)
      if (txnGroupByBarangay) {
        // Group transactions by normalized barangay name
        const brgyGroups = new Map();
        pageTxns.forEach(t => {
          const brgyKey = normalizeBarangayName(t.barangay);
          if (!brgyGroups.has(brgyKey)) {
            brgyGroups.set(brgyKey, []);
          }
          brgyGroups.get(brgyKey).push(t);
        });

        // Render group headers and rows
        let groupedHtml = '';
        brgyGroups.forEach((groupTxns, brgyTitle) => {
          const groupTotalAmount = groupTxns.reduce((sum, item) => sum + (Number(item.netTotal) || 0), 0);
          const isUnspecified = brgyTitle === 'Barangay Not Specified';

          groupedHtml += `
                    <!-- Barangay Group Heading Banner -->
                    <tr class="brgy-group-header-row ${isUnspecified ? '' : 'brgy-active'}">
                      <td colspan="10" style="padding: 0.65rem 1rem;">
                        <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.5rem;">
                          <div style="display: flex; align-items: center; gap: 0.5rem;">
                            <span class="brgy-group-icon">
                              <i data-lucide="map-pin" style="width: 13px; height: 13px;"></i>
                            </span>
                            <span class="brgy-group-title">
                              ${escapeHtml(brgyTitle)}
                            </span>
                            <span class="brgy-group-badge">
                              ${groupTxns.length} customer transaction${groupTxns.length === 1 ? '' : 's'}
                            </span>
                          </div>
                          <div class="brgy-group-total">
                            Group Total: ₱${groupTotalAmount.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </div>
                        </div>
                      </td>
                    </tr>
                  `;

          // Render each transaction belonging to this Barangay
          groupTxns.forEach(t => {
            groupedHtml += renderSingleTxnRow(t);
          });
        });

        return groupedHtml;
      } else {
        // Default chronological table listing
        return pageTxns.map(t => renderSingleTxnRow(t)).join('');
      }
    })()}
          </tbody>
        </table>
      </div>

      <!-- Footer: logs load more as you scroll -->
      ${totalTxnCount > 0 ? `
        <div style="display: flex; justify-content: space-between; align-items: center; padding: 0.75rem 1.25rem; border-top: 1px solid var(--border-color); background: var(--bg-subtle); flex-wrap: wrap; gap: 0.75rem;">
          <div style="font-size: 0.8rem; color: var(--text-muted);">
            Showing <strong>${pageTxns.length}</strong> of <strong>${totalTxnCount}</strong> transactions
          </div>
          ${pageTxns.length < totalTxnCount ? '<div style="font-size: 0.75rem; color: var(--text-muted);">Scroll down to load more</div>' : ''}
        </div>
      ` : ''}
    </div>
    ${renderWeeklyDeliveredCardHtml()}
    </div>
  `;
}

// Helper to format medicine name as: Generic Name (Brand Name)
function getMedicineDisplayName(item) {
  if (!item) return 'Unnamed Medicine';
  const brand = (item.brandName || '').trim();
  const generic = (item.genericName || '').trim();
  const dosage = (item.dosage && item.dosage !== 'Standard') ? item.dosage.trim() : '';

  if (generic && brand) {
    const genericFull = dosage ? `${generic} ${dosage}` : generic;
    return `${genericFull} (${brand})`;
  }

  // If item.name already contains formatted string like "Brand (Generic)" or "Brand (Generic Dosage)"
  if (item.name && item.name.includes('(') && item.name.includes(')')) {
    const match = item.name.match(/^([^(]+)\s*\(([^)]+)\)$/);
    if (match) {
      const part1 = match[1].trim(); // previously brand
      const part2 = match[2].trim(); // previously generic
      return `${part2} (${part1})`;
    }
  }

  if (generic) {
    return dosage ? `${generic} ${dosage}` : generic;
  }
  if (brand) {
    return dosage ? `${brand} ${dosage}` : brand;
  }
  return item.name || 'Unnamed Medicine';
}

// Text that identifies one medicine in the search boxes. Records that share a name get their
// expiry and Cong's Price added; otherwise picking the second one would select the first.
let medicineLabels = { items: null, byId: new Map() };

function getMedicineLabels() {
  const items = window.pharmacyStore.getItems();
  if (medicineLabels.items === items) return medicineLabels.byId;

  const clean = s => String(s).replace(/\s+/g, ' ').trim();
  const sameName = new Map();
  items.forEach(i => {
    const key = clean(getMedicineDisplayName(i)).toLowerCase();
    if (!sameName.has(key)) sameName.set(key, []);
    sameName.get(key).push(i);
  });

  const byId = new Map();
  sameName.forEach(group => {
    const used = new Set();
    group.forEach(i => {
      let label = clean(getMedicineDisplayName(i));
      if (group.length > 1) {
        const expiry = String(i.expiryDate || '').replace(/^(\d{4})-(\d{2})-\d{2}$/, '$2/$1');
        label = clean(`${label} - ${expiry ? 'Exp ' + expiry + ', ' : ''}Cong ₱${fmtMoney(i.congPrice)}`);
        const base = label;
        for (let n = 2; used.has(label); n++) label = `${base} #${n}`;
        used.add(label);
      }
      byId.set(i.id, label);
    });
  });
  medicineLabels = { items, byId };
  return byId;
}

function getMedicineLabel(item) {
  return getMedicineLabels().get(item.id) || getMedicineDisplayName(item);
}

// Render a single medicine row in the form
function renderMedRowHtml(row, idx, inventoryItems) {
  // Find current selected item if from inventory
  const selectedItem = inventoryItems.find(i => i.id === row.selectedMedId);
  const selectedStock = selectedItem ? Number(selectedItem.currentStock || 0) : 0;
  const isOutOfStock = selectedItem && selectedStock <= 0;

  // Find actual supplied item
  const actualItem = inventoryItems.find(i => i.id === row.actualInventoryId);
  const actualStock = actualItem ? Number(actualItem.currentStock || 0) : 0;

  // Check if substitute selector should be displayed
  const needsSubstitute = row.isSubstitute || isOutOfStock;

  return `
    <tr class="med-entry-row" id="${row.id}">
      <!-- Medicine Selection -->
      <td style="padding: 0.6rem 0.5rem;">
        <div style="display: flex; flex-direction: column; gap: 0.35rem;">
          <!-- Primary Medicine Selection with Searchable Input -->
          <div style="display: flex; gap: 0.4rem; align-items: center;">
            <input 
              type="text"
              list="sharedPrimaryMedList"
              id="medSearchInput_${row.id}"
              class="form-input" 
              placeholder="🔍 Search or type medicine (e.g. Pantoprazole, Omeprazole)..."
              value="${escapeHtml(row.searchText || (selectedItem ? getMedicineLabel(selectedItem) : (row.selectedMedId === '__CUSTOM__' ? '+ Custom / Unlisted Medicine...' : '')))}"
              style="flex: 1; padding: 0.48rem 0.65rem; font-size: 0.84rem; font-weight: 600; color: var(--text-main);" 
              oninput="onSearchPrimaryMedicineInput('${row.id}', this.value, event)"
              onchange="onSearchPrimaryMedicineInput('${row.id}', this.value, event)"
              onfocus="this.select()"
            />
          </div>

          ${!row.selectedMedId && row.searchText ? unmatchedHintHtml() : ''}

          <!-- Custom medicine text input if selected -->
          ${row.selectedMedId === '__CUSTOM__' ? `
            <input 
              type="text" 
              placeholder="Type unlisted medicine name..." 
              value="${escapeHtml(row.customMedName || '')}" 
              class="form-input" 
              style="padding: 0.35rem 0.5rem; font-size: 0.8rem;" 
              oninput="updateMedRowField('${row.id}', 'customMedName', this.value)"
            />
          ` : ''}

          <!-- Live Inventory Details Card for Selected Medicine -->
          ${selectedItem ? `
            <div style="background: var(--bg-subtle); border: 1px solid var(--border-color); border-radius: 4px; padding: 0.4rem 0.6rem; font-size: 0.73rem;">
              <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 3px;">
                <div>
                  <span style="font-weight: 700; color: var(--brand-charcoal);">Inventory Stock:</span>
                  ${selectedStock > 0 ? `
                    <span style="color: #047857; font-weight: 800; background: #ecfdf5; padding: 1px 6px; border-radius: 3px; margin-left: 3px;">
                      ${selectedStock} units
                    </span>
                  ` : `
                    <span style="color: #b91c1c; font-weight: 800; background: #fee2e2; padding: 1px 6px; border-radius: 3px; margin-left: 3px;">
                      0 units (OUT OF STOCK)
                    </span>
                  `}
                </div>
                <button 
                  type="button" 
                  onclick="toggleSubstituteMode('${row.id}')" 
                  style="background: none; border: none; color: #0284c7; text-decoration: underline; cursor: pointer; font-size: 0.72rem; font-weight: 600; display: inline-flex; align-items: center; gap: 0.25rem;"
                >
                  <i data-lucide="${row.isSubstitute ? 'x' : 'refresh-cw'}" style="width: 11px; height: 11px;"></i>
                  <span>${row.isSubstitute ? 'Close substitute' : 'Choose substitute'}</span>
                </button>
              </div>
              <div style="display: flex; gap: 0.75rem; color: var(--text-muted); font-size: 0.7rem; flex-wrap: wrap;">
                <span><strong>Category:</strong> ${escapeHtml(selectedItem.category || 'General')}</span>
                <span><strong>Unit:</strong> ${escapeHtml(selectedItem.unit || 'unit')}</span>
                <span><strong>Batch:</strong> ${escapeHtml(selectedItem.batchLot || 'N/A')}</span>
                <span><strong>Cost:</strong> ₱${fmtMoney(Number(selectedItem.costPrice || 0))}</span>
                <span><strong>Cong's Unit:</strong> <strong style="color: #ea580c;">₱${fmtMoney(Number(selectedItem.congUnitPrice || 0))}</strong></span>
                <span><strong>Cong's Price:</strong> <strong style="color: #0369a1; font-weight: 800;">₱${fmtMoney(Number(selectedItem.congPrice || 0))}</strong></span>
                ${(!selectedItem.congPrice || Number(selectedItem.congPrice) <= 0) ? `
                  <span style="color: #ea580c; font-weight: 700;">⚠ Missing Cong's Price</span>
                ` : ''}
              </div>
            </div>
          ` : (row.selectedMedId === '__CUSTOM__' ? `
            <div style="font-size: 0.72rem; color: #d97706; font-weight: 600; padding: 2px; display: flex; align-items: center; gap: 0.35rem;">
              <i data-lucide="alert-triangle" style="width: 13px; height: 13px;"></i>
              <span>Custom medicine entered. Select an available inventory substitute below to deduct from stock.</span>
            </div>
          ` : '')}

          <!-- Substitute Dropdown (shown if out of stock, custom, or manually toggled) -->
          ${(needsSubstitute || row.selectedMedId === '__CUSTOM__') ? `
            <div class="substitute-alert">
              <span style="display: inline-flex; align-items: center; justify-content: center; color: #b45309;">
                <i data-lucide="refresh-cw" style="width: 16px; height: 16px;"></i>
              </span>
              <div style="flex: 1;">
                <div style="font-weight: 700; font-size: 0.72rem; margin-bottom: 2px; color: #92400e;">
                  Actual Medicine Supplied (Deducted from Inventory):
                </div>
                <div style="display: flex; gap: 0.35rem; align-items: center;">
                  <input 
                    type="text"
                    list="sharedSubstituteMedList"
                    id="subSearchInput_${row.id}"
                    class="form-input" 
                    placeholder="🔍 Search or type substitute medicine..."
                    value="${escapeHtml(row.subSearchText || (actualItem ? getMedicineLabel(actualItem) : ''))}"
                    style="width: 100%; padding: 0.35rem 0.5rem; font-size: 0.78rem; background: var(--bg-card); border-color: #f59e0b; font-weight: 600;" 
                    oninput="onSearchActualSubstituteInput('${row.id}', this.value, event)"
                    onchange="onSearchActualSubstituteInput('${row.id}', this.value, event)"
                    onfocus="this.select()"
                  />
                </div>
                ${!actualItem && row.subSearchText ? unmatchedHintHtml() : ''}
                ${actualItem ? `
                  <div style="font-size: 0.7rem; color: #047857; margin-top: 3px; font-weight: 600; display: inline-flex; align-items: center; gap: 0.25rem;">
                    <i data-lucide="check" style="width: 12px; height: 12px;"></i>
                    <span>Deducting from inventory: <strong>${escapeHtml(getMedicineDisplayName(actualItem))}</strong> (${actualStock} units available)</span>
                  </div>
                ` : ''}
              </div>
            </div>
          ` : ''}
        </div>
      </td>

      <!-- Quantity (QTY) -->
      <td style="text-align: center; vertical-align: top; padding-top: 0.9rem;">
        <input 
          type="number" 
          id="row-qty-${row.id}"
          min="1" 
          max="${actualItem ? actualStock : (selectedItem ? selectedStock : 9999)}"
          value="${row.qty}" 
          class="form-input" 
          style="width: 75px; text-align: center; font-weight: 700; font-size: 0.85rem;" 
          oninput="updateMedRowField('${row.id}', 'qty', this.value)"
          onkeydown="if(event.key==='Enter'){event.preventDefault(); this.blur();}"
        />
        ${actualItem || selectedItem ? `
          <div style="font-size: 0.68rem; color: var(--text-muted); margin-top: 3px;">
            Max: ${actualItem ? actualStock : selectedStock}
          </div>
        ` : ''}
      </td>

      <!-- Unit Price (Cost) -->
      <td style="text-align: right; vertical-align: top; padding-top: 0.9rem;">
        <div style="display: flex; align-items: center; justify-content: flex-end; gap: 2px;">
          <span style="font-size: 0.75rem; color: var(--text-muted);">₱</span>
          <input 
            type="number" 
            id="row-unitPrice-${row.id}"
            min="0" 
            step="0.01" 
            value="${row.unitPrice}" 
            class="form-input" 
            style="width: 90px; text-align: right; font-size: 0.82rem;" 
            oninput="updateMedRowField('${row.id}', 'unitPrice', this.value)"
            onkeydown="if(event.key==='Enter'){event.preventDefault(); this.blur();}"
          />
        </div>
      </td>

      <!-- Cong's Unit Price -->
      <td style="text-align: right; vertical-align: top; padding-top: 0.9rem;">
        <div style="display: flex; align-items: center; justify-content: flex-end; gap: 2px;">
          <span style="font-size: 0.75rem; color: var(--text-muted);">₱</span>
          <input 
            type="number" 
            id="row-congUnitPrice-${row.id}"
            min="0" 
            step="0.0001" 
            value="${row.congUnitPrice !== undefined && row.congUnitPrice !== null ? row.congUnitPrice : (actualItem ? Number(actualItem.congUnitPrice || 0) : (selectedItem ? Number(selectedItem.congUnitPrice || 0) : 0))}" 
            class="form-input" 
            style="width: 90px; text-align: right; font-size: 0.82rem; font-weight: 600;" 
            oninput="updateMedRowField('${row.id}', 'congUnitPrice', this.value)"
            onkeydown="if(event.key==='Enter'){event.preventDefault(); this.blur();}"
          />
        </div>
      </td>

      <!-- Cong Price (Main Reference Price) -->
      <td style="text-align: right; vertical-align: top; padding-top: 0.9rem; background: rgba(224, 242, 254, 0.25);">
        <div style="display: flex; align-items: center; justify-content: flex-end; gap: 2px;">
          <span style="font-size: 0.75rem; color: #0369a1; font-weight: 700;">₱</span>
          <input 
            type="number" 
            id="row-congPrice-${row.id}"
            min="0" 
            step="0.0001" 
            value="${row.congPrice || 0}" 
            class="form-input" 
            style="width: 90px; text-align: right; font-size: 0.82rem; font-weight: 700; color: #0369a1; border-color: #7dd3fc; background: #f0f9ff;" 
            oninput="updateMedRowField('${row.id}', 'congPrice', this.value)"
            onkeydown="if(event.key==='Enter'){event.preventDefault(); this.blur();}"
          />
        </div>
      </td>

      <!-- Total Unit -->
      <td id="row-totalUnit-${row.id}" style="text-align: center; vertical-align: top; padding-top: 1.1rem; font-weight: 700; color: var(--brand-charcoal); font-size: 0.85rem;">
        ${row.totalUnit}
      </td>

      <!-- Total Selling Price -->
      <td id="row-totalSellingPrice-${row.id}" style="text-align: right; vertical-align: top; padding-top: 1.1rem; font-weight: 800; color: var(--primary); font-size: 0.92rem;">
        ₱${fmtMoney((Number(row.totalSellingPrice) || 0))}
      </td>

      <!-- Remove Row Action -->
      <td style="text-align: center; vertical-align: top; padding-top: 0.9rem;">
        ${currentTxnForm.items.length > 1 ? `
          <button 
            type="button" 
            onclick="removeMedicineRow('${row.id}')" 
            style="background: none; border: none; color: #ef4444; font-size: 1.1rem; cursor: pointer; padding: 2px 4px; line-height: 1;" 
            title="Remove item"
          >
            ×
          </button>
        ` : ''}
      </td>
    </tr>
  `;
}

function unmatchedHintHtml() {
  return `<div style="font-size: 0.72rem; color: #b45309; font-weight: 600; padding: 2px;">
    Not selected yet. Please pick the exact medicine from the list.
  </div>`;
}

// Helper to escape HTML characters
function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// --- Customer Form Event Handlers ---

window.updateCustFormField = function (field, val) {
  currentTxnForm[field] = val;
};

window.addMedicineRow = function () {
  currentTxnForm.items.push(createEmptyMedRow());
  renderTransactionsView(document.getElementById('main-content'));
};

window.removeMedicineRow = function (rowId) {
  if (currentTxnForm.items.length > 1) {
    currentTxnForm.items = currentTxnForm.items.filter(r => r.id !== rowId);
    renderTransactionsView(document.getElementById('main-content'));
  }
};

window.resetCustomerForm = function () {
  editingTxnId = null;
  currentTxnForm = {
    receiptNo: '',
    customerName: '',
    budget: '',
    barangay: '',
    date: window.pharmacyStore ? window.pharmacyStore.getManilaDateStr() : new Date().toISOString().split('T')[0],
    items: [createEmptyMedRow()]
  };
  renderTransactionsView(document.getElementById('main-content'));
};

// Resolve typed text to one inventory item. When several records share the same name
// (e.g. a branded and a generic row), prefer the one that actually has stock, so In-Out
// always agrees with the quantity shown in Inventory. If they also differ in price,
// nothing is picked: the user has to choose, because a guess could charge the wrong price.
function resolveMedicineFromText(rawVal, items) {
  const norm = v => String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const lower = norm(rawVal);
  if (!lower) return null;

  const exact = items.find(i => norm(getMedicineLabel(i)) === lower);
  if (exact) return exact;

  const pick = list => {
    const inStock = list.filter(i => Number(i.currentStock) > 0);
    const choices = inStock.length ? inStock : list;
    return new Set(choices.map(i => Number(i.congPrice) || 0)).size === 1 ? choices[0] : null;
  };

  const sameName = items.filter(i => norm(getMedicineDisplayName(i)) === lower);
  if (sameName.length) return pick(sameName);
  const samePart = items.filter(i => norm(i.name) === lower || norm(i.brandName) === lower || norm(i.genericName) === lower);
  if (samePart.length) {
    // "Amlodipine" alone can mean several strengths or brands: accept it only if it is one medicine
    return new Set(samePart.map(i => norm(getMedicineDisplayName(i)))).size === 1 ? pick(samePart) : null;
  }
  if (lower.length >= 3) {
    const matched = items.filter(i =>
      [getMedicineDisplayName(i), i.genericName, i.brandName, i.name].some(f => norm(f).includes(lower)));
    if (matched.length === 1) return matched[0];
  }
  return null;
}

/** Copy the medicine's prices from Inventory, except those the user typed on this row. */
function applyInventoryPrices(row, item) {
  const unitCost = Number(item.costPrice || item.unitPrice || 0);
  const manual = row.manualPrices || {};

  // Selling price: if item has a valid selling price different from unit cost, use it; otherwise unitCost * 1.2
  let sellP = Number(item.sellingPrice || 0);
  if (unitCost > 0 && (sellP === 0 || Math.abs(sellP - unitCost) < 0.001)) {
    sellP = parseFloat((unitCost * 1.2).toFixed(4));
  }
  // Cong's price: always the one saved in Inventory. Only a medicine without one gets unitCost * 2.4
  const congP = Number(item.congPrice) > 0 ? Number(item.congPrice) : parseFloat((unitCost * 2.4).toFixed(4));

  if (!manual.unitPrice) row.unitPrice = unitCost;
  if (!manual.congUnitPrice) row.congUnitPrice = Number(item.congUnitPrice || 0);
  if (!manual.congPrice) row.congPrice = congP;
  if (!manual.sellingPrice) row.sellingPrice = sellP;
  row.totalUnit = Number(row.qty) || 1;
  row.totalSellingPrice = row.totalUnit * (Number(row.congPrice) || 0);
}

function clearRowMedicine(row) {
  Object.assign(row, {
    selectedMedId: '', actualInventoryId: '', isSubstitute: false, selectedLabel: '', subSearchText: '',
    manualPrices: {}, keepPrices: false,
    unitPrice: 0, congUnitPrice: 0, congPrice: 0, sellingPrice: 0, totalSellingPrice: 0
  });
}

/** Note the focused field so a re-render can put the cursor back where it was. */
function rememberFocus(container) {
  const el = document.activeElement;
  if (!el || !el.id || !container.contains(el)) return () => {};
  const { id, selectionStart, selectionEnd } = el;
  return () => {
    const next = document.getElementById(id);
    if (!next || next === document.activeElement) return;
    next.focus({ preventScroll: true });
    if (typeof selectionStart === 'number') next.setSelectionRange(selectionStart, selectionEnd);
  };
}

// Leaving the medicine box re-renders the form. Doing that in the middle of a mouse click would
// remove the button being clicked, so wait until the click is finished.
let txnPointerDown = false;
let txnRenderPending = false;

function renderTxnFormSoon() {
  txnRenderPending = true;
  setTimeout(() => {
    if (!txnRenderPending) return;
    if (txnPointerDown) {
      // Normally pointerup calls back; the timer covers a release the browser never reported
      setTimeout(() => { txnPointerDown = false; if (txnRenderPending) renderTxnFormSoon(); }, 1000);
      return;
    }
    txnRenderPending = false;
    if (window.appRouter && window.appRouter.currentView === 'transactions') {
      renderTransactionsView(document.getElementById('main-content'));
    }
  }, 0);
}

document.addEventListener('pointerdown', () => { txnPointerDown = true; }, true);
['pointerup', 'pointercancel'].forEach(type => document.addEventListener(type, () => {
  txnPointerDown = false;
  if (txnRenderPending) renderTxnFormSoon();
}, true));
// Typing must never re-render the form (that destroys the focused input). Only a datalist
// pick (no keystroke inputType), Enter or leaving the field (change event) commits a choice.
function isKeystrokeInput(ev) {
  return !!(ev && ev.type === 'input' && ev.inputType && ev.inputType !== 'insertReplacementText');
}

window.onSearchPrimaryMedicineInput = function (rowId, inputVal, ev) {
  const row = currentTxnForm.items.find(r => r.id === rowId);
  if (!row) return;
  row.searchText = inputVal || '';
  if (!isKeystrokeInput(ev)) commitPrimaryMedicine(row);
};

/** Turn the text in the medicine box into a selection. Text that matches nothing stays visible. */
function commitPrimaryMedicine(row) {
  const rawVal = row.searchText.trim();
  if (!rawVal) {
    row.searchText = '';
    if (row.selectedMedId) window.onSelectPrimaryMedicine(row.id, '');
    return;
  }

  if (rawVal.toLowerCase().includes('+ custom') || rawVal.toLowerCase() === '__custom__') {
    row.searchText = '';
    if (row.selectedMedId !== '__CUSTOM__') window.onSelectPrimaryMedicine(row.id, '__CUSTOM__');
    return;
  }

  const found = resolveMedicineFromText(rawVal, window.pharmacyStore.getItems());
  if (found && found.id !== row.selectedMedId) {
    window.onSelectPrimaryMedicine(row.id, found.id);
    return;
  }
  if (found) row.searchText = '';
  else clearRowMedicine(row); // the box no longer shows the medicine that was selected
  renderTxnFormSoon();
}

window.onSearchActualSubstituteInput = function (rowId, inputVal, ev) {
  const row = currentTxnForm.items.find(r => r.id === rowId);
  if (!row) return;
  row.subSearchText = inputVal || '';
  if (!isKeystrokeInput(ev)) commitSubstitute(row);
};

function commitSubstitute(row) {
  const rawVal = row.subSearchText.trim();
  if (!rawVal) {
    row.subSearchText = '';
    if (row.actualInventoryId) window.onSelectActualSubstitute(row.id, '');
    return;
  }

  const items = window.pharmacyStore.getItems().filter(item => item.id !== row.selectedMedId);
  const found = resolveMedicineFromText(rawVal, items);
  if (found && found.id !== row.actualInventoryId) {
    window.onSelectActualSubstitute(row.id, found.id);
    return;
  }
  if (found) row.subSearchText = '';
  else row.actualInventoryId = '';
  renderTxnFormSoon();
}

window.onSelectPrimaryMedicine = function (rowId, selectedId) {
  const row = currentTxnForm.items.find(r => r.id === rowId);
  if (!row) return;

  const found = window.pharmacyStore.getItems().find(i => i.id === selectedId);
  clearRowMedicine(row);
  row.searchText = '';
  row.selectedMedId = selectedId;

  if (found) {
    row.customMedName = '';
    row.selectedLabel = getMedicineLabel(found);
    // If stock is 0, prompt substitute automatically
    row.isSubstitute = Number(found.currentStock || 0) <= 0;
    row.actualInventoryId = row.isSubstitute ? '' : found.id;
    applyInventoryPrices(row, found);
  } else if (selectedId === '__CUSTOM__') {
    row.isSubstitute = true;
  }
  renderTxnFormSoon();
};
window.toggleSubstituteMode = function (rowId) {
  const row = currentTxnForm.items.find(r => r.id === rowId);
  if (!row) return;
  row.isSubstitute = !row.isSubstitute;
  if (!row.isSubstitute && row.selectedMedId && row.selectedMedId !== '__CUSTOM__') {
    const items = window.pharmacyStore.getItems();
    const orig = items.find(i => i.id === row.selectedMedId);
    if (orig) {
      row.actualInventoryId = orig.id;
      row.subSearchText = '';
      row.manualPrices = {};
      row.keepPrices = false;
      applyInventoryPrices(row, orig);
    }
  }  renderTransactionsView(document.getElementById('main-content'));
};

window.onSelectActualSubstitute = function (rowId, actualInvId) {
  const row = currentTxnForm.items.find(r => r.id === rowId);
  if (!row) return;

  row.subSearchText = '';
  row.actualInventoryId = actualInvId;
  const subItem = window.pharmacyStore.getItems().find(i => i.id === actualInvId);
  if (subItem) {
    row.manualPrices = {};
    row.keepPrices = false;
    applyInventoryPrices(row, subItem);
  }
  renderTxnFormSoon();
};
window.updateMedRowField = function (rowId, field, val) {
  const row = currentTxnForm.items.find(r => r.id === rowId);
  if (!row) return;

  if (field === 'qty') {
    const parsed = parseInt(val, 10);
    const qty = isNaN(parsed) || parsed < 1 ? 1 : parsed;
    row.qty = qty;
    row.totalUnit = qty;
  } else if (field === 'unitPrice') {
    const newUnit = Number(val) || 0;
    row.unitPrice = newUnit;
    row.manualPrices.unitPrice = true;
    // When Unit Price changes, update Selling Price (x1.2). Cong's Price (x2.4) is only
    // worked out for medicines that have no Cong's Price in Inventory and none typed here.
    if (newUnit > 0) {
      row.sellingPrice = parseFloat((newUnit * 1.2).toFixed(4));
      row.manualPrices.sellingPrice = true;
      const inv = window.pharmacyStore.getItemById(row.actualInventoryId || row.selectedMedId);
      if (!row.keepPrices && row.manualPrices.congPrice !== true && !(inv && Number(inv.congPrice) > 0)) {
        row.congPrice = parseFloat((newUnit * 2.4).toFixed(4));
        row.manualPrices.congPrice = 'calculated';
        const congInput = document.getElementById(`row-congPrice-${row.id}`);
        if (congInput) congInput.value = row.congPrice;
      }
    }
  } else if (field === 'congUnitPrice') {
    row.congUnitPrice = Number(val) || 0;
    row.manualPrices.congUnitPrice = true;
  } else if (field === 'congPrice') {
    row.congPrice = Number(val) || 0;
    row.manualPrices.congPrice = true;
  } else if (field === 'sellingPrice') {
    row.sellingPrice = Number(val) || 0;
  } else {
    row[field] = val;
  }

  // Recalculate row totals: Main calculations are strictly based on CONG'S PRICE
  const mainPrice = Number(row.congPrice) || 0;
  row.totalSellingPrice = (Number(row.qty) || 1) * mainPrice;

  // Directly update row DOM elements to avoid losing input focus while typing
  const totalUnitEl = document.getElementById(`row-totalUnit-${row.id}`);
  if (totalUnitEl) {
    totalUnitEl.textContent = row.totalUnit;
  }

  const totalSellingEl = document.getElementById(`row-totalSellingPrice-${row.id}`);
  if (totalSellingEl) {
    totalSellingEl.textContent = `₱${fmtMoney((Number(row.totalSellingPrice) || 0))}`;
  }

  // Update summary bar totals live
  const formGrandTotalSelling = currentTxnForm.items.reduce((sum, item) => sum + (Number(item.totalSellingPrice) || 0), 0);
  const formGrandTotalQty = currentTxnForm.items.reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
  const customerBudget = Number(currentTxnForm.budget) || 0;
  const isOverBudget = customerBudget > 0 && formGrandTotalSelling > customerBudget;

  const grandQtyEl = document.getElementById('formGrandTotalQty');
  if (grandQtyEl) {
    grandQtyEl.textContent = formGrandTotalQty;
  }

  const grandSellingEl = document.getElementById('formGrandTotalSelling');
  if (grandSellingEl) {
    grandSellingEl.textContent = `₱${fmtMoney(formGrandTotalSelling)}`;
  }

  const budgetContainer = document.getElementById('budgetAlertContainer');
  if (budgetContainer) {
    if (customerBudget > 0) {
      budgetContainer.innerHTML = `
        <div style="padding: 0.25rem 0.65rem; border-radius: 4px; font-size: 0.76rem; font-weight: 700; display: inline-flex; align-items: center; gap: 0.35rem; ${isOverBudget ? 'background: #fee2e2; color: #b91c1c;' : 'background: #ecfdf5; color: #047857;'}">
          <i data-lucide="${isOverBudget ? 'alert-triangle' : 'check'}" style="width: 13px; height: 13px;"></i>
          <span>${isOverBudget
          ? `Over Budget by ₱${fmtMoney((formGrandTotalSelling - customerBudget))}`
          : `Within Budget (₱${fmtMoney((customerBudget - formGrandTotalSelling))} remaining)`}</span>
        </div>
      `;
      if (typeof lucide !== 'undefined') lucide.createIcons();
    } else {
      budgetContainer.innerHTML = '';
    }
  }
};

// --- Edit / Restock Completed Transaction Handler ---
window.handleStartEditTxn = function (txnId) {
  const txns = window.pharmacyStore.getTransactions();
  const txn = txns.find(t => t.id === txnId);
  if (!txn) {
    alert('Transaction not found.');
    return;
  }

  const inventoryItems = window.pharmacyStore.getItems();

  // Populate form with existing transaction data
  currentTxnForm = {
    receiptNo: fmtReceipt(txn.receiptNo),
    receiptAtOpen: fmtReceipt(txn.receiptNo),
    customerName: txn.customerName || '',
    budget: txn.budget > 0 ? txn.budget : '',
    barangay: txn.barangay || '',
    date: txn.date || (window.pharmacyStore ? window.pharmacyStore.getManilaDateStr() : new Date().toISOString().split('T')[0]),
    items: (txn.items && txn.items.length > 0) ? txn.items.map(item => {
      // Check if item corresponds to an inventory entry
      const actualInv = findMatchingExcelInventoryItem(item, inventoryItems);
      const actualSupplied = item.actualSuppliedName || (actualInv ? getMedicineDisplayName(actualInv) : item.name);
      const requested = item.requestedName || item.name;
      const isSub = Boolean(item.isSubstitute && requested && actualSupplied && requested.trim().toLowerCase() !== actualSupplied.trim().toLowerCase());

      // Determine what was selected originally
      let selectedMedId = '';
      let customMedName = '';
      if (item.requestedName) {
        const foundOrig = findMatchingExcelInventoryItem({ name: item.requestedName, id: item.id, unitPrice: item.unitPrice, congPrice: item.congPrice }, inventoryItems);
        if (foundOrig) {
          selectedMedId = foundOrig.id;
        } else {
          selectedMedId = '__CUSTOM__';
          customMedName = item.requestedName;
        }
      } else if (actualInv) {
        selectedMedId = actualInv.id;
      }

      const rowQty = Number(item.qty) || 1;
      const rowUnitPrice = Number(item.unitPrice || (actualInv ? (actualInv.unitPrice || actualInv.costPrice || 0) : 0));
      const rowCongUnitPrice = (item.congUnitPrice !== undefined && item.congUnitPrice !== null && Number(item.congUnitPrice) > 0)
        ? Number(item.congUnitPrice)
        : Number(actualInv ? (actualInv.congUnitPrice || 0) : 0);
      const rowCongPrice = Number(item.congPrice !== undefined ? item.congPrice : (actualInv ? actualInv.congPrice : 0)) || 0;
      const rowSellingPrice = Number(item.sellingPrice || item.price || 0);

      return {
        ...createEmptyMedRow(),
        keepPrices: true,
        selectedLabel: requested || actualSupplied || '',
        selectedMedId: selectedMedId,
        customMedName: customMedName,
        actualInventoryId: actualInv ? actualInv.id : (item.actualInventoryId || item.id || ''),
        originalRequestedName: requested || actualSupplied || '',
        isSubstitute: isSub,
        qty: rowQty,
        unitPrice: rowUnitPrice,
        congUnitPrice: rowCongUnitPrice,
        congPrice: rowCongPrice,
        sellingPrice: rowSellingPrice,
        totalUnit: rowQty,
        totalSellingPrice: rowQty * rowCongPrice
      };
    }) : [createEmptyMedRow()]
  };

  editingTxnId = txnId;
  txnCurrentTab = 'DETAILS';

  // Re-render and scroll smoothly to the In-Out builder
  renderTransactionsView(document.getElementById('main-content'));
  window.scrollTo({ top: 0, behavior: 'smooth' });
};

window.cancelEditTxn = function () {
  editingTxnId = null;
  resetCustomerForm();
};

// Validate and save the transaction, then deduct inventory (or update & restock/substitute if editing)
window.saveCustomerTransaction = function () {
  const inventoryItems = window.pharmacyStore.getItems();
  const txns = window.pharmacyStore.getTransactions();
  const editingTxn = editingTxnId ? txns.find(t => t.id === editingTxnId) : null;

  // 1. Validate Customer Name
  if (!currentTxnForm.customerName || !currentTxnForm.customerName.trim()) {
    showNoticeDialog({
      title: 'Customer Name Required',
      message: 'Please enter a customer or recipient name before saving this transaction.',
      iconType: 'warning',
      onOk: () => document.getElementById('custName')?.focus()
    });
    return;
  }

  // 2. Validate Items List
  if (!currentTxnForm.items || currentTxnForm.items.length === 0) {
    showNoticeDialog({
      title: 'No Medicines Added',
      message: 'Please add at least one medicine item to the transaction list before saving.',
      iconType: 'warning'
    });
    return;
  }

  const transactionItems = [];

  for (let idx = 0; idx < currentTxnForm.items.length; idx++) {
    const row = currentTxnForm.items[idx];
    const rowNum = idx + 1;

    // Text still in a search box must become a selection first, or the wrong medicine could be saved
    if (row.searchText) commitPrimaryMedicine(row);
    if (row.subSearchText) commitSubstitute(row);
    if (row.searchText || row.subSearchText) {
      showNoticeDialog({
        title: 'Medicine Not Selected',
        message: `Line ${rowNum}: "${escapeHtml(row.searchText || row.subSearchText)}" does not match one medicine. Please pick the exact medicine from the list.`,
        iconType: 'warning'
      });
      return;
    }

    // Determine requested name
    let requestedName = '';
    if (row.selectedMedId === '__CUSTOM__' || row.selectedMedId === '') {
      requestedName = (row.customMedName || '').trim();
      if (!requestedName) {
        showNoticeDialog({
          title: 'Missing Medicine Name',
          message: `Line ${rowNum}: Please specify or select a medicine name.`,
          iconType: 'warning'
        });
        return;
      }
    } else if (row.selectedMedId) {
      const orig = inventoryItems.find(i => i.id === row.selectedMedId);
      requestedName = orig ? getMedicineDisplayName(orig) : 'Unknown Medicine';
    }

    // Determine actual inventory item to supply and deduct
    const targetInvId = row.actualInventoryId || (row.selectedMedId && row.selectedMedId !== '__CUSTOM__' ? row.selectedMedId : null);
    if (!targetInvId) {
      showNoticeDialog({
        title: 'Inventory Item Required',
        message: `Line ${rowNum}: No inventory item assigned for deduction. If this item was out of stock or custom, please select an available substitute from inventory.`,
        iconType: 'warning'
      });
      return;
    }

    const actualItem = inventoryItems.find(i => i.id === targetInvId);
    if (!actualItem) {
      showNoticeDialog({
        title: 'Medicine Not Found',
        message: `Line ${rowNum}: The selected inventory item could not be found in active inventory.`,
        iconType: 'warning'
      });
      return;
    }

    const qty = Number(row.qty) || 1;
    let availableStock = Number(actualItem.currentStock || 0);

    // If editing, account for the fact that the previous units from this transaction will be credited back
    if (editingTxn && Array.isArray(editingTxn.items)) {
      const prevMatchedItem = editingTxn.items.find(pi => (pi.actualInventoryId || pi.id) === actualItem.id);
      if (prevMatchedItem) {
        availableStock += Number(prevMatchedItem.qty || 0);
      }
    }

    // Accumulate previously allocated units across earlier lines in this transaction
    const priorAllocated = transactionItems
      .filter(ti => ti.actualInventoryId === targetInvId)
      .reduce((sum, ti) => sum + (Number(ti.qty) || 0), 0);

    const actualDisplayName = getMedicineDisplayName(actualItem);
    if ((qty + priorAllocated) > availableStock) {
      const remainingAllocatable = Math.max(0, availableStock - priorAllocated);
      showNoticeDialog({
        title: 'Insufficient Inventory Stock',
        message: `Line ${rowNum}: Cannot deduct ${qty} unit(s) of "${actualDisplayName}". Only <strong>${remainingAllocatable}</strong> unit(s) remain available for allocation across transaction lines.`,
        iconType: 'warning'
      });
      return;
    }

    let origReqName = requestedName || actualDisplayName;
    if (editingTxn && row.originalRequestedName && row.originalRequestedName.trim()) {
      // If editing an existing transaction item and the medicine was replaced, retain original requested item
      const cleanOrig = row.originalRequestedName.trim();
      if (cleanOrig.toLowerCase() !== actualDisplayName.trim().toLowerCase()) {
        origReqName = cleanOrig;
      }
    }

    const isSub = Boolean(
      (row.isSubstitute || (row.selectedMedId && row.actualInventoryId !== row.selectedMedId) || (row.originalRequestedName && origReqName.trim().toLowerCase() !== actualDisplayName.trim().toLowerCase())) &&
      origReqName.trim().toLowerCase() !== actualDisplayName.trim().toLowerCase()
    );
    const rowCong = Number(row.congPrice !== undefined && row.congPrice !== null ? row.congPrice : (actualItem.congPrice || 0));
    const rowCongUnit = Number(row.congUnitPrice !== undefined && row.congUnitPrice !== null && Number(row.congUnitPrice) > 0 ? row.congUnitPrice : (actualItem.congUnitPrice || 0));
    const rowSelling = Number(row.sellingPrice !== undefined && row.sellingPrice !== null ? row.sellingPrice : (actualItem.sellingPrice || 0));

    transactionItems.push({
      id: actualItem.id,                      // ID for receipt / display
      actualInventoryId: actualItem.id,       // Targeted for stock deduction
      name: actualDisplayName,                // Actual medicine supplied name
      actualSuppliedName: actualDisplayName,
      requestedName: origReqName,             // Original name customer asked for
      isSubstitute: isSub,
      qty: qty,
      unitPrice: Number(row.unitPrice || 0),
      congUnitPrice: rowCongUnit,
      congPrice: rowCong,
      sellingPrice: rowSelling,
      price: rowCong,                         // Primary transaction calculation price (Cong's Price)
      totalUnit: qty,
      subtotal: qty * rowCong                 // Total amount based on Cong's Price
    });
  }

  const grandTotal = transactionItems.reduce((sum, i) => sum + i.subtotal, 0);

  // 3. Construct transaction payload
  const currentSession = window.authStore && window.authStore.getSession ? window.authStore.getSession() : null;
  const currentEncoderName = currentSession ? (currentSession.fullName || currentSession.username) : 'Staff Pharmacist';
  const currentEncoderLicense = currentSession ? (currentSession.prcLicense || '') : '';

  const typedReceipt = String(currentTxnForm.receiptNo || '').trim();
  const txnPayload = {
    // Not typed, or not changed while editing: the saved number stays
    receiptNo: typedReceipt && !(editingTxn && typedReceipt === currentTxnForm.receiptAtOpen) ? typedReceipt : undefined,
    customerName: currentTxnForm.customerName.trim(),
    budget: Number(currentTxnForm.budget) || 0,
    barangay: (currentTxnForm.barangay || '').trim(),
    date: currentTxnForm.date || (window.pharmacyStore ? window.pharmacyStore.getManilaDateStr() : new Date().toISOString().split('T')[0]),
    cashier: currentEncoderName,
    encoderName: currentEncoderName,
    encoderLicense: currentEncoderLicense,
    items: transactionItems,
    subtotal: grandTotal,
    discountAmount: 0,
    netTotal: grandTotal,
    paymentMethod: 'Cash'
  };

  if (editingTxnId) {
    // Perform update: restocks original items and deducts new/substituted items
    const targetId = editingTxnId;
    const updated = window.pharmacyStore.updateTransaction(editingTxnId, txnPayload);
    const receiptName = updated ? updated.receiptNo : (txnPayload.receiptNo || 'Transaction');

    showCustomTxnModal({
      title: 'Transaction Updated Successfully',
      txnId: targetId,
      receiptNo: fmtReceipt(receiptName),
      message: `Transaction <strong class="txn-receipt-no">${escapeHtml(fmtReceipt(receiptName))}</strong> has been updated. Original medicines have been returned to inventory, and new items or substitutes have been deducted.`,
      iconType: 'success',
      onKeepEditing: () => {
        // Keep in edit mode so user can continue modifying or checking details
        handleStartEditTxn(targetId);
      },
      onDone: () => {
        // Reset form and view IN - OUT LOGS
        resetCustomerForm();
        switchTxnTab('IN - OUT LOGS');
      }
    });
  } else {
    // Normal new transaction
    const newTxn = window.pharmacyStore.addTransaction(txnPayload);
    showCustomTxnModal({
      title: 'Transaction Completed',
      txnId: newTxn.id,
      receiptNo: newTxn.receiptNo,
      message: `Transaction <strong class="txn-receipt-no">${escapeHtml(fmtReceipt(newTxn.receiptNo))}</strong> has been successfully recorded. <strong>${transactionItems.length}</strong> medicine item(s) have been deducted from inventory.`,
      iconType: 'success',
      onKeepEditing: () => {
        // Open the newly created transaction directly in Edit/Restock mode
        handleStartEditTxn(newTxn.id);
      },
      onDone: () => {
        resetCustomerForm();
        switchTxnTab('IN - OUT LOGS');
      }
    });
  }
};

// Another PC took the suggested receipt number first, so the server gave this sale the next one:
// show that number in the open dialog or edit form, where staff may be copying it from.
window.addEventListener('pharmacy:receipt-changed', ({ detail }) => {
  const shown = fmtReceipt(detail.receiptNo);
  const modal = document.getElementById('customTxnModal');
  if (modal && modal.dataset.txnId === detail.txnId) {
    modal.querySelectorAll('.txn-receipt-no').forEach(el => { el.textContent = shown; });
  }
  if (editingTxnId === detail.txnId && currentTxnForm.receiptNo === currentTxnForm.receiptAtOpen) {
    currentTxnForm.receiptNo = currentTxnForm.receiptAtOpen = shown;
  }
});

/**
 * Modern Custom Modal Dialog for Transaction Success
 * Offers options to either:
 * - "Keep Editing / Modify Details" (stays on the form)
 * - "Done / View Logs" (switches to IN - OUT LOGS)
 */
function showCustomTxnModal({ title, txnId, receiptNo, message, iconType = 'success', onKeepEditing, onDone }) {
  // Remove any existing modal first
  const existing = document.getElementById('customTxnModal');
  if (existing) existing.remove();

  const backdrop = document.createElement('div');
  backdrop.id = 'customTxnModal';
  backdrop.dataset.txnId = txnId || '';
  backdrop.className = 'custom-modal-backdrop';

  backdrop.innerHTML = `
    <div class="custom-modal-card" role="dialog" aria-modal="true">
      <div class="custom-modal-header">
        <div class="custom-modal-icon-badge ${iconType}">
          <i data-lucide="${iconType === 'success' ? 'check-circle-2' : 'alert-circle'}" style="width: 26px; height: 26px;"></i>
        </div>
        <div style="flex: 1;">
          <h3 style="margin: 0; font-size: 1.05rem; font-weight: 700; color: var(--text-main); line-height: 1.3;">
            ${title}
          </h3>
          <span style="display: inline-block; margin-top: 0.25rem; font-size: 0.76rem; font-weight: 700; color: var(--primary); background: var(--primary-light); padding: 2px 8px; border-radius: 4px; border: 1px solid var(--primary-border);">
            Receipt: <span class="txn-receipt-no">${escapeHtml(fmtReceipt(receiptNo))}</span>
          </span>
        </div>
        <button type="button" id="closeCustomModalX" style="background: transparent; border: none; color: var(--text-muted); cursor: pointer; padding: 4px; border-radius: 6px; display: flex; align-items: center; justify-content: center; transition: all 0.15s ease;" onmouseover="this.style.background='var(--bg-muted)';" onmouseout="this.style.background='transparent';">
          <i data-lucide="x" style="width: 18px; height: 18px;"></i>
        </button>
      </div>

      <div class="custom-modal-body">
        <p style="margin: 0; font-size: 0.88rem; color: var(--text-muted); line-height: 1.5;">
          ${message}
        </p>
      </div>

      <div class="custom-modal-footer">
        <button type="button" id="btnModalKeepEditing" class="btn-outline" style="font-size: 0.82rem; font-weight: 700; padding: 0.5rem 1rem; border-color: var(--border-strong); color: var(--text-main); display: inline-flex; align-items: center; gap: 0.4rem; cursor: pointer; border-radius: 8px;">
          <i data-lucide="edit-3" style="width: 14px; height: 14px;"></i>
          <span>Go Back &amp; Edit</span>
        </button>

        <button type="button" id="btnModalDone" class="btn-primary" style="background: var(--primary); font-size: 0.82rem; font-weight: 700; padding: 0.5rem 1.25rem; color: #ffffff; border: none; display: inline-flex; align-items: center; gap: 0.4rem; cursor: pointer; border-radius: 8px; box-shadow: var(--shadow-sm);">
          <i data-lucide="check" style="width: 15px; height: 15px;"></i>
          <span>View In-Out Logs</span>
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(backdrop);
  if (typeof lucide !== 'undefined') lucide.createIcons();

  const closeDialog = () => {
    backdrop.remove();
  };

  document.getElementById('closeCustomModalX')?.addEventListener('click', () => {
    closeDialog();
    if (typeof onDone === 'function') onDone();
  });

  document.getElementById('btnModalKeepEditing')?.addEventListener('click', () => {
    closeDialog();
    if (typeof onKeepEditing === 'function') onKeepEditing();
  });

  document.getElementById('btnModalDone')?.addEventListener('click', () => {
    closeDialog();
    if (typeof onDone === 'function') onDone();
  });
}

/**
 * Modern Notice/Alert Dialog for Validations & Errors
 */
function showNoticeDialog({ title, message, iconType = 'warning', onOk }) {
  const existing = document.getElementById('customNoticeModal');
  if (existing) existing.remove();

  const backdrop = document.createElement('div');
  backdrop.id = 'customNoticeModal';
  backdrop.className = 'custom-modal-backdrop';

  backdrop.innerHTML = `
    <div class="custom-modal-card" style="max-width: 420px;" role="dialog" aria-modal="true">
      <div class="custom-modal-header">
        <div class="custom-modal-icon-badge ${iconType}">
          <i data-lucide="${iconType === 'warning' ? 'alert-triangle' : 'info'}" style="width: 24px; height: 24px;"></i>
        </div>
        <div style="flex: 1;">
          <h3 style="margin: 0; font-size: 1.05rem; font-weight: 700; color: var(--text-main); line-height: 1.3;">
            ${title}
          </h3>
        </div>
        <button type="button" id="closeNoticeModalX" style="background: transparent; border: none; color: var(--text-muted); cursor: pointer; padding: 4px; border-radius: 6px; display: flex; align-items: center; justify-content: center;" onmouseover="this.style.background='var(--bg-muted)';" onmouseout="this.style.background='transparent';">
          <i data-lucide="x" style="width: 18px; height: 18px;"></i>
        </button>
      </div>

      <div class="custom-modal-body">
        <p style="margin: 0; font-size: 0.88rem; color: var(--text-muted); line-height: 1.5;">
          ${message}
        </p>
      </div>

      <div class="custom-modal-footer">
        <button type="button" id="btnNoticeOk" class="btn-primary" style="background: var(--primary); font-size: 0.82rem; font-weight: 700; padding: 0.5rem 1.25rem; color: #ffffff; border: none; display: inline-flex; align-items: center; gap: 0.4rem; cursor: pointer; border-radius: 8px;">
          <span>Understand &amp; Fix</span>
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(backdrop);
  if (typeof lucide !== 'undefined') lucide.createIcons();

  const closeNotice = () => {
    backdrop.remove();
    if (typeof onOk === 'function') onOk();
  };

  document.getElementById('closeNoticeModalX')?.addEventListener('click', closeNotice);
  document.getElementById('btnNoticeOk')?.addEventListener('click', closeNotice);
}

// --- General Navigation & Filters ---

window.switchTxnTab = function (tab) {
  txnCurrentTab = tab;
  renderTransactionsView(document.getElementById('main-content'));
};

window.toggleTxnGroupByBarangay = function () {
  txnGroupByBarangay = !txnGroupByBarangay;
  txnHistoryPage = 1;
  txnVisibleCount = TXN_PAGE_SIZE;
  renderTransactionsView(document.getElementById('main-content'));
};

// Sort transactions in place so the same Barangay is contiguous; unspecified goes last
function sortTxnsByBarangay(list) {
  const UNSPEC = 'Barangay Not Specified';
  return list.sort((a, b) => {
    const ka = normalizeBarangayName(a.barangay);
    const kb = normalizeBarangayName(b.barangay);
    if (ka === kb) return 0;
    if (ka === UNSPEC) return 1;
    if (kb === UNSPEC) return -1;
    return ka.localeCompare(kb, undefined, { numeric: true, sensitivity: 'base' });
  });
}

// Normalize barangay name handling casing and whitespace differences
function normalizeBarangayName(raw) {
  if (!raw || !String(raw).trim()) {
    return 'Barangay Not Specified';
  }
  // Remove redundant whitespace
  const cleaned = String(raw).trim().replace(/\s+/g, ' ');
  // Check if it already has "Barangay" or "Brgy" prefix (case-insensitive)
  const prefixRegex = /^(barangay|brgy\.?)\s+/i;
  const core = cleaned.replace(prefixRegex, '').trim();
  if (!core) return 'Barangay Not Specified';

  // Capitalize words nicely
  const titleCased = core.split(' ').map(w => {
    if (!w) return '';
    return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  }).join(' ');

  return `Barangay ${titleCased}`;
}

let txnFilterTimer = null;
window.updateTxnFilter = function (key, val) {
  txnSearchFilters[key] = val;
  txnHistoryPage = 1;
  txnVisibleCount = TXN_PAGE_SIZE;
  // wait for a short pause in typing so every keystroke doesn't redraw the whole screen
  clearTimeout(txnFilterTimer);
  txnFilterTimer = setTimeout(applyTxnFilterRender, 250);
};
function applyTxnFilterRender() {
  if (!document.querySelector('[id^="txnSearchInput_"]')) return; // user already left the logs page
  const activeEl = document.activeElement;
  const activeId = activeEl ? activeEl.id : null;
  const selStart = activeEl && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
  const selEnd = activeEl && typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null;

  renderTransactionsView(document.getElementById('main-content'));

  if (activeId) {
    const restoredEl = document.getElementById(activeId);
    if (restoredEl) {
      restoredEl.focus();
      if (typeof restoredEl.setSelectionRange === 'function' && selStart !== null) {
        try {
          restoredEl.setSelectionRange(selStart, selEnd !== null ? selEnd : selStart);
        } catch (_) {}
      }
    }
  }
}

window.clearAllTxnSearchFilters = function () {
  txnSearchFilters = {
    date: '',
    customer: '',
    time: '',
    receipt: '',
    encoder: '',
    items: '',
    total: ''
  };
  txnHistoryPage = 1;
  txnVisibleCount = TXN_PAGE_SIZE;
  renderTransactionsView(document.getElementById('main-content'));
};

window.toggleExpandTxn = function (id) {
  expandedTxnId = (expandedTxnId === id) ? null : id;
  renderTransactionsView(document.getElementById('main-content'));
};

window.handleRefundTxn = function (id) {
  if (confirm('Are you sure you want to void this transaction? All supplied items will be automatically restocked into inventory.')) {
    window.pharmacyStore.refundTransaction(id, 'Void / Customer return');
    renderTransactionsView(document.getElementById('main-content'));
  }
};

// Checkers who verify the encoder's work. Names typed in via '+ Add new name…' are saved in their own
// shared list on the server (one name at a time, never overwritten), so every PC keeps them.
// Every name already used on an order is offered too, so a name can never drop out of the list.
const DEFAULT_CHECKERS = ['Marlyn Villanueva', 'MARIAN LADY L. SINGIAN', 'KRYSTELLIER ANNE MALLARI', 'SHEENA ERIN DELA CRUZ'];

// Built once per change of orders / saved names, not once per row (the log can have thousands of rows).
const nameOptionsCache = {};
function buildNameOptions(list, field, defaults) {
  const txns = window.pharmacyStore.getTransactions();
  const saved = window.pharmacyStore.getNameList(list);
  const sig = JSON.stringify(saved);
  const c = nameOptionsCache[list];
  if (c && c.txns === txns && c.sig === sig) return c.names;
  const names = [];
  const seen = new Set();
  const add = v => {
    const n = String(v || '').trim().replace(/\s+/g, ' ');
    if (n && !seen.has(n.toLowerCase())) { seen.add(n.toLowerCase()); names.push(n); }
  };
  defaults.forEach(add);
  const extra = [];
  saved.forEach(v => extra.push(v));
  txns.forEach(t => extra.push(t[field]));
  extra.filter(Boolean).sort((a, b) => String(a).localeCompare(String(b), undefined, { sensitivity: 'base' })).forEach(add);
  nameOptionsCache[list] = { txns, sig, names };
  return names;
}

function withCurrent(names, current) {
  if (current && !names.some(n => n.toLowerCase() === current.toLowerCase())) return [...names, current];
  return names;
}

function getCheckerOptions(current) {
  return withCurrent(buildNameOptions('checkers', 'checkedBy', DEFAULT_CHECKERS), current);
}

window.handleTxnCheckerChange = function (txnId, select) {
  let name = select.value;
  if (name === '__add__') {
    name = (window.prompt('Type the full name of the checker:') || '').trim().replace(/\s+/g, ' ');
    if (!name) { rerenderLogsKeepScroll(); return; }
    const existing = getCheckerOptions('').find(n => n.toLowerCase() === name.toLowerCase());
    name = existing || name;
    window.pharmacyStore.addName('checkers', name);
  }
  window.pharmacyStore.setTransactionChecker(txnId, name);
  rerenderLogsKeepScroll();
};

// Re-draw the logs without jumping back to the top of the scrolling table
function rerenderLogsKeepScroll() {
  const box = document.getElementById('inOutTableScrollBox');
  const top = box ? box.scrollTop : 0;
  renderTransactionsView(document.getElementById('main-content'));
  const fresh = document.getElementById('inOutTableScrollBox');
  if (fresh) fresh.scrollTop = top;
}

// Insulin types typed in via '+ Add new type…' are kept the same way as checker names.
function getInsulinOptions(current) {
  return withCurrent(buildNameOptions('insulinTypes', 'insulinType', []), current);
}

window.handleTxnInsulinChange = function (txnId, select) {
  let name = select.value;
  if (name === '__add__') {
    name = (window.prompt('Type the insulin type:') || '').trim().replace(/\s+/g, ' ');
    if (!name) { rerenderLogsKeepScroll(); return; }
    const existing = getInsulinOptions('').find(n => n.toLowerCase() === name.toLowerCase());
    name = existing || name;
    window.pharmacyStore.addName('insulinTypes', name);
  }
  window.pharmacyStore.setTransactionInsulin(txnId, name);
  rerenderLogsKeepScroll();
};

// A real delivery date: YYYY-MM-DD with a year from 2000 to next year.
// Typing the year fires "change" at 0002, 0020, 0202 ... those must never count as delivered.
function isRealDeliveryDate(v) {
  const m = /^(\d{4})-\d{2}-\d{2}$/.exec(String(v || ''));
  if (!m) return false;
  const y = Number(m[1]);
  return y >= 2000 && y <= Number(DateFilter.today().slice(0, 4)) + 1;
}

window.handleTxnDeliveredChange = function (txnId, value) {
  if (value && !isRealDeliveryDate(value)) return; // still typing the year
  window.pharmacyStore.setTransactionDelivered(txnId, value);
  rerenderLogsKeepScroll();
};

let txnDeliveredRange = null; // { from, to } YYYY-MM-DD; null = today
function getTxnDeliveredRange() {
  if (!txnDeliveredRange) { const t = DateFilter.today(); txnDeliveredRange = { from: t, to: t }; }
  return txnDeliveredRange;
}
function deliveredInRange(allTxns, r) {
  return allTxns.filter(t => isRealDeliveryDate(t.deliveryDate) && t.status !== 'Refunded'
    && (!r.from || t.deliveryDate >= r.from) && (!r.to || t.deliveryDate <= r.to));
}

let deliveredSearch = ''; // patient / barangay / receipt search in the DELIVERED tab

// Hides rows in place (no page redraw), so typing stays instant and keeps the cursor
function deliveredApplySearch() {
  const box = document.getElementById('dlv-table');
  if (!box) return;
  const words = deliveredSearch.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const days = new Map(); // date -> { n, amt } of the visible orders
  let n = 0, amt = 0;
  box.querySelectorAll('tr.dlv-o').forEach(tr => {
    // A search looks through every delivered order, so nobody can hide outside the date filter
    const hit = words.length ? words.every(w => tr.dataset.q.includes(w)) : tr.dataset.in === '1';
    tr.style.display = hit ? '' : 'none';
    if (!hit) return;
    const day = days.get(tr.dataset.date) || { n: 0, amt: 0 };
    day.n++; day.amt += Number(tr.dataset.amt);
    days.set(tr.dataset.date, day);
    n++; amt += Number(tr.dataset.amt);
  });
  const orders = count => `${count} order${count === 1 ? '' : 's'}`;
  box.querySelectorAll('tr.dlv-dh').forEach(tr => {
    const day = days.get(tr.dataset.date);
    tr.style.display = day ? '' : 'none';
    if (day) tr.querySelector('.dlv-daysum').innerHTML = `&middot; ${orders(day.n)} &middot; ₱${fmtMoney(day.amt)}`;
  });
  const total = document.getElementById('dlv-total');
  if (total) total.innerHTML = `<strong>${n}</strong> order${n === 1 ? '' : 's'} ${words.length ? 'found (all dates)' : 'delivered'} &middot; <strong>₱${fmtMoney(amt)}</strong>`;
  const none = document.getElementById('dlv-nomatch');
  if (none) none.style.display = words.length && !n ? '' : 'none';
  const empty = document.getElementById('dlv-empty');
  if (empty) empty.style.display = !words.length && !n ? '' : 'none';
}
window.deliveredSetSearch = function (value) {
  deliveredSearch = value || '';
  deliveredApplySearch();
};

function renderDeliveredTabHtml(allTxns) {
  const range = getTxnDeliveredRange();
  const list = deliveredInRange(allTxns, range);
  const inRange = new Set(list.map(t => t.id));
  const total = list.reduce((sum, t) => sum + (Number(t.netTotal) || 0), 0);
  // Every delivered order is drawn (out-of-range ones hidden) so the search can find any of them
  const everyDelivered = deliveredInRange(allTxns, {})
    .sort((a, b) => a.deliveryDate < b.deliveryDate ? -1 : a.deliveryDate > b.deliveryDate ? 1 : 0);

  const groups = new Map();
  everyDelivered.forEach(t => { if (!groups.has(t.deliveryDate)) groups.set(t.deliveryDate, []); groups.get(t.deliveryDate).push(t); });
  const longDay = d => new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }) + ', ' + formatDateMMDDYY(d);

  const searchText = t => [t.customerName || 'Walk-in', t.barangay, fmtReceipt(t.receiptNo)].join(' ').toLowerCase().replace(/\s+/g, ' ');
  queueMicrotask(deliveredApplySearch); // keep the search applied after every redraw

  const rowHtml = t => `
    <tr class="txn-row dlv-o ${t.weekDay ? 'day-row-' + t.weekDay.toLowerCase() : ''}" data-date="${escapeHtml(t.deliveryDate)}" data-in="${inRange.has(t.id) ? 1 : 0}" data-amt="${Number(t.netTotal) || 0}" data-q="${escapeHtml(searchText(t))}" ${inRange.has(t.id) ? '' : 'style="display: none;"'}>
      <td style="vertical-align: top;">${formatDateMMDDYY(t.date)}<div style="font-size: 0.72rem; color: var(--text-muted); font-family: monospace;">${escapeHtml(t.time || '')}</div></td>
      <td style="vertical-align: top;">
        <select class="day-select ${t.weekDay ? 'day-' + t.weekDay.toLowerCase() : ''}" onchange="handleDeliveredDayChange('${t.id}', this.value)" aria-label="Day of the week for receipt ${escapeHtml(t.receiptNo || '')}">
          <option value="">Select day</option>
          ${WEEK_DAYS.map(d => `<option class="day-${d.toLowerCase()}" value="${d}" ${t.weekDay === d ? 'selected' : ''}>${d.toUpperCase()}</option>`).join('')}
        </select>
      </td>
      <td style="font-family: monospace; font-weight: 700; vertical-align: top;">${escapeHtml(fmtReceipt(t.receiptNo))}</td>
      <td style="vertical-align: top;">
        <div style="font-weight: 700; color: var(--brand-charcoal);">${escapeHtml(t.customerName || 'Walk-in')}</div>
        ${t.barangay ? `<div style="font-size: 0.73rem; color: var(--text-muted);">Brgy: ${escapeHtml(t.barangay)}</div>` : ''}
      </td>
      <td style="font-size: 0.82rem; vertical-align: top;">
        ${(t.items || []).map(i => `<div>&bull; ${escapeHtml(i.actualSuppliedName || i.name || '')} (x${i.qty})</div>`).join('')}
      </td>
      <td style="text-align: right; font-weight: 800; vertical-align: top;">₱${fmtMoney(Number(t.netTotal))}</td>
      <td style="vertical-align: top;">
        <input type="date" class="checker-select" style="margin-top: 0; min-width: 130px;" value="${escapeHtml(t.deliveryDate || '')}" onchange="handleTxnDeliveredChange('${t.id}', this.value)" />
      </td>
    </tr>`;

  return `
    <div style="display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center; margin-bottom: 1rem;">
      ${DateFilter.render('txnDelivered', range, (from, to) => {
        txnDeliveredRange = { from, to };
        renderTransactionsView(document.getElementById('main-content'));
      })}
      <button type="button" onclick="exportTransactionsCSV({ from: '${range.from}', to: '${range.to}' })" class="btn-primary" style="background: var(--brand-charcoal); display: flex; align-items: center; gap: 0.5rem;">
        <i data-lucide="download" style="width: 15px; height: 15px;"></i>
        <span>Download Excel</span>
      </button>
      <div style="position: relative;">
        <i data-lucide="search" style="position: absolute; left: 9px; top: 50%; transform: translateY(-50%); width: 14px; height: 14px; color: var(--text-muted); pointer-events: none;"></i>
        <input type="search" id="dlv-search" class="form-input" value="${escapeHtml(deliveredSearch)}" oninput="deliveredSetSearch(this.value)" placeholder="Search patient, barangay, receipt (all dates)…" autocomplete="off" aria-label="Search all delivered orders" style="padding: 0.4rem 0.6rem 0.4rem 1.9rem; font-size: 0.82rem; width: 260px;" />
      </div>
      <div id="dlv-total" style="margin-left: auto; font-size: 0.8rem; color: var(--text-muted);">
        <strong>${list.length}</strong> order${list.length === 1 ? '' : 's'} delivered &middot; <strong>₱${fmtMoney(total)}</strong>
      </div>
    </div>

    <div style="background: var(--bg-card); border: 1px solid var(--border-color); border-radius: var(--radius-md); box-shadow: var(--shadow-sm); overflow: hidden; margin-bottom: 1.5rem;">
      <div id="dlv-scroll" style="max-height: 560px; overflow: auto;">
        <table id="dlv-table" class="data-table" style="margin: 0;">
          <thead style="position: sticky; top: 0; z-index: 2;">
            <tr style="background: var(--bg-subtle);">
              <th>Date Received</th>
              <th>Day</th>
              <th>Receipt No.</th>
              <th>Customer / Barangay</th>
              <th>Medicines Supplied</th>
              <th style="text-align: right;">Total Amount</th>
              <th>Date Delivered</th>
            </tr>
          </thead>
          <tbody>
            <tr id="dlv-empty" ${list.length ? 'style="display: none;"' : ''}><td colspan="7" style="text-align: center; padding: 2.5rem 1rem; color: var(--text-muted);">No orders were marked as delivered in this date range. Type a patient name in the search to look through all dates.</td></tr>
            ${[...groups.entries()].map(([d, txns]) => `
              <tr class="dlv-dh" data-date="${escapeHtml(d)}" ${txns.some(t => inRange.has(t.id)) ? '' : 'style="display: none;"'}><td colspan="7" style="background: var(--bg-subtle); font-weight: 800; color: var(--brand-charcoal); padding: 0.55rem 0.9rem;">
                ${escapeHtml(longDay(d))} <span class="dlv-daysum" style="font-weight: 600; color: var(--text-muted);">&middot; ${txns.length} order${txns.length === 1 ? '' : 's'} &middot; ₱${fmtMoney(txns.reduce((x, t) => x + (Number(t.netTotal) || 0), 0))}</span>
              </td></tr>
              ${txns.map(rowHtml).join('')}
            `).join('')}
            <tr id="dlv-nomatch" style="display: none;"><td colspan="7" style="text-align: center; padding: 2rem 1rem; color: var(--text-muted);">No delivered order matches your search. If the patient has a day color but no Date Delivered yet, look in Weekly Delivered Medicines (IN - OUT LOGS tab).</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// Lets staff add a missed day / color to an order that is already delivered
window.handleDeliveredDayChange = function (txnId, day) {
  const top = document.getElementById('dlv-scroll')?.scrollTop || 0;
  window.pharmacyStore.setTransactionDay(txnId, day);
  renderTransactionsView(document.getElementById('main-content'));
  deliveredApplySearch(); // hide non-matches before restoring the scroll position
  const fresh = document.getElementById('dlv-scroll');
  if (fresh) fresh.scrollTop = top;
};

window.handleTxnDayChange = function (txnId, select) {
  select.className = 'day-select' + (select.value ? ' day-' + select.value.toLowerCase() : '');
  const row = select.closest('tr');
  row.className = 'txn-row' + (select.value ? ' day-row-' + select.value.toLowerCase() : '');
  // Flow: color in the log -> Weekly Delivered card -> Date Delivered -> DELIVERED tab.
  // An old Date Delivered (typed in the removed log column) would skip the card, so it is cleared here.
  const txn = window.pharmacyStore.getTransactions().find(t => t.id === txnId);
  const set = { weekDay: select.value };
  if (select.value && txn && txn.deliveryDate) set.deliveryDate = '';
  window.pharmacyStore.patchTransaction(txnId, set);
  rerenderLogsKeepScroll(); // move the order into / out of the Weekly Delivered card
  if (select.value && txn) {
    // The order leaves this table: say where it went and bring it into view in the card
    weeklyRevealRow(txnId, false);
    showWeeklyMovedToast(txn, select.value);
  }
};

// Finds an order in the Weekly card, clears a color filter / search that hides it, scrolls to it and highlights it
function weeklyRevealRow(txnId, scrollPage) {
  weeklySyncUi(); // apply the search now (it normally runs just after the redraw)
  let rows = document.querySelectorAll(`#weeklyDeliveredCard tr.wk-o[data-oid="${txnId}"]`);
  if (!rows.length && weeklyColorFilter) {           // hidden by the color filter: show all colors
    weeklyColorFilter = '';
    rerenderLogsKeepScroll();
    rows = document.querySelectorAll(`#weeklyDeliveredCard tr.wk-o[data-oid="${txnId}"]`);
  }
  if (!rows.length) return false;
  if (rows[0].style.display === 'none') {            // hidden by the patient search: clear it
    weeklySearch = '';
    const box = document.getElementById('wk-search');
    if (box) box.value = '';
    weeklySyncUi();
  }
  const scroller = document.getElementById('wk-scroll');
  if (scroller) scroller.scrollTop += rows[0].getBoundingClientRect().top - scroller.getBoundingClientRect().top - 44;
  if (scrollPage) {
    const card = document.getElementById('weeklyDeliveredCard');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  rows.forEach(tr => tr.querySelectorAll('td').forEach(td => {
    td.style.boxShadow = 'inset 0 2px 0 #ff5a00, inset 0 -2px 0 #ff5a00';
    setTimeout(() => { td.style.boxShadow = ''; }, 6000);
  }));
  return true;
}

function showWeeklyMovedToast(txn, day) {
  document.getElementById('wk-moved-toast')?.remove();
  const received = weeklyDateKey(txn);
  const el = document.createElement('div');
  el.id = 'wk-moved-toast';
  el.setAttribute('role', 'status');
  el.style.cssText = 'position:fixed;left:50%;bottom:22px;transform:translateX(-50%);z-index:9998;display:flex;align-items:center;gap:12px;' +
    'background:#1f2937;color:#fff;padding:10px 14px;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.3);font:500 13px Inter,system-ui,sans-serif;max-width:92vw;';
  el.innerHTML = `<span><strong>${escapeHtml(txn.customerName || 'The order')}</strong> (${escapeHtml(day.toUpperCase())}) moved to <strong>Weekly Delivered Medicines</strong>, under Received ${received ? escapeHtml(formatLongYmd(received)) : '(no date)'}.</span>
    <button type="button" style="background:#ff5a00;color:#fff;border:none;border-radius:6px;padding:5px 12px;font-weight:700;cursor:pointer;white-space:nowrap;">Show it</button>
    <button type="button" aria-label="Close" style="background:none;border:none;color:#fff;font-size:18px;line-height:1;cursor:pointer;">×</button>`;
  const [show, close] = el.querySelectorAll('button');
  show.onclick = () => { el.remove(); weeklyRevealRow(txn.id, true); };
  close.onclick = () => el.remove();
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 12000);
}

// Same fills as the day dropdown, so the spreadsheet matches the screen
const DAY_EXCEL_FILLS = { Monday: '93C47D', Tuesday: 'EA9CA9', Wednesday: 'E6B48A', Thursday: '7EA6E0', Friday: 'FFD966', Saturday: 'E5E7EB', Sunday: 'E5E7EB' };

// The SheetJS build used for imports cannot write cell colors, so exports load a styling build on first use
let styledXlsxPromise = null;
function loadStyledXlsx() {
  if (!styledXlsxPromise) {
    styledXlsxPromise = new Promise((resolve, reject) => {
      const original = window.XLSX;
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/xlsx-js-style@1.2.0/dist/xlsx.bundle.js';
      script.onload = () => {
        const styled = window.XLSX;
        window.XLSX = original;
        resolve(styled);
      };
      script.onerror = () => {
        styledXlsxPromise = null;
        script.remove();
        reject(new Error('Could not load the Excel library. Please check your internet connection.'));
      };
      document.head.appendChild(script);
    });
  }
  return styledXlsxPromise;
}

// opts (optional) = { txns, fileName }: export exactly these orders (used by the Weekly Delivered card),
// so every In-Out download has the same columns, colors and layout.
window.exportTransactionsCSV = async function (deliveredRange, opts) {
  let xlsx;
  try {
    xlsx = await loadStyledXlsx();
  } catch (err) {
    alert(err.message);
    return;
  }

  const allTxns = window.pharmacyStore.getTransactions();
  const inventoryItems = window.pharmacyStore.getItems();
  // Filter according to currently active date range filters if set
  const txns = opts && Array.isArray(opts.txns) ? [...opts.txns] : allTxns.filter(t => {
    // From the Delivered tab: only that day's delivered orders
    if (deliveredRange) return deliveredInRange([t], deliveredRange).length > 0;
    if (txnDateRange.from && t.date && t.date < txnDateRange.from) return false;
    if (txnDateRange.to && t.date && t.date > txnDateRange.to) return false;
    return true;
  });

  // Numerical (ascending) receipt order, e.g. 2 before 10
  const receiptNum = t => { const m = /([0-9]+) *$/.exec(String(t.receiptNo || '')); return m ? Number(m[1]) : Infinity; };
  txns.sort((a, b) => receiptNum(a) - receiptNum(b) || String(a.receiptNo || '').localeCompare(String(b.receiptNo || ''), undefined, { numeric: true }));
  // Group by the existing day color first (Mon-Fri, uncolored last), then by barangay in natural order
  // (Brgy 1, 1 A, 1 B, 2, 2 A ...). The sort is stable, so receipts stay ascending inside each barangay.
  const DAY_ORDER = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  const dayRank = t => { const i = DAY_ORDER.indexOf(t.weekDay); return i === -1 ? DAY_ORDER.length : i; };
  const brgyKey = t => normalizeBarangayName(t.barangay).replace(/^Barangay /, '').replace(/([0-9])([A-Za-z])/g, '$1 $2').toLowerCase();
  txns.sort((a, b) => {
    if (dayRank(a) !== dayRank(b)) return dayRank(a) - dayRank(b);
    const ua = normalizeBarangayName(a.barangay) === 'Barangay Not Specified';
    const ub = normalizeBarangayName(b.barangay) === 'Barangay Not Specified';
    if (ua !== ub) return ua ? 1 : -1;
    return brgyKey(a).localeCompare(brgyKey(b), undefined, { numeric: true, sensitivity: 'base' });
  });
  // Real Excel date (serial number) so the cell stays a valid date, shown as "December 16, 2026"
  const excelDate = ymd => {
    const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})/.exec(String(ymd || ''));
    if (!m) return '';
    if (+m[1] < 1900) return longDate(ymd) + ' (CHECK YEAR)';   // Excel cannot hold dates before 1900; show what was entered
    return Math.round((Date.UTC(+m[1], +m[2] - 1, +m[3]) - Date.UTC(1899, 11, 30)) / 86400000);
  };
  const longDate = ymd => {
    const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})/.exec(String(ymd || ''));
    if (!m) return '';
    const dt = new Date(Date.UTC(2000, +m[2] - 1, +m[3]));
    dt.setUTCFullYear(+m[1]);                                      // keeps years 0-99 as typed
    return dt.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric' }) + ', ' + m[1];
  };
  const itemsById = new Map(inventoryItems.map(i => [i.id, i]));

  const headers = [
    'BARANGAY',
    'RECEIPT NO.',
    'NAME',
    'INSULIN',
    'GL',
    'DESCRIPTION',
    'QTY',
    'CONG PRICE',
    'CONGS UNIT',
    'CONGS UNIT TOTAL',
    "CONG'S TOTAL",
    'TOTAL',
    'RECEIVE DATE',
    'DELIVERY DATE',
    'UNIT COST',
    'TOTAL COST'
  ];

  const rows = [];
  const rowFills = [];
  const spacerRows = new Set();

  // Group by delivery date (oldest first); orders not yet delivered go last. Barangay order is kept inside each group.
  const brgyMap = new Map();
  const dateKeys = [...new Set(txns.map(t => t.deliveryDate || ''))].filter(Boolean).sort();
  [...dateKeys, ''].forEach(k => brgyMap.set(k, []));
  txns.forEach(t => brgyMap.get(t.deliveryDate || '').push(t));
  const headerRows = new Set();

  brgyMap.forEach((groupTxns, dKey) => {
    if (!groupTxns.length) return;
    headerRows.add(rows.length);
    const label = dKey ? `DELIVERED: ${longDate(dKey)} (${groupTxns.length} order${groupTxns.length === 1 ? '' : 's'})` : `NOT YET DELIVERED (${groupTxns.length} order${groupTxns.length === 1 ? '' : 's'})`;
    rows.push([label, ...new Array(headers.length - 1).fill('')]);
    rowFills.push('FCE4D6');
    let prevGroupKey = null;
    groupTxns.forEach(t => {
      // Visible gap between every patient / order
      const groupKey = t.id;
      if (prevGroupKey !== null && groupKey !== prevGroupKey) {
        spacerRows.add(rows.length);
        rows.push(new Array(headers.length).fill(''));
        rowFills.push(null);
      }
      prevGroupKey = groupKey;
      const customer = (t.customerName || 'Walk-in').trim();
      const barangay = (t.barangay || '').trim().toUpperCase();
      const gl = t.budget > 0 ? Number(t.budget) : '';
      // Receive date: the order's own date; if it is missing, fall back to the day it was encoded (_ord timestamp)
      const receiveYmd = t.date || (Number(t._ord) > 0 ? window.pharmacyStore.getManilaDateStr(new Date(Number(t._ord))) : '');
      const receiveDate = excelDate(receiveYmd);
      const deliveryDate = excelDate(t.deliveryDate);
      const insulin = (t.insulinType || '').trim();
      const items = t.items && t.items.length > 0 ? t.items : [
        {
          name: 'No items recorded',
          qty: 0,
          congPrice: 0,
          congUnitPrice: 0,
          sellingPrice: 0,
          unitPrice: 0
        }
      ];

      const computedGrandTotal = items.reduce((sum, item) => {
        const q = Number(item.qty || 0);
        const matched = findMatchingExcelInventoryItem(item, inventoryItems);
        const c = (item.congPrice !== undefined && item.congPrice !== null && Number(item.congPrice) > 0)
          ? Number(item.congPrice)
          : Number(matched && matched.congPrice > 0 ? matched.congPrice : (item.price || 0));
        return sum + (q * c);
      }, 0);
      const grandTotal = computedGrandTotal > 0 ? computedGrandTotal : Number(t.netTotal || 0);

      items.forEach((item, index) => {
        const isFirst = index === 0;
        const desc = item.actualSuppliedName || item.name || '';
        const qty = Number(item.qty || 0);

        // Match against the imported Excel inventory records (BRANDED.xlsx & GENERIC.xlsx)
        const matchedInv = findMatchingExcelInventoryItem(item, inventoryItems);

        const cong = (item.congPrice !== undefined && item.congPrice !== null && Number(item.congPrice) > 0)
          ? Number(item.congPrice)
          : Number(matchedInv && matchedInv.congPrice > 0 ? matchedInv.congPrice : (item.price || 0));

        const congUnit = (item.congUnitPrice !== undefined && item.congUnitPrice !== null && Number(item.congUnitPrice) > 0)
          ? Number(item.congUnitPrice)
          : Number(matchedInv ? (matchedInv.congUnitPrice || 0) : 0);

        const unitCost = window.pharmacyStore.getItemCostForSale(item, itemsById) || Number(matchedInv ? (matchedInv.costPrice || matchedInv.unitPrice || 0) : 0);

        rows.push([
          isFirst ? barangay : '',
          isFirst ? fmtReceipt(t.receiptNo) : '',
          isFirst ? customer : '',
          isFirst ? insulin : '',
          isFirst ? gl : '',
          desc,
          qty,
          cong,
          congUnit,
          qty * congUnit,
          qty * cong,
          isFirst ? grandTotal : '',
          isFirst ? receiveDate : '',
          isFirst ? deliveryDate : '',
          unitCost,
          qty * unitCost
        ]);
        rowFills.push(DAY_EXCEL_FILLS[t.weekDay] || null);
      });
    });
  });

  const table = [headers, ...rows];
  const sheet = xlsx.utils.aoa_to_sheet(table);
  const edge = { style: 'thin', color: { rgb: 'BFBFBF' } };
  const border = { top: edge, bottom: edge, left: edge, right: edge };
  const moneyColumns = [4, 7, 8, 9, 10, 11, 14, 15];
  const dateColumns = [12, 13];
  const centerColumns = [1, 6];
  const merges = [...headerRows].map(r => ({ s: { r: r + 1, c: 0 }, e: { r: r + 1, c: headers.length - 1 } }));
  sheet['!merges'] = merges;

  table.forEach((row, r) => {
    row.forEach((value, c) => {
      const cell = sheet[xlsx.utils.encode_cell({ r, c })];
      const fill = r === 0 ? 'D9D9D9' : rowFills[r - 1];
      const isSpacer = r > 0 && spacerRows.has(r - 1);
      cell.s = isSpacer ? {} : { border, alignment: { vertical: 'center', horizontal: dateColumns.includes(c) ? 'left' : centerColumns.includes(c) ? 'center' : (moneyColumns.includes(c) ? 'right' : 'left'), wrapText: c === 3 || c === 5 } };
      if (r === 0 || headerRows.has(r - 1)) cell.s.font = { bold: true };
      if (fill) cell.s.fill = { patternType: 'solid', fgColor: { rgb: fill } };
      if (r > 0 && cell.t === 'n' && dateColumns.includes(c)) cell.z = 'mmmm d, yyyy';
      else if (r > 0 && cell.t === 'n' && moneyColumns.includes(c)) cell.z = '0.00';
    });
  });
  sheet['!cols'] = [20, 14, 28, 16, 13, 52, 8, 13, 13, 18, 15, 13, 22, 22, 13, 14].map(wch => ({ wch }));
  // Print setup: landscape, fit all columns on one page width, repeat the header row on every page
  sheet['!pageSetup'] = { orientation: 'landscape', fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  sheet['!sheetPr'] = { pageSetUpPr: { fitToPage: true } };
  sheet['!margins'] = { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.3, footer: 0.3 };

  const book = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(book, sheet, 'In-Out');
  book.Workbook = { Names: [{ Name: '_xlnm.Print_Titles', Ref: "'In-Out'!$1:$1", Sheet: 0 }] };
  xlsx.writeFile(book, opts && opts.fileName ? opts.fileName : deliveredRange ? `AffordaLabs_Delivered_${deliveredRange.from === deliveredRange.to ? deliveredRange.from : deliveredRange.from + '_to_' + deliveredRange.to}.xlsx` : `AffordaLabs_InOut_${new Date().toISOString().split('T')[0]}.xlsx`);
};

// ── Weekly Delivered Medicines (In-Out Logs) ────────────────────────────────
// Every order that has a day color is moved out of the main log and waits here, grouped by the
// date it was received, newest first. Staff search a patient and type the Date Delivered on the
// order; the order then moves to the DELIVERED tab (clearing the date there brings it back).
// Nothing rolls over or disappears by itself.
function formatLongYmd(ymd, withWeekday) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric', ...(withWeekday ? { weekday: 'long' } : {})
  });
}

let weeklyColorFilter = ''; // '' = all colors, otherwise a weekday name (Monday...)
const weeklySelected = new Set(); // transaction ids ticked in the card (survives re-renders)
let weeklySearch = '';      // patient name search inside the card
let weeklyNotice = null;    // { name, date } of the last order sent to the DELIVERED tab

// Received date (YYYY-MM-DD); orders in this card have no delivery date yet
function weeklyDateKey(t) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(t.date || ''));
  return m ? m[1] : '';
}

// One source of truth for both the card and the Excel download, so they always match.
// onlyIds (optional Set) limits the result to the selected orders.
function getWeeklyDeliveredData(onlyIds) {
  const inventoryItems = window.pharmacyStore.getItems();
  const matchCache = new Map();
  const seen = new Set();
  const orders = window.pharmacyStore.getTransactions().filter(t => {
    if (!t.weekDay || t.status === 'Refunded') return false;
    if (isRealDeliveryDate(t.deliveryDate)) return false;            // delivered: shown in the DELIVERED tab
    if (weeklyColorFilter && t.weekDay !== weeklyColorFilter) return false;
    if (onlyIds && !onlyIds.has(t.id)) return false;
    if (seen.has(t.id)) return false;                                // never list an order twice
    seen.add(t.id);
    return true;
  });
  const recNum = t => { const m = /([0-9]+) *$/.exec(String(t.receiptNo || '')); return m ? Number(m[1]) : Infinity; };
  // newest date first (12/16, then 12/15, then 12/14 ...), receipts ascending inside a date
  orders.sort((a, b) => {
    const ka = weeklyDateKey(a), kb = weeklyDateKey(b);
    return (ka < kb ? 1 : ka > kb ? -1 : 0) || recNum(a) - recNum(b);
  });

  const days = new Map();
  let totalAmount = 0, totalQty = 0;
  orders.forEach(t => {
    const key = weeklyDateKey(t);
    if (!days.has(key)) days.set(key, []);
    const lines = (t.items && t.items.length ? t.items : []).map(item => {
      // The inventory match is slow (scans every item), so do it once per distinct medicine, not once per line
      const mKey = [item.actualInventoryId || item.id || '', item.actualSuppliedName || item.name || item.requestedName || '', item.unitPrice || 0, item.congPrice || 0].join('|');
      let matched;
      if (matchCache.has(mKey)) matched = matchCache.get(mKey);
      else { matched = findMatchingExcelInventoryItem(item, inventoryItems); matchCache.set(mKey, matched); }
      const qty = Number(item.qty || 0);
      const cong = Number(item.congPrice) > 0 ? Number(item.congPrice) : Number(item.price || item.sellingPrice || 0);
      const amount = (item.subtotal !== undefined && item.subtotal !== null) ? Number(item.subtotal) : qty * cong;
      return {
        name: matched ? getMedicineDisplayName(matched) : (item.actualSuppliedName || item.name || 'Medicine'),
        qty,
        amount
      };
    });
    const orderTotal = Number(t.netTotal) || lines.reduce((s, l) => s + l.amount, 0);
    totalAmount += orderTotal;
    totalQty += lines.reduce((s, l) => s + l.qty, 0);
    days.get(key).push({ txn: t, lines, orderTotal });
  });
  return { days, orderCount: orders.length, totalAmount, totalQty };
}

// The card is big, so it is only rebuilt when the orders, inventory or color filter actually change
// (typing in the search boxes redraws the page but reuses this). Ticks are re-applied by weeklySyncUi().
let weeklyCardCache = null;
function renderWeeklyDeliveredCardHtml() {
  const txns = window.pharmacyStore.getTransactions();
  const items = window.pharmacyStore.getItems();
  if (!weeklyCardCache || weeklyCardCache.txns !== txns || weeklyCardCache.items !== items || weeklyCardCache.filter !== weeklyColorFilter) {
    weeklyCardCache = { txns, items, filter: weeklyColorFilter, html: buildWeeklyDeliveredCardHtml() };
  }
  queueMicrotask(weeklySyncUi);
  // The search text and the "moved" notice change without the orders changing, so they are filled in here
  const notice = weeklyNotice ? `
    <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 0.6rem; padding: 0.55rem 1.25rem; background: #ecfdf5; color: #047857; font-size: 0.8rem; font-weight: 600; border-bottom: 1px solid var(--border-color);">
      <i data-lucide="check-circle" style="width: 15px; height: 15px;"></i>
      <span><strong>${escapeHtml(weeklyNotice.name)}</strong> was moved to the DELIVERED tab (delivered ${escapeHtml(formatLongYmd(weeklyNotice.date))}).</span>
      <button type="button" class="btn-outline" onclick="weeklyOpenDelivered()" style="padding: 2px 10px; font-size: 0.75rem; font-weight: 700;">Open Delivered tab</button>
      <button type="button" onclick="weeklyDismissNotice()" style="margin-left: auto; background: none; border: none; cursor: pointer; color: inherit; font-size: 1rem; line-height: 1;" aria-label="Close">×</button>
    </div>` : '';
  return weeklyCardCache.html
    .replace('<!--WK_NOTICE-->', () => notice)                 // function form: a "$" in a name stays as typed
    .replace('__WK_SEARCH__', () => escapeHtml(weeklySearch));
}

function buildWeeklyDeliveredCardHtml() {
  const { days, orderCount, totalAmount, totalQty } = getWeeklyDeliveredData();
  const selCount = 0;      // ticks are applied after drawing, so the cached HTML stays selection-free
  const allChecked = false;
  const cbStyle = 'width: 16px; height: 16px; cursor: pointer; accent-color: var(--primary);';

  const COLS = 8;
  const body = orderCount === 0
    ? `<tr><td colspan="${COLS}" style="text-align: center; padding: 2.5rem 1rem; color: var(--text-muted);">${weeklyColorFilter ? 'No orders waiting under ' + escapeHtml(weeklyColorFilter) + '.' : 'No colored orders waiting for delivery. Pick a day on an order in the log above and it will move here.'}</td></tr>`
    : [...days.entries()].map(([d, orders]) => {
        return `
        <tr class="wk-dh" data-date="${escapeHtml(d)}"><td colspan="${COLS}" style="background: var(--bg-subtle); font-weight: 800; color: var(--brand-charcoal); padding: 0.55rem 0.9rem;">
          <label style="display: inline-flex; align-items: center; gap: 0.6rem; cursor: pointer; margin: 0;">
            <input type="checkbox" class="wk-day" data-date="${escapeHtml(d)}" style="${cbStyle}" onchange="weeklyToggleDay('${escapeHtml(d)}', this.checked)" aria-label="Select all orders received on this date" />
            <span>Received ${d ? escapeHtml(formatLongYmd(d, true)) : '(no date)'} <span style="font-weight: 600; color: var(--text-muted);">&middot; ${orders.length} order${orders.length === 1 ? '' : 's'} &middot; ₱${fmtMoney(orders.reduce((s, o) => s + o.orderTotal, 0))}</span></span>
          </label>
        </td></tr>
        ${orders.map(o => {
          const t = o.txn;
          const lines = o.lines.length ? o.lines : [{ name: 'No items recorded', qty: 0, amount: 0 }];
          const q = [t.customerName, t.barangay, fmtReceipt(t.receiptNo)].join(' ').toLowerCase().replace(/\s+/g, ' ');
          return lines.map((l, i) => `
            <tr class="txn-row wk-o ${t.weekDay ? 'day-row-' + t.weekDay.toLowerCase() : ''}" data-oid="${t.id}" data-date="${escapeHtml(d)}" data-q="${escapeHtml(q)}">
              <td style="vertical-align: top; width: 34px;">${i === 0 ? `<input type="checkbox" class="wk-cb" data-id="${t.id}" data-date="${escapeHtml(d)}" style="${cbStyle}" onchange="weeklyToggleOne('${t.id}', this.checked)" aria-label="Select order ${escapeHtml(fmtReceipt(t.receiptNo))}" />` : ''}</td>
              <td style="vertical-align: top; white-space: nowrap;">${i === 0 ? escapeHtml(formatDateMMDDYY(d)) : ''}</td>
              <td style="font-family: monospace; font-weight: 700; vertical-align: top;">${i === 0 ? escapeHtml(fmtReceipt(t.receiptNo)) : ''}</td>
              <td style="vertical-align: top;">${i === 0 ? `<div style="font-weight: 700; color: var(--brand-charcoal);">${escapeHtml(t.customerName || 'Walk-in')}</div>${t.barangay ? `<div style="font-size: 0.73rem; color: var(--text-muted);">Brgy: ${escapeHtml(t.barangay)}</div>` : ''}` : ''}</td>
              <td style="font-size: 0.82rem; vertical-align: top;">${escapeHtml(l.name)}</td>
              <td style="text-align: center; font-weight: 700; vertical-align: top;">${l.qty}</td>
              <td style="text-align: right; font-weight: 800; vertical-align: top;">${i === 0 ? '₱' + fmtMoney(o.orderTotal) : ''}</td>
              <td style="vertical-align: top;">${i === 0 ? `<input type="date" class="checker-select" style="margin-top: 0; min-width: 130px;" onchange="weeklySetDelivered('${t.id}', this)" aria-label="Date delivered, ${escapeHtml(t.customerName || 'receipt ' + fmtReceipt(t.receiptNo))}" title="Enter the date delivered to move this order to the DELIVERED tab" />` : ''}</td>
            </tr>`).join('');
        }).join('')}
      `;
      }).join('');

  const btn = (label, icon, onclick, id, extra) => `<button type="button" ${id ? 'id="' + id + '"' : ''} onclick="${onclick}" class="btn-primary" style="display: flex; align-items: center; gap: 0.5rem; ${extra}"><i data-lucide="${icon}" style="width: 15px; height: 15px;"></i><span>${label}</span></button>`;

  return `
    <div id="weeklyDeliveredCard" style="background: var(--bg-card); border: 1px solid var(--border-color); border-radius: var(--radius-md); box-shadow: var(--shadow-sm); overflow: hidden; margin-top: 1.5rem;">
      <div style="display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center; justify-content: space-between; padding: 1rem 1.25rem; border-bottom: 1px solid var(--border-color);">
        <div>
          <h4 style="font-size: 0.95rem; font-weight: 800; color: var(--text-main); margin: 0; display: flex; align-items: center; gap: 6px;">
            <i data-lucide="truck" style="width: 17px; height: 17px; color: var(--primary);"></i>
            <span>Weekly Delivered Medicines</span>
          </h4>
          <div style="font-size: 0.75rem; color: var(--text-muted);">Colored orders waiting for delivery, grouped by date received (newest first) &middot; enter the Date Delivered to move an order to the DELIVERED tab &middot; <strong>${orderCount}</strong> order${orderCount === 1 ? '' : 's'} &middot; ${totalQty.toLocaleString()} units &middot; <strong>₱${fmtMoney(totalAmount)}</strong></div>
        </div>
        <div style="display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center;">
          <div style="position: relative;">
            <i data-lucide="search" style="position: absolute; left: 9px; top: 50%; transform: translateY(-50%); width: 14px; height: 14px; color: var(--text-muted); pointer-events: none;"></i>
            <input type="search" id="wk-search" class="form-input" value="__WK_SEARCH__" oninput="weeklySetSearch(this.value)" placeholder="Search patient name…" autocomplete="off" aria-label="Search patient name in Weekly Delivered" style="padding: 0.4rem 0.6rem 0.4rem 1.9rem; font-size: 0.82rem; width: 210px;" />
          </div>
          <select class="day-select ${weeklyColorFilter ? 'day-' + weeklyColorFilter.toLowerCase() : ''}" onchange="handleWeeklyColorFilter(this.value)" aria-label="Show orders by color">
            <option value="" ${weeklyColorFilter ? '' : 'selected'}>ALL COLORS</option>
            ${WEEK_DAYS.map(d => `<option class="day-${d.toLowerCase()}" value="${d}" ${weeklyColorFilter === d ? 'selected' : ''}>${d.toUpperCase()}</option>`).join('')}
          </select>
          <label style="display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.8rem; font-weight: 700; cursor: pointer; margin: 0;">
            <input type="checkbox" id="wk-all" style="${cbStyle}" ${allChecked ? 'checked' : ''} ${orderCount === 0 ? 'disabled' : ''} onchange="weeklyToggleAll(this.checked)" /> Select all
          </label>
          <span id="wk-count" style="font-size: 0.8rem; color: var(--text-muted);">${selCount} selected</span>
          ${btn('Save Selected', 'download', 'exportWeeklyDeliveredExcel(true)', 'wk-save', `background: var(--brand-charcoal); ${selCount ? '' : 'opacity: 0.45; pointer-events: none;'}`)}
          ${btn('Delete Selected', 'trash-2', 'weeklyDeleteSelected()', 'wk-del', `background: #dc2626; ${selCount ? '' : 'opacity: 0.45; pointer-events: none;'}`)}
          ${btn('Download All', 'download', 'exportWeeklyDeliveredExcel(false)', '', `background: var(--brand-charcoal); ${orderCount ? '' : 'opacity: 0.45; pointer-events: none;'}`)}
        </div>
      </div>
      <!--WK_NOTICE-->
      <div id="wk-scroll" style="max-height: 520px; overflow: auto;">
        <table class="data-table" style="margin: 0;">
          <thead style="position: sticky; top: 0; z-index: 2;">
            <tr style="background: var(--bg-subtle);">
              <th style="width: 34px;"></th>
              <th>Date Received</th>
              <th>Receipt No.</th>
              <th>Customer / Barangay</th>
              <th>Medicine (Generic / Brand)</th>
              <th style="text-align: center;">Qty</th>
              <th style="text-align: right;">Total Amount</th>
              <th>Date Delivered</th>
            </tr>
          </thead>
          <tbody>${body}<tr id="wk-nomatch" style="display: none;"><td colspan="${COLS}" style="text-align: center; padding: 2rem 1rem; color: var(--text-muted);">No patient in this card matches your search.</td></tr></tbody>
        </table>
      </div>
    </div>
  `;
}

// Patient search hides rows in place (no page redraw), so typing stays instant and keeps the cursor.
// Ticks on hidden orders are kept, so staff can search several patients and tick each one.
function weeklyApplySearch() {
  const card = document.getElementById('weeklyDeliveredCard');
  if (!card) return;
  const words = weeklySearch.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shownDates = new Set();
  let shown = 0;
  card.querySelectorAll('tr.wk-o').forEach(tr => {
    const hit = words.every(w => tr.dataset.q.includes(w));
    tr.style.display = hit ? '' : 'none';
    if (hit) { shownDates.add(tr.dataset.date); shown++; }
  });
  card.querySelectorAll('tr.wk-dh').forEach(tr => { tr.style.display = shownDates.has(tr.dataset.date) ? '' : 'none'; });
  const none = document.getElementById('wk-nomatch');
  if (none) none.style.display = words.length && !shown && card.querySelector('tr.wk-o') ? '' : 'none';
}
const weeklyVisibleBoxes = () => [...document.querySelectorAll('#weeklyDeliveredCard .wk-cb')]
  .filter(cb => cb.closest('tr').style.display !== 'none');

window.weeklySetSearch = function (value) {
  weeklySearch = value || '';
  weeklyApplySearch();
  weeklySyncUi();
};

// Typing the Date Delivered moves the order to the DELIVERED tab (day color kept)
window.weeklySetDelivered = function (txnId, input) {
  const value = input.value;
  // Typing the year fires "change" at 0002, 0020, 0202 ... wait until it is a real year
  if (!isRealDeliveryDate(value)) return;
  const txn = window.pharmacyStore.getTransactions().find(t => t.id === txnId);
  window.pharmacyStore.setTransactionDelivered(txnId, value);
  weeklySelected.delete(txnId);
  weeklyNotice = { name: (txn && txn.customerName) || 'The order', date: value };
  rerenderLogsKeepScroll();
};
window.weeklyOpenDelivered = function () {
  if (weeklyNotice) txnDeliveredRange = { from: weeklyNotice.date, to: weeklyNotice.date };
  weeklyNotice = null;
  switchTxnTab('DELIVERED');
};
window.weeklyDismissNotice = function () {
  weeklyNotice = null;
  rerenderLogsKeepScroll();
};

// Selection changes only touch the checkboxes and buttons (no page redraw), so ticking stays instant
function weeklySyncUi() {
  if (!document.getElementById('weeklyDeliveredCard')) return;
  weeklyApplySearch();
  const boxes = [...document.querySelectorAll('#weeklyDeliveredCard .wk-cb')];
  // Forget ticks on orders that left the card (delivered, deleted, other color); hidden by the search is kept
  const live = new Set(boxes.map(cb => cb.dataset.id));
  [...weeklySelected].forEach(id => { if (!live.has(id)) weeklySelected.delete(id); });
  boxes.forEach(cb => { cb.checked = weeklySelected.has(cb.dataset.id); });
  // Day and "Select all" boxes describe what is visible right now
  const visible = weeklyVisibleBoxes();
  const byDate = new Map();
  visible.forEach(cb => {
    if (!byDate.has(cb.dataset.date)) byDate.set(cb.dataset.date, true);
    if (!cb.checked) byDate.set(cb.dataset.date, false);
  });
  document.querySelectorAll('#weeklyDeliveredCard .wk-day').forEach(cb => { cb.checked = byDate.get(cb.dataset.date) === true; });
  const n = weeklySelected.size;
  const all = document.getElementById('wk-all');
  if (all) all.checked = visible.length > 0 && visible.every(cb => cb.checked);
  const count = document.getElementById('wk-count');
  if (count) count.textContent = n + ' selected';
  ['wk-save', 'wk-del'].forEach(id => {
    const el = document.getElementById(id);
    if (el) { el.style.opacity = n ? '' : '0.45'; el.style.pointerEvents = n ? '' : 'none'; }
  });
}
window.handleWeeklyColorFilter = function (day) {
  weeklyColorFilter = day || '';
  weeklySelected.clear();
  rerenderLogsKeepScroll();
};
window.weeklyToggleOne = function (id, on) {
  if (on) weeklySelected.add(id); else weeklySelected.delete(id);
  weeklySyncUi();
};
window.weeklyToggleDay = function (dateKey, on) {
  weeklyVisibleBoxes().forEach(cb => {
    if (cb.dataset.date !== dateKey) return;
    if (on) weeklySelected.add(cb.dataset.id); else weeklySelected.delete(cb.dataset.id);
  });
  weeklySyncUi();
};
// With a search typed, only the patients shown are ticked / unticked
window.weeklyToggleAll = function (on) {
  weeklyVisibleBoxes().forEach(cb => { if (on) weeklySelected.add(cb.dataset.id); else weeklySelected.delete(cb.dataset.id); });
  weeklySyncUi();
};
window.weeklyDeleteSelected = function () {
  const ids = [...weeklySelected];
  if (!ids.length) return;
  if (!confirm(`Delete ${ids.length} selected order record${ids.length === 1 ? '' : 's'}? This cannot be undone.\n\nTip: use "Save Selected" first if you want an Excel copy.`)) return;
  ids.forEach(id => window.pharmacyStore.deleteTransaction(id, false));
  weeklySelected.clear();
  renderTransactionsView(document.getElementById('main-content'));
};

// Same columns and layout as the In-Out "Download Excel" (BARANGAY ... TOTAL COST), limited to the
// orders in this card (all of them, or only the ticked ones), honoring the card's color filter.
window.exportWeeklyDeliveredExcel = async function (selectedOnly) {
  const { days, orderCount } = getWeeklyDeliveredData(selectedOnly ? new Set(weeklySelected) : null);
  if (!orderCount) { alert('Nothing to save.'); return; }
  const txns = [];
  days.forEach(orders => orders.forEach(o => txns.push(o.txn)));
  await window.exportTransactionsCSV(null, {
    txns,
    fileName: `AffordaLabs_Weekly_Delivered${selectedOnly ? '_Selected' : ''}_${DateFilter.today()}.xlsx`
  });
};

window.handleTxnHistoryPageChange = function (newPage) {
  txnHistoryPage = newPage;
  renderTransactionsView(document.getElementById('main-content'));
};

// Infinite scroll for the In-Out Logs: near the bottom, reveal the next batch and keep the scroll position
let txnScrollBusy = false;
window.handleTxnLogsScroll = function (box) {
  if (txnScrollBusy) return;
  const total = Number(box.dataset.total) || 0;
  if (txnVisibleCount >= total) return;
  if (box.scrollTop + box.clientHeight < box.scrollHeight - 120) return;
  txnScrollBusy = true;
  const top = box.scrollTop;
  txnVisibleCount += TXN_PAGE_SIZE;
  renderTransactionsView(document.getElementById('main-content'));
  const fresh = document.getElementById('inOutTableScrollBox');
  if (fresh) fresh.scrollTop = top;
  setTimeout(() => { txnScrollBusy = false; }, 50);
};

window.handleDeleteTxn = function (id) {
  const txn = window.pharmacyStore.getTransactions().find(t => t.id === id);
  const name = txn ? (txn.customerName || txn.receiptNo) : 'this transaction';
  if (confirm(`Are you sure you want to delete the transaction record for "${name}"?`)) {
    window.pharmacyStore.deleteTransaction(id, false);
    renderTransactionsView(document.getElementById('main-content'));
  }
};

/* -------------------------------------------------------------
 * PERIODIC AGGREGATIONS & VIEWS: HOURLY, DAILY, MONTHLY
 * ------------------------------------------------------------- */

// Helper to extract hour number (0 - 23) from time string or ISO date
function extractHourFromTxn(txn) {
  if (txn.time) {
    const match = txn.time.match(/(\d+):(\d+)\s*(AM|PM)?/i);
    if (match) {
      let h = parseInt(match[1], 10);
      const isPM = (match[3] || '').toUpperCase() === 'PM';
      const isAM = (match[3] || '').toUpperCase() === 'AM';
      if (isPM && h < 12) h += 12;
      if (isAM && h === 12) h = 0;
      return h;
    }
  }
  if (txn.date) {
    const d = new Date(txn.date);
    if (!isNaN(d.getTime())) return d.getHours();
  }
  return 12; // default midday
}

// Compute Hourly Aggregations
function computeHourlyInOutData(allTxns) {
  // Define 2-hour pharmacy operating intervals
  const slots = [
    { label: '06:00 - 08:00 AM', start: 6, end: 7 },
    { label: '08:00 - 10:00 AM', start: 8, end: 9 },
    { label: '10:00 - 12:00 PM', start: 10, end: 11 },
    { label: '12:00 - 02:00 PM', start: 12, end: 13 },
    { label: '02:00 - 04:00 PM', start: 14, end: 15 },
    { label: '04:00 - 06:00 PM', start: 16, end: 17 },
    { label: '06:00 - 08:00 PM', start: 18, end: 19 },
    { label: '08:00 - 10:00 PM', start: 20, end: 21 },
    { label: 'Night / Other', start: 22, end: 23, isOther: true }
  ];

  const slotData = slots.map(slot => ({
    ...slot,
    txnCount: 0,
    unitsDispensed: 0,
    totalAmount: 0,
    transactions: [],
    medMap: {}
  }));

  allTxns.forEach(t => {
    const h = extractHourFromTxn(t);
    let matched = slotData.find(s => !s.isOther && h >= s.start && h <= s.end);
    if (!matched) {
      matched = slotData[slotData.length - 1]; // Other
    }

    matched.txnCount += 1;
    matched.totalAmount += Number(t.netTotal || 0);
    matched.transactions.push(t);

    if (Array.isArray(t.items)) {
      t.items.forEach(item => {
        const q = Number(item.qty || 0);
        matched.unitsDispensed += q;
        const medName = item.actualSuppliedName || item.name || 'Medicine';
        matched.medMap[medName] = (matched.medMap[medName] || 0) + q;
      });
    }
  });

  return slotData;
}

function renderHourlyTabHtml(allTxns) {
  const hourlySlots = computeHourlyInOutData(allTxns);
  const totalVolume = hourlySlots.reduce((acc, s) => acc + s.unitsDispensed, 0);
  const totalAmount = hourlySlots.reduce((acc, s) => acc + s.totalAmount, 0);
  const totalTxns = hourlySlots.reduce((acc, s) => acc + s.txnCount, 0);

  // Find peak hour slot
  const peakSlot = [...hourlySlots].sort((a, b) => b.totalAmount - a.totalAmount)[0] || hourlySlots[0];
  const maxSlotAmount = Math.max(...hourlySlots.map(s => s.totalAmount), 100);

  return `
    <!-- Hourly KPI Header Cards -->
    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 1rem; margin-bottom: 1.5rem;">
      <div class="card" style="margin-bottom: 0; padding: 1.1rem 1.25rem; border-left: 4px solid var(--primary);">
        <div style="font-size: 0.74rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase;">Total In - Out Volume</div>
        <div style="font-size: 1.6rem; font-weight: 900; color: var(--brand-charcoal); margin: 0.2rem 0;">${totalVolume} units</div>
        <div style="font-size: 0.75rem; color: var(--text-muted);">${totalTxns} total customer stock-out orders</div>
      </div>

      <div class="card" style="margin-bottom: 0; padding: 1.1rem 1.25rem; border-left: 4px solid #10b981;">
        <div style="font-size: 0.74rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase;">Total Dispensed Value</div>
        <div style="font-size: 1.6rem; font-weight: 900; color: #047857; margin: 0.2rem 0;">₱${totalAmount.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
        <div style="font-size: 0.75rem; color: var(--text-muted);">Across operating store hours</div>
      </div>

      <div class="card" style="margin-bottom: 0; padding: 1.1rem 1.25rem; border-left: 4px solid #f59e0b;">
        <div style="font-size: 0.74rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase;">Peak Activity Interval</div>
        <div style="font-size: 1.3rem; font-weight: 900; color: #b45309; margin: 0.35rem 0 0.2rem 0;">${peakSlot.label}</div>
        <div style="font-size: 0.75rem; color: var(--text-muted);">₱${fmtMoney(peakSlot.totalAmount)} (${peakSlot.unitsDispensed} units)</div>
      </div>
    </div>

    <!-- Hourly Distribution Bar Visualizer Card -->
    <div class="card" style="padding: 1.5rem; margin-bottom: 1.5rem;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.25rem; flex-wrap: wrap; gap: 0.5rem;">
        <div>
          <h4 style="margin: 0; font-size: 1.05rem; font-weight: 800; color: var(--brand-charcoal);">
            Hourly Stock Out Velocity & Sales
          </h4>
          <p style="margin: 0; font-size: 0.76rem; color: var(--text-muted);">
            Hourly load distribution across dispensary counter
          </p>
        </div>
        <span style="font-size: 0.74rem; background: var(--bg-muted); padding: 4px 10px; border-radius: 9999px; font-weight: 600; color: var(--text-muted);">
          2-Hour Windows
        </span>
      </div>

      <!-- Custom SVG / CSS Bar Chart for Hourly Performance -->
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(80px, 1fr)); gap: 0.75rem; align-items: flex-end; height: 180px; padding: 1rem 0; border-bottom: 1px solid var(--border-color);">
        ${hourlySlots.map(s => {
    const pct = Math.round((s.totalAmount / maxSlotAmount) * 100);
    return `
            <div style="display: flex; flex-direction: column; align-items: center; height: 100%; justify-content: flex-end; gap: 6px;">
              <div style="font-size: 0.7rem; font-weight: 700; color: var(--text-main);">${s.totalAmount > 0 ? `₱${Math.round(s.totalAmount)}` : ''}</div>
              <div style="width: 100%; max-width: 42px; height: ${Math.max(pct, 4)}%; background: ${s === peakSlot && s.totalAmount > 0 ? 'linear-gradient(180deg, #f59e0b 0%, #d97706 100%)' : 'linear-gradient(180deg, var(--primary) 0%, var(--primary-dark) 100%)'}; border-radius: 4px 4px 0 0; transition: height 0.3s ease;" title="${s.label}: ₱${fmtMoney(s.totalAmount)} (${s.unitsDispensed} units)"></div>
              <div style="font-size: 0.68rem; color: var(--text-muted); font-weight: 600; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; width: 100%;">
                ${s.label.split(' - ')[0]}
              </div>
            </div>
          `;
  }).join('')}
      </div>
    </div>

    <!-- Hourly Breakdown Data Table -->
    <div style="background: var(--bg-card); border: 1px solid var(--border-color); border-radius: var(--radius-md); box-shadow: var(--shadow-sm); overflow: hidden; margin-bottom: 1.5rem;">
      <div style="padding: 1rem 1.25rem; border-bottom: 1px solid var(--border-color); background: var(--bg-subtle); display: flex; justify-content: space-between; align-items: center;">
        <h4 style="margin: 0; font-size: 0.95rem; font-weight: 800; color: var(--brand-charcoal);">
          Hourly Operating Table & Top Dispensed Items
        </h4>
        <span style="font-size: 0.75rem; color: var(--text-muted);">
          Breakdown of Customer Stock Deductions
        </span>
      </div>

      <div style="overflow-x: auto;">
        <table class="data-table" style="margin: 0;">
          <thead>
            <tr style="background: var(--bg-subtle); border-bottom: 2px solid var(--border-color);">
              <th style="font-weight: 700; color: var(--brand-charcoal);">Time Interval</th>
              <th style="font-weight: 700; color: var(--brand-charcoal); text-align: center;">Transactions</th>
              <th style="font-weight: 700; color: var(--brand-charcoal); text-align: center;">Units Dispensed</th>
              <th style="font-weight: 700; color: var(--brand-charcoal);">Top Dispensed Medicines in Window</th>
              <th style="font-weight: 700; color: var(--brand-charcoal); text-align: right;">Total Amount</th>
              <th style="font-weight: 700; color: var(--brand-charcoal); text-align: center;">Status</th>
            </tr>
          </thead>
          <tbody>
            ${hourlySlots.map(s => {
    const topMeds = Object.entries(s.medMap)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, qty]) => `${name} (x${qty})`)
      .join(', ');

    return `
                <tr>
                  <td style="font-weight: 700; color: var(--brand-charcoal); font-size: 0.84rem;">
                    <i data-lucide="clock" style="width: 13px; height: 13px; display: inline-block; vertical-align: middle; margin-right: 4px; color: var(--primary);"></i>
                    ${s.label}
                  </td>
                  <td style="text-align: center; font-weight: 600; color: var(--text-main);">
                    ${s.txnCount}
                  </td>
                  <td style="text-align: center; font-weight: 700; color: var(--primary);">
                    ${s.unitsDispensed}
                  </td>
                  <td style="font-size: 0.8rem; color: var(--text-muted); max-width: 380px;">
                    ${topMeds || '<span style="color: #cbd5e1; font-style: italic;">No items dispensed</span>'}
                  </td>
                  <td style="text-align: right; font-weight: 800; font-size: 0.92rem; color: var(--text-main);">
                    ₱${s.totalAmount.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </td>
                  <td style="text-align: center;">
                    ${s.txnCount > 0 ? `
                      <span class="badge" style="background: #ecfdf5; color: #047857; font-weight: 700; font-size: 0.72rem;">Active</span>
                    ` : `
                      <span class="badge" style="background: var(--bg-muted); color: var(--text-light); font-size: 0.72rem;">Quiet</span>
                    `}
                  </td>
                </tr>
              `;
  }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// Compute Daily Aggregations (excludes Refunded, uses Asia/Manila date & shared COGS helper)
function computeDailyInOutData(allTxns) {
  const dayMap = {};
  const store = window.pharmacyStore;
  const itemsLookup = store ? new Map(store.getItems().map(i => [i.id, i])) : new Map();

  allTxns.forEach(t => {
    if (t.status === 'Refunded') return;
    const rawDate = (t.date ? String(t.date).slice(0, 10) : '') || (store ? store.getManilaDateStr() : '');
    if (!dayMap[rawDate]) {
      dayMap[rawDate] = {
        date: rawDate,
        txnCount: 0,
        unitsDispensed: 0,
        totalSales: 0,
        totalBudget: 0,
        totalCogs: 0,
        barangays: new Set(),
        medMap: {}
      };
    }

    const dObj = dayMap[rawDate];
    dObj.txnCount += 1;
    dObj.totalSales += Number(t.netTotal || 0);
    dObj.totalBudget += Number(t.budget || 0);
    if (t.barangay) dObj.barangays.add(t.barangay);

    if (Array.isArray(t.items)) {
      t.items.forEach(item => {
        const q = Number(item.qty || 0);
        dObj.unitsDispensed += q;
        const unitCost = store ? store.getItemCostForSale(item, itemsLookup) : Number(item.unitPrice || 0);
        dObj.totalCogs += unitCost * q;
        const medName = item.actualSuppliedName || item.name || 'Medicine';
        dObj.medMap[medName] = (dObj.medMap[medName] || 0) + q;
      });
    }
  });

  // Sort dates descending (newest day first)
  return Object.values(dayMap).sort((a, b) => b.date.localeCompare(a.date));
}

function renderDailyTabHtml(allTxns) {
  return renderDailyInOutViewHtml(computeDailyInOutData(allTxns));
}

function renderDailyInOutViewHtml(dailyData) {
  const totalDays = dailyData.length;
  const grandTotalSales = dailyData.reduce((acc, d) => acc + d.totalSales, 0);
  const grandUnits = dailyData.reduce((acc, d) => acc + d.unitsDispensed, 0);
  const avgSalesPerDay = totalDays > 0 ? (grandTotalSales / totalDays) : 0;
  const maxDailySales = Math.max(...dailyData.map(d => d.totalSales), 500);

  return `
    <!-- Daily KPI Cards -->
    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 1rem; margin-bottom: 1.5rem;">
      <div class="card" style="margin-bottom: 0; padding: 1.1rem 1.25rem; border-left: 4px solid var(--primary);">
        <div style="font-size: 0.74rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase;">Active Days Recorded</div>
        <div style="font-size: 1.6rem; font-weight: 900; color: var(--brand-charcoal); margin: 0.2rem 0;">${totalDays} Days</div>
        <div style="font-size: 0.75rem; color: var(--text-muted);">Historical daily logs available</div>
      </div>

      <div class="card" style="margin-bottom: 0; padding: 1.1rem 1.25rem; border-left: 4px solid #10b981;">
        <div style="font-size: 0.74rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase;">Total Dispensed Value</div>
        <div style="font-size: 1.6rem; font-weight: 900; color: #047857; margin: 0.2rem 0;">₱${grandTotalSales.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
        <div style="font-size: 0.75rem; color: var(--text-muted);">${grandUnits} total medicines issued</div>
      </div>

      <div class="card" style="margin-bottom: 0; padding: 1.1rem 1.25rem; border-left: 4px solid #f59e0b;">
        <div style="font-size: 0.74rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase;">Daily Average Sales</div>
        <div style="font-size: 1.6rem; font-weight: 900; color: #b45309; margin: 0.2rem 0;">₱${avgSalesPerDay.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
        <div style="font-size: 0.75rem; color: var(--text-muted);">Per active business day</div>
      </div>
    </div>

    <!-- Daily Trend Visual Bar -->
    ${totalDays > 0 ? `
      <div class="card" style="padding: 1.5rem; margin-bottom: 1.5rem;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem;">
          <div>
            <h4 style="margin: 0; font-size: 1.05rem; font-weight: 800; color: var(--brand-charcoal);">Daily Stock Out Revenue Curve</h4>
            <p style="margin: 0; font-size: 0.76rem; color: var(--text-muted);">Daily total sales value comparison</p>
          </div>
          <span style="font-size: 0.72rem; color: var(--text-muted); font-weight: 600;">Last ${Math.min(totalDays, 14)} Days</span>
        </div>

        <div style="display: flex; gap: 0.75rem; align-items: flex-end; height: 160px; overflow-x: auto; padding-bottom: 0.5rem;">
          ${dailyData.slice(0, 14).reverse().map(d => {
    const pct = Math.round((d.totalSales / maxDailySales) * 100);
    return `
              <div style="flex: 1; min-width: 45px; display: flex; flex-direction: column; align-items: center; height: 100%; justify-content: flex-end; gap: 4px;">
                <span style="font-size: 0.68rem; font-weight: 700; color: var(--text-main);">₱${Math.round(d.totalSales)}</span>
                <div style="width: 100%; max-width: 36px; height: ${Math.max(pct, 6)}%; background: linear-gradient(180deg, #028090 0%, #004e64 100%); border-radius: 4px 4px 0 0;" title="${d.date}: ₱${fmtMoney(d.totalSales)} (${d.unitsDispensed} units)"></div>
                <span style="font-size: 0.68rem; color: var(--text-muted); font-weight: 600; white-space: nowrap;">${formatDateMMDDYY(d.date).slice(0, 5)}</span>
              </div>
            `;
  }).join('')}
        </div>
      </div>
    ` : ''}

    <!-- Daily Aggregation Table -->
    <div style="background: var(--bg-card); border: 1px solid var(--border-color); border-radius: var(--radius-md); box-shadow: var(--shadow-sm); overflow: hidden; margin-bottom: 1.5rem;">
      <div style="padding: 1rem 1.25rem; border-bottom: 1px solid var(--border-color); background: var(--bg-subtle); display: flex; justify-content: space-between; align-items: center;">
        <h4 style="margin: 0; font-size: 0.95rem; font-weight: 800; color: var(--brand-charcoal);">
          Daily Transaction & Dispensing Log Book
        </h4>
        <span style="font-size: 0.75rem; color: var(--text-muted);">
          Grouped by Date
        </span>
      </div>

      <div style="overflow-x: auto;">
        <table class="data-table" style="margin: 0;">
          <thead>
            <tr style="background: var(--bg-subtle); border-bottom: 2px solid var(--border-color);">
              <th style="font-weight: 700; color: var(--brand-charcoal);">Date</th>
              <th style="font-weight: 700; color: var(--brand-charcoal); text-align: center;">Transactions</th>
              <th style="font-weight: 700; color: var(--brand-charcoal); text-align: center;">Units Dispensed</th>
              <th style="font-weight: 700; color: var(--brand-charcoal);">Top Product Movements</th>
              <th style="font-weight: 700; color: var(--brand-charcoal); text-align: right;">Total Sales (₱)</th>
              <th style="font-weight: 700; color: var(--brand-charcoal); text-align: right;">Gross Profit (₱)</th>
            </tr>
          </thead>
          <tbody>
            ${totalDays === 0 ? `
              <tr>
                <td colspan="6" style="text-align: center; padding: 2.5rem; color: var(--text-muted);">
                  No daily transaction data recorded yet.
                </td>
              </tr>
            ` : dailyData.map(d => {
    const topMeds = Object.entries(d.medMap)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, qty]) => `${name} (x${qty})`)
      .join(', ');
    const gp = d.totalSales - d.totalCogs;

    return `
                <tr>
                  <td>
                    <div style="font-weight: 700; color: var(--brand-charcoal); font-size: 0.86rem;">
                      ${formatDateMMDDYY(d.date)}
                    </div>
                    <div style="font-size: 0.72rem; color: var(--text-muted); font-family: monospace;">
                      ${d.date}
                    </div>
                  </td>
                  <td style="text-align: center; font-weight: 600; color: var(--text-main);">
                    ${d.txnCount}
                  </td>
                  <td style="text-align: center; font-weight: 700; color: var(--primary);">
                    ${d.unitsDispensed}
                  </td>
                  <td style="font-size: 0.8rem; color: var(--text-muted); max-width: 320px;">
                    ${topMeds || '—'}
                  </td>
                  <td style="text-align: right; font-weight: 800; font-size: 0.94rem; color: var(--text-main);">
                    ₱${d.totalSales.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </td>
                  <td style="text-align: right; font-weight: 700; font-size: 0.88rem; color: ${gp >= 0 ? '#047857' : '#dc2626'};">
                    ₱${gp.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </td>
                </tr>
              `;
  }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// Compute Monthly Aggregations (excludes Refunded, uses Asia/Manila date & shared COGS helper)
function computeMonthlyInOutData(allTxns) {
  const monthMap = {};
  const store = window.pharmacyStore;
  const itemsLookup = store ? new Map(store.getItems().map(i => [i.id, i])) : new Map();

  allTxns.forEach(t => {
    if (t.status === 'Refunded') return;
    const rawDate = (t.date ? String(t.date).slice(0, 10) : '') || (store ? store.getManilaDateStr() : '');
    const ym = rawDate.length >= 7 ? rawDate.slice(0, 7) : '2026-10';
    if (!monthMap[ym]) {
      const [year, month] = ym.split('-');
      const monthDate = new Date(Date.UTC(parseInt(year, 10), parseInt(month, 10) - 1, 1));
      const label = monthDate.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });
      monthMap[ym] = {
        ym,
        label,
        txnCount: 0,
        unitsDispensed: 0,
        totalSales: 0,
        totalCogs: 0,
        medMap: {}
      };
    }

    const mObj = monthMap[ym];
    mObj.txnCount += 1;
    mObj.totalSales += Number(t.netTotal || 0);

    if (Array.isArray(t.items)) {
      t.items.forEach(item => {
        const q = Number(item.qty || 0);
        mObj.unitsDispensed += q;
        const unitCost = store ? store.getItemCostForSale(item, itemsLookup) : Number(item.unitPrice || 0);
        mObj.totalCogs += unitCost * q;
        const medName = item.actualSuppliedName || item.name || 'Medicine';
        mObj.medMap[medName] = (mObj.medMap[medName] || 0) + q;
      });
    }
  });

  return Object.values(monthMap).sort((a, b) => b.ym.localeCompare(a.ym));
}

function renderMonthlyTabHtml(allTxns) {
  const monthlyData = computeMonthlyInOutData(allTxns);
  const totalMonths = monthlyData.length;
  const grandTotalSales = monthlyData.reduce((acc, m) => acc + m.totalSales, 0);
  const grandUnits = monthlyData.reduce((acc, m) => acc + m.unitsDispensed, 0);
  const maxMonthSales = Math.max(...monthlyData.map(m => m.totalSales), 1000);

  return `
    <!-- Monthly KPI Cards -->
    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 1rem; margin-bottom: 1.5rem;">
      <div class="card" style="margin-bottom: 0; padding: 1.1rem 1.25rem; border-left: 4px solid var(--primary);">
        <div style="font-size: 0.74rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase;">Logged Months</div>
        <div style="font-size: 1.6rem; font-weight: 900; color: var(--brand-charcoal); margin: 0.2rem 0;">${totalMonths} Month${totalMonths === 1 ? '' : 's'}</div>
        <div style="font-size: 0.75rem; color: var(--text-muted);">Dispensing historical periods</div>
      </div>

      <div class="card" style="margin-bottom: 0; padding: 1.1rem 1.25rem; border-left: 4px solid #10b981;">
        <div style="font-size: 0.74rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase;">Total Cumulative Revenue</div>
        <div style="font-size: 1.6rem; font-weight: 900; color: #047857; margin: 0.2rem 0;">₱${grandTotalSales.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
        <div style="font-size: 0.75rem; color: var(--text-muted);">${grandUnits} total units deducted from inventory</div>
      </div>

      <div class="card" style="margin-bottom: 0; padding: 1.1rem 1.25rem; border-left: 4px solid #f59e0b;">
        <div style="font-size: 0.74rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase;">Total In - Out Orders</div>
        <div style="font-size: 1.6rem; font-weight: 900; color: #b45309; margin: 0.2rem 0;">${allTxns.length} Orders</div>
        <div style="font-size: 0.75rem; color: var(--text-muted);">Completed transactions recorded</div>
      </div>
    </div>

    <!-- Monthly Visual Progress Comparison -->
    ${totalMonths > 0 ? `
      <div class="card" style="padding: 1.5rem; margin-bottom: 1.5rem;">
        <h4 style="margin: 0 0 1rem 0; font-size: 1.05rem; font-weight: 800; color: var(--brand-charcoal);">
          Monthly Revenue & Volume Performance
        </h4>
        <div style="display: flex; flex-direction: column; gap: 1rem;">
          ${monthlyData.map(m => {
    const pct = Math.round((m.totalSales / maxMonthSales) * 100);
    return `
              <div>
                <div style="display: flex; justify-content: space-between; font-size: 0.84rem; font-weight: 700; margin-bottom: 0.35rem;">
                  <span style="color: var(--brand-charcoal);">${m.label} (${m.txnCount} orders)</span>
                  <span style="color: var(--primary);">₱${m.totalSales.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} • ${m.unitsDispensed} units</span>
                </div>
                <div style="width: 100%; height: 12px; background: var(--bg-muted); border-radius: 9999px; overflow: hidden;">
                  <div style="width: ${Math.max(pct, 5)}%; height: 100%; background: linear-gradient(90deg, #028090 0%, #00a896 100%); border-radius: 9999px;"></div>
                </div>
              </div>
            `;
  }).join('')}
        </div>
      </div>
    ` : ''}

    <!-- Monthly Summary Table -->
    <div style="background: var(--bg-card); border: 1px solid var(--border-color); border-radius: var(--radius-md); box-shadow: var(--shadow-sm); overflow: hidden; margin-bottom: 1.5rem;">
      <div style="padding: 1rem 1.25rem; border-bottom: 1px solid var(--border-color); background: var(--bg-subtle); display: flex; justify-content: space-between; align-items: center;">
        <h4 style="margin: 0; font-size: 0.95rem; font-weight: 800; color: var(--brand-charcoal);">
          Monthly Summary Book
        </h4>
        <span style="font-size: 0.75rem; color: var(--text-muted);">
          Calendar Year & Month Records
        </span>
      </div>

      <div style="overflow-x: auto;">
        <table class="data-table" style="margin: 0;">
          <thead>
            <tr style="background: var(--bg-subtle); border-bottom: 2px solid var(--border-color);">
              <th style="font-weight: 700; color: var(--brand-charcoal);">Month / Year</th>
              <th style="font-weight: 700; color: var(--brand-charcoal); text-align: center;">Transactions</th>
              <th style="font-weight: 700; color: var(--brand-charcoal); text-align: center;">Units Dispensed</th>
              <th style="font-weight: 700; color: var(--brand-charcoal);">Top Product Movements</th>
              <th style="font-weight: 700; color: var(--brand-charcoal); text-align: right;">Total Sales (₱)</th>
              <th style="font-weight: 700; color: var(--brand-charcoal); text-align: right;">Gross Profit (₱)</th>
            </tr>
          </thead>
          <tbody>
            ${totalMonths === 0 ? `
              <tr>
                <td colspan="6" style="text-align: center; padding: 2.5rem; color: var(--text-muted);">
                  No monthly transaction data available yet.
                </td>
              </tr>
            ` : monthlyData.map(m => {
    const topMeds = Object.entries(m.medMap)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, qty]) => `${name} (x${qty})`)
      .join(', ');
    const gp = m.totalSales - m.totalCogs;

    return `
                <tr>
                  <td style="font-weight: 800; color: var(--brand-charcoal); font-size: 0.88rem;">
                    ${m.label}
                  </td>
                  <td style="text-align: center; font-weight: 600; color: var(--text-main);">
                    ${m.txnCount}
                  </td>
                  <td style="text-align: center; font-weight: 700; color: var(--primary);">
                    ${m.unitsDispensed}
                  </td>
                  <td style="font-size: 0.8rem; color: var(--text-muted); max-width: 320px;">
                    ${topMeds || '—'}
                  </td>
                  <td style="text-align: right; font-weight: 800; font-size: 0.94rem; color: var(--text-main);">
                    ₱${m.totalSales.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </td>
                  <td style="text-align: right; font-weight: 700; font-size: 0.88rem; color: #047857;">
                    ₱${gp.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </td>
                </tr>
              `;
  }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}
