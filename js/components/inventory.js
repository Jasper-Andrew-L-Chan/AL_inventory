/**
 * Inventory View Component
 * Matches Image 2 layout with Philippine Pharmacy specific fields:
 * Generic Names, Batch/Lot Numbers, Expiration Dates, Rx Classification, and Stock Movements.
 * Features:
 * - Quick selection via Shift + Click (or Checkbox) with visual row highlight
 * - Edit and Delete buttons on each row
 * - Confirmation modal/prompt before permanent deletion
 * - Bulk actions (Delete Selected, Edit Selected)
 */

let inventorySearchQuery = '';
let inventoryCategoryFilter = 'ALL'; // 'ALL' | 'Branded' | 'Generic' | 'Flagged'
let inventoryCurrentTab = 'inventory';
let selectedInventoryItemIds = new Set();
let lastClickedItemId = null;
let inventoryCurrentPage = 1;
let inventoryPageSize = 50; // High performance chunking for smooth rendering on any PC
let searchDebounceTimer = null;

function parseIsoExpiryDate(expiryStr) {
  if (!expiryStr || typeof expiryStr !== 'string') return null;
  const s = expiryStr.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00');
  return isNaN(d.getTime()) ? null : d;
}

/** 2027-05-31 -> 05/2027 (the pharmacy writes expiry as month/year). */
function formatExpiryMonthYear(value) {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(String(value || '').trim());
  return m ? m[2] + '/' + m[1] : String(value || '');
}

