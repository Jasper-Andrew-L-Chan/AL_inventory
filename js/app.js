/**
 * Application Router & Main Coordinator
 * Manages view switching, sidebar state, and event listening
 */

class AppRouter {
  constructor() {
    this.currentView = 'home';
    this.contentEl = document.getElementById('main-content');
    this.pageTitleEl = document.getElementById('pageTitle');
  }

  init() {
    if (!this._listenersBound) {
      this._listenersBound = true;
      this.bindEvents();
      this.bindGlobalShortcuts();
    }
    this.navigate('home');
  }

  bindEvents() {
    // Listen for custom store updates
    window.addEventListener('pharmacy:items-updated', () => {
      this.updateBadges();
      if (this.currentView === 'inventory' || this.currentView === 'transactions' || this.currentView === 'dashboard') {
        this.renderCurrent();
      }
    });

    window.addEventListener('pharmacy:txns-updated', () => {
      if (this.currentView === 'transactions' || this.currentView === 'dashboard' || this.currentView === 'reports') {
        this.renderCurrent();
      }
    });

    // Changes made by OTHER PCs arrive through the central database sync.
    // Re-render the affected screen, but never while the user is typing or a dialog is open.
    window.addEventListener('pharmacy:remote-sync', (e) => {
      const c = (e && e.detail) || {};
      this.updateBadges();
      const viewsFor = {
        items: ['home', 'inventory', 'transactions', 'dashboard', 'reports'],
        txns: ['home', 'transactions', 'dashboard', 'reports', 'cashdrawer'],
        settings: ['home', 'settings'],
        drawer: ['cashdrawer'],
        users: ['staff']
      };
      const affected = Object.keys(viewsFor).some(k => c[k] && viewsFor[k].includes(this.currentView));
      if (affected) this.safeRender(!!c.items);
    });
  }

  safeRender(itemsChanged = false) {
    const active = document.activeElement;
    // A ticked inventory row is remembered, so redrawing loses nothing
    const isTickbox = this.currentView === 'inventory' && active && active.type === 'checkbox';
    const isTyping = active && !isTickbox && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName);
    const dialogOpen = document.querySelector('.modal-overlay.active, .custom-modal-backdrop, #customNoticeModal, #importResultOverlay, #securityNoticeOverlay');

    // If a modal dialog is open, defer re-render until it's closed
    if (dialogOpen) {
      clearTimeout(this._safeRenderTimer);
      this._safeRenderTimer = setTimeout(() => this.safeRender(), 2000);
      return;
    }

    // If on transactions view and user is on 'IN - OUT LOGS' tab, update the log table smoothly
    if (this.currentView === 'transactions') {
      const logsContainer = document.getElementById('inOutLogsTabContainer');
      if (logsContainer && !isTyping) {
        // User is viewing the In-Out Logs tab and not typing into a search input: refresh the view cleanly
        const scrollBox = document.getElementById('inOutTableScrollBox');
        const scrollPos = scrollBox ? scrollBox.scrollTop : 0;
        this.renderCurrent();
        const newScrollBox = document.getElementById('inOutTableScrollBox');
        if (newScrollBox && scrollPos) newScrollBox.scrollTop = scrollPos;
        return;
      }
      if (isTyping) {
        // User is typing in the customer order form or search filter: defer re-render
        clearTimeout(this._safeRenderTimer);
        this._safeRenderTimer = setTimeout(() => this.safeRender(), 2000);
        return;
      }
    }

    // For other views (inventory, home, dashboard, reports): if typing in an input, defer
    if (isTyping) {
      if (itemsChanged && this.currentView === 'inventory') window.refreshInventoryWhileTyping(active);
      clearTimeout(this._safeRenderTimer);
      this._safeRenderTimer = setTimeout(() => this.safeRender(), 2000);
      return;
    }

