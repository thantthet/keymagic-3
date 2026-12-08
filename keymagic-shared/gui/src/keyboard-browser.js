// Browse Keyboards: the online keyboard collection, installed from the app.
import { escapeHtml } from './js/html.js';
import { colorForName } from './js/kb-icon.js';
import { setPlatformClass, closeCurrentWindow } from './js/window.js';

const { invoke } = window.__TAURI__.core;
const { emit } = window.__TAURI__.event;

setPlatformClass();

const list = document.getElementById('kb-list');
const search = document.getElementById('kb-search');
const languageBar = document.getElementById('kb-languages');

let languages = {};
let keyboards = [];
let language = 'all';
const busy = new Set(); // ids being installed
const errors = new Map(); // id -> message

const ACTION = {
  New: { label: 'Install', cls: 'btn-primary' },
  // Installed from the catalog, unchanged since, and the catalog has a newer file.
  Update: { label: 'Update', cls: 'btn-primary', note: 'A newer version is available. Updating keeps your hotkey and settings.' },
  // A different copy is installed: we can't tell which one is newer.
  Replace: { label: 'Replace', cls: 'btn-secondary', note: 'You have a different copy of this keyboard. Replacing it keeps your hotkey and settings.' },
  Installed: { label: 'Installed', cls: 'btn-secondary', disabled: true },
};

async function load() {
  list.innerHTML = '<div class="picker-empty"><span class="spinner" aria-hidden="true"></span>Loading keyboards…</div>';
  try {
    const catalog = await invoke('get_keyboard_catalog');
    languages = catalog.languages || {};
    keyboards = catalog.keyboards || [];
  } catch (error) {
    console.error('Failed to load the keyboard catalog:', error);
    list.innerHTML = `
      <div class="picker-empty">
        <p>${escapeHtml(String(error))}</p>
        <p class="browser-hint">Check your internet connection, or add a keyboard file instead.</p>
        <button type="button" class="btn btn-secondary btn-sm" id="retry-btn">Try Again</button>
      </div>`;
    document.getElementById('retry-btn').addEventListener('click', load);
    return;
  }
  renderLanguages();
  render();
}

function languageName(code) {
  return languages[code]?.en || code;
}

function renderLanguages() {
  const used = new Map();
  for (const keyboard of keyboards) {
    for (const code of keyboard.languages || []) used.set(code, (used.get(code) || 0) + 1);
  }
  if (used.size < 2) {
    languageBar.hidden = true;
    return;
  }
  const codes = [...used.keys()].sort((a, b) => used.get(b) - used.get(a) || languageName(a).localeCompare(languageName(b)));
  languageBar.innerHTML = ['all', ...codes].map((code) => `
    <button type="button" class="browser-chip${code === language ? ' active' : ''}" data-language="${escapeHtml(code)}" aria-pressed="${code === language}">
      ${escapeHtml(code === 'all' ? 'All' : languageName(code))}
    </button>`).join('');
  languageBar.hidden = false;
}

function shown() {
  const query = search.value.trim().toLowerCase();
  return keyboards.filter((keyboard) => {
    if (language !== 'all' && !(keyboard.languages || []).includes(language)) return false;
    if (!query) return true;
    const haystack = [keyboard.name, keyboard.description, keyboard.author, ...(keyboard.languages || []).map(languageName)]
      .join(' ').toLowerCase();
    return haystack.includes(query);
  });
}

function iconHtml(keyboard) {
  // Only data: image URLs from the catalog are shown.
  if (typeof keyboard.icon === 'string' && /^data:image\/(png|bmp|jpeg|x-icon);base64,[A-Za-z0-9+/=]+$/.test(keyboard.icon)) {
    return `<div class="kb-icon"><img src="${escapeHtml(keyboard.icon)}" alt=""></div>`;
  }
  const first = Array.from((keyboard.name || '').trim())[0] || '?';
  return `<div class="kb-icon lettered" style="background:${colorForName(keyboard.name || '?')}" aria-hidden="true">${escapeHtml(first.toUpperCase())}</div>`;
}

function rowHtml(keyboard) {
  const action = ACTION[keyboard.status] || ACTION.New;
  const installing = busy.has(keyboard.id);
  const meta = [(keyboard.languages || []).map(languageName).join(', '), keyboard.author ? `by ${keyboard.author}` : '']
    .filter(Boolean).join(' · ');
  const error = errors.get(keyboard.id);
  return `
    <div class="browser-row" role="listitem">
      ${iconHtml(keyboard)}
      <div class="browser-text">
        <div class="browser-name">
          <span class="kb-row-name">${escapeHtml(keyboard.name)}</span>
          ${keyboard.official ? '<span class="wizard-badge new" title="Maintained by the KeyMagic project">Official</span>' : ''}
        </div>
        ${meta ? `<div class="browser-meta">${escapeHtml(meta)}</div>` : ''}
        ${keyboard.description ? `<div class="browser-desc">${escapeHtml(keyboard.description)}</div>` : ''}
        ${action.note && !installing ? `<div class="browser-note">${escapeHtml(action.note)}</div>` : ''}
        ${error ? `<div class="browser-error" role="alert">${escapeHtml(error)}</div>` : ''}
      </div>
      <button type="button" class="btn ${action.cls} btn-sm browser-action" data-id="${escapeHtml(keyboard.id)}"
        ${action.disabled || installing ? 'disabled' : ''}>
        ${installing ? '<span class="spinner" aria-hidden="true"></span>Installing…' : escapeHtml(action.label)}
      </button>
    </div>`;
}

function render() {
  const items = shown();
  if (items.length === 0) {
    list.innerHTML = `<div class="picker-empty">${keyboards.length ? 'No keyboards match your search.' : 'There are no keyboards to show.'}</div>`;
    return;
  }
  list.innerHTML = items.map(rowHtml).join('');
}

async function install(id) {
  const keyboard = keyboards.find((k) => k.id === id);
  if (!keyboard || busy.has(id)) return;
  busy.add(id);
  errors.delete(id);
  render();
  try {
    await invoke('install_catalog_keyboard', { keyboardId: id });
    keyboard.status = 'Installed';
    await emit('keyboards-imported', { count: 1 });
  } catch (error) {
    console.error(`Failed to install ${keyboard.name}:`, error);
    errors.set(id, String(error));
  } finally {
    busy.delete(id);
    render();
  }
}

list.addEventListener('click', (event) => {
  const button = event.target.closest('.browser-action');
  if (button && !button.disabled) install(button.dataset.id);
});

languageBar.addEventListener('click', (event) => {
  const chip = event.target.closest('.browser-chip');
  if (!chip) return;
  language = chip.dataset.language;
  renderLanguages();
  render();
});

search.addEventListener('input', render);

// Links open in the system browser.
document.addEventListener('click', (event) => {
  const link = event.target.closest('a[target="_blank"]');
  if (!link) return;
  event.preventDefault();
  invoke('plugin:opener|open_url', { url: link.href }).catch((error) => console.error('Failed to open link:', error));
});

document.getElementById('done-btn').addEventListener('click', closeCurrentWindow);

// The file dialog and its follow-up live in the main window.
document.getElementById('add-file-btn').addEventListener('click', async () => {
  await emit('add-keyboard-from-file');
  await closeCurrentWindow();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeCurrentWindow();
});

search.focus();
load();
