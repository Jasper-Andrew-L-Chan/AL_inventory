/**
 * Shared "Date Filter" popover (Today / Yesterday / This Month / Last Month, or a custom From-To).
 * Dates are plain YYYY-MM-DD in Asia/Manila. Usage:
 *   DateFilter.render('myKey', { from, to }, (from, to) => { ...apply and re-render... })
 */
(function () {
  const handlers = {};
  const pad = n => String(n).padStart(2, '0');

  function today() {
    return window.pharmacyStore && window.pharmacyStore.getManilaDateStr
      ? window.pharmacyStore.getManilaDateStr()
      : new Date().toISOString().split('T')[0];
  }
  function shift(dateStr, days) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + days));
    return dt.getUTCFullYear() + '-' + pad(dt.getUTCMonth() + 1) + '-' + pad(dt.getUTCDate());
  }
  function presetRange(preset) {
    const t = today();
    const [y, m] = t.split('-').map(Number);
    if (preset === 'yesterday') { const yd = shift(t, -1); return { from: yd, to: yd }; }
    if (preset === 'month') {
      return { from: y + '-' + pad(m) + '-01', to: y + '-' + pad(m) + '-' + pad(new Date(Date.UTC(y, m, 0)).getUTCDate()) };
    }
    if (preset === 'lastmonth') {
      const ly = m === 1 ? y - 1 : y, lm = m === 1 ? 12 : m - 1;
      return { from: ly + '-' + pad(lm) + '-01', to: ly + '-' + pad(lm) + '-' + pad(new Date(Date.UTC(ly, lm, 0)).getUTCDate()) };
    }
    return { from: t, to: t };
  }
  function detectPreset(from, to) {
    for (const p of ['today', 'yesterday', 'month', 'lastmonth']) {
      const r = presetRange(p);
      if (r.from === from && r.to === to) return p;
    }
    return 'custom';
  }
  function label(d) {
    const [y, m, day] = d.split('-').map(Number);
    const md = new Date(Date.UTC(y, m - 1, day)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
    return y !== Number(today().slice(0, 4)) ? md + ', ' + y : md;
  }
  function rangeLabel(from, to) {
    if (!from && !to) return 'All dates';
    return label(from || to) + ' – ' + label(to || from);
  }

  function render(key, range, onApply) {
    handlers[key] = onApply;
    const from = range.from || '', to = range.to || '';
    const preset = from || to ? detectPreset(from, to) : '';
    const radio = (val, text) => `
      <label style="display: flex; align-items: center; gap: 6px; font-size: 0.84rem; font-weight: 600; color: var(--text-main); cursor: pointer;">
        <input type="radio" name="dfPreset_${key}" value="${val}" ${preset === val ? 'checked' : ''} onchange="DateFilter.pick('${key}', '${val}')" style="accent-color: var(--primary);" /> ${text}
      </label>`;
    const inputStyle = 'width: 100%; padding: 0.4rem 0.6rem; font-size: 0.82rem; color-scheme: light dark;';
    return `
      <div style="position: relative; display: inline-block;" data-df="${key}">
        <button type="button" data-df-button="${key}" onclick="DateFilter.toggle('${key}')" style="background: var(--bg-card); color: var(--text-main); border: 1px solid var(--border-color); border-radius: var(--radius-sm); padding: 0.4rem 0.7rem; display: flex; align-items: center; gap: 0.6rem; font: 600 0.82rem Inter, system-ui, sans-serif; cursor: pointer; box-shadow: var(--shadow-sm);" title="Change the date range">
          <span style="font-size: 0.7rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.04em;">Date Filter</span>
          <span>${rangeLabel(from, to)}</span>
          <i data-lucide="calendar" style="width: 15px; height: 15px; color: var(--primary);"></i>
        </button>
        <div id="dfPopover_${key}" style="display: none; position: absolute; left: 0; top: calc(100% + 6px); z-index: 60; width: 330px; background: var(--bg-card); border: 1px solid var(--border-color); border-radius: var(--radius-md); box-shadow: var(--shadow-lg); padding: 1rem;">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.75rem;">
            <strong style="font-size: 0.92rem; color: var(--text-main);">Date Filter</strong>
            <button type="button" onclick="DateFilter.toggle('${key}', false)" style="background: none; border: none; cursor: pointer; font-size: 1.1rem; color: var(--text-muted); line-height: 1;" aria-label="Close">×</button>
          </div>
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.5rem 0.75rem; margin-bottom: 0.75rem;">
            ${radio('today', 'Today')}${radio('yesterday', 'Yesterday')}${radio('month', 'This Month')}${radio('lastmonth', 'Last Month')}
          </div>
          <div style="display: flex; align-items: center; gap: 0.6rem; color: var(--text-muted); font-size: 0.72rem; font-weight: 700; margin: 0.25rem 0 0.6rem;">
            <span style="flex: 1; height: 1px; background: var(--border-color);"></span>OR<span style="flex: 1; height: 1px; background: var(--border-color);"></span>
          </div>
          <label style="display: block; font-size: 0.74rem; font-weight: 700; color: var(--text-muted); margin-bottom: 3px;">From</label>
          <input type="date" id="dfFrom_${key}" value="${from}" oninput="DateFilter.custom('${key}')" class="form-input" style="${inputStyle} margin-bottom: 0.6rem;" />
          <label style="display: block; font-size: 0.74rem; font-weight: 700; color: var(--text-muted); margin-bottom: 3px;">To</label>
          <input type="date" id="dfTo_${key}" value="${to}" oninput="DateFilter.custom('${key}')" class="form-input" style="${inputStyle} margin-bottom: 0.85rem;" />
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <button type="button" class="btn-outline" onclick="DateFilter.clear('${key}')" style="padding: 0.4rem 0.8rem; font-size: 0.8rem;">All dates</button>
            <button type="button" class="btn-primary" onclick="DateFilter.apply('${key}')" style="padding: 0.4rem 1.1rem; font-size: 0.82rem; font-weight: 700;">Filter</button>
          </div>
        </div>
      </div>`;
  }

  window.DateFilter = {
    render, today, shift, presetRange, rangeLabel,
    toggle(key, open) {
      const pop = document.getElementById('dfPopover_' + key);
      if (!pop) return;
      pop.style.display = (open === undefined ? pop.style.display === 'none' : open) ? 'block' : 'none';
    },
    pick(key, preset) {
      const r = presetRange(preset);
      document.getElementById('dfFrom_' + key).value = r.from;
      document.getElementById('dfTo_' + key).value = r.to;
    },
    custom(key) {
      document.querySelectorAll('input[name="dfPreset_' + key + '"]').forEach(el => { el.checked = false; });
    },
    apply(key) {
      let from = document.getElementById('dfFrom_' + key).value;
      let to = document.getElementById('dfTo_' + key).value;
      if (!from && !to) return;
      if (!from) from = to;
      if (!to) to = from;
      if (from > to) { const x = from; from = to; to = x; }
      if (handlers[key]) handlers[key](from, to);
    },
    clear(key) { if (handlers[key]) handlers[key]('', ''); }
  };

  // Close an open popover when clicking anywhere else
  document.addEventListener('click', e => {
    document.querySelectorAll('[id^="dfPopover_"]').forEach(pop => {
      if (pop.style.display === 'none') return;
      if (pop.contains(e.target) || e.target.closest('[data-df-button]')) return;
      pop.style.display = 'none';
    });
  });
})();
