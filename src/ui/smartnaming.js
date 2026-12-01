import {
  ACTIONS,
  DEFAULT_UI_SETTINGS,
  applyTheme,
  getDomain,
  sendBgMessage,
  showToast
} from './ui_utils.js';

const state = {
  rules: [],
  editingId: null,
  settings: { ...DEFAULT_UI_SETTINGS }
};

const els = {
  formHeading: document.getElementById('form-heading'),
  btnReset: document.getElementById('btn-reset-form'),
  name: document.getElementById('rule-name'),
  pattern: document.getElementById('rule-pattern'),
  isRegex: document.getElementById('rule-is-regex'),
  template: document.getElementById('rule-template'),
  subdir: document.getElementById('rule-subdir'),
  maxLen: document.getElementById('rule-max-len'),
  replacements: document.getElementById('rule-replacements'),
  enabled: document.getElementById('rule-enabled'),
  btnSave: document.getElementById('btn-save-rule'),
  testUrl: document.getElementById('test-url'),
  testTitle: document.getElementById('test-title'),
  testQuality: document.getElementById('test-quality'),
  testExt: document.getElementById('test-ext'),
  previewOutput: document.getElementById('preview-output'),
  rulesList: document.getElementById('rules-list')
};

function parseReplacements(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.includes('='))
    .map((line) => {
      const idx = line.indexOf('=');
      return { from: line.slice(0, idx), to: line.slice(idx + 1) };
    });
}

function serializeReplacements(arr) {
  if (!Array.isArray(arr)) return '';
  return arr.map((r) => `${r.from ?? ''}=${r.to ?? ''}`).join('\n');
}

function sanitizeFilename(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
}

function evaluateRulePreview(rule, sample) {
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const timeStr = now.toTimeString().slice(0, 8).replace(/:/g, '-');
  const domain = getDomain(sample.url) || 'example.com';

  const applyTokens = (str) =>
    String(str || '')
      .replace(/%title%/g, sample.title || 'video')
      .replace(/%domain%/g, domain)
      .replace(/%date%/g, dateStr)
      .replace(/%time%/g, timeStr)
      .replace(/%quality%/g, sample.quality || 'best')
      .replace(/%ext%/g, sample.ext || 'mp4');

  let filename = applyTokens(rule.template || '%title%.%ext%');

  if (Array.isArray(rule.replacements)) {
    for (const rep of rule.replacements) {
      if (rep.from) {
        filename = filename.split(rep.from).join(rep.to ?? '');
      }
    }
  }

  filename = sanitizeFilename(filename);
  const maxLen = Math.max(16, Number(rule.maxLength) || 120);
  if (filename.length > maxLen) {
    const dot = filename.lastIndexOf('.');
    if (dot > 0 && filename.length - dot <= 10) {
      const ext = filename.slice(dot);
      filename = filename.slice(0, Math.max(1, maxLen - ext.length)) + ext;
    } else {
      filename = filename.slice(0, maxLen);
    }
  }

  const subdir = rule.subdirectory ? sanitizeFilename(applyTokens(rule.subdirectory)).replace(/^\/+|\/+$/g, '') : '';
  return subdir ? `${subdir}/${filename}` : filename;
}

function ruleMatchesUrl(rule, url) {
  if (!rule.pattern) return false;
  if (rule.isRegex) {
    try {
      return new RegExp(rule.pattern, 'i').test(url);
    } catch {
      return false;
    }
  }
  const domain = getDomain(url).toLowerCase();
  const pat = rule.pattern.toLowerCase().trim();
  return domain === pat || domain.endsWith(`.${pat}`) || url.toLowerCase().includes(pat);
}

function getFormRule() {
  return {
    id: state.editingId || `rule_${Date.now()}`,
    name: els.name.value.trim() || 'Custom Rule',
    pattern: els.pattern.value.trim(),
    isRegex: els.isRegex.checked,
    template: els.template.value.trim() || '%title%.%ext%',
    subdirectory: els.subdir.value.trim(),
    maxLength: Number(els.maxLen.value) || 120,
    replacements: parseReplacements(els.replacements.value),
    enabled: els.enabled.checked
  };
}

function updatePreview() {
  const sample = {
    url: els.testUrl.value.trim(),
    title: els.testTitle.value.trim(),
    quality: els.testQuality.value.trim(),
    ext: els.testExt.value.trim()
  };

  const formRule = getFormRule();
  const activeRule = formRule.pattern
    ? formRule
    : state.rules.find((r) => r.enabled !== false && ruleMatchesUrl(r, sample.url)) || formRule;

  els.previewOutput.textContent = evaluateRulePreview(activeRule, sample);
}