    if (window.authStore && window.authStore.hasPermission(this.currentView)) {
      this.renderCurrent();
    }
  }

  bindGlobalShortcuts() {

    // Keyboard shortcuts: Esc for modals
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const modals = document.querySelectorAll('.modal-overlay.active');
        modals.forEach(m => m.classList.remove('active'));
      }
    });

    // Check shift schedule periodically (every 30 seconds) and when user refocuses tab
    setInterval(() => {
      if (window.pharmacyStore && typeof window.pharmacyStore.checkAndResetShiftStock === 'function') {
        window.pharmacyStore.checkAndResetShiftStock();
      }
    }, 30000);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && window.pharmacyStore && typeof window.pharmacyStore.checkAndResetShiftStock === 'function') {
        window.pharmacyStore.checkAndResetShiftStock();
      }
    });
  }

  navigate(viewName) {
    // Check permission
    const hasAccess = window.authStore && typeof window.authStore.hasPermission === 'function'
      ? window.authStore.hasPermission(viewName)
      : true;

    const prevView = this.currentView;
    this.currentView = viewName;

    // Update active nav in sidebar
    document.querySelectorAll('.nav-item').forEach(el => {
      if (el.getAttribute('data-view') === viewName) {
        el.classList.add('active');
      } else {
        el.classList.remove('active');
      }
    });

    // Update Page Header Title
    const titles = {
      home: 'Home',
      dashboard: 'Dashboard',
      inventory: 'Medicine Inventory & Batches',
      transactions: 'In - Out (Stock Movements & Logs)',
      reports: 'Reports & Analytics',
      staff: 'Pharmacy Staff & Access Control',
      cashdrawer: 'Cash Drawer',
      settings: 'Settings'
    };
    if (this.pageTitleEl) {
      this.pageTitleEl.textContent = titles[viewName] || 'AffordaLabs Pharmacy';
    }

    if (!hasAccess) {
      this.renderAccessDenied(viewName);
    } else {
      this.renderCurrent();
    }
    this.updateBadges();
    if (viewName !== prevView) this.playPageTransition();
  }

  /**
   * Subtle fade + 10px upward slide on the content area (opacity/transform only, compositor-run).
   * Content is already rendered before this starts, so data/render never waits on the animation.
   * A new call cancels the previous one, so the latest tab click always wins.
   */
  playPageTransition() {
    const el = this.contentEl;
    if (!el || typeof el.animate !== 'function') return;
    if (this._pageAnim) {
      this._pageAnim.cancel();
      this._pageAnim = null;
    }
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const anim = el.animate(
      [
        { opacity: 0, transform: 'translate3d(0, 10px, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' }
      ],
      { duration: 200, easing: 'ease-out' }
    );
    this._pageAnim = anim;
    const done = () => { if (this._pageAnim === anim) this._pageAnim = null; };
    anim.onfinish = done;
    anim.oncancel = done;
  }

  renderAccessDenied(viewName) {
    if (!this.contentEl) return;
    const session = window.authStore ? window.authStore.getSession() : null;
    const roleName = session ? (session.role || session.level || 'Staff') : 'User';
    const titles = {
      home: 'Home',
      dashboard: 'Dashboard',
      inventory: 'Medicine Inventory',
      transactions: 'In - Out Logs',
      reports: 'Reports & Analytics',
      staff: 'Staff Management',
      cashdrawer: 'Cash Drawer',
      settings: 'System Settings'
    };
    const modTitle = titles[viewName] || viewName;

    this.contentEl.innerHTML = `
      <div style="display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 58vh; text-align: center; padding: 2rem;">
        <div style="width: 72px; height: 72px; border-radius: 50%; background: #fee2e2; color: #ef4444; display: flex; align-items: center; justify-content: center; margin-bottom: 1.25rem; box-shadow: 0 4px 12px rgba(239, 68, 68, 0.15);">
          <i data-lucide="shield-alert" style="width: 38px; height: 38px;"></i>
        </div>
        <h2 style="font-size: 1.45rem; font-weight: 800; color: var(--text-main); margin-bottom: 0.5rem;">Access Restricted</h2>
        <p style="font-size: 0.92rem; color: var(--text-muted); max-width: 480px; line-height: 1.5; margin-bottom: 1.5rem;">
          Your user account <strong>(@${session ? session.username : 'user'})</strong> with role <strong>${roleName}</strong> does not have permission to access the <strong>${modTitle}</strong> module.
        </p>
        <div style="background: var(--bg-subtle); border: 1px solid var(--border-color); border-radius: 8px; padding: 0.85rem 1.25rem; margin-bottom: 1.5rem; font-size: 0.8rem; color: var(--text-muted); max-width: 480px; display: flex; align-items: center; gap: 8px; text-align: left;">
          <i data-lucide="info" style="width: 16px; height: 16px; color: var(--primary); flex-shrink: 0;"></i>
          <span>To request access to this tab, contact the Pharmacy Owner (Jasper Andrew Chan) or System Administrator to grant permissions in the <strong>Staff</strong> tab.</span>
        </div>
        <button onclick="window.appRouter.navigate('home')" class="btn-primary" style="background: var(--primary); display: inline-flex; align-items: center; gap: 6px;">
          <i data-lucide="arrow-left" style="width: 16px; height: 16px;"></i> Return to Allowed Overview
        </button>
      </div>
    `;

    if (typeof lucide !== 'undefined') {
      lucide.createIcons();
    }
  }

  renderCurrent() {
    if (!this.contentEl) return;

    switch (this.currentView) {
      case 'home':
        renderHomeView(this.contentEl);
        break;
      case 'dashboard':
        renderDashboardView(this.contentEl);
        break;
      case 'inventory':
        renderInventoryView(this.contentEl);
        break;
      case 'transactions':
        renderTransactionsView(this.contentEl);
        break;
      case 'reports':
        renderReportsView(this.contentEl);
        break;
      case 'staff':
        renderStaffView(this.contentEl);
        break;
      case 'cashdrawer':
        renderCashDrawerView(this.contentEl);
        break;
      case 'settings':
        renderSettingsView(this.contentEl);
        break;
      default:
        renderHomeView(this.contentEl);
    }

    if (typeof lucide !== 'undefined') {
      lucide.createIcons();
    }
  }

  updateBadges() {
    const { lowStockCount, expiringSoonCount, totalAlerts } = window.pharmacyStore.getAlertCounts();

    // Update topbar branch badge dynamically from settings
    const branchEl = document.getElementById('topbarBranchName');
    if (branchEl && window.pharmacyStore) {
      const settings = window.pharmacyStore.getSettings();
      if (settings && settings.branch) branchEl.textContent = settings.branch;
    }

    // Sidebar Inventory badge
    const invBadge = document.getElementById('inventoryBadge');
    if (invBadge) {
      if (lowStockCount > 0) {
        invBadge.textContent = lowStockCount;
        invBadge.style.display = 'inline-block';
      } else {
        invBadge.style.display = 'none';
      }
    }

    // Topbar notification bell dot & count
    const notifDot = document.getElementById('notifBadgeDot');
    if (notifDot) {
      notifDot.style.display = totalAlerts > 0 ? 'block' : 'none';
    }

    const notifHeaderCount = document.getElementById('notifHeaderCount');
    if (notifHeaderCount) {
      notifHeaderCount.textContent = totalAlerts;
    }
  }
}