function renderInventoryView(container) {
  const items = window.pharmacyStore.getItems();
  const brandedCount = items.filter(i => (i.category || '').toLowerCase() === 'branded').length;
  const genericCount = items.filter(i => (i.category || '').toLowerCase() === 'generic').length;
  const flaggedCount = items.filter(i => Array.isArray(i.flags) && i.flags.length > 0).length;

  const now = new Date();
  const in90Days = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

  const lowStockItems = items.filter(i => (Number(i.currentStock) || 0) <= (Number(i.reorderLevel) || 10));
  const expiringItems = items.filter(i => {
    const exp = parseIsoExpiryDate(i.expiryDate);
    return exp !== null && exp <= in90Days;
  });

  // Get filtered and sorted items (in-stock alphabetical A-Z first, out-of-stock alphabetical A-Z at bottom)
  const displayedItems = getFilteredInventoryItems();

  const totalStockCount = items.reduce((acc, curr) => acc + (Number(curr.currentStock) || 0), 0);
  const selectedCount = selectedInventoryItemIds.size;
  const allFilteredSelected = displayedItems.length > 0 && displayedItems.every(i => selectedInventoryItemIds.has(i.id));

  container.innerHTML = `
    <!-- Top Subtabs Bar -->
    <div class="subtabs-bar">
      <button class="subtab-btn ${inventoryCurrentTab === 'inventory' ? 'active' : ''}" onclick="switchInventoryTab('inventory')">
        INVENTORY (${items.length.toLocaleString()})
      </button>
      <button class="subtab-btn ${inventoryCurrentTab === 'expiry-alerts' ? 'active' : ''}" onclick="switchInventoryTab('expiry-alerts')" style="display: inline-flex; align-items: center; gap: 6px;">
        <i data-lucide="alert-triangle" style="width: 14px; height: 14px; color: ${lowStockItems.length + expiringItems.length > 0 ? '#ef4444' : 'inherit'};"></i>
        <span>BATCH EXPIRY & REORDER ALERTS</span>
        <span style="background: ${lowStockItems.length + expiringItems.length > 0 ? '#fee2e2' : '#f1f5f9'}; color: ${lowStockItems.length + expiringItems.length > 0 ? '#dc2626' : 'var(--text-muted)'}; padding: 1px 7px; border-radius: 9999px; font-weight: 800; font-size: 0.72rem;">
          ${lowStockItems.length + expiringItems.length}
        </span>
      </button>
    </div>

    <!-- Inventory Stock & Alert KPI Summary Banner -->
    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 1rem; margin-bottom: 1.25rem;">
      <!-- Total Medicines In Stock Box -->
      <div class="card" onclick="setInventoryCategoryFilter('ALL')" style="margin-bottom: 0; padding: 1rem 1.25rem; border-left: 4px solid var(--primary); background: #f0fdfa; cursor: pointer; transition: transform 0.15s ease;">
        <div style="display: flex; justify-content: space-between; align-items: flex-start;">
          <div>
            <div style="font-size: 0.75rem; font-weight: 700; color: var(--primary); text-transform: uppercase; letter-spacing: 0.04em; display: flex; align-items: center; gap: 5px;">
              <i data-lucide="package-check" style="width: 15px; height: 15px;"></i> Total Inventory Records
            </div>
            <div style="font-size: 1.6rem; font-weight: 900; color: var(--primary); margin: 0.2rem 0;">
              ${items.length.toLocaleString()} <span style="font-size: 0.85rem; font-weight: 600; color: var(--text-muted);">(${items.filter(i => (Number(i.currentStock) || 0) > 0).length.toLocaleString()} in stock)</span>
            </div>
            <div style="font-size: 0.73rem; color: var(--text-muted);">
              <strong>${brandedCount.toLocaleString()}</strong> Branded &bull; <strong>${genericCount.toLocaleString()}</strong> Generic &bull; <strong>${totalStockCount.toLocaleString()}</strong> total units
            </div>
          </div>
          <span style="font-size: 0.7rem; font-weight: 700; background: rgba(2, 128, 144, 0.12); color: var(--primary); padding: 2px 8px; border-radius: 9999px;">
            Verified
          </span>
        </div>
      </div>

      <!-- Branded vs Generic Breakdown Box -->
      <div class="card" onclick="setInventoryCategoryFilter(inventoryCategoryFilter === 'Branded' ? 'Generic' : 'Branded')" style="margin-bottom: 0; padding: 1rem 1.25rem; border-left: 4px solid #2563eb; background: #eff6ff; cursor: pointer; transition: transform 0.15s ease;">
        <div style="display: flex; justify-content: space-between; align-items: flex-start;">
          <div>
            <div style="font-size: 0.75rem; font-weight: 700; color: #1d4ed8; text-transform: uppercase; letter-spacing: 0.04em; display: flex; align-items: center; gap: 5px;">
              <i data-lucide="layers" style="width: 15px; height: 15px;"></i> Branded &amp; Generic Categories
            </div>
            <div style="font-size: 1.35rem; font-weight: 900; color: #1e40af; margin: 0.25rem 0;">
              ${brandedCount.toLocaleString()} Branded / ${genericCount.toLocaleString()} Generic
            </div>
            <div style="font-size: 0.73rem; color: var(--text-muted);">
              Click to toggle between Branded &amp; Generic sheets
            </div>
          </div>
          <span style="font-size: 0.7rem; font-weight: 700; background: #dbeafe; color: #1d4ed8; padding: 2px 8px; border-radius: 9999px;">
            2 Sheets
          </span>
        </div>
      </div>

      <!-- Flagged For Review Box -->
      <div class="card" onclick="setInventoryCategoryFilter('Flagged')" style="margin-bottom: 0; padding: 1rem 1.25rem; border-left: 4px solid #f59e0b; background: #fffdfa; cursor: pointer; transition: transform 0.15s ease;">
        <div style="display: flex; justify-content: space-between; align-items: flex-start;">
          <div>
            <div style="font-size: 0.75rem; font-weight: 700; color: #b45309; text-transform: uppercase; letter-spacing: 0.04em; display: flex; align-items: center; gap: 5px;">
              <i data-lucide="flag" style="width: 15px; height: 15px;"></i> Flagged For Review
            </div>
            <div style="font-size: 1.6rem; font-weight: 900; color: #d97706; margin: 0.2rem 0;">
              ${flaggedCount.toLocaleString()}
            </div>
            <div style="font-size: 0.73rem; color: var(--text-muted);">
              Blank fields, #DIV/0! errors, or non-standard expiry dates preserved as-is
            </div>
          </div>
          <span style="font-size: 0.7rem; font-weight: 700; background: #fef3c7; color: #b45309; padding: 2px 8px; border-radius: 9999px;">
            Review
          </span>
        </div>
      </div>
    </div>

    <!-- Top Action Buttons -->
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.25rem; flex-wrap: wrap; gap: 0.75rem;">
      <div style="display: flex; gap: 0.75rem;">
        <button onclick="document.getElementById('inventoryImportFileInput').click()" class="btn-primary" style="background: var(--brand-charcoal); display: flex; align-items: center; gap: 0.5rem; box-shadow: none;">
          <i data-lucide="file-spreadsheet" style="width: 15px; height: 15px;"></i>
          <span>Import Inventory (.xlsx, .csv)</span>
        </button>
        <input type="file" id="inventoryImportFileInput" accept=".xlsx,.xls,.csv" style="display: none;" onchange="handleInventoryFileSelect(event)" />

        <button onclick="downloadStocksAndPrices()" class="btn-primary" style="display: flex; align-items: center; gap: 0.5rem;">
          <i data-lucide="download" style="width: 15px; height: 15px;"></i>
          <span>Download Stocks &amp; Prices</span>
        </button>

        <button onclick="exportInventoryToCSV()" class="btn-outline" style="display: flex; align-items: center; gap: 0.5rem;">
          <i data-lucide="download" style="width: 15px; height: 15px;"></i>
          <span>Export Stock CSV</span>
        </button>
      </div>

      <div style="display: flex; gap: 0.5rem; flex-wrap: wrap;">
        ${items.length > 0 ? `
          <button onclick="confirmClearAllInventory()" class="btn-outline" style="color: #dc2626; border-color: #fca5a5; display: flex; align-items: center; gap: 0.4rem;" title="Remove all medicines from inventory to start fresh">
            <i data-lucide="trash-2" style="width: 15px; height: 15px;"></i>
            <span>Clear All Meds</span>
          </button>
        ` : ''}
        <button onclick="openAddMedicineModal()" class="btn-primary" style="background: var(--primary); display: flex; align-items: center; gap: 0.4rem;">
          <i data-lucide="plus" style="width: 15px; height: 15px;"></i>
          <span>Detailed Medicine / Batch Form</span>
        </button>
      </div>
    </div>

    <!-- Quick Add Medicine Bar -->
    <div class="quick-add-bar">
      <div class="quick-add-title">CREATE MEDICINE / PRODUCT QUICK ENTRY</div>
      <form id="quickAddForm" onsubmit="handleQuickAdd(event)" class="quick-add-fields">
        <input type="text" id="quickBrandName" placeholder="BRAND / DRUG NAME (ex. Biogesic)" class="form-input" style="min-width: 200px;" required />
        <input type="text" id="quickGenericName" placeholder="GENERIC NAME (ex. Paracetamol)" class="form-input" style="min-width: 200px;" required />
        <input type="text" id="quickUnit" placeholder="UNIT (pcs, capsule, bottle, box)" class="form-input" style="width: 150px;" required />
        <input type="number" id="quickQty" placeholder="QTY IN STOCK" class="form-input" style="width: 120px;" min="0" required />
        <input type="number" id="quickPrice" placeholder="PRICE ₱" class="form-input" style="width: 100px;" step="0.25" min="0" required />
        <button type="submit" class="btn-primary" style="background: var(--primary); padding: 0.55rem 1.2rem;">
          Add Medicine
        </button>
      </form>
    </div>

    <!-- Selection Helper Banner Container -->
    <div id="selectionBannerContainer">
      ${selectedCount > 0 ? `
        <div id="inventorySelectionBanner" class="selected-count-banner">
          <div style="display: flex; align-items: center; gap: 0.75rem;">
            <span style="display: inline-flex; align-items: center; gap: 6px;"><i data-lucide="check" style="width: 14px; height: 14px;"></i> <strong>${selectedCount}</strong> item${selectedCount > 1 ? 's' : ''} selected</span>
            <span style="font-size: 0.75rem; color: var(--text-muted); font-weight: normal;">(Tip: Hold <strong>Shift</strong> and click another row to select a group)</span>
          </div>
          <div style="display: flex; align-items: center; gap: 0.5rem;">
            ${selectedCount === 1 ? `
              <button onclick="editFirstSelected()" class="btn-action-edit" style="display: inline-flex; align-items: center; gap: 4px;">
                <i data-lucide="edit-3" style="width: 14px; height: 14px;"></i> Edit Selected
              </button>
            ` : ''}
            <button onclick="deleteSelectedItems()" class="btn-action-delete" style="display: inline-flex; align-items: center; gap: 4px;">
              <i data-lucide="trash-2" style="width: 14px; height: 14px;"></i> Delete Selected (${selectedCount})
            </button>
            <button onclick="clearItemSelection()" class="btn-outline" style="padding: 2px 8px; font-size: 0.75rem;">
              Deselect All
            </button>
          </div>
        </div>
      ` : ''}
    </div>

    <!-- Search Toolbar with Category Filters and Stock Pill -->
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.75rem; flex-wrap: wrap; gap: 0.75rem;">
      <div style="display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap;">
        <input 
          type="text" 
          id="inventorySearchInput"
          placeholder="Search generic, brand, dosage, company, or lot #..." 
          value="${inventorySearchQuery}" 
          oninput="handleInventorySearch(this.value)" 
          class="form-input" 
          style="width: 290px; padding: 0.5rem 0.85rem;"
        />
        <!-- Category Filter Pills (All / Branded / Generic / Flagged) -->
        <div style="display: inline-flex; align-items: center; gap: 0.35rem; background: var(--bg-muted); padding: 3px; border-radius: 8px; border: 1px solid var(--border-color);">
          <button type="button" onclick="setInventoryCategoryFilter('ALL')" style="border: none; padding: 5px 10px; border-radius: 6px; font-size: 0.76rem; font-weight: 700; cursor: pointer; background: ${inventoryCategoryFilter === 'ALL' ? 'var(--primary)' : 'transparent'}; color: ${inventoryCategoryFilter === 'ALL' ? '#fff' : '#475569'};">
            All (${items.length.toLocaleString()})
          </button>
          <button type="button" onclick="setInventoryCategoryFilter('Branded')" style="border: none; padding: 5px 10px; border-radius: 6px; font-size: 0.76rem; font-weight: 700; cursor: pointer; background: ${inventoryCategoryFilter === 'Branded' ? '#2563eb' : 'transparent'}; color: ${inventoryCategoryFilter === 'Branded' ? '#fff' : '#1e40af'};">
            Branded (${brandedCount.toLocaleString()})
          </button>
          <button type="button" onclick="setInventoryCategoryFilter('Generic')" style="border: none; padding: 5px 10px; border-radius: 6px; font-size: 0.76rem; font-weight: 700; cursor: pointer; background: ${inventoryCategoryFilter === 'Generic' ? '#059669' : 'transparent'}; color: ${inventoryCategoryFilter === 'Generic' ? '#fff' : '#065f46'};">
            Generic (${genericCount.toLocaleString()})
          </button>
          <button type="button" onclick="setInventoryCategoryFilter('Flagged')" title="Show records with blank fields, #DIV/0! errors, or non-standard expiry dates flagged for review" style="border: none; padding: 5px 10px; border-radius: 6px; font-size: 0.76rem; font-weight: 700; cursor: pointer; background: ${inventoryCategoryFilter === 'Flagged' ? '#d97706' : 'transparent'}; color: ${inventoryCategoryFilter === 'Flagged' ? '#fff' : '#b45309'};">
            ⚠ Flagged (${flaggedCount.toLocaleString()})
          </button>
        </div>
      </div>

      <div style="display: flex; align-items: center; gap: 0.85rem; flex-wrap: wrap;">
        ${inventoryCurrentTab === 'expiry-alerts' ? `
          <button onclick="switchInventoryTab('inventory')" class="btn-outline" style="font-size: 0.75rem; padding: 3px 8px;">
            View All Inventory (${items.length.toLocaleString()})
          </button>
        ` : ''}

        <!-- Total medicines count and Shift Status badge -->
        <div style="background: rgba(2, 128, 144, 0.1); border: 1px solid rgba(2, 128, 144, 0.25); color: var(--primary); padding: 0.35rem 0.75rem; border-radius: var(--radius-sm); font-size: 0.75rem; font-weight: 700; display: flex; align-items: center; gap: 0.4rem;">
          <i data-lucide="clock" style="width: 14px; height: 14px;"></i>
          <span>Shift Window: 6:00 AM – 9:00 PM</span>
        </div>

        <div id="inventoryCountBadge" style="background: #e07a5f; color: white; padding: 0.4rem 1rem; border-radius: var(--radius-sm); font-size: 0.82rem; font-weight: 700; display: flex; align-items: center; gap: 0.5rem;">
          <i data-lucide="package" style="width: 15px; height: 15px;"></i>
          <span id="inventoryCountText">${displayedItems.length.toLocaleString()} displayed &bull; ${displayedItems.filter(i => (Number(i.currentStock) || 0) > 0).length.toLocaleString()} in stock (${displayedItems.reduce((acc, c) => acc + (Number(c.currentStock) || 0), 0).toLocaleString()} units)</span>
        </div>
      </div>
    </div>

    <!-- Compact Totals Strip: Total Unit Price, Total Net Price, Total Selling Price, Total Cong's Price -->
    <div id="inventoryPriceTotalsContainer" style="margin-bottom: 0.75rem;">
      ${renderInventoryPriceTotalsBar(displayedItems)}
    </div>

    <!-- Inventory Data Table with all 11 verified Excel fields -->
    <div class="table-container">
      <table class="data-table" id="inventoryTable">
        <thead>
          <tr>
            <th style="width: 35px; text-align: center;">
              <input type="checkbox" id="selectAllInventoryCheckbox" onchange="toggleSelectAllItems(this.checked)" ${allFilteredSelected ? 'checked' : ''} title="Select/Deselect All" />
            </th>
            <th>Generic Name, Brand Name, Dosage, Form &amp; Company</th>
            <th>Category / Source</th>
            <th>Batch / Expiry Date</th>
            <th style="text-align: right;" title="Initial Quantity / Beginning Shift Stock">Initial Qty</th>
            <th style="text-align: right;" title="Stock received / added during this shift">Added</th>
            <th style="text-align: right;" title="Stock dispensed / deducted during this shift">Deducted</th>
            <th style="text-align: right; color: var(--primary); font-weight: 700;">Current Stock</th>
            <th style="text-align: right;" title="Unit Price from Excel">Unit Price</th>
            <th style="text-align: right;" title="Net Price from Excel">Net Price</th>
            <th style="text-align: center;" title="Quantity per Box (QTY/BOX)">QTY/BOX</th>
            <th style="text-align: right;" title="Cong's Unit Price from Excel (CONGS UNIT PRICE)">Cong's Unit</th>
            <th class="cong-price-col" style="text-align: right;" title="Cong's Price (Primary Reference Price)">Cong's Price ★</th>
            <th style="text-align: center; width: 130px;">Fast Adjust</th>
            <th style="text-align: center; width: 145px;">Actions</th>
          </tr>
        </thead>
        <tbody id="inventoryTableBody">
          ${renderInventoryTableRows(displayedItems)}
        </tbody>
      </table>
      <div id="inventoryPaginationContainer">
        ${renderInventoryPaginationBar(displayedItems)}
      </div>
    </div>

    <!-- Add/Edit Medicine Modal -->
    <div id="medicineModal" class="modal-overlay">
      <div class="modal-card">
        <div class="modal-header">
          <h3 class="modal-title" id="medModalTitle">Add New Medicine</h3>
          <button onclick="closeMedicineModal()" style="background: none; border: none; cursor: pointer; display: flex; align-items: center; justify-content: center;"><i data-lucide="x" style="width: 18px; height: 18px;"></i></button>
        </div>
        <form id="medDetailForm" onsubmit="handleSaveDetailedMedicine(event)">
          <div class="modal-body" style="display: grid; grid-template-columns: 1fr 1fr; gap: 1rem;">
            <input type="hidden" id="modalMedId" />
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Generic Name (RA 6675)</label>
              <input type="text" id="modalGenericName" class="form-input" placeholder="e.g. Paracetamol" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Brand Name</label>
              <input type="text" id="modalBrandName" class="form-input" placeholder="e.g. Biogesic" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Dosage</label>
              <input type="text" id="modalDosage" class="form-input" placeholder="e.g. 500MG" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Dosage Form / Unit</label>
              <input type="text" id="modalUnit" class="form-input" placeholder="e.g. TAB, CAP, SYRUP, AMP" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Category (Branded / Generic)</label>
              <select id="modalCategory" class="form-input">
                <option value="Branded">Branded</option>
                <option value="Generic">Generic</option>
                <option value="Unclassified">Unclassified</option>
                <option value="Analgesic & Antipyretic">Analgesic & Antipyretic</option>
                <option value="Antibiotics">Antibiotics</option>
                <option value="Cough & Cold">Cough & Cold</option>
                <option value="Cardiovascular">Cardiovascular</option>
                <option value="Antidiabetic">Antidiabetic</option>
                <option value="Vitamins & Supplements">Vitamins & Supplements</option>
                <option value="First Aid & Antiseptics">First Aid & Antiseptics</option>
                <option value="Respiratory">Respiratory</option>
                <option value="Medical Supplies">Medical Supplies</option>
                <option value="General Medicine">General Medicine</option>
              </select>
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Prescription Required? (Rx)</label>
              <select id="modalIsRx" class="form-input">
                <option value="false">No - Over The Counter (OTC)</option>
                <option value="true">Yes - Prescription Only (Rx)</option>
              </select>
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Unit Price (₱)</label>
              <input type="number" id="modalCostPrice" class="form-input" step="any" min="0" placeholder="0.00" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Net Price (₱)</label>
              <input type="number" id="modalNetPrice" class="form-input" step="any" min="0" placeholder="0.00" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Quantity per Box (QTY/BOX)</label>
              <input type="number" id="modalQtyPerBox" class="form-input" step="any" min="0" placeholder="0" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Selling Price (₱)</label>
              <input type="number" id="modalSellingPrice" class="form-input" step="any" min="0" placeholder="0.00" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: #0284c7; margin-bottom: 4px;">Cong's Unit Price (₱)</label>
              <input type="number" id="modalCongUnitPrice" class="form-input" step="any" min="0" placeholder="0.00" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 700; color: #0284c7; margin-bottom: 4px;">Cong's Price ★ (₱)</label>
              <input type="number" id="modalCongPrice" class="form-input" step="any" min="0" placeholder="0.00" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Company / Distributor</label>
              <input type="text" id="modalCompany" class="form-input" placeholder="e.g. ZUELLIG / ALLPMEDS" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Batch / Lot Number (FDA)</label>
              <input type="text" id="modalBatchLot" class="form-input" placeholder="e.g. LOT-BR-0001" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Expiration Date</label>
              <input type="text" id="modalExpiryDate" class="form-input" placeholder="YYYY-MM-DD or MM/YY" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Initial / Current Stock</label>
              <input type="number" id="modalQty" class="form-input" step="any" min="0" placeholder="0" />
            </div>
            <div class="input-group">
              <label style="font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-bottom: 4px;">Reorder Alert Level</label>
              <input type="number" id="modalReorder" class="form-input" min="1" placeholder="20" />
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" onclick="closeMedicineModal()" class="btn-outline">Cancel</button>
            <button type="submit" class="btn-primary">Save Medicine</button>
          </div>
        </form>
      </div>
    </div>

    <!-- Excel / CSV Import Preview & Validation Modal -->
    <div id="importPreviewModal" class="modal-overlay" style="display: none; align-items: center; justify-content: center; z-index: 10000;">
      <div class="modal-card" style="max-width: 1050px; width: 95vw; max-height: 90vh; display: flex; flex-direction: column; overflow: hidden; padding: 0;">
        <div class="modal-header" style="padding: 1.25rem 1.5rem; background: var(--bg-card); border-bottom: 1px solid var(--border-color); display: flex; justify-content: space-between; align-items: center;">
          <div style="display: flex; align-items: center; gap: 0.75rem;">
            <div style="width: 38px; height: 38px; border-radius: 8px; background: rgba(2, 128, 144, 0.12); color: var(--primary); display: flex; align-items: center; justify-content: center;">
              <i data-lucide="file-spreadsheet" style="width: 20px; height: 20px;"></i>
            </div>
            <div>
              <h3 style="margin: 0; font-size: 1.05rem; font-weight: 700; color: var(--brand-charcoal);" id="importPreviewModalTitle">Import Inventory Preview & Validation</h3>
              <p style="margin: 0; font-size: 0.75rem; color: var(--text-muted);" id="importPreviewModalSubtitle">Verify detected medicine records, columns mapping, and duplicate handling before saving</p>
            </div>
          </div>
          <button onclick="closeImportPreviewModal()" style="background: none; border: none; cursor: pointer; color: var(--text-muted); display: flex; align-items: center; justify-content: center; padding: 4px; border-radius: 4px;">
            <i data-lucide="x" style="width: 20px; height: 20px;"></i>
          </button>
        </div>

        <div class="modal-body" style="padding: 1.25rem 1.5rem; overflow-y: auto; flex: 1;">
          <!-- Validation Metrics Bar -->
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.75rem; margin-bottom: 1.25rem;">
            <div style="background: var(--bg-subtle); border: 1px solid var(--border-color); border-radius: var(--radius-sm); padding: 0.75rem 1rem;">
              <div style="font-size: 0.7rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase;">Total Detected Rows</div>
              <div style="font-size: 1.4rem; font-weight: 900; color: var(--text-main);" id="importStatTotal">0</div>
            </div>
            <div style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: var(--radius-sm); padding: 0.75rem 1rem;">
              <div style="font-size: 0.7rem; font-weight: 700; color: #166534; text-transform: uppercase;">New Medicines</div>
              <div style="font-size: 1.4rem; font-weight: 900; color: #15803d;" id="importStatNew">0</div>
            </div>
            <div style="background: #fffbeb; border: 1px solid #fde68a; border-radius: var(--radius-sm); padding: 0.75rem 1rem;">
              <div style="font-size: 0.7rem; font-weight: 700; color: #92400e; text-transform: uppercase;">Existing Duplicates</div>
              <div style="font-size: 1.4rem; font-weight: 900; color: #b45309;" id="importStatDuplicate">0</div>
            </div>
            <div style="background: #fff5f5; border: 1px solid #fed7d7; border-radius: var(--radius-sm); padding: 0.75rem 1rem;">
              <div style="font-size: 0.7rem; font-weight: 700; color: #9b2c2c; text-transform: uppercase;">Invalid / Missing Data</div>
              <div style="font-size: 1.4rem; font-weight: 900; color: #e53e3e;" id="importStatInvalid">0</div>
            </div>
            <div style="background: #fff7ed; border: 1px solid #ffedd5; border-radius: var(--radius-sm); padding: 0.75rem 1rem;" title="Rows where Cong's Price (Primary Reference Price) is missing or 0">
              <div style="font-size: 0.7rem; font-weight: 700; color: #c2410c; text-transform: uppercase;">Missing Cong's Price</div>
              <div style="font-size: 1.4rem; font-weight: 900; color: #ea580c;" id="importStatCongWarn">0</div>
            </div>
          </div>

          <!-- Duplicate Resolution Options -->
          <div style="background: #f0fdf4; border: 1px solid #86efac; border-radius: var(--radius-sm); padding: 0.85rem 1.25rem; margin-bottom: 1.25rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.75rem;">
            <div>
              <div style="font-weight: 700; font-size: 0.84rem; color: #166534; display: flex; align-items: center; gap: 5px;">
                <i data-lucide="shield-alert" style="width: 15px; height: 15px;"></i>
                <span>Inventory Entry & Duplicate Handling</span>
              </div>
              <div style="font-size: 0.75rem; color: var(--brand-charcoal); margin-top: 2px;">
                Choose how identical medicine names should be handled:
              </div>
            </div>
            <div style="display: flex; gap: 1rem; align-items: center; font-size: 0.82rem; font-weight: 600; flex-wrap: wrap;">
              <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer; color: #15803d;" title="Recommended: Preserve all medicines, different dosages, batches, and suppliers as separate inventory items">
                <input type="radio" name="duplicateAction" value="separate" checked onchange="handleDuplicateActionChange('separate')" />
                <span>Import All as Separate Entries (Recommended)</span>
              </label>
              <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer; color: #1e40af;" title="Update prices and details for existing matching records">
                <input type="radio" name="duplicateAction" value="update" onchange="handleDuplicateActionChange('update')" />
                <span>Update Existing Records</span>
              </label>
              <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer; color: #854d0e;" title="Skip medicines that already exist in inventory">
                <input type="radio" name="duplicateAction" value="skip" onchange="handleDuplicateActionChange('skip')" />
                <span>Skip Existing</span>
              </label>
            </div>
          </div>

          <!-- Safety Backup Callout -->
          <div style="font-size: 0.75rem; color: #4b5563; background: var(--bg-subtle); border: 1px dashed var(--border-strong); border-radius: 6px; padding: 0.5rem 0.75rem; margin-bottom: 1rem; display: flex; align-items: center; gap: 6px;">
            <i data-lucide="shield-check" style="width: 14px; height: 14px; color: #028090;"></i>
            <span>Safety Backup: The system will automatically create an instant snapshot of your current inventory before applying changes. Cong's Price is preserved as the primary reference price.</span>
          </div>

          <!-- Preview Table -->
          <div style="border: 1px solid var(--border-color); border-radius: var(--radius-sm); max-height: 380px; overflow-y: auto; background: var(--bg-card);">
            <table class="data-table" style="width: 100%; border-collapse: collapse; font-size: 0.78rem;">
              <thead style="position: sticky; top: 0; background: var(--bg-subtle); z-index: 2;">
                <tr>
                  <th style="width: 45px; text-align: center;">#</th>
                  <th style="width: 105px; text-align: center;">Status</th>
                  <th>Generic & Brand Name</th>
                  <th>Dosage & Form</th>
                  <th style="text-align: right;">Initial Qty</th>
                  <th style="text-align: right;">Unit Price (Cost)</th>
                  <th style="text-align: right;">Net Price</th>
                  <th style="text-align: right;">Selling Price</th>
                  <th class="cong-price-col" style="text-align: right;">Cong's Price ★</th>
                  <th style="text-align: center;">Qty/Box</th>
                  <th>Expiry Date</th>
                  <th>Company</th>
                </tr>
              </thead>
              <tbody id="importPreviewTableBody">
                <!-- Dynamically populated by parseAndPreviewImportData -->
              </tbody>
            </table>
          </div>
        </div>

        <div class="modal-footer" style="padding: 1rem 1.5rem; background: var(--bg-subtle); border-top: 1px solid var(--border-color); display: flex; justify-content: space-between; align-items: center;">
          <button type="button" onclick="closeImportPreviewModal()" class="btn-outline">Cancel</button>
          <div style="display: flex; gap: 0.75rem;">
            <button type="button" id="btnConfirmImport" onclick="executeInventoryImport()" class="btn-primary" style="background: var(--primary); display: flex; align-items: center; gap: 0.5rem;">
              <i data-lucide="check" style="width: 15px; height: 15px;"></i>
              <span id="btnConfirmImportText">Confirm & Save Import</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  `;

  if (typeof lucide !== 'undefined') {
    lucide.createIcons();
  }
}

