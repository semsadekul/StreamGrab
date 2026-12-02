import {
  ACTIONS,
  DEFAULT_UI_SETTINGS,
  applyTheme,
  formatBytes,
  formatDuration,
  getDomain,
  sendBgMessage,
  showToast
} from './ui_utils.js';

const root = document.getElementById('details-root');

function createKvRow(key, valueNodeOrText) {
  const tr = document.createElement('tr');
  const th = document.createElement('th');
  th.textContent = key;
  const td = document.createElement('td');
  if (valueNodeOrText instanceof Node) {
    td.appendChild(valueNodeOrText);
  } else {
    td.textContent = valueNodeOrText ?? '—';
  }
  tr.append(th, td);
  return tr;
}

function createCopyableUrl(url) {
  const wrap = document.createElement('div');
  wrap.className = 'row-between';
  const span = document.createElement('span');
  span.className = 'mono';
  span.style.flex = '1';
  span.textContent = url || '';

  const btn = document.createElement('button');
  btn.className = 'btn-sm';
  btn.textContent = 'Copy';
  btn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(url || '');
      showToast('URL copied to clipboard');
    } catch {
      showToast('Unable to copy URL');
    }
  });

  wrap.append(span, btn);
  return wrap;
}

function renderNotFound(id) {
  const card = document.createElement('section');
  card.className = 'page-card empty-state';
  const t = document.createElement('div');
  t.className = 'empty-state-title';
  t.textContent = 'Media item not found';
  const s = document.createElement('div');
  s.textContent = id
    ? `No captured media matched "${id}". It may have been cleared or the tab was closed.`
    : 'No media ID was provided in the URL.';
  card.append(t, s);
  root.replaceChildren(card);
}