// ── Topbar Alerts Dropdown Handlers ──────────────────────────────────────────
let currentNotifFilter = 'all';

window.toggleAlertsDropdown = function (event) {
  if (event) event.stopPropagation();
  const dd = document.getElementById('alertsDropdown');
  if (!dd) return;

  const isVisible = dd.classList.contains('show');
  if (isVisible) {
    dd.classList.remove('show');
  } else {
    renderAlertsDropdownContent();
    dd.classList.add('show');
    if (typeof lucide !== 'undefined') lucide.createIcons();
  }
};

window.closeAlertsDropdown = function () {
  const dd = document.getElementById('alertsDropdown');
  if (dd) dd.classList.remove('show');
};

// Close dropdown when clicking outside
document.addEventListener('click', function (e) {
  const wrapper = document.querySelector('.notif-dropdown-wrapper');
  if (wrapper && !wrapper.contains(e.target)) {
    window.closeAlertsDropdown();
  }
});

window.filterNotifTab = function (filter) {
  currentNotifFilter = filter;
  ['all', 'restock', 'expiry'].forEach(f => {
    const btn = document.getElementById('tabNotif' + f.charAt(0).toUpperCase() + f.slice(1));
    if (btn) {
      if (f === filter) btn.classList.add('active');
      else btn.classList.remove('active');
    }
  });
  renderAlertsDropdownContent();
};