window.confirmClearAllInventory = function() {
  const count = window.pharmacyStore.getItems().length;
  if (count === 0) return;
  if (confirm(`Remove ALL ${count.toLocaleString()} medicines from inventory so you can start fresh?\n\nYour transaction history, staff accounts, and settings will be kept.`)) {
    window.pharmacyStore.clearAllItems();
    selectedInventoryItemIds.clear();
    lastClickedItemId = null;
    inventoryCurrentPage = 1;
    renderInventoryView(document.getElementById('main-content'));
  }
};

// ── Quick Selection Shortcuts (Shift + Left Click) ───────────────────────────

function updateSelectionUI() {
  const displayed = getFilteredInventoryItems();
  const selectedCount = selectedInventoryItemIds.size;
  const allFilteredSelected = displayed.length > 0 && displayed.every(i => selectedInventoryItemIds.has(i.id));

  // Update table rows and checkboxes directly for maximum responsiveness on current page
  const visibleItems = getPaginatedInventoryItems(displayed);
  visibleItems.forEach(item => {
    const isSelected = selectedInventoryItemIds.has(item.id);
    const row = document.getElementById(`inv-row-${item.id}`);
    if (row) {
      if (isSelected) {
        row.classList.add('selected');
      } else {
        row.classList.remove('selected');
      }
    }
    const chk = document.getElementById(`inv-chk-${item.id}`);
    if (chk) {
      chk.checked = isSelected;
    }
  });

  // Update header "select all" checkbox
  const selectAllChk = document.getElementById('selectAllInventoryCheckbox');
  if (selectAllChk) {
    selectAllChk.checked = allFilteredSelected;
    selectAllChk.indeterminate = !allFilteredSelected && displayed.some(i => selectedInventoryItemIds.has(i.id));
  }

  // Update or render the Selection Helper Banner
  let banner = document.getElementById('inventorySelectionBanner');
  if (selectedCount > 0) {
    const bannerHTML = `
      <div style="display: flex; align-items: center; gap: 0.75rem;">
        <span style="display: inline-flex; align-items: center; gap: 6px;"><i data-lucide="check" style="width: 14px; height: 14px;"></i> <strong>${selectedCount}</strong> item${selectedCount > 1 ? 's' : ''} selected</span>
        <span style="font-size: 0.75rem; color: var(--text-muted); font-weight: normal;">(Tip: Hold <strong>Shift</strong> and click another row to select a group)</span>
      </div>
      <div style="display: flex; align-items: center; gap: 0.5rem;">
        ${selectedCount === 1 ? `
          <button onclick="editFirstSelected()" class="btn-action-edit" style="display: inline-flex; align-items: center; gap: 4px;">
            <i data-lucide="edit-3" style="width: 14px; height: 14px;"></i> Edit Selected
          </button>
        ` : ''}
        <button onclick="deleteSelectedItems()" class="btn-action-delete" style="display: inline-flex; align-items: center; gap: 4px;">
          <i data-lucide="trash-2" style="width: 14px; height: 14px;"></i> Delete Selected (${selectedCount})
        </button>
        <button onclick="clearItemSelection()" class="btn-outline" style="padding: 2px 8px; font-size: 0.75rem;">
          Deselect All
        </button>
      </div>
    `;
    if (!banner) {
      const bannerWrapper = document.getElementById('selectionBannerContainer');
      if (bannerWrapper) {
        bannerWrapper.innerHTML = `<div id="inventorySelectionBanner" class="selected-count-banner">${bannerHTML}</div>`;
      }
    } else {
      banner.style.display = 'flex';
      banner.innerHTML = bannerHTML;
    }
    if (typeof lucide !== 'undefined') {
      lucide.createIcons();
    }
  } else {
    if (banner) {
      banner.style.display = 'none';
      banner.innerHTML = '';
    }
  }
}

window.handleRowClick = function(event, itemId) {
  // Prevent row click if clicking directly on buttons or input elements
  if (event.target.closest('button') || event.target.closest('input')) {
    return;
  }

  // Clear text selection highlight if shift-clicking rows
  if (event.shiftKey) {
    if (window.getSelection) {
      window.getSelection().removeAllRanges();
    }
  }

  const displayed = getFilteredInventoryItems();

  if (event.shiftKey && lastClickedItemId) {
    const idx1 = displayed.findIndex(i => i.id === lastClickedItemId);
    const idx2 = displayed.findIndex(i => i.id === itemId);
    if (idx1 !== -1 && idx2 !== -1) {
      const start = Math.min(idx1, idx2);
      const end = Math.max(idx1, idx2);
      // Select the entire range from anchor to current clicked item
      for (let i = start; i <= end; i++) {
        selectedInventoryItemIds.add(displayed[i].id);
      }
    } else {
      selectedInventoryItemIds.add(itemId);
      lastClickedItemId = itemId;
    }
  } else {
    // Regular click without Shift toggles the clicked row and sets it as anchor
    if (selectedInventoryItemIds.has(itemId)) {
      selectedInventoryItemIds.delete(itemId);
    } else {
      selectedInventoryItemIds.add(itemId);
    }
    lastClickedItemId = itemId;
  }

  updateSelectionUI();
};

window.toggleItemSelection = function(event, itemId, isSelected) {
  const displayed = getFilteredInventoryItems();

  if (event && event.shiftKey && lastClickedItemId) {
    const idx1 = displayed.findIndex(i => i.id === lastClickedItemId);
    const idx2 = displayed.findIndex(i => i.id === itemId);
    if (idx1 !== -1 && idx2 !== -1) {
      const start = Math.min(idx1, idx2);
      const end = Math.max(idx1, idx2);
      for (let i = start; i <= end; i++) {
        if (isSelected) {
          selectedInventoryItemIds.add(displayed[i].id);
        } else {
          selectedInventoryItemIds.delete(displayed[i].id);
        }
      }
    }
  } else {
    if (isSelected) {
      selectedInventoryItemIds.add(itemId);
    } else {
      selectedInventoryItemIds.delete(itemId);
    }
    lastClickedItemId = itemId;
  }

  updateSelectionUI();
};

window.toggleSelectAllItems = function(selectAll) {
  const displayed = getFilteredInventoryItems();
  if (selectAll) {
    displayed.forEach(i => selectedInventoryItemIds.add(i.id));
  } else {
    selectedInventoryItemIds.clear();
    lastClickedItemId = null;
  }
  updateSelectionUI();
};

window.clearItemSelection = function() {
  selectedInventoryItemIds.clear();
  lastClickedItemId = null;
  updateSelectionUI();
};

window.editFirstSelected = function() {
  const firstId = selectedInventoryItemIds.values().next().value;
  if (firstId) {
    openEditMedicineModal(firstId);
  }
};

// ── Delete Confirmation & Execution ──────────────────────────────────────────

window.confirmDeleteItem = function(itemId) {
  const item = window.pharmacyStore.getItemById(itemId);
  const name = item ? `${item.brandName} (${item.genericName})` : 'this item';

  const confirmed = confirm(
    `Are you sure you want to delete this item?\n\n` +
    `• Product: ${name}\n` +
    `• Batch: ${item ? item.batchLot : 'N/A'}\n\n` +
    `This action cannot be undone and will permanently remove it from inventory.`
  );

  if (confirmed) {
    window.pharmacyStore.deleteItem(itemId);
    selectedInventoryItemIds.delete(itemId);
    renderInventoryView(document.getElementById('main-content'));
  }
};

window.deleteSelectedItems = function() {
  const count = selectedInventoryItemIds.size;
  if (count === 0) return;

  const confirmed = confirm(
    `Are you sure you want to delete these ${count} selected item(s)?\n\n` +
    `This action will permanently delete all selected items from the database.`
  );

  if (confirmed) {
    window.pharmacyStore.deleteItems(Array.from(selectedInventoryItemIds));
    selectedInventoryItemIds.clear();
    lastClickedItemId = null;
    renderInventoryView(document.getElementById('main-content'));
  }
};