function resetForm() {
  state.editingId = null;
  els.formHeading.textContent = 'Add / Edit Rule';
  els.name.value = '';
  els.pattern.value = '';
  els.isRegex.checked = false;
  els.template.value = '%title%_%quality%.%ext%';
  els.subdir.value = '';
  els.maxLen.value = '120';
  els.replacements.value = '';
  els.enabled.checked = true;
  updatePreview();
}

function loadRuleIntoForm(rule) {
  state.editingId = rule.id;
  els.formHeading.textContent = `Editing: ${rule.name || rule.pattern}`;
  els.name.value = rule.name || '';
  els.pattern.value = rule.pattern || '';
  els.isRegex.checked = Boolean(rule.isRegex);
  els.template.value = rule.template || '%title%.%ext%';
  els.subdir.value = rule.subdirectory || '';
  els.maxLen.value = String(rule.maxLength || 120);
  els.replacements.value = serializeReplacements(rule.replacements);
  els.enabled.checked = rule.enabled !== false;
  updatePreview();
}

async function persistRules() {
  const res = await sendBgMessage(ACTIONS.UPDATE_SETTINGS, {
    settings: { smartNamingRules: state.rules }
  });
  if (res?.ok === false) {
    showToast(res.error || 'Failed to save rules');
  }
}

function renderRules() {
  els.rulesList.replaceChildren();
  if (state.rules.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const t = document.createElement('div');
    t.className = 'empty-state-title';
    t.textContent = 'No Smart Naming rules yet';
    const s = document.createElement('div');
    s.textContent = 'Create a rule above to customize filenames and folders per site.';
    empty.append(t, s);
    els.rulesList.appendChild(empty);
    return;
  }

  for (const rule of state.rules) {
    const card = document.createElement('article');
    card.className = 'card';

    const top = document.createElement('div');
    top.className = 'row-between';

    const title = document.createElement('div');
    title.className = 'download-title';
    title.textContent = rule.name || rule.pattern;

    const badge = document.createElement('span');
    badge.className = `badge ${rule.enabled !== false ? 'badge-free' : 'badge-neutral'}`;
    badge.textContent = rule.enabled !== false ? 'Enabled' : 'Disabled';
    top.append(title, badge);

    const meta = document.createElement('div');
    meta.className = 'mono form-hint';
    meta.textContent = `Pattern: ${rule.pattern}${rule.isRegex ? ' (regex)' : ''} | Template: ${rule.template}`;

    const actions = document.createElement('div');
    actions.className = 'download-actions';

    const btnEdit = document.createElement('button');
    btnEdit.className = 'btn-sm';
    btnEdit.textContent = 'Edit';
    btnEdit.addEventListener('click', () => loadRuleIntoForm(rule));

    const btnDel = document.createElement('button');
    btnDel.className = 'btn-sm btn-danger';
    btnDel.textContent = 'Delete';
    btnDel.addEventListener('click', async () => {
      state.rules = state.rules.filter((r) => r.id !== rule.id);
      if (state.editingId === rule.id) resetForm();
      await persistRules();
      renderRules();
      showToast('Rule deleted');
    });

    actions.append(btnEdit, btnDel);
    card.append(top, meta, actions);
    els.rulesList.appendChild(card);
  }
}

async function init() {
  const res = await sendBgMessage(ACTIONS.GET_SETTINGS);
  if (res?.settings || res?.theme) {
    state.settings = { ...DEFAULT_UI_SETTINGS, ...(res.settings || res) };
    applyTheme(state.settings.theme);
    state.rules = Array.isArray(state.settings.smartNamingRules) ? state.settings.smartNamingRules : [];
  }

  [
    els.name,
    els.pattern,
    els.isRegex,
    els.template,
    els.subdir,
    els.maxLen,
    els.replacements,
    els.testUrl,
    els.testTitle,
    els.testQuality,
    els.testExt
  ].forEach((el) => el.addEventListener('input', updatePreview));

  els.btnReset.addEventListener('click', resetForm);
  els.btnSave.addEventListener('click', async () => {
    const rule = getFormRule();
    if (!rule.pattern) {
      showToast('Please enter a domain or regex pattern');
      return;
    }
    const idx = state.rules.findIndex((r) => r.id === rule.id);
    if (idx >= 0) {
      state.rules[idx] = rule;
    } else {
      state.rules.push(rule);
    }
    await persistRules();
    renderRules();
    resetForm();
    showToast('Rule saved');
  });

  renderRules();
  updatePreview();
}

init();