window.renderAlertsDropdownContent = function () {
  const container = document.getElementById('notifListContainer');
  if (!container) return;

  const items = window.pharmacyStore.getItems();
  const now = new Date();
  const in90Days = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

  const lowStockItems = items.filter(i => (Number(i.currentStock) || 0) <= (Number(i.reorderLevel) || 10));
  const expiringItems = items.filter(i => {
    if (!i.expiryDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(i.expiryDate).trim())) return false;
    const exp = new Date(String(i.expiryDate).trim() + 'T00:00:00');
    return !isNaN(exp.getTime()) && exp <= in90Days;
  }).sort((a, b) => new Date(String(a.expiryDate).trim() + 'T00:00:00') - new Date(String(b.expiryDate).trim() + 'T00:00:00'));

  let alertEntries = [];

  if (currentNotifFilter === 'all' || currentNotifFilter === 'restock') {
    lowStockItems.forEach(item => {
      const isCritical = (Number(item.currentStock) || 0) === 0;
      alertEntries.push({
        type: 'restock',
        itemId: item.id,
        title: (item.genericName ? `${item.genericName} (${item.brandName})` : item.brandName),
        sub: `Current Stock: ${item.currentStock} ${item.unit || 'units'} (Reorder Level: ${item.reorderLevel || 10})`,
        batch: item.batchLot || 'N/A',
        severity: isCritical ? 'danger' : 'warning',
        badgeText: isCritical ? 'OUT OF STOCK' : 'LOW STOCK - REORDER',
        icon: 'package-plus',
        actionLabel: 'Restock'
      });
    });
  }

  if (currentNotifFilter === 'all' || currentNotifFilter === 'expiry') {
    expiringItems.forEach(item => {
      const expDate = new Date(item.expiryDate);
      const daysLeft = Math.ceil((expDate - now) / (1000 * 60 * 60 * 24));
      const isExpired = daysLeft <= 0;
      const isCritical = daysLeft <= 30;

      alertEntries.push({
        type: 'expiry',
        itemId: item.id,
        title: (item.genericName ? `${item.genericName} (${item.brandName})` : item.brandName),
        sub: `Expires: ${String(item.expiryDate).replace(/^(\d{4})-(\d{2})-\d{2}$/, '$2/$1')} (Lot: ${item.batchLot || 'N/A'}) • Stock: ${item.currentStock} ${item.unit || 'units'}`,
        batch: item.batchLot || 'N/A',
        severity: isExpired || isCritical ? 'danger' : 'warning',
        badgeText: isExpired ? 'EXPIRED' : (daysLeft <= 30 ? `EXPIRES IN ${daysLeft}D` : `EXPIRING SOON (${daysLeft}D)`),
        icon: 'clock',
        actionLabel: 'Inspect'
      });
    });
  }

  // Update header count
  const countEl = document.getElementById('notifHeaderCount');
  if (countEl) countEl.textContent = lowStockItems.length + expiringItems.length;

  const syncEl = document.getElementById('notifSyncTime');
  if (syncEl) syncEl.textContent = `${alertEntries.length} alert${alertEntries.length === 1 ? '' : 's'} active`;

  if (alertEntries.length === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 2.2rem 1.2rem; color: var(--text-muted);">
        <div style="margin-bottom: 0.5rem; display: flex; justify-content: center; color: #10b981;">
          <i data-lucide="check-circle" style="width: 32px; height: 32px;"></i>
        </div>
        <div style="font-weight: 700; font-size: 0.88rem; color: var(--text-main);">No Immediate Alerts</div>
        <div style="font-size: 0.74rem; margin-top: 4px;">
          All medicine stocks are above reorder thresholds and no batches are expiring within 90 days.
        </div>
      </div>
    `;
    if (typeof lucide !== 'undefined') lucide.createIcons();
    return;
  }

  container.innerHTML = alertEntries.map(entry => `
    <div class="notif-item" onclick="openMedicineFromAlert('${entry.itemId}')" title="Click to view and adjust stock">
      <div class="notif-icon-circle ${entry.severity}">
        <i data-lucide="${entry.icon}" style="width: 16px; height: 16px;"></i>
      </div>
      <div class="notif-content">
        <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 4px; margin-bottom: 2px;">
          <div class="notif-title">${entry.title}</div>
          <span class="notif-badge-pill ${entry.severity}">${entry.badgeText}</span>
        </div>
        <div class="notif-sub">${entry.sub}</div>
      </div>
    </div>
  `).join('');

  if (typeof lucide !== 'undefined') lucide.createIcons();
};

window.goToAlertsTab = function () {
  window.closeAlertsDropdown();
  if (window.appRouter) {
    window.appRouter.navigate('inventory');
    setTimeout(() => {
      if (typeof window.switchInventoryTab === 'function') {
        window.switchInventoryTab('expiry-alerts');
      }
    }, 100);
  }
};

window.openMedicineFromAlert = function (itemId) {
  window.closeAlertsDropdown();
  if (window.appRouter) {
    window.appRouter.navigate('inventory');
    setTimeout(() => {
      if (typeof window.openEditMedicineModal === 'function') {
        window.openEditMedicineModal(itemId);
      }
    }, 150);
  }
};

// Global helper to update top navigation bar user profile dynamically
window.updateUserProfileUI = function () {
  const session = window.authStore ? window.authStore.getSession() : null;
  const avatarEl = document.querySelector('.user-avatar span');
  const nameEl = document.querySelector('.user-name');
  const roleEl = document.querySelector('.user-role');

  if (session) {
    if (avatarEl) avatarEl.textContent = session.initials || session.firstName.slice(0, 2).toUpperCase();
    if (nameEl) nameEl.textContent = session.fullName;
    if (roleEl) {
      const displayRole = session.role === 'Owner / Administrator'
        ? (session.level === 'Owner' ? 'Owner' : 'Administrator')
        : session.role;
      roleEl.textContent = displayRole;
    }
  } else {
    if (avatarEl) avatarEl.textContent = '--';
    if (nameEl) nameEl.textContent = 'Guest';
    if (roleEl) roleEl.textContent = 'Not Logged In';
  }

  // Update badge notifications
  if (window.appRouter) {
    window.appRouter.updateBadges();
  }

  // Visual permission indicators on sidebar nav items
  document.querySelectorAll('.sidebar-nav .nav-item[data-view]').forEach(item => {
    const view = item.getAttribute('data-view');
    const hasPerm = window.authStore && typeof window.authStore.hasPermission === 'function'
      ? window.authStore.hasPermission(view)
      : true;

    // Check if lock badge already exists
    let lockBadge = item.querySelector('.nav-lock-badge');

    if (!hasPerm) {
      item.style.opacity = '0.5';
      item.title = 'Access Restricted by Admin/Owner';
      if (!lockBadge) {
        lockBadge = document.createElement('span');
        lockBadge.className = 'nav-lock-badge';
        lockBadge.style.cssText = 'margin-left: auto; font-size: 0.65rem; color: #ef4444; display: flex; align-items: center;';
        lockBadge.innerHTML = '<i data-lucide="lock" style="width: 12px; height: 12px;"></i>';
        item.appendChild(lockBadge);
      }
    } else {
      item.style.opacity = '1';
      item.title = '';
      if (lockBadge) {
        lockBadge.remove();
      }
    }
  });

  if (typeof lucide !== 'undefined') {
    lucide.createIcons();
  }
};

window.bootApp = function () {
  window.updateUserProfileUI();
  if (!window.appRouter) {
    window.appRouter = new AppRouter();
  }
  window.appRouter.init();
};

document.addEventListener('DOMContentLoaded', () => {
  // Listen for auth session updates
  window.addEventListener('pharmacy:auth-changed', () => {
    window.updateUserProfileUI();
  });

  // Listen for item changes to re-check stock badges
  window.addEventListener('pharmacy:items-updated', () => {
    if (window.appRouter) window.appRouter.updateBadges();
  });

  // Check if user is authenticated
  if (window.authStore && !window.authStore.isLoggedIn()) {
    renderLoginPage();
  } else {
    const overlay = document.getElementById('login-overlay');
    if (overlay) overlay.style.display = 'none';
    window.bootApp();
  }

  // Initialize theme mode
  window.initThemeMode();
});

// ── Theme Mode (Dark / Light) Coordinator ────────────────────────────────────
const THEME_STORAGE_KEY = 'al_theme_mode';

window.initThemeMode = function () {
  const saved = localStorage.getItem(THEME_STORAGE_KEY) || 'light';
  window.applyThemeMode(saved === 'dark');
};

window.toggleThemeMode = function () {
  const isDark = document.body.classList.contains('dark-mode');
  window.applyThemeMode(!isDark);
};

window.applyThemeMode = function (isDark) {
  const labelEl = document.getElementById('themeToggleLabel');
  const iconEl = document.getElementById('themeToggleIcon');

  if (isDark) {
    document.body.classList.add('dark-mode');
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    if (labelEl) labelEl.textContent = 'Dark Mode';
    if (iconEl) iconEl.innerHTML = '<i data-lucide="moon"></i>';
  } else {
    document.body.classList.remove('dark-mode');
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    if (labelEl) labelEl.textContent = 'Dark Mode';
    if (iconEl) iconEl.innerHTML = '<i data-lucide="moon"></i>';
  }

  if (typeof lucide !== 'undefined') {
    lucide.createIcons();
  }
};

// ── Hardware Performance Mode (Auto-detection & Low-Spec PC Optimization) ──
const PERF_MODE_KEY = 'al_perf_mode';

window.detectHardwarePerformance = function () {
  const saved = localStorage.getItem(PERF_MODE_KEY);
  if (saved !== null) {
    return saved === 'low';
  }

  // Automatic hardware heuristics for lower-spec machines
  const cores = navigator.hardwareConcurrency || 4;
  const memory = navigator.deviceMemory || 8; // in GB if supported

  // If machine has <= 2 CPU cores or <= 4GB RAM, default to low-spec mode for speed
  const isLowSpec = cores <= 2 || memory <= 4;
  return isLowSpec;
};

window.initPerformanceMode = function () {
  const isLowSpec = window.detectHardwarePerformance();
  window.applyPerformanceMode(isLowSpec, false);
};

window.applyPerformanceMode = function (isLow, save = true) {
  if (save) {
    localStorage.setItem(PERF_MODE_KEY, isLow ? 'low' : 'high');
  }
  if (isLow) {
    document.body.classList.add('low-spec-mode');
  } else {
    document.body.classList.remove('low-spec-mode');
  }
  const toggle = document.getElementById('perfModeCheckbox');
  if (toggle) toggle.checked = isLow;
};

window.togglePerformanceMode = function (enabled) {
  window.applyPerformanceMode(enabled, true);
};

// Initialize theme & performance mode
window.initThemeMode();
window.initPerformanceMode();

// ── System Version & Build Telemetry ─────────────────────────────────────────
window.APP_CONFIG = {
  version: '2.2.1',
  build: 'rev.20',
  commit: 'b71e84a',
  buildDate: '2026-10-22',
  environment: window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' ? 'Local Development' : 'Production Cloud'
};

window.updateAppVersionDisplay = function () {
  const verEl = document.getElementById('appVersionText');
  if (verEl) {
    const store = window.pharmacyStore;
    const serverVer = store && store.serverVersion > 0 ? `.${store.serverVersion}` : '';
    verEl.textContent = `v${window.APP_CONFIG.version}${serverVer}`;
    verEl.title = `AffordaLabs POS v${window.APP_CONFIG.version} (Build ${window.APP_CONFIG.build} - ${window.APP_CONFIG.commit})`;
  }

  const pillEl = document.getElementById('appSyncStatusPill');
  const dotEl = document.getElementById('appSyncStatusDot');
  const labelEl = document.getElementById('appSyncStatusLabel');
  if (pillEl && dotEl && labelEl && window.pharmacyStore) {
    const st = window.pharmacyStore.status || {};
    if (st.state === 'offline' || st.state === 'error') {
      dotEl.style.background = '#ef4444';
      pillEl.style.color = '#dc2626';
      pillEl.style.background = 'rgba(239, 68, 68, 0.1)';
      labelEl.textContent = 'Offline';
    } else if (st.state === 'syncing' || (window.pharmacyStore.outbox && window.pharmacyStore.outbox.length)) {
      dotEl.style.background = '#3b82f6';
      pillEl.style.color = '#2563eb';
      pillEl.style.background = 'rgba(59, 130, 246, 0.1)';
      labelEl.textContent = 'Syncing';
    } else {
      dotEl.style.background = '#10b981';
      pillEl.style.color = '#059669';
      pillEl.style.background = 'rgba(16, 185, 129, 0.1)';
      labelEl.textContent = 'Live';
    }
  }
};

window.showSystemVersionInfo = function () {
  const existing = document.getElementById('systemVersionModal');
  if (existing) existing.remove();

  const store = window.pharmacyStore;
  const itemsCount = store ? store.getItems().length : 0;
  const txnsCount = store ? store.getTransactions().length : 0;
  const dbVer = store && store.serverVersion !== undefined ? store.serverVersion : 'Local';
  const outboxPending = store && store.outbox ? store.outbox.length : 0;
  const user = window.authStore && window.authStore.getCurrentUser ? window.authStore.getCurrentUser() : null;

  const modal = document.createElement('div');
  modal.id = 'systemVersionModal';
  modal.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.6);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;z-index:99999;animation:fadeIn 0.2s ease;';
  modal.innerHTML = `
    <div style="background:var(--bg-card);border-radius:18px;width:90%;max-width:440px;box-shadow:0 25px 50px -12px rgba(0,0,0,0.3);overflow:hidden;border:1px solid rgba(226,232,240,0.8);">
      <div style="padding:1.25rem 1.5rem;background:linear-gradient(135deg, #028090 0%, #00a896 100%);color:white;display:flex;align-items:center;justify-content:space-between;">
        <div style="display:flex;align-items:center;gap:0.65rem;">
          <div style="width:36px;height:36px;border-radius:8px;background:rgba(255,255,255,0.2);display:flex;align-items:center;justify-content:center;">
            <i data-lucide="layers" style="width:20px;height:20px;color:white;"></i>
          </div>
          <div>
            <h3 style="margin:0;font-size:1.05rem;font-weight:700;">System Version & Diagnostics</h3>
            <p style="margin:0;font-size:0.75rem;opacity:0.9;">AffordaLabs Pharmacy Management</p>
          </div>
        </div>
        <button onclick="document.getElementById('systemVersionModal').remove()" style="background:none;border:none;color:white;cursor:pointer;padding:4px;display:flex;align-items:center;">
          <i data-lucide="x" style="width:20px;height:20px;"></i>
        </button>
      </div>

      <div style="padding:1.25rem 1.5rem;">
        <div style="background:var(--bg-subtle);border:1px solid var(--border-color);border-radius:12px;padding:0.9rem 1rem;margin-bottom:1rem;display:flex;justify-content:space-between;align-items:center;">
          <div>
            <div style="font-size:0.7rem;font-weight:700;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.04em;">Release Version</div>
            <div style="font-size:1.4rem;font-weight:900;color:var(--text-main);font-family:monospace;margin-top:2px;">
              v${window.APP_CONFIG.version}
            </div>
          </div>
          <span style="font-size:0.75rem;font-weight:700;padding:4px 10px;border-radius:9999px;background:#ecfdf5;color:#047857;border:1px solid #bbf7d0;">
            ${window.APP_CONFIG.environment}
          </span>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.65rem;margin-bottom:1rem;font-size:0.78rem;">
          <div style="background:var(--bg-muted);padding:0.65rem 0.85rem;border-radius:8px;">
            <div style="color:var(--text-muted);font-size:0.68rem;font-weight:600;">BUILD ITERATION</div>
            <div style="font-weight:700;color:var(--text-main);font-family:monospace;">${window.APP_CONFIG.build} (${window.APP_CONFIG.commit})</div>
          </div>
          <div style="background:var(--bg-muted);padding:0.65rem 0.85rem;border-radius:8px;">
            <div style="color:var(--text-muted);font-size:0.68rem;font-weight:600;">CENTRAL DB STATE</div>
            <div style="font-weight:700;color:var(--text-main);font-family:monospace;">Revision #${dbVer}</div>
          </div>
          <div style="background:var(--bg-muted);padding:0.65rem 0.85rem;border-radius:8px;">
            <div style="color:var(--text-muted);font-size:0.68rem;font-weight:600;">ACTIVE INVENTORY</div>
            <div style="font-weight:700;color:var(--text-main);">${itemsCount.toLocaleString()} medicines</div>
          </div>
          <div style="background:var(--bg-muted);padding:0.65rem 0.85rem;border-radius:8px;">
            <div style="color:var(--text-muted);font-size:0.68rem;font-weight:600;">SYNC OUTBOX</div>
            <div style="font-weight:700;color:${outboxPending ? '#ea580c' : '#16a34a'};">${outboxPending ? outboxPending + ' pending ops' : 'All synced ✓'}</div>
          </div>
        </div>

        <div style="font-size:0.75rem;color:var(--text-muted);border-top:1px solid var(--border-color);padding-top:0.75rem;display:flex;justify-content:space-between;align-items:center;">
          <span>Active user: <strong>${user ? user.name : 'Guest'}</strong></span>
          <span>Role: <strong>${user ? user.role : 'N/A'}</strong></span>
        </div>
      </div>

      <div style="padding:0.85rem 1.5rem;background:var(--bg-subtle);border-top:1px solid var(--border-color);display:flex;justify-content:flex-end;">
        <button onclick="document.getElementById('systemVersionModal').remove()" class="btn-primary" style="padding:0.45rem 1.25rem;font-size:0.82rem;">
          Close Diagnostics
        </button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  if (typeof lucide !== 'undefined') lucide.createIcons();
};

// Initial version display update
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => window.updateAppVersionDisplay());
} else {
  window.updateAppVersionDisplay();
}

window.addEventListener('pharmacy:remote-sync', () => {
  if (typeof window.updateAppVersionDisplay === 'function') {
    window.updateAppVersionDisplay();
  }
});