function getFilteredInventoryItems() {
  const items = window.pharmacyStore.getItems();
  const filtered = items.filter(item => {
    if (inventoryCategoryFilter === 'Branded' && (item.category || '').toLowerCase() !== 'branded') return false;
    if (inventoryCategoryFilter === 'Generic' && (item.category || '').toLowerCase() !== 'generic') return false;
    if (inventoryCategoryFilter === 'Flagged' && (!Array.isArray(item.flags) || item.flags.length === 0)) return false;

    if (!inventorySearchQuery) return true;
    const q = inventorySearchQuery.toLowerCase();
    return (
      (item.brandName || '').toLowerCase().includes(q) ||
      (item.genericName || '').toLowerCase().includes(q) ||
      (item.dosage || '').toLowerCase().includes(q) ||
      (item.dosageForm || '').toLowerCase().includes(q) ||
      (item.company || item.supplier || '').toLowerCase().includes(q) ||
      (item.category || '').toLowerCase().includes(q) ||
      (item.batchLot && item.batchLot.toLowerCase().includes(q)) ||
      (Array.isArray(item.flags) && item.flags.some(f => f.toLowerCase().includes(q)))
    );
  });

  const now = new Date();
  const in90Days = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

  let targetList = filtered;
  if (inventoryCurrentTab === 'expiry-alerts') {
    targetList = filtered.filter(item => {
      const isLow = (Number(item.currentStock) || 0) <= (Number(item.reorderLevel) || 10);
      const expDate = parseIsoExpiryDate(item.expiryDate);
      const isExpiring = expDate !== null && expDate <= in90Days;
      return isLow || isExpiring;
    });
  }

  // Sort medicines: in-stock first (A-Z), out-of-stock at the very bottom (A-Z)
  return targetList.sort((a, b) => {
    const stockA = Number(a.currentStock) || 0;
    const stockB = Number(b.currentStock) || 0;
    const aOutOfStock = stockA <= 0;
    const bOutOfStock = stockB <= 0;

    // In-stock items appear first; out-of-stock items go down to the bottom of the list
    if (!aOutOfStock && bOutOfStock) return -1;
    if (aOutOfStock && !bOutOfStock) return 1;

    // Both are in-stock or both are out-of-stock: sort in strict alphabetical order A-Z
    const nameA = (a.genericName || a.brandName || a.name || '').trim().toLowerCase();
    const nameB = (b.genericName || b.brandName || b.name || '').trim().toLowerCase();
    const cmp = nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
    if (cmp !== 0) return cmp;

    const brandA = (a.brandName || '').trim().toLowerCase();
    const brandB = (b.brandName || '').trim().toLowerCase();
    return brandA.localeCompare(brandB, undefined, { numeric: true, sensitivity: 'base' });
  });
}

function getPaginatedInventoryItems(items) {
  if (!items || items.length === 0) return [];
  if (inventoryPageSize <= 0 || inventoryPageSize >= 99999) return items;
  const start = (inventoryCurrentPage - 1) * inventoryPageSize;
  return items.slice(start, start + inventoryPageSize);
}

function renderInventoryPaginationBar(totalItems) {
  const total = (totalItems || []).length;
  if (total === 0) return '';

  const totalPages = inventoryPageSize > 0 ? Math.ceil(total / inventoryPageSize) : 1;
  const start = inventoryPageSize > 0 ? (inventoryCurrentPage - 1) * inventoryPageSize + 1 : 1;
  const end = inventoryPageSize > 0 ? Math.min(inventoryCurrentPage * inventoryPageSize, total) : total;

  return `
    <div class="inventory-pagination-bar">
      <div style="display: flex; align-items: center; gap: 8px;">
        <span>Showing <strong>${start}–${end}</strong> of <strong>${total}</strong> medicines</span>
        <span style="color: var(--border-color);">|</span>
        <label style="display: flex; align-items: center; gap: 4px; font-size: 0.78rem;">
          <span>Per Page:</span>
          <select 
            id="invPageSizeSelect" 
            onchange="changeInventoryPageSize(this.value)" 
            style="padding: 2px 6px; border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.78rem; background: var(--bg-card); color: var(--text-main);"
          >
            <option value="50" ${inventoryPageSize === 50 ? 'selected' : ''}>50 (Fastest)</option>
            <option value="100" ${inventoryPageSize === 100 ? 'selected' : ''}>100 (Balanced)</option>
            <option value="250" ${inventoryPageSize === 250 ? 'selected' : ''}>250</option>
            <option value="99999" ${inventoryPageSize >= 99999 ? 'selected' : ''}>Show All (${total})</option>
          </select>
        </label>
      </div>

      <div style="display: flex; align-items: center; gap: 6px;">
        <button 
          type="button" 
          class="pagination-btn" 
          onclick="changeInventoryPage(1)" 
          ${inventoryCurrentPage <= 1 ? 'disabled' : ''} 
          title="First Page"
        >
          &laquo;
        </button>
        <button 
          type="button" 
          class="pagination-btn" 
          onclick="changeInventoryPage(${inventoryCurrentPage - 1})" 
          ${inventoryCurrentPage <= 1 ? 'disabled' : ''} 
          title="Previous Page"
        >
          &lsaquo; Prev
        </button>
        <span style="padding: 0 6px; font-weight: 700; color: var(--text-main);">
          Page ${inventoryCurrentPage} of ${totalPages}
        </span>
        <button 
          type="button" 
          class="pagination-btn" 
          onclick="changeInventoryPage(${inventoryCurrentPage + 1})" 
          ${inventoryCurrentPage >= totalPages ? 'disabled' : ''} 
          title="Next Page"
        >
          Next &rsaquo;
        </button>
        <button 
          type="button" 
          class="pagination-btn" 
          onclick="changeInventoryPage(${totalPages})" 
          ${inventoryCurrentPage >= totalPages ? 'disabled' : ''} 
          title="Last Page"
        >
          &raquo;
        </button>
      </div>
    </div>
  `;
}

function renderInventoryPriceTotalsBar(displayedItems) {
  const list = Array.isArray(displayedItems) ? displayedItems : [];
  let sumUnitPrice = 0;
  let sumNetPrice = 0;
  let sumCongUnitPrice = 0;
  let sumCongPrice = 0;

  let stockUnitValue = 0;
  let stockNetValue = 0;
  let stockCongUnitValue = 0;
  let stockCongValue = 0;

  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    const qty = Math.max(0, Number(it.currentStock) || 0);
    const unitP = Number(it.unitPrice !== undefined ? it.unitPrice : (it.costPrice || 0)) || 0;
    const netP = Number(it.netPrice || 0) || 0;
    const congUnitP = Number(it.congUnitPrice || 0) || 0;
    const congP = Number(it.congPrice || 0) || 0;

    sumUnitPrice += unitP;
    sumNetPrice += netP;
    sumCongUnitPrice += congUnitP;
    sumCongPrice += congP;

    stockUnitValue += qty * unitP;
    stockNetValue += qty * netP;
    stockCongUnitValue += qty * congUnitP;
    stockCongValue += qty * congP;
  }

  const fmt = (n) => Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  return `
    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 0.6rem; background: var(--bg-subtle); border: 1px solid var(--border, var(--border-color)); border-radius: 8px; padding: 0.55rem 0.85rem;">
      <div style="display: flex; align-items: center; justify-content: space-between; padding-right: 0.5rem; border-right: 1px solid var(--border, var(--border-color));">
        <div>
          <div style="font-size: 0.68rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.03em;">Total Unit Price</div>
          <div style="font-size: 0.95rem; font-weight: 800; color: var(--text-main);">₱${fmt(sumUnitPrice)}</div>
        </div>
        <div style="text-align: right; font-size: 0.68rem; color: var(--text-muted);" title="Sum of (Current Stock × Unit Price) across all ${list.length.toLocaleString()} displayed items">
          <div>Stock Value</div>
          <div style="font-weight: 700; color: var(--text-main);">₱${fmt(stockUnitValue)}</div>
        </div>
      </div>

      <div style="display: flex; align-items: center; justify-content: space-between; padding-right: 0.5rem; border-right: 1px solid var(--border, var(--border-color));">
        <div>
          <div style="font-size: 0.68rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.03em;">Total Net Price</div>
          <div style="font-size: 0.95rem; font-weight: 800; color: var(--text-main);">₱${fmt(sumNetPrice)}</div>
        </div>
        <div style="text-align: right; font-size: 0.68rem; color: var(--text-muted);" title="Sum of Net Price across ${list.length.toLocaleString()} displayed items">
          <div>Items Summed</div>
          <div style="font-weight: 700; color: var(--text-main);">${list.length.toLocaleString()} rows</div>
        </div>
      </div>

      <div style="display: flex; align-items: center; justify-content: space-between; padding-right: 0.5rem; border-right: 1px solid var(--border, var(--border-color));">
        <div>
          <div style="font-size: 0.68rem; font-weight: 700; color: var(--primary); text-transform: uppercase; letter-spacing: 0.03em;">Congs Unit Price</div>
          <div style="font-size: 0.95rem; font-weight: 800; color: var(--primary);">₱${fmt(sumCongUnitPrice)}</div>
        </div>
        <div style="text-align: right; font-size: 0.68rem; color: var(--text-muted);" title="Sum of (Current Stock × Cong's Unit Price) across all ${list.length.toLocaleString()} displayed items">
          <div>Stock Value</div>
          <div style="font-weight: 700; color: var(--primary);">₱${fmt(stockCongUnitValue)}</div>
        </div>
      </div>

      <div style="display: flex; align-items: center; justify-content: space-between;">
        <div>
          <div style="font-size: 0.68rem; font-weight: 700; color: #38bdf8; text-transform: uppercase; letter-spacing: 0.03em;">Total Cong's Price ★</div>
          <div style="font-size: 0.95rem; font-weight: 800; color: #0ea5e9;">₱${fmt(sumCongPrice)}</div>
        </div>
        <div style="text-align: right; font-size: 0.68rem; color: var(--text-muted);" title="Sum of (Current Stock × Cong's Price) across all ${list.length.toLocaleString()} displayed items">
          <div>Stock Value</div>
          <div style="font-weight: 700; color: #0ea5e9;">₱${fmt(stockCongValue)}</div>
        </div>
      </div>
    </div>
  `;
}

function formatPriceCell(val, rawStr) {
  const raw = rawStr !== undefined && rawStr !== null ? String(rawStr).trim() : '';
  if (raw.startsWith('#')) {
    return `<span style="color: #dc2626; font-size: 0.72rem; font-weight: 800; background: #fee2e2; padding: 1px 5px; border-radius: 4px;" title="Excel formula error in source file: ${escapeHtml(raw)}">${escapeHtml(raw)} ⚠</span>`;
  }
  if (raw !== '' && isNaN(Number(raw)) && !raw.includes('+')) {
    return `<span style="color: #dc2626; font-size: 0.72rem; font-weight: 800; background: #fee2e2; padding: 1px 5px; border-radius: 4px;" title="Non-numeric value in Excel: ${escapeHtml(raw)}">"${escapeHtml(raw)}" ⚠</span>`;
  }
  const num = Number(val || 0);
  if (raw === '' && num === 0) {
    return `<span style="color: var(--text-light); font-size: 0.75rem;" title="Blank in source Excel">—</span>`;
  }
  return `₱${fmtMoney(num)}`;
}