function renderDetails(item) {
  root.replaceChildren();

  // Metadata card
  const metaCard = document.createElement('section');
  metaCard.className = 'page-card';
  const metaTitle = document.createElement('h2');
  metaTitle.className = 'section-title';
  metaTitle.textContent = item.title || 'Untitled Media';

  const table = document.createElement('table');
  table.className = 'kv-table';
  const tbody = document.createElement('tbody');

  tbody.appendChild(createKvRow('ID', item.id || '—'));
  tbody.appendChild(createKvRow('Type / Format', (item.type || item.mimeType || 'unknown').toUpperCase()));
  tbody.appendChild(createKvRow('Domain', item.domain || getDomain(item.pageUrl || item.url) || '—'));
  tbody.appendChild(createKvRow('Page URL', item.pageUrl ? createCopyableUrl(item.pageUrl) : '—'));
  tbody.appendChild(createKvRow('Stream URL', item.url ? createCopyableUrl(item.url) : '—'));
  tbody.appendChild(createKvRow('Duration', item.duration ? formatDuration(item.duration) : '—'));
  tbody.appendChild(createKvRow('Size', item.size ? formatBytes(item.size) : 'Unknown'));
  tbody.appendChild(
    createKvRow(
      'DRM Detected',
      item.isDrm
        ? `Yes (${item.drmSystems?.length ? item.drmSystems.join(', ') : 'Protected'})`
        : 'No'
    )
  );
  tbody.appendChild(
    createKvRow('Detected At', item.detectedAt ? new Date(item.detectedAt).toLocaleString() : '—')
  );

  table.appendChild(tbody);
  metaCard.append(metaTitle, table);
  root.appendChild(metaCard);

  // Variants card
  const variantsCard = document.createElement('section');
  variantsCard.className = 'page-card';
  const vTitle = document.createElement('h2');
  vTitle.className = 'section-title';
  vTitle.textContent = `Detected Variants (${Array.isArray(item.variants) ? item.variants.length : 0})`;
  variantsCard.appendChild(vTitle);

  if (Array.isArray(item.variants) && item.variants.length > 0) {
    const vList = document.createElement('div');
    vList.className = 'list-stack';
    for (const v of item.variants) {
      const row = document.createElement('div');
      row.className = 'card';
      const head = document.createElement('div');
      head.className = 'row-between';
      const lbl = document.createElement('strong');
      lbl.textContent = v.label || v.quality || v.resolution || 'Variant';
      const extra = document.createElement('span');
      extra.className = 'form-hint';
      extra.textContent = [v.codecs, v.bandwidth ? `${Math.round(v.bandwidth / 1000)} kbps` : '', v.size ? formatBytes(v.size) : '']
        .filter(Boolean)
        .join(' · ');
      head.append(lbl, extra);
      row.appendChild(head);
      if (v.url) row.appendChild(createCopyableUrl(v.url));
      vList.appendChild(row);
    }
    variantsCard.appendChild(vList);
  } else {
    const p = document.createElement('div');
    p.className = 'form-hint';
    p.textContent = 'No separate quality variants listed for this stream.';
    variantsCard.appendChild(p);
  }
  root.appendChild(variantsCard);

  // Subtitles card
  const subCard = document.createElement('section');
  subCard.className = 'page-card';
  const sTitle = document.createElement('h2');
  sTitle.className = 'section-title';
  sTitle.textContent = `Subtitles (${Array.isArray(item.subtitles) ? item.subtitles.length : 0})`;
  subCard.appendChild(sTitle);

  if (Array.isArray(item.subtitles) && item.subtitles.length > 0) {
    const sList = document.createElement('div');
    sList.className = 'list-stack';
    for (const sub of item.subtitles) {
      const row = document.createElement('div');
      row.className = 'card';
      const lbl = document.createElement('strong');
      lbl.textContent = `${sub.label || 'Subtitle'} (${sub.lang || 'und'})`;
      row.appendChild(lbl);
      if (sub.url) row.appendChild(createCopyableUrl(sub.url));
      sList.appendChild(row);
    }
    subCard.appendChild(sList);
  } else {
    const p = document.createElement('div');
    p.className = 'form-hint';
    p.textContent = 'No subtitle tracks detected.';
    subCard.appendChild(p);
  }
  root.appendChild(subCard);

  // Captured Headers card
  const hdrCard = document.createElement('section');
  hdrCard.className = 'page-card';
  const hTitle = document.createElement('h2');
  hTitle.className = 'section-title';
  hTitle.textContent = 'Captured Request Headers';
  hdrCard.appendChild(hTitle);

  const headers = item.headers && typeof item.headers === 'object' ? Object.entries(item.headers) : [];
  if (headers.length > 0) {
    const hTable = document.createElement('table');
    hTable.className = 'kv-table';
    const hBody = document.createElement('tbody');
    for (const [k, v] of headers) {
      const valNode = document.createElement('span');
      valNode.className = 'mono';
      valNode.textContent = String(v);
      hBody.appendChild(createKvRow(k, valNode));
    }
    hTable.appendChild(hBody);
    hdrCard.appendChild(hTable);
  } else {
    const p = document.createElement('div');
    p.className = 'form-hint';
    p.textContent = 'No custom headers captured.';
    hdrCard.appendChild(p);
  }
  root.appendChild(hdrCard);
}

async function init() {
  const params = new URLSearchParams(window.location.search);
  const id = params.get('id');
  const tabIdParam = params.get('tabId');
  const tabId = tabIdParam != null && tabIdParam !== '' ? Number(tabIdParam) : null;

  const [detailsRes, stateRes] = await Promise.all([
    id ? sendBgMessage(ACTIONS.GET_MEDIA_DETAILS, { id }) : Promise.resolve(null),
    sendBgMessage(ACTIONS.GET_STATE, { tabId })
  ]);

  if (stateRes?.settings) {
    applyTheme({ ...DEFAULT_UI_SETTINGS, ...stateRes.settings }.theme);
  }

  let item = detailsRes?.item || null;
  if (!item && Array.isArray(stateRes?.media)) {
    item = stateRes.media.find((m) => m.id === id || m.url === id) || null;
  }

  if (!item) {
    renderNotFound(id);
  } else {
    renderDetails(item);
  }
}

init();
