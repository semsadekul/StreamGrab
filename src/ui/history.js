import {
  ACTIONS,
  DEFAULT_UI_SETTINGS,
  applyTheme,
  formatBytes,
  sendBgMessage,
  showToast
} from './ui_utils.js';

const state = {
  items: [],
  settings: { ...DEFAULT_UI_SETTINGS },
  query: ''
};

const els = {
  retentionBadge: document.getElementById('retention-badge'),
  disabledBanner: document.getElementById('history-disabled-banner'),
  search: document.getElementById('history-search'),
  btnClearAll: document.getElementById('btn-clear-history'),
  list: document.getElementById('history-list')
};

async function loadData() {
  const [settingsRes, historyRes] = await Promise.all([
    sendBgMessage(ACTIONS.GET_SETTINGS),
    sendBgMessage(ACTIONS.GET_HISTORY)
  ]);

  if (settingsRes?.settings || settingsRes?.theme) {
    state.settings = { ...DEFAULT_UI_SETTINGS, ...(settingsRes.settings || settingsRes) };
    applyTheme(state.settings.theme);
  }

  const days = state.settings.historyRetentionDays ?? 30;
  els.retentionBadge.textContent = state.settings.historyEnabled
    ? `Retention: ${days} day${days === 1 ? '' : 's'}`
    : 'History: Disabled';
  els.disabledBanner.style.display = state.settings.historyEnabled ? 'none' : 'inline-flex';

  state.items = Array.isArray(historyRes?.history)
    ? historyRes.history
    : Array.isArray(historyRes?.items)
      ? historyRes.items
      : [];

  render();
}

function formatTimestamp(ts) {
  if (!ts) return 'Unknown time';
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return String(ts);
  }
}

function render() {
  const q = state.query.trim().toLowerCase();
  const filtered = state.items
    .filter((item) => {
      if (!q) return true;
      const hay = `${item.title || ''} ${item.url || ''} ${item.quality || ''} ${item.status || ''}`.toLowerCase();
      return hay.includes(q);
    })
    .sort((a, b) => (b.timestamp || b.completedAt || 0) - (a.timestamp || a.completedAt || 0));

  els.list.replaceChildren();

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const t = document.createElement('div');
    t.className = 'empty-state-title';
    t.textContent = state.items.length === 0 ? 'No download history' : 'No matching entries';
    const sub = document.createElement('div');
    sub.textContent = state.items.length === 0
      ? 'Completed and attempted downloads will appear here.'
      : 'Try a different search query.';
    empty.append(t, sub);
    els.list.appendChild(empty);
    return;
  }

  for (const item of filtered) {
    const card = document.createElement('article');
    card.className = 'card';

    const top = document.createElement('div');
    top.className = 'row-between';

    const title = document.createElement('div');
    title.className = 'download-title';
    title.textContent = item.title || item.filename || 'Untitled Download';

    const status = item.status || 'completed';
    const statusBadge = document.createElement('span');
    statusBadge.className = `badge ${status === 'completed' ? 'badge-free' : status === 'error' ? 'badge-danger' : 'badge-neutral'}`;
    statusBadge.textContent = status;

    top.append(title, statusBadge);

    const meta = document.createElement('div');
    meta.className = 'media-meta';
    const ts = document.createElement('span');
    ts.textContent = formatTimestamp(item.timestamp || item.completedAt);
    meta.appendChild(ts);

    if (item.quality) {
      const qBadge = document.createElement('span');
      qBadge.className = 'badge badge-neutral';
      qBadge.textContent = item.quality;
      meta.appendChild(qBadge);
    }

    if (item.size) {
      const sz = document.createElement('span');
      sz.textContent = formatBytes(item.size);
      meta.appendChild(sz);
    }

    const urlRow = document.createElement('div');
    urlRow.className = 'mono form-hint';
    urlRow.textContent = item.url || '';

    const actions = document.createElement('div');
    actions.className = 'row-between';
    const leftSpacer = document.createElement('span');
    leftSpacer.className = 'form-hint';
    leftSpacer.textContent = item.filename || '';

    const btnDel = document.createElement('button');
    btnDel.className = 'btn-sm btn-danger';
    btnDel.textContent = 'Delete';
    btnDel.addEventListener('click', async () => {
      await sendBgMessage(ACTIONS.DELETE_HISTORY_ITEM, { id: item.id });
      state.items = state.items.filter((x) => x.id !== item.id);
      render();
      showToast('History entry deleted');
    });

    actions.append(leftSpacer, btnDel);
    card.append(top, meta, urlRow, actions);
    els.list.appendChild(card);
  }
}

els.search.addEventListener('input', (e) => {
  state.query = e.target.value || '';
  render();
});

els.btnClearAll.addEventListener('click', async () => {
  if (state.items.length === 0) return;
  await sendBgMessage(ACTIONS.CLEAR_HISTORY);
  state.items = [];
  render();
  showToast('History cleared');
});

loadData();