function renderInventoryTableRows(displayedItems) {
  if (!displayedItems || displayedItems.length === 0) {
    return `
      <tr>
        <td colspan="15" style="text-align: center; padding: 3rem 1rem; color: var(--text-muted);">
          <div style="margin-bottom: 0.5rem; display: flex; justify-content: center;"><i data-lucide="${inventoryCurrentTab === 'expiry-alerts' ? 'check-circle' : 'package'}" style="width: 36px; height: 36px; opacity: 0.5; color: ${inventoryCurrentTab === 'expiry-alerts' ? '#10b981' : 'inherit'};"></i></div>
          <div style="font-weight: 700; font-size: 1.05rem; color: var(--text-main); margin-bottom: 0.25rem;">
            ${inventoryCurrentTab === 'expiry-alerts' ? 'No Low Stock or Expiring Batches Found' : (inventorySearchQuery ? `No medicines matching "${escapeHtml(inventorySearchQuery)}"` : 'No medicines in inventory')}
          </div>
          <div style="font-size: 0.84rem; max-width: 420px; margin: 0 auto 1.25rem auto;">
            ${inventoryCurrentTab === 'expiry-alerts' ? 'All batches are well within safe shelf-life limits and have sufficient inventory.' : 'Your inventory is currently empty. Use the quick entry bar above or click the button below to add your first medicine batch.'}
          </div>
          <button onclick="${inventoryCurrentTab === 'expiry-alerts' ? "switchInventoryTab('inventory')" : 'openAddMedicineModal()'}" class="btn-primary" style="background: var(--primary); display: inline-flex; align-items: center; gap: 4px;">
            <i data-lucide="${inventoryCurrentTab === 'expiry-alerts' ? 'arrow-left' : 'plus'}" style="width: 15px; height: 15px;"></i> ${inventoryCurrentTab === 'expiry-alerts' ? 'Back to All Inventory' : 'Add First Medicine'}
          </button>
        </td>
      </tr>
    `;
  }

  // Slice for high-performance rendering (e.g. 50 items at a time)
  const paginatedItems = getPaginatedInventoryItems(displayedItems);
  const now = new Date();

  return paginatedItems.map(item => {
    const isLow = (Number(item.currentStock) || 0) <= (Number(item.reorderLevel) || 10);
    const expDate = parseIsoExpiryDate(item.expiryDate);
    const daysToExpiry = expDate ? Math.ceil((expDate - now) / (1000 * 60 * 60 * 24)) : null;
    const isExpiringSoon = daysToExpiry !== null && daysToExpiry <= 90;
    const isSelected = selectedInventoryItemIds.has(item.id);

    const costVal = Number(item.unitPrice !== undefined ? item.unitPrice : (item.costPrice || 0));
    const netVal = Number(item.netPrice || 0);
    const qtyBoxVal = Number(item.qtyPerBox || 0);
    const congUnitVal = Number(item.congUnitPrice || 0);
    const congVal = Number(item.congPrice || 0);
    const flags = Array.isArray(item.flags) ? item.flags : [];
    const isBranded = (item.category || '').toLowerCase() === 'branded';

    const genericDisplay = item.genericName
      ? escapeHtml(item.genericName)
      : `<span style="color: #d97706; font-size: 0.74rem; font-weight: 700; background: #fef3c7; padding: 1px 6px; border-radius: 4px;" title="Generic Name is blank in Excel">[Blank Generic Name]</span>`;

    const brandDisplay = item.brandName
      ? `<span style="font-weight: 700; color: var(--text-main);">${escapeHtml(item.brandName)}</span>`
      : `<span style="color: #d97706; font-size: 0.72rem; font-weight: 700; background: #fef3c7; padding: 1px 5px; border-radius: 4px;" title="Brand Name is blank in Excel">[Blank Brand Name]</span>`;

    const dosageDisplay = item.dosage
      ? `<span style="font-size: 0.74rem; color: var(--text-muted); font-weight: 600;">• ${escapeHtml(item.dosage)}</span>`
      : `<span style="font-size: 0.7rem; color: var(--text-light);" title="Dosage blank in Excel">• [No Dosage]</span>`;

    const formDisplay = (item.dosageForm || item.unit)
      ? `<span style="font-size: 0.72rem; background: var(--border-color); color: var(--brand-charcoal); padding: 1px 5px; border-radius: 4px; margin-left: 4px; font-weight: 700;" title="Dosage Form">${escapeHtml(item.dosageForm || item.unit)}</span>`
      : `<span style="font-size: 0.7rem; color: var(--text-light); margin-left: 4px;" title="Dosage Form blank in Excel">[No Form]</span>`;

    const companyDisplay = (item.company || item.supplier)
      ? `<span style="font-size: 0.71rem; background: var(--bg-muted); color: var(--text-muted); padding: 1px 5px; border-radius: 4px; margin-left: 4px; font-weight: 600; border: 1px solid var(--border-strong);" title="Company / Supplier">${escapeHtml(item.company || item.supplier)}</span>`
      : `<span style="font-size: 0.7rem; color: var(--text-light); margin-left: 4px;" title="Company blank in Excel">[No Company]</span>`;

    let expiryBadgeHtml = '';
    if (!item.expiryDate) {
      expiryBadgeHtml = `<span style="background: #fef3c7; color: #b45309; font-weight: 700; padding: 1px 6px; border-radius: 4px; font-size: 0.71rem;" title="Expiry Date is blank in source Excel">Blank Expiry ⚠</span>`;
    } else if (daysToExpiry === null) {
      const hasExpiryFlag = flags.some(f => f.includes('Expiry'));
      expiryBadgeHtml = hasExpiryFlag
        ? `<span style="background: #fef3c7; color: #b45309; font-weight: 700; padding: 1px 6px; border-radius: 4px; font-size: 0.71rem;" title="Non-standard expiry format preserved from Excel">${escapeHtml(item.expiryDate)} ⚠</span>`
        : `<span style="color: var(--text-muted);" title="Expiry: ${escapeHtml(item.expiryDate)}">Exp: ${escapeHtml(item.expiryDate)}</span>`;
    } else if (daysToExpiry <= 0) {
      expiryBadgeHtml = `
        <span style="background: #fee2e2; color: #b91c1c; font-weight: 800; padding: 1px 6px; border-radius: 4px; display: inline-flex; align-items: center; gap: 3px;">
          <i data-lucide="alert-octagon" style="width: 11px; height: 11px;"></i> EXPIRED (${escapeHtml(formatExpiryMonthYear(item.expiryDate))})
        </span>`;
    } else if (daysToExpiry <= 30) {
      expiryBadgeHtml = `
        <span style="background: #fee2e2; color: #dc2626; font-weight: 700; padding: 1px 6px; border-radius: 4px; display: inline-flex; align-items: center; gap: 3px;">
          <i data-lucide="alert-triangle" style="width: 11px; height: 11px;"></i> Expires in ${daysToExpiry}d (${escapeHtml(formatExpiryMonthYear(item.expiryDate))})
        </span>`;
    } else if (isExpiringSoon) {
      expiryBadgeHtml = `
        <span style="background: #fef3c7; color: #b45309; font-weight: 700; padding: 1px 6px; border-radius: 4px; display: inline-flex; align-items: center; gap: 3px;">
          <i data-lucide="clock" style="width: 11px; height: 11px;"></i> Exp in ${daysToExpiry}d (${escapeHtml(formatExpiryMonthYear(item.expiryDate))})
        </span>`;
    } else {
      // Show the file's own text too when it holds more than one plain month/year.
      const typed = String(item.excelExpiryDisplay || '').trim();
      const plain = !typed || typed === item.expiryDate || /^\d{1,2}[/-](\d{2}|\d{4})$/.test(typed);
      const expText = formatExpiryMonthYear(item.expiryDate) + (plain ? '' : ` (file: ${typed})`);
      expiryBadgeHtml = `<span style="color: var(--text-muted);" title="Excel raw: ${escapeHtml(item.excelExpiryDisplay || item.expiryDate)}">Exp: ${escapeHtml(expText)}</span>`;
    }

    const rawInitQty = item.rawInitialQty !== undefined ? String(item.rawInitialQty).trim() : '';
    const initQtyHtml = (rawInitQty !== '' && isNaN(Number(rawInitQty)) && !rawInitQty.includes('+'))
      ? `<span style="color: #dc2626; font-weight: 800;" title="Non-numeric Initial Qty in Excel: ${escapeHtml(rawInitQty)}">${item.beginningStock} ("${escapeHtml(rawInitQty)}" ⚠)</span>`
      : (rawInitQty === '' && item.beginningStock === 0
        ? `<span style="color: var(--text-light);" title="Blank Initial Qty in Excel">0 (Blank)</span>`
        : `${item.beginningStock}`);

    const qtyBoxHtml = (item.rawQtyPerBox === '' && qtyBoxVal === 0)
      ? `<span style="color: var(--text-light); font-size: 0.75rem;" title="Blank QTY/BOX in Excel">—</span>`
      : `<span style="font-weight: 600;">${qtyBoxVal}</span>`;

    return `
      <tr 
        id="inv-row-${item.id}"
        class="${isSelected ? 'selected' : ''}" 
        onclick="handleRowClick(event, '${item.id}')"
        style="cursor: pointer; user-select: none;"
        title="Click to select, or Shift + Click to select a group"
      >
        <td style="text-align: center;" onclick="event.stopPropagation()">
          <input 
            type="checkbox" 
            id="inv-chk-${item.id}"
            ${isSelected ? 'checked' : ''} 
            onclick="toggleItemSelection(event, '${item.id}', this.checked)" 
          />
        </td>
        <td>
          <div style="font-weight: 800; color: var(--text-main); font-size: 0.88rem; text-transform: uppercase; letter-spacing: 0.01em;">
            <span style="font-size: 0.68rem; color: var(--text-muted); font-weight: 700; margin-right: 4px;">GENERIC:</span>${genericDisplay}
          </div>
          <div style="font-size: 0.8rem; color: var(--text-muted); font-weight: 500; margin-top: 2px; display: flex; align-items: center; flex-wrap: wrap; gap: 2px;">
            <span style="font-size: 0.68rem; color: var(--text-muted); font-weight: 700; margin-right: 3px;">BRAND:</span>${brandDisplay}
            ${dosageDisplay}
            ${formDisplay}
            ${companyDisplay}
          </div>
        </td>
        <td>
          <div style="display: flex; align-items: center; gap: 4px; flex-wrap: wrap;">
            <span style="font-size: 0.72rem; font-weight: 800; padding: 2px 7px; border-radius: 9999px; background: ${isBranded ? '#dbeafe' : '#dcfce7'}; color: ${isBranded ? '#1e40af' : '#166534'};">
              ${escapeHtml(item.category || 'Branded')}
            </span>
            ${item.excelRow ? `<span style="font-size: 0.68rem; font-family: monospace; color: var(--text-muted);" title="Source Excel Row">${escapeHtml(item.sourceSheet || '')} #${item.excelRow}</span>` : ''}
          </div>
          ${flags.length > 0 ? `
            <div style="margin-top: 3px;">
              <span style="font-size: 0.68rem; font-weight: 700; background: #fef3c7; color: #b45309; padding: 1px 6px; border-radius: 4px; display: inline-block; border: 1px solid #fde68a;" title="${escapeHtml(flags.join(' | '))}">
                ⚠ ${flags.length} flag${flags.length > 1 ? 's' : ''}
              </span>
            </div>
          ` : ''}
        </td>
        <td>
          <div style="font-family: monospace; font-size: 0.76rem; font-weight: 600;">${escapeHtml(item.batchLot || '')}</div>
          <div style="font-size: 0.72rem; margin-top: 2px;">
            ${expiryBadgeHtml}
          </div>
        </td>
        <td style="text-align: right; color: var(--text-muted); font-size: 0.82rem;">${initQtyHtml}</td>
        <td style="text-align: right; color: #16a34a; font-weight: 600;">+${item.addedStock}</td>
        <td style="text-align: right; color: #dc2626; font-weight: 600;">-${item.deductedStock}</td>
        <td style="text-align: right; font-weight: 800; font-size: 0.95rem; ${isLow ? 'color: #dc2626;' : 'color: var(--text-main);'}">
          <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 3px;">
            <span>${item.currentStock}</span>
            ${item.currentStock === 0 ? `
              <span class="reorder-pill-badge out-of-stock" title="0 stock in inventory">
                <span class="reorder-pill-dot"></span>
                <span>OUT OF STOCK</span>
              </span>
            ` : (isLow ? `
              <span class="reorder-pill-badge" title="Stock at or below reorder threshold (≤${item.reorderLevel || 10})">
                <span class="reorder-pill-dot"></span>
                <span>REORDER (≤${item.reorderLevel || 10})</span>
              </span>
            ` : '')}
          </div>
        </td>
        <td style="text-align: right; font-size: 0.83rem; color: var(--text-muted);">${formatPriceCell(costVal, item.rawUnitPrice)}</td>
        <td style="text-align: right; font-size: 0.83rem; color: var(--text-muted);">${formatPriceCell(netVal, item.rawNetPrice)}</td>
        <td style="text-align: center; font-size: 0.82rem;">${qtyBoxHtml}</td>
        <td style="text-align: right; font-weight: 700; color: var(--primary);">${formatPriceCell(congUnitVal, item.rawCongUnitPrice)}</td>
        <td class="cong-price-col" style="text-align: right;">
          ${formatPriceCell(congVal, item.rawCongPrice)}
        </td>
        <td style="text-align: center;" onclick="event.stopPropagation()">
          <div style="display: flex; align-items: center; justify-content: center; gap: 4px;">
            <input 
              type="number" 
              id="adj-input-${item.id}" 
              placeholder="Qty" 
              style="width: 46px; padding: 3px 4px; font-size: 0.78rem; border: 1px solid var(--border-color); border-radius: 4px; text-align: center;" 
            />
            <button 
              onclick="fastAdjustStock('${item.id}', 1)" 
              title="Add to Stock"
              style="width: 23px; height: 23px; border-radius: 50%; background: #10b981; color: white; border: none; font-size: 0.82rem; font-weight: 700; cursor: pointer; display: flex; align-items: center; justify-content: center;"
            >
              +
            </button>
            <button 
              onclick="fastAdjustStock('${item.id}', -1)" 
              title="Deduct Stock"
              style="width: 23px; height: 23px; border-radius: 50%; background: #ef4444; color: white; border: none; font-size: 0.82rem; font-weight: 700; cursor: pointer; display: flex; align-items: center; justify-content: center;"
            >
              -
            </button>
          </div>
        </td>
        <td style="text-align: center;" onclick="event.stopPropagation()">
          <div class="action-btn-group">
            <button 
              onclick="openEditMedicineModal('${item.id}')" 
              class="btn-action-edit"
              title="Edit this medicine"
              style="display: inline-flex; align-items: center; gap: 4px;"
            >
              <i data-lucide="edit-3" style="width: 13px; height: 13px;"></i> Edit
            </button>
            <button 
              onclick="confirmDeleteItem('${item.id}')" 
              class="btn-action-delete"
              title="Delete this medicine permanently"
              style="display: inline-flex; align-items: center; gap: 4px;"
            >
              <i data-lucide="trash-2" style="width: 13px; height: 13px;"></i> Delete
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

// ── Search & Subtabs (with Smart Debouncing & Low-Spec PC Optimization) ──────

function refreshInventoryTotalsDOM(displayedItems) {
  const priceTotalsContainer = document.getElementById('inventoryPriceTotalsContainer');
  const countBadge = document.getElementById('inventoryCountText');

  if (priceTotalsContainer) {
    priceTotalsContainer.innerHTML = renderInventoryPriceTotalsBar(displayedItems);
  }

  if (countBadge) {
    const inStockCount = displayedItems.filter(i => (Number(i.currentStock) || 0) > 0).length;
    const totalUnits = displayedItems.reduce((acc, c) => acc + (Number(c.currentStock) || 0), 0);
    countBadge.textContent = `${displayedItems.length.toLocaleString()} displayed • ${inStockCount.toLocaleString()} in stock (${totalUnits.toLocaleString()} units)`;
  }
}

// Another PC changed stock or prices while the cursor is in a box on this page. Show the new
// figures without touching that box; its part of the page is redrawn once the user leaves it.
window.refreshInventoryWhileTyping = function(activeEl) {
  if (activeEl.closest('#inventoryTableBody, #inventoryPaginationContainer')) {
    refreshInventoryTotalsDOM(getFilteredInventoryItems());
  } else {
    refreshInventoryTableDOM();
  }
};

function refreshInventoryTableDOM() {
  const tbody = document.getElementById('inventoryTableBody');
  const paginationContainer = document.getElementById('inventoryPaginationContainer');

  if (tbody) {
    const displayedItems = getFilteredInventoryItems();
    
    // Ensure currentPage is within bounds
    const totalPages = inventoryPageSize > 0 ? Math.ceil(displayedItems.length / inventoryPageSize) : 1;
    if (inventoryCurrentPage > totalPages) {
      inventoryCurrentPage = Math.max(1, totalPages);
    }

    tbody.innerHTML = renderInventoryTableRows(displayedItems);
    
    if (paginationContainer) {
      paginationContainer.innerHTML = renderInventoryPaginationBar(displayedItems);
    }

    refreshInventoryTotalsDOM(displayedItems);

    // Target icon initialization only within the inventory table for maximum speed
    if (typeof lucide !== 'undefined') {
      lucide.createIcons({
        root: tbody
      });
    }
  } else {
    renderInventoryView(document.getElementById('main-content'));
  }
}

window.setInventoryCategoryFilter = function(cat) {
  inventoryCategoryFilter = cat || 'ALL';
  inventoryCurrentPage = 1;
  renderInventoryView(document.getElementById('main-content'));
};

window.handleInventorySearch = function(query) {
  inventorySearchQuery = query;
  inventoryCurrentPage = 1; // Reset to page 1 on search

  if (searchDebounceTimer) {
    clearTimeout(searchDebounceTimer);
  }

  // 120ms debounce prevents CPU stutter while typing on lower-spec machines
  searchDebounceTimer = setTimeout(() => {
    refreshInventoryTableDOM();
  }, 120);
};

window.changeInventoryPage = function(newPage) {
  inventoryCurrentPage = Math.max(1, newPage);
  refreshInventoryTableDOM();
  // Smooth scroll back to top of table
  const table = document.getElementById('inventoryTable');
  if (table) {
    table.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
};

window.changeInventoryPageSize = function(newSize) {
  inventoryPageSize = Number(newSize) || 50;
  inventoryCurrentPage = 1;
  refreshInventoryTableDOM();
};

window.switchInventoryTab = function(tab) {
  inventoryCurrentTab = tab;
  inventoryCurrentPage = 1;
  renderInventoryView(document.getElementById('main-content'));
};

// ── Fast Adjustments (+ / -) ────────────────────────────────────────────────

window.fastAdjustStock = function(itemId, multiplier) {
  const input = document.getElementById(`adj-input-${itemId}`);
  const val = Number(input.value) || 1;
  const change = val * multiplier;
  window.pharmacyStore.adjustStock(itemId, change, 'Quick adjustment on inventory table');
  refreshInventoryTableDOM();
};

// ── Quick Add Form Handler ──────────────────────────────────────────────────

window.handleQuickAdd = function(e) {
  e.preventDefault();
  const brandName = document.getElementById('quickBrandName').value.trim();
  const genericName = document.getElementById('quickGenericName').value.trim();
  const unit = document.getElementById('quickUnit').value.trim();
  const qty = Number(document.getElementById('quickQty').value);
  const price = Number(document.getElementById('quickPrice').value);

  window.pharmacyStore.addItem({
    brandName,
    genericName,
    dosage: '',
    dosageForm: unit,
    category: 'Branded',
    unit,
    qty,
    sellingPrice: price,
    costPrice: 0,
    unitPrice: 0,
    isRx: false,
    batchLot: 'LOT-' + new Date().getFullYear() + '-Q' + Math.floor(Math.random() * 900 + 100),
    expiryDate: ''
  });

  // Clear inputs
  document.getElementById('quickBrandName').value = '';
  document.getElementById('quickGenericName').value = '';
  document.getElementById('quickUnit').value = '';
  document.getElementById('quickQty').value = '';
  document.getElementById('quickPrice').value = '';

  renderInventoryView(document.getElementById('main-content'));
};

// ── Detailed Modal ──────────────────────────────────────────────────────────

window.openAddMedicineModal = function() {
  document.getElementById('medModalTitle').textContent = 'Add New Medicine';
  document.getElementById('modalMedId').value = '';
  document.getElementById('medDetailForm').reset();
  document.getElementById('modalCategory').value = 'Branded';
  document.getElementById('modalExpiryDate').value = '';
  document.getElementById('modalReorder').value = '20';
  document.getElementById('medicineModal').classList.add('active');
};

window.openEditMedicineModal = function(id) {
  const item = window.pharmacyStore.getItemById(id);
  if (!item) return;

  document.getElementById('medModalTitle').textContent = 'Edit Medicine & Lot Info';
  document.getElementById('modalMedId').value = item.id;
  document.getElementById('modalBrandName').value = item.brandName || '';
  document.getElementById('modalGenericName').value = item.genericName || '';
  document.getElementById('modalDosage').value = item.dosage || '';
  document.getElementById('modalCategory').value = item.category || 'Branded';
  document.getElementById('modalIsRx').value = item.isRx ? 'true' : 'false';
  document.getElementById('modalUnit').value = item.dosageForm || item.unit || '';
  document.getElementById('modalCostPrice').value = item.unitPrice !== undefined ? item.unitPrice : (item.costPrice || 0);
  const netInput = document.getElementById('modalNetPrice');
  if (netInput) netInput.value = item.netPrice || 0;
  const qtyBoxInput = document.getElementById('modalQtyPerBox');
  if (qtyBoxInput) qtyBoxInput.value = item.qtyPerBox || 0;
  document.getElementById('modalSellingPrice').value = item.sellingPrice || 0;
  const congUnitInput = document.getElementById('modalCongUnitPrice');
  if (congUnitInput) congUnitInput.value = item.congUnitPrice || 0;
  const congInput = document.getElementById('modalCongPrice');
  if (congInput) congInput.value = item.congPrice || 0;
  const companyInput = document.getElementById('modalCompany');
  if (companyInput) companyInput.value = item.company || item.supplier || '';
  document.getElementById('modalBatchLot').value = item.batchLot || '';
  document.getElementById('modalExpiryDate').value = item.expiryDate || '';
  document.getElementById('modalQty').value = item.currentStock || 0;
  document.getElementById('modalReorder').value = item.reorderLevel || 20;

  medicineFormAtOpen = readMedicineForm();
  document.getElementById('medicineModal').classList.add('active');
};

window.closeMedicineModal = function() {
  document.getElementById('medicineModal').classList.remove('active');
};

// What the edit form showed when it was opened. Only fields the user changes from this are
// saved, so stock or prices updated by other PCs while the form is open are not undone.
let medicineFormAtOpen = {};

function readMedicineForm() {
  const netInput = document.getElementById('modalNetPrice');
  const qtyBoxInput = document.getElementById('modalQtyPerBox');
  const congUnitInput = document.getElementById('modalCongUnitPrice');
  const congInput = document.getElementById('modalCongPrice');
  const companyInput = document.getElementById('modalCompany');
  const unitVal = document.getElementById('modalUnit').value.trim();
  const costVal = Number(document.getElementById('modalCostPrice').value) || 0;
  const netVal = netInput ? (Number(netInput.value) || 0) : 0;
  const qtyBoxVal = qtyBoxInput ? (Number(qtyBoxInput.value) || 0) : 0;
  const sellVal = Number(document.getElementById('modalSellingPrice').value) || 0;
  const congUnitVal = congUnitInput ? (Number(congUnitInput.value) || 0) : 0;
  const congVal = congInput ? (Number(congInput.value) || 0) : 0;
  const expVal = document.getElementById('modalExpiryDate').value.trim();
  const qtyVal = Number(document.getElementById('modalQty').value) || 0;

  return {
    brandName: document.getElementById('modalBrandName').value.trim(),
    genericName: document.getElementById('modalGenericName').value.trim(),
    dosage: document.getElementById('modalDosage').value.trim(),
    dosageForm: unitVal,
    category: document.getElementById('modalCategory').value,
    isRx: document.getElementById('modalIsRx').value === 'true',
    unit: unitVal,
    costPrice: costVal,
    unitPrice: costVal,
    netPrice: netVal,
    qtyPerBox: qtyBoxVal,
    sellingPrice: sellVal,
    congUnitPrice: congUnitVal,
    congPrice: congVal,
    rawUnitPrice: String(costVal),
    rawNetPrice: String(netVal),
    rawQtyPerBox: String(qtyBoxVal),
    rawSellingPrice: String(sellVal),
    rawCongUnitPrice: String(congUnitVal),
    rawCongPrice: String(congVal),
    rawExpiry: expVal,
    rawInitialQty: String(qtyVal),
    company: companyInput ? companyInput.value.trim() : '',
    supplier: companyInput ? companyInput.value.trim() : '',
    batchLot: document.getElementById('modalBatchLot').value.trim(),
    expiryDate: expVal,
    excelExpiryDisplay: expVal,
    currentStock: qtyVal,
    reorderLevel: Number(document.getElementById('modalReorder').value) || 20
  };
}

window.handleSaveDetailedMedicine = function(e) {
  e.preventDefault();
  const id = document.getElementById('modalMedId').value;
  const data = readMedicineForm();

  if (id) {
    const changed = {};
    Object.keys(data).forEach(k => { if (data[k] !== medicineFormAtOpen[k]) changed[k] = data[k]; });
    if (Object.keys(changed).length && !window.pharmacyStore.updateItem(id, changed, medicineFormAtOpen)) {
      alert('This medicine was deleted on another PC, so your changes were not saved.');
    }
  } else {
    data.beginningStock = data.currentStock;
    data.initialQty = data.currentStock;
    window.pharmacyStore.addItem(data);
  }

  closeMedicineModal();
  renderInventoryView(document.getElementById('main-content'));
};

// ── CSV Export & Import ──────────────────────────────────────────────────────

/** Excel file of every medicine (ignores on-screen filters) with its stock counts and prices. */
window.downloadStocksAndPrices = function() {
  if (!window.XLSX) {
    alert('The Excel library did not load. Please check your internet connection and refresh.');
    return;
  }

  const headers = ['Category', 'Generic Name', 'Brand Name', 'Dosage', 'Form', 'Company', 'Expiry',
    'Initial Qty', 'Added', 'Deducted', 'Current Stock', 'Unit Price', 'Net Price', 'QTY/BOX', "Cong's Unit", "Cong's Price"];
  const priceColumns = [11, 12, 14, 15];
  const num = value => Number(value) || 0;

  const items = [...window.pharmacyStore.getItems()].sort((a, b) =>
    String(a.genericName || '').localeCompare(String(b.genericName || '')) ||
    String(a.brandName || '').localeCompare(String(b.brandName || '')));

  const rows = items.map(i => [
    i.category || '',
    i.genericName || '',
    i.brandName || '',
    i.dosage || '',
    i.dosageForm || i.unit || '',
    i.company || i.supplier || '',
    formatExpiryMonthYear(i.expiryDate) || '',
    num(i.beginningStock !== undefined ? i.beginningStock : i.currentStock),
    num(i.addedStock),
    num(i.deductedStock),
    num(i.currentStock),
    num(i.unitPrice !== undefined ? i.unitPrice : i.costPrice),
    num(i.netPrice),
    num(i.qtyPerBox),
    num(i.congUnitPrice),
    num(i.congPrice)
  ]);

  const sheet = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  rows.forEach((row, r) => {
    priceColumns.forEach(c => { sheet[XLSX.utils.encode_cell({ r: r + 1, c })].z = '#,##0.00'; });
  });
  sheet['!cols'] = [10, 30, 26, 12, 10, 20, 10, 11, 8, 10, 13, 11, 11, 9, 11, 12].map(wch => ({ wch }));

  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Stocks & Prices');
  XLSX.writeFile(book, `AffordaLabs_Stocks_Prices_${new Date().toISOString().split('T')[0]}.xlsx`);
};

window.exportInventoryToCSV = function() {
  const items = window.pharmacyStore.getItems();
  const headers = ['ID,Category,Generic Name,Brand Name,Dosage,Dosage Form,Initial Qty,Current Stock,Expiry Date,Unit Price,Net Price,QTY/BOX,Selling Price,Cong\'s Unit Price,Cong\'s Price,Company,Batch Lot,Flags'];
  const rows = items.map(i => [
    i.id,
    `"${(i.category || '').replace(/"/g, '""')}"`,
    `"${(i.genericName || '').replace(/"/g, '""')}"`,
    `"${(i.brandName || '').replace(/"/g, '""')}"`,
    `"${(i.dosage || '').replace(/"/g, '""')}"`,
    `"${(i.dosageForm || i.unit || '').replace(/"/g, '""')}"`,
    i.beginningStock !== undefined ? i.beginningStock : i.currentStock,
    i.currentStock,
    `"${(i.expiryDate || '').replace(/"/g, '""')}"`,
    (Number(i.unitPrice !== undefined ? i.unitPrice : i.costPrice) || 0).toFixed(2),
    (Number(i.netPrice) || 0).toFixed(2),
    Number(i.qtyPerBox) || 0,
    (Number(i.sellingPrice) || 0).toFixed(2),
    (Number(i.congUnitPrice) || 0).toFixed(2),
    (Number(i.congPrice) || 0).toFixed(2),
    `"${(i.company || i.supplier || '').replace(/"/g, '""')}"`,
    `"${(i.batchLot || '').replace(/"/g, '""')}"`,
    `"${(Array.isArray(i.flags) ? i.flags.join('; ') : '').replace(/"/g, '""')}"`
  ].join(','));

  // A Blob keeps the whole file; in a data: URI the first "#" (e.g. #DIV/0!) would cut it off
  const blob = new Blob(['﻿' + [headers, ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.setAttribute('href', URL.createObjectURL(blob));
  link.setAttribute('download', `AffordaLabs_Inventory_${new Date().toISOString().split('T')[0]}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
};

// ── Excel (.xlsx, .xls) and CSV Import Logic with Preview & Validation ─────

let parsedImportData = [];
let importDuplicateAction = 'separate'; // 'separate' (default), 'update', 'skip'

window.closeImportPreviewModal = function() {
  const modal = document.getElementById('importPreviewModal');
  if (modal) {
    modal.style.display = 'none';
    modal.classList.remove('active');
  }
  const fileInput = document.getElementById('inventoryImportFileInput');
  if (fileInput) fileInput.value = '';
  parsedImportData = [];
};

window.handleDuplicateActionChange = function(action) {
  importDuplicateAction = action;
  updateImportSummaryStats();
  renderImportPreviewTable();
};

window.handleInventoryFileSelect = function(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;

  const fileName = file.name.toLowerCase();
  const isExcel = fileName.endsWith('.xlsx') || fileName.endsWith('.xls');
  const isCsv = fileName.endsWith('.csv');

  if (!isExcel && !isCsv) {
    alert('Unsupported file format. Please upload an Excel file (.xlsx, .xls) or a CSV file (.csv).');
    event.target.value = '';
    return;
  }

  const reader = new FileReader();

  if (isExcel) {
    if (typeof XLSX === 'undefined') {
      alert('Excel parsing library (SheetJS) is still loading. Please check your internet connection or reload the page.');
      return;
    }
    reader.onload = function(e) {
      try {
        const data = new Uint8Array(e.target.result);
        const workbook = XLSX.read(data, { type: 'array', cellDates: false });
        let rawJson = [];
        const fnUpper = file.name.toUpperCase();
        const preferGenericOnly = fnUpper.includes('GENERIC') && !fnUpper.includes('BRANDED');
        const preferBrandedOnly = fnUpper.includes('BRANDED') && !fnUpper.includes('GENERIC');

        const targetSheets = workbook.SheetNames.filter(sn => {
          const sUpper = sn.trim().toUpperCase();
          if (preferGenericOnly && sUpper === 'GENERIC') return true;
          if (preferBrandedOnly && sUpper === 'BRANDED') return true;
          if (!preferGenericOnly && !preferBrandedOnly) return true;
          return false;
        });
        const sheetsToRead = targetSheets.length > 0 ? targetSheets : workbook.SheetNames;

        for (const sheetName of sheetsToRead) {
          const grid = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: '', raw: false });
          const hIdx = grid.findIndex(r => Array.isArray(r) && r.some(c => /generic|brand|medicine|dosage|drug/i.test(String(c || ''))));
          if (hIdx === -1) continue;
          const headers = grid[hIdx].map((h, colIdx) => {
            const trimmed = String(h || '').trim();
            return trimmed || `__COL_${colIdx}`;
          });
          const sheetRows = grid.slice(hIdx + 1).map((r, rIdx) => {
            const o = { _sheetName: sheetName.trim(), _excelRow: hIdx + 2 + rIdx };
            headers.forEach((h, i) => { o[h] = r[i] !== undefined ? r[i] : ''; });
            return o;
          });
          rawJson = rawJson.concat(sheetRows);
        }
        if (rawJson.length === 0) {
          const ws = workbook.Sheets[workbook.SheetNames[0]];
          rawJson = XLSX.utils.sheet_to_json(ws, { defval: '', raw: false });
        }
        processImportRows(rawJson, file.name);
      } catch (err) {
        alert('Failed to read Excel file: ' + err.message);
      }
    };
    reader.readAsArrayBuffer(file);
  } else {
    // CSV file
    reader.onload = function(e) {
      try {
        const text = e.target.result;
        let rawJson = [];
        if (typeof XLSX !== 'undefined') {
          const workbook = XLSX.read(text, { type: 'string' });
          const firstSheetName = workbook.SheetNames[0];
          rawJson = XLSX.utils.sheet_to_json(workbook.Sheets[firstSheetName], { defval: '', raw: false });
        } else {
          rawJson = parseCsvToObjects(text);
        }
        processImportRows(rawJson, file.name);
      } catch (err) {
        alert('Failed to parse CSV file: ' + err.message);
      }
    };
    reader.readAsText(file);
  }
};

function parseCsvToObjects(csvText) {
  const lines = csvText.split(/\r?\n/).filter(l => l.trim().length > 0);
  if (lines.length < 2) return [];

  // Simple CSV line parser respecting quotes
  const parseLine = (line) => {
    const values = [];
    let insideQuotes = false;
    let currentVal = '';
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (char === '"') {
        insideQuotes = !insideQuotes;
      } else if (char === ',' && !insideQuotes) {
        values.push(currentVal.trim());
        currentVal = '';
      } else {
        currentVal += char;
      }
    }
    values.push(currentVal.trim());
    return values;
  };

  const headers = parseLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = parseLine(lines[i]);
    const rowObj = {};
    headers.forEach((h, idx) => {
      rowObj[h] = vals[idx] !== undefined ? vals[idx] : '';
    });
    rows.push(rowObj);
  }
  return rows;
}

function processImportRows(rawRows, fileName) {
  if (!rawRows || rawRows.length === 0) {
    alert('The uploaded file does not contain any data rows.');
    return;
  }

  // Get current inventory to detect duplicates
  const existingItems = window.pharmacyStore.getItems();
  const makeKey = (brand, generic, dosage, form) => {
    return `${(brand || '').trim().toLowerCase()}|${(generic || '').trim().toLowerCase()}|${(dosage || '').trim().toLowerCase()}|${(form || '').trim().toLowerCase()}`;
  };
  const existingMap = new Map();
  existingItems.forEach(item => {
    existingMap.set(makeKey(item.brandName, item.genericName, item.dosage, item.dosageForm), item);
  });

  parsedImportData = [];
  let displayRowIndex = 0;

  rawRows.forEach((row, index) => {
    // 1. Exact-first column header mapping so UNIT PRICE never shadows SELLING PRICE
    const findVal = (exactKeys, partialKeys = []) => {
      const rowKeys = Object.keys(row).filter(k => !k.startsWith('_'));
      // Pass 1: exact normalized match
      for (const ek of exactKeys) {
        const cleanEk = ek.trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
        for (const key of rowKeys) {
          const cleanKey = key.trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
          if (cleanKey === cleanEk) {
            return String(row[key] !== undefined ? row[key] : '').trim();
          }
        }
      }
      // Pass 2: partial match
      for (const pk of partialKeys) {
        const cleanPk = pk.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!cleanPk) continue;
        for (const key of rowKeys) {
          const cleanKey = key.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
          if (cleanKey.includes(cleanPk)) {
            return String(row[key] !== undefined ? row[key] : '').trim();
          }
        }
      }
      return '';
    };

    const genericName = findVal(['generic name', 'generic'], ['generic', 'molecule']);
    const brandName = findVal(['brand name', 'brand', 'drug name', 'product name', 'medicine name', 'item name'], ['brand']);
    const dosage = findVal(['dosage', 'strength', 'formulation'], []);
    const dosageForm = findVal(['dosage form', 'form', 'presentation'], ['dosageform']);

    // Skip completely empty template rows (where Generic, Brand, Dosage, and Dosage Form are all blank)
    if (!genericName && !brandName && !dosage && !dosageForm) {
      return;
    }

    const sheetUpper = String(row._sheetName || fileName || '').toUpperCase();
    const category = sheetUpper.includes('GENERIC') && !sheetUpper.includes('BRANDED') ? 'Generic' : 'Branded';

    const flags = [];
    if (!genericName) flags.push('Blank Generic Name');
    if (genericName.startsWith('`')) flags.push('Leading backtick in Generic Name');
    if (!brandName) flags.push('Blank Brand Name');
    if (!dosage) flags.push('Blank Dosage');
    if (!dosageForm) flags.push('Blank Dosage Form');

    const parseNumericField = (str, fieldLabel) => {
      const s = String(str !== undefined && str !== null ? str : '').trim();
      if (s === '') {
        flags.push(`Blank ${fieldLabel}`);
        return 0;
      }
      if (s.startsWith('#')) {
        flags.push(`Formula error in ${fieldLabel} (${s})`);
        return 0;
      }
      if (/^\d+(\.\d+)?(\+\d+(\.\d+)?)+$/.test(s)) {
        return s.split('+').reduce((acc, p) => acc + (parseFloat(p) || 0), 0);
      }
      const cleaned = s.replace(/,/g, '');
      const num = Number(cleaned);
      if (isNaN(num)) {
        flags.push(`Non-numeric ${fieldLabel} ("${s}")`);
        return 0;
      }
      return Math.round(num * 10000) / 10000;
    };

    const rawInitialQty = findVal(['initial quantity', 'initial qty', 'initial qty.', 'initial stock', 'quantity', 'qty', 'stock', 'current stock']);
    const initialQty = parseNumericField(rawInitialQty, 'Initial Quantity');

    const rawUnitPrice = findVal(['unit price', 'cost price', 'unit cost', 'purchase price']);
    const unitPrice = parseNumericField(rawUnitPrice, 'Unit Price');

    const rawNetPrice = findVal(['net price', 'net cost']);
    const netPrice = parseNumericField(rawNetPrice, 'Net Price');

    const rawQtyPerBox = findVal(['qty/box', 'quantity per box', 'qty per box', 'units per box', 'box qty']);
    const qtyPerBox = parseNumericField(rawQtyPerBox, 'QTY/BOX');

    // Note: In GENERIC sheet, Selling Price header is '-'
    const rawSellingPrice = findVal(['selling price', 'retail price', 'srp', '-']);
    const sellingPrice = parseNumericField(rawSellingPrice, 'Selling Price');

    const rawCongUnitPrice = findVal(['congs unit price', "cong's unit price", 'cong unit price']);
    const congUnitPrice = rawCongUnitPrice ? (Number(String(rawCongUnitPrice).replace(/,/g, '')) || 0) : 0;

    const rawCongPrice = findVal(["cong's price", 'congs price', 'cong price']);
    let congPrice = 0;
    if (rawCongPrice) {
      if (rawCongPrice.startsWith('#')) {
        flags.push(`Formula error in Cong's Price (${rawCongPrice})`);
      } else {
        congPrice = Math.round((Number(String(rawCongPrice).replace(/,/g, '')) || 0) * 10000) / 10000;
      }
    }

    const company = findVal(['company', 'manufacturer', 'supplier', 'distributor', 'mfg']);
    if (!company) flags.push('Blank Company');

    const rawExpiry = findVal(['expiry date', 'expiry', 'exp date', 'expiration', 'exp']);
    const expiryDate = normalizeDateString(rawExpiry, flags);

    const errors = [];
    if (initialQty < 0) errors.push('Initial Quantity cannot be negative');
    if (sellingPrice < 0) errors.push('Selling Price cannot be negative');
    if (unitPrice < 0) errors.push('Unit Price cannot be negative');

    const key = makeKey(brandName, genericName, dosage, dosageForm);
    const isDuplicate = existingMap.has(key);
    const existingItem = existingMap.get(key);

    let status = 'valid_new';
    if (errors.length > 0) {
      status = 'invalid';
    } else if (isDuplicate) {
      status = 'duplicate';
    }

    displayRowIndex++;
    parsedImportData.push({
      rowIndex: displayRowIndex,
      status,
      errors,
      warnings: flags,
      key,
      existingItem,
      data: {
        genericName,
        brandName,
        dosage,
        dosageForm,
        unit: dosageForm,
        category,
        sourceSheet: row._sheetName || category.toUpperCase(),
        excelRow: row._excelRow || (index + 2),
        initialQty,
        unitPrice,
        netPrice,
        qtyPerBox,
        sellingPrice,
        congUnitPrice,
        congPrice,
        company,
        supplier: company,
        expiryDate,
        excelExpiryDisplay: rawExpiry,
        rawInitialQty,
        rawExpiry,
        rawUnitPrice,
        rawNetPrice,
        rawQtyPerBox,
        rawSellingPrice,
        rawCongUnitPrice,
        rawCongPrice,
        flags
      }
    });
  });

  // Open Preview Modal and render table
  showImportPreviewModal(fileName);
}

function normalizeDateString(dateVal, flagsArr) {
  if (!dateVal) {
    if (Array.isArray(flagsArr)) flagsArr.push('Blank Expiry Date');
    return '';
  }
  const str = String(dateVal).trim();

  // 1. Already YYYY-MM-DD (check if Excel converted MM/YY into 2026-MM-DD where DD is 27..31)
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const parts = str.split('-').map(Number);
    if (parts[0] === 2026 && parts[2] >= 27 && parts[2] <= 31) {
      const realYear = 2000 + parts[2];
      const lastDay = String(new Date(realYear, parts[1], 0).getDate()).padStart(2, '0');
      return `${realYear}-${String(parts[1]).padStart(2, '0')}-${lastDay}`;
    }
    return str;
  }

  // 2. MM/YY or M/YY or MM-YY (e.g. 10/27, 09/28, 05-27, 02/29, 02/30)
  const mmyyMatch = str.match(/^(\d{1,2})[\/\-]+(\d{2})$/);
  if (mmyyMatch) {
    const m = Number(mmyyMatch[1]);
    const y = 2000 + Number(mmyyMatch[2]);
    if (m >= 1 && m <= 12) {
      const lastDay = String(new Date(y, m, 0).getDate()).padStart(2, '0');
      return `${y}-${String(m).padStart(2, '0')}-${lastDay}`;
    }
  }

  // 3. MM/YYYY or M/YYYY or MM-YYYY (e.g. 08/2028, 10/2027)
  const mmyyyyMatch = str.match(/^(\d{1,2})[\/\-](\d{4})\.?$/);
  if (mmyyyyMatch) {
    const m = Number(mmyyyyMatch[1]);
    const y = Number(mmyyyyMatch[2]);
    if (m >= 1 && m <= 12 && y >= 2000 && y <= 2100) {
      const lastDay = String(new Date(y, m, 0).getDate()).padStart(2, '0');
      return `${y}-${String(m).padStart(2, '0')}-${lastDay}`;
    }
  }

  // 4. MM/DD/YYYY or MM/DD/YY or MM/DD-YYYY
  const slashMatch = str.match(/^(\d{1,2})\/(\d{1,2})[\/\-](\d{2,4})$/);
  if (slashMatch) {
    const m = Number(slashMatch[1]);
    const d = Number(slashMatch[2]);
    const y = slashMatch[3].length === 2 ? 2000 + Number(slashMatch[3]) : Number(slashMatch[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 2000 && y <= 2100) {
      if (y === 2026 && d >= 27 && d <= 31) {
        const realYear = 2000 + d;
        const lastDay = String(new Date(realYear, m, 0).getDate()).padStart(2, '0');
        return `${realYear}-${String(m).padStart(2, '0')}-${lastDay}`;
      }
      const maxDay = new Date(y, m, 0).getDate();
      const clampedDay = Math.min(d, maxDay);
      return `${y}-${String(m).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
    }
  }

  // Preserve exact raw string and flag for review instead of guessing
  if (Array.isArray(flagsArr)) {
    flagsArr.push(`Unclear/Non-standard Expiry Date ("${str}")`);
  }
  return str;
}

function showImportPreviewModal(fileName) {
  const modal = document.getElementById('importPreviewModal');
  if (!modal) return;

  const title = document.getElementById('importPreviewModalTitle');
  if (title) title.textContent = `Import Inventory Preview: ${fileName}`;

  updateImportSummaryStats();
  renderImportPreviewTable();

  modal.style.display = 'flex';
  modal.classList.add('active');
  if (typeof lucide !== 'undefined') {
    lucide.createIcons();
  }
}

function updateImportSummaryStats() {
  const total = parsedImportData.length;
  const newCount = parsedImportData.filter(i => i.status === 'valid_new').length;
  const duplicateCount = parsedImportData.filter(i => i.status === 'duplicate').length;
  const invalidCount = parsedImportData.filter(i => i.status === 'invalid').length;
  const congWarnCount = parsedImportData.filter(i => i.warnings && i.warnings.length > 0).length;

  const statTotal = document.getElementById('importStatTotal');
  const statNew = document.getElementById('importStatNew');
  const statDuplicate = document.getElementById('importStatDuplicate');
  const statInvalid = document.getElementById('importStatInvalid');
  const statCongWarn = document.getElementById('importStatCongWarn');

  if (statTotal) statTotal.textContent = total;
  if (statNew) statNew.textContent = newCount;
  if (statDuplicate) statDuplicate.textContent = duplicateCount;
  if (statInvalid) statInvalid.textContent = invalidCount;
  if (statCongWarn) statCongWarn.textContent = congWarnCount;

  const btnConfirm = document.getElementById('btnConfirmImport');
  const btnConfirmText = document.getElementById('btnConfirmImportText');

  const validTotal = newCount + duplicateCount;

  if (btnConfirm) {
    if (importDuplicateAction === 'skip' && newCount === 0) {
      btnConfirm.disabled = true;
      btnConfirm.style.opacity = '0.5';
      btnConfirm.style.cursor = 'not-allowed';
    } else if (validTotal === 0) {
      btnConfirm.disabled = true;
      btnConfirm.style.opacity = '0.5';
      btnConfirm.style.cursor = 'not-allowed';
    } else {
      btnConfirm.disabled = false;
      btnConfirm.style.opacity = '1';
      btnConfirm.style.cursor = 'pointer';
    }
  }

  if (btnConfirmText) {
    if (importDuplicateAction === 'separate') {
      btnConfirmText.textContent = `Import All ${validTotal} Medicine Record${validTotal === 1 ? '' : 's'} as Separate Entries`;
    } else if (importDuplicateAction === 'update') {
      btnConfirmText.textContent = `Import ${newCount} New + Update ${duplicateCount} Existing`;
    } else {
      btnConfirmText.textContent = `Import ${newCount} New Medicine${newCount === 1 ? '' : 's'} (Skip ${duplicateCount} Duplicates)`;
    }
  }
}

function renderImportPreviewTable() {
  const tbody = document.getElementById('importPreviewTableBody');
  if (!tbody) return;

  if (parsedImportData.length === 0) {
    tbody.innerHTML = `<tr><td colspan="12" style="text-align: center; padding: 2rem; color: var(--text-muted);">No records detected</td></tr>`;
    return;
  }

  tbody.innerHTML = parsedImportData.map(item => {
    const d = item.data;
    let badgeHtml = '';
    let rowBg = '';

    if (item.status === 'valid_new') {
      badgeHtml = `<span style="background: #dcfce7; color: #15803d; font-weight: 700; padding: 2px 6px; border-radius: 4px; font-size: 0.72rem; display: inline-block;">NEW</span>`;
    } else if (item.status === 'duplicate') {
      if (importDuplicateAction === 'separate') {
        badgeHtml = `<span style="background: #dcfce7; color: #166534; font-weight: 700; padding: 2px 6px; border-radius: 4px; font-size: 0.72rem; display: inline-block;" title="Will be imported as a separate inventory entry">SEPARATE ENTRY</span>`;
        rowBg = 'background: #f0fdf4;';
      } else if (importDuplicateAction === 'update') {
        badgeHtml = `<span style="background: #dbeafe; color: #2563eb; font-weight: 700; padding: 2px 6px; border-radius: 4px; font-size: 0.72rem; display: inline-block;" title="Matches existing medicine (${item.existingItem ? item.existingItem.brandName : ''})">UPDATE</span>`;
        rowBg = 'background: #eff6ff;';
      } else {
        badgeHtml = `<span style="background: #fef3c7; color: #b45309; font-weight: 700; padding: 2px 6px; border-radius: 4px; font-size: 0.72rem; display: inline-block;" title="Matches existing medicine (${item.existingItem ? item.existingItem.brandName : ''})">SKIP</span>`;
        rowBg = 'background: #fffbeb;';
      }
    } else {
      badgeHtml = `<span style="background: #fee2e2; color: #b91c1c; font-weight: 700; padding: 2px 6px; border-radius: 4px; font-size: 0.72rem; display: inline-block;" title="${item.errors.join(', ')}">INVALID</span>`;
      rowBg = 'background: #fef2f2;';
    }

    const hasCongWarning = item.warnings && item.warnings.length > 0;
    const congPriceCell = hasCongWarning
      ? `<td style="text-align: right; background: #fff7ed; border-left: 2px solid #ea580c; border-right: 2px solid #ea580c;" title="${item.warnings.join('; ')}">
           <span style="font-weight: 800; color: #c2410c;">₱${fmtMoney(d.congPrice)}</span>
           <div style="font-size: 0.68rem; color: #ea580c; font-weight: 700; display: flex; align-items: center; justify-content: flex-end; gap: 2px;">
             <i data-lucide="alert-triangle" style="width: 10px; height: 10px;"></i> Missing / 0
           </div>
         </td>`
      : `<td class="cong-price-col" style="text-align: right;">₱${fmtMoney(d.congPrice)}</td>`;

    return `
      <tr style="${rowBg} border-bottom: 1px solid var(--border-light);">
        <td style="text-align: center; color: var(--text-muted); font-size: 0.75rem;">${item.rowIndex}</td>
        <td style="text-align: center;">${badgeHtml}</td>
        <td>
          <div style="font-weight: 800; color: var(--text-main); font-size: 0.85rem; text-transform: uppercase;">
            ${escapeHtml(d.genericName)}
          </div>
          <div style="font-size: 0.75rem; color: var(--text-muted); font-weight: 500;">
            ${escapeHtml(d.brandName)}
          </div>
        </td>
        <td>
          <div style="font-weight: 600;">${escapeHtml(d.dosage)}</div>
          <div style="font-size: 0.72rem; color: var(--text-muted);">${escapeHtml(d.dosageForm)}</div>
        </td>
        <td style="text-align: right; font-weight: 700;">${d.initialQty}</td>
        <td style="text-align: right;">₱${fmtMoney(d.unitPrice)}</td>
        <td style="text-align: right;">₱${fmtMoney(d.netPrice)}</td>
        <td style="text-align: right; font-weight: 700; color: var(--primary);">₱${fmtMoney(d.sellingPrice)}</td>
        ${congPriceCell}
        <td style="text-align: center;">${d.qtyPerBox}</td>
        <td>${escapeHtml(d.expiryDate)}</td>
        <td style="max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(d.company)}">
          ${escapeHtml(d.company)}
        </td>
      </tr>
    `;
  }).join('');
}

window.executeInventoryImport = function() {
  if (!parsedImportData || parsedImportData.length === 0) {
    alert('No data to import.');
    return;
  }

  // Filter valid rows (exclude invalid/errored rows)
  const validRows = parsedImportData.filter(i => i.status !== 'invalid');
  if (validRows.length === 0) {
    alert('All records have validation errors. Please fix the file and try again.');
    return;
  }

  const itemsToProcess = validRows.map(r => r.data);

  // Execute bulk import with duplicate mode: 'separate' | 'update' | 'skip'
  const result = window.pharmacyStore.bulkImportItems(itemsToProcess, importDuplicateAction);

  // Capture invalid count before the preview data is cleared
  const invalidCount = parsedImportData.filter(i => i.status === 'invalid').length;

  // Close preview modal
  closeImportPreviewModal();

  // Re-render inventory view
  renderInventoryView(document.getElementById('main-content'));

  // Show styled import summary
  showImportResultDialog(result, invalidCount);
};

function showImportResultDialog(result, invalidCount) {
  const existing = document.getElementById('importResultOverlay');
  if (existing) existing.remove();

  const stat = (icon, label, value, color, bg) => `
    <div style="flex: 1; min-width: 120px; background: ${bg}; border-radius: 12px; padding: 0.9rem 1rem; text-align: left;">
      <div style="display: flex; align-items: center; gap: 6px; color: ${color}; font-size: 0.68rem; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase;">
        <i data-lucide="${icon}" style="width: 13px; height: 13px;"></i> ${label}
      </div>
      <div style="font-size: 1.6rem; font-weight: 800; color: ${color}; margin-top: 4px;">${Number(value).toLocaleString()}</div>
    </div>`;

  const overlay = document.createElement('div');
  overlay.id = 'importResultOverlay';
  overlay.style.cssText = 'position: fixed; inset: 0; background: rgba(15,23,42,0.55); backdrop-filter: blur(4px); display: flex; align-items: center; justify-content: center; z-index: 20000; opacity: 0; transition: opacity 0.2s ease;';
  overlay.innerHTML = `
    <div style="background: var(--bg-card); width: 92%; max-width: 480px; border-radius: 20px; padding: 2rem 1.75rem 1.5rem; text-align: center; box-shadow: 0 25px 60px rgba(15,23,42,0.35); transform: translateY(14px) scale(0.96); transition: transform 0.25s cubic-bezier(.2,.9,.3,1.2);">
      <div style="width: 68px; height: 68px; border-radius: 50%; margin: 0 auto 1rem; background: linear-gradient(135deg, #10b981, #059669); display: flex; align-items: center; justify-content: center; box-shadow: 0 8px 22px rgba(16,185,129,0.4);">
        <i data-lucide="check" style="width: 34px; height: 34px; color: #fff; stroke-width: 3;"></i>
      </div>
      <h3 style="margin: 0; font-size: 1.3rem; font-weight: 800; color: var(--brand-charcoal, var(--text-main));">Import Complete</h3>
      <p style="margin: 0.35rem 0 1.25rem; font-size: 0.85rem; color: var(--text-muted, var(--text-muted));">Your medicine inventory has been updated.</p>
      <div style="display: flex; flex-wrap: wrap; gap: 0.6rem; margin-bottom: 1rem;">
        ${stat('plus-circle', 'Added', result.addedCount, '#047857', '#ecfdf5')}
        ${stat('refresh-cw', 'Updated', result.updatedCount, '#1d4ed8', '#eff6ff')}
      </div>
      <div style="display: flex; flex-wrap: wrap; gap: 0.6rem; margin-bottom: 1.25rem;">
        ${stat('skip-forward', 'Skipped', result.skippedCount, '#b45309', '#fffbeb')}
        ${stat('alert-circle', 'Invalid', invalidCount, '#b91c1c', '#fef2f2')}
      </div>
      <div style="display: flex; align-items: center; justify-content: center; gap: 6px; font-size: 0.75rem; color: var(--text-muted); background: var(--bg-subtle); border-radius: 10px; padding: 0.55rem 0.75rem; margin-bottom: 1.25rem;">
        <i data-lucide="shield-check" style="width: 14px; height: 14px; color: #10b981;"></i>
        ${result.backedUp ? 'A safety backup was created before importing.' : 'There was no room in this browser to keep a backup copy.'}
      </div>
      <button id="importResultDoneBtn" class="btn-primary" style="width: 100%; justify-content: center; padding: 0.8rem; font-size: 0.95rem; font-weight: 700; border-radius: 12px;">Done</button>
    </div>`;
  document.body.appendChild(overlay);

  const close = () => {
    overlay.style.opacity = '0';
    setTimeout(() => overlay.remove(), 200);
  };
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
  overlay.querySelector('#importResultDoneBtn').addEventListener('click', close);

  if (typeof lucide !== 'undefined') lucide.createIcons();
  requestAnimationFrame(() => {
    overlay.style.opacity = '1';
    overlay.firstElementChild.style.transform = 'translateY(0) scale(1)';
  });
}
