import {
  ACTIONS,
  DEFAULT_UI_SETTINGS,
  applyTheme,
  sendBgMessage,
  showToast
} from './ui_utils.js';

const form = document.getElementById('options-form');
const btnReset = document.getElementById('btn-reset-defaults');

const fields = {
  maxConcurrent: document.getElementById('opt-maxConcurrent'),
  preferredQuality: document.getElementById('opt-preferredQuality'),
  preferredContainer: document.getElementById('opt-preferredContainer'),
  audioLanguage: document.getElementById('opt-audioLanguage'),
  subtitleLanguage: document.getElementById('opt-subtitleLanguage'),
  theme: document.getElementById('opt-theme'),
  uiMode: document.getElementById('opt-uiMode'),
  sortOrder: document.getElementById('opt-sortOrder'),
  previewMode: document.getElementById('opt-previewMode'),
  historyEnabled: document.getElementById('opt-historyEnabled'),
  historyRetentionDays: document.getElementById('opt-historyRetentionDays'),
  notificationsEnabled: document.getElementById('opt-notificationsEnabled')
};

function populateForm(settings) {
  const s = { ...DEFAULT_UI_SETTINGS, ...settings };
  fields.maxConcurrent.value = String(s.maxConcurrent);
  fields.preferredQuality.value = s.preferredQuality;
  fields.preferredContainer.value = s.preferredContainer;
  fields.audioLanguage.value = s.audioLanguage || '';
  fields.subtitleLanguage.value = s.subtitleLanguage || '';
  fields.theme.value = s.theme;
  fields.uiMode.value = s.uiMode;
  fields.sortOrder.value = s.sortOrder;
  fields.previewMode.value = s.previewMode;
  fields.historyEnabled.checked = Boolean(s.historyEnabled);
  fields.historyRetentionDays.value = String(s.historyRetentionDays);
  fields.notificationsEnabled.checked = Boolean(s.notificationsEnabled);
  applyTheme(s.theme);
}

function readForm() {
  const maxConcurrent = Math.min(10, Math.max(1, Number(fields.maxConcurrent.value) || 6));
  const retention = Math.min(365, Math.max(1, Number(fields.historyRetentionDays.value) || 30));
  return {
    maxConcurrent,
    preferredQuality: fields.preferredQuality.value,
    preferredContainer: fields.preferredContainer.value,
    audioLanguage: fields.audioLanguage.value.trim(),
    subtitleLanguage: fields.subtitleLanguage.value.trim(),
    theme: fields.theme.value,
    uiMode: fields.uiMode.value,
    sortOrder: fields.sortOrder.value,
    previewMode: fields.previewMode.value,
    historyEnabled: fields.historyEnabled.checked,
    historyRetentionDays: retention,
    notificationsEnabled: fields.notificationsEnabled.checked
  };
}

async function init() {
  const res = await sendBgMessage(ACTIONS.GET_SETTINGS);
  const loaded = res?.settings || res || {};
  populateForm(loaded);

  fields.theme.addEventListener('change', () => applyTheme(fields.theme.value));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const settings = readForm();
    const saveRes = await sendBgMessage(ACTIONS.UPDATE_SETTINGS, { settings });
    if (saveRes?.ok === false) {
      showToast(saveRes.error || 'Failed to save settings');
    } else {
      showToast('Settings saved');
    }
  });

  btnReset.addEventListener('click', async () => {
    populateForm(DEFAULT_UI_SETTINGS);
    await sendBgMessage(ACTIONS.UPDATE_SETTINGS, { settings: { ...DEFAULT_UI_SETTINGS } });
    showToast('Settings reset to defaults');
  });
}

init();
