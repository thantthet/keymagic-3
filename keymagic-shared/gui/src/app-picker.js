import { escapeHtml } from './js/html.js';
import { colorForName } from './js/kb-icon.js';
import { setPlatformClass, closeCurrentWindow } from './js/window.js';

const { invoke } = window.__TAURI__.core;
const { emit } = window.__TAURI__.event;

setPlatformClass();

const MODES = {
  composition: {
    title: 'Add an App',
    description: 'KeyMagic will underline the composing text in this app until it is finished. Terminals and some other apps need this.',
    command: 'add_composition_mode_host',
  },
  direct: {
    title: 'Add an App',
    description: 'KeyMagic will send text straight to this app as you type, without underlining it.',
    command: 'add_direct_mode_host',
  },
};

const params = new URLSearchParams(window.location.search);
const mode = MODES[params.get('mode')] ? params.get('mode') : 'composition';

const list = document.getElementById('app-list');
const search = document.getElementById('app-search');
const manual = document.getElementById('manual-app-id');
const addBtn = document.getElementById('add-btn');
const errorLine = document.getElementById('picker-error');

let allApps = [];
let shown = [];
let selectedId = null;

function chosenId() {
  return manual.value.trim() || selectedId;
}

function updateAddButton() {
  addBtn.disabled = !chosenId();
}

function appIconHtml(app) {
  if (app.icon_base64) {
    return `<img class="picker-icon" src="data:image/png;base64,${escapeHtml(app.icon_base64)}" alt="">`;
  }
  const first = Array.from(app.display_name.trim())[0] || '?';
  return `<span class="picker-icon lettered" style="background:${colorForName(app.display_name)}" aria-hidden="true">${escapeHtml(first.toUpperCase())}</span>`;
}

function render() {
  if (allApps.length === 0) {
    list.innerHTML = '<div class="picker-empty">No running apps found. Enter one below instead.</div>';
    return;
  }
  if (shown.length === 0) {
    list.innerHTML = '<div class="picker-empty">No running app matches that.</div>';
    return;
  }
  list.innerHTML = shown.map((app, i) => `
    <div class="picker-row${app.identifier === selectedId ? ' selected' : ''}" role="option" id="app-${i}"
         data-index="${i}" aria-selected="${app.identifier === selectedId}">
      ${appIconHtml(app)}
      <span class="picker-text">
        <span class="picker-name">${escapeHtml(app.display_name)}</span>
        <span class="picker-id">${escapeHtml(app.identifier)}</span>
      </span>
      <svg class="picker-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>
    </div>`).join('');
  const current = list.querySelector('.picker-row.selected');
  if (current) {
    list.setAttribute('aria-activedescendant', current.id);
    current.scrollIntoView({ block: 'nearest' });
  } else {
    list.removeAttribute('aria-activedescendant');
  }
}

function select(index) {
  const app = shown[index];
  if (!app) return;
  selectedId = app.identifier;
  manual.value = '';
  errorLine.hidden = true;
  render();
  updateAddButton();
}

function filter() {
  const term = search.value.trim().toLowerCase();
  shown = allApps.filter((app) => !term
    || app.display_name.toLowerCase().includes(term)
    || app.identifier.toLowerCase().includes(term));
  if (!shown.some((app) => app.identifier === selectedId)) selectedId = null;
  render();
  updateAddButton();
}

async function addApplication() {
  const appId = chosenId();
  if (!appId) return;
  addBtn.disabled = true;
  errorLine.hidden = true;
  try {
    await invoke(MODES[mode].command, { hostName: appId });
    await emit('app-added', { mode, appId });
    await closeCurrentWindow();
  } catch (error) {
    console.error('Failed to add application:', error);
    errorLine.textContent = `Couldn't add ${appId}: ${error}`;
    errorLine.hidden = false;
    updateAddButton();
  }
}

async function init() {
  document.getElementById('picker-title').textContent = MODES[mode].title;
  document.title = MODES[mode].title;
  document.getElementById('mode-description').textContent = MODES[mode].description;

  try {
    const platform = await invoke('get_platform_info');
    const label = document.getElementById('manual-label');
    if (platform.os === 'windows') {
      label.textContent = 'Not running? Enter its program file name';
      manual.placeholder = 'notepad.exe';
    } else if (platform.os === 'macos') {
      manual.placeholder = 'com.apple.TextEdit';
    } else {
      label.textContent = 'Not running? Enter its app ID';
    }
  } catch (error) {
    console.error('Failed to get platform info:', error);
  }

  search.addEventListener('input', filter);
  manual.addEventListener('input', () => {
    if (manual.value.trim() && selectedId) {
      selectedId = null;
      render();
    }
    errorLine.hidden = true;
    updateAddButton();
  });
  list.addEventListener('click', (e) => {
    const row = e.target.closest('.picker-row');
    if (row) select(Number(row.dataset.index));
  });
  list.addEventListener('dblclick', (e) => {
    if (e.target.closest('.picker-row')) addApplication();
  });
  // Arrow keys move through the list from the search field or the list
  const move = (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const current = shown.findIndex((app) => app.identifier === selectedId);
    const next = e.key === 'ArrowDown' ? Math.min(current + 1, shown.length - 1) : Math.max(current - 1, 0);
    select(next);
  };
  search.addEventListener('keydown', move);
  list.addEventListener('keydown', move);
  document.getElementById('cancel-btn').addEventListener('click', closeCurrentWindow);
  addBtn.addEventListener('click', addApplication);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeCurrentWindow();
    else if (e.key === 'Enter' && !e.target.closest('button')) addApplication();
  });
  search.focus();

  try {
    allApps = await invoke('get_running_apps');
    allApps.sort((a, b) => a.display_name.localeCompare(b.display_name));
  } catch (error) {
    console.error('Failed to load running apps:', error);
    list.innerHTML = '<div class="picker-empty">Couldn\'t list the running apps. Enter one below instead.</div>';
    return;
  }
  filter();
}

init();
