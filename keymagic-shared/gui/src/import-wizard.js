import { escapeHtml } from './js/html.js';
import { keyboardIconHtml } from './js/kb-icon.js';

const { invoke } = window.__TAURI__.core;
const { getCurrentWebviewWindow } = window.__TAURI__.webviewWindow;

document.documentElement.classList.add(`platform-${/Mac/i.test(navigator.userAgent) ? 'macos'
  : /Windows/i.test(navigator.userAgent) ? 'windows' : 'linux'}`);

// How each comparison status is shown, and whether it starts ticked
const STATUS = {
  New: { badge: 'New', tone: 'new', detail: 'Not added yet', checked: true },
  Updated: { badge: 'Update', tone: 'update', detail: 'Newer than the one you have', checked: true },
  Unchanged: { badge: 'Added', tone: 'muted', detail: 'Already up to date', disabled: true },
  Modified: { badge: 'Changed', tone: 'warning', detail: 'Yours differs from this one; adding it replaces yours' },
};

let bundledKeyboards = [];
const selected = new Set();
let busy = false;

const list = document.getElementById('bundled-keyboards-list');
const countLabel = document.getElementById('selected-count');
const skipBtn = document.getElementById('import-wizard-skip');
const importBtn = document.getElementById('import-wizard-import');
const message = document.getElementById('wizard-message');

async function init() {
  try {
    bundledKeyboards = await invoke('get_bundled_keyboards');
  } catch (error) {
    console.error('Failed to read bundled keyboards:', error);
    await closeWizard();
    return;
  }
  if (bundledKeyboards.length === 0) {
    await closeWizard();
    return;
  }

  selected.clear();
  list.innerHTML = bundledKeyboards.map(rowHtml).join('');
  list.querySelectorAll('input[type="checkbox"]').forEach((box) => {
    box.addEventListener('change', () => {
      const index = Number(box.dataset.index);
      if (box.checked) selected.add(index); else selected.delete(index);
      updateSummary();
    });
  });
  updateSummary();

  skipBtn.addEventListener('click', () => { if (!busy) closeWizard(); });
  importBtn.addEventListener('click', importSelected);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !busy) closeWizard();
  });
  list.querySelector('input:not(:disabled)')?.focus();
}

function rowHtml(keyboard, index) {
  const status = STATUS[keyboard.status] || { badge: keyboard.status, tone: 'muted', detail: '' };
  if (status.checked) selected.add(index);
  const id = `kb-${index}`;
  return `
    <label class="wizard-row${status.disabled ? ' disabled' : ''}" for="${id}">
      ${keyboardIconHtml(keyboard)}
      <span class="kb-row-text">
        <span class="kb-row-name">${escapeHtml(keyboard.name)}</span>
        <span class="wizard-status">
          <span class="wizard-badge ${status.tone}">${escapeHtml(status.badge)}</span>
          ${escapeHtml(status.detail)}
        </span>
      </span>
      <input type="checkbox" class="wizard-check" id="${id}" data-index="${index}"
        ${status.checked ? 'checked' : ''} ${status.disabled ? 'disabled' : ''}>
    </label>`;
}

function updateSummary() {
  const count = selected.size;
  const available = bundledKeyboards.filter((k) => !STATUS[k.status]?.disabled).length;
  countLabel.textContent = available ? `${count} of ${available} selected` : 'All of them are already added';
  importBtn.disabled = count === 0;
  importBtn.textContent = count === 0 ? 'Add Keyboards'
    : `Add ${count} Keyboard${count === 1 ? '' : 's'}`;
}

function setBusy(value) {
  busy = value;
  importBtn.disabled = value || selected.size === 0;
  skipBtn.disabled = value;
  list.querySelectorAll('input').forEach((box) => {
    const index = Number(box.dataset.index);
    box.disabled = value || !!STATUS[bundledKeyboards[index].status]?.disabled;
  });
}

async function importSelected() {
  if (busy || selected.size === 0) return;
  setBusy(true);
  message.hidden = true;
  importBtn.textContent = 'Adding…';

  const failed = [];
  let added = 0;
  for (const index of [...selected].sort((a, b) => a - b)) {
    const keyboard = bundledKeyboards[index];
    try {
      await invoke('import_bundled_keyboard', {
        bundledPath: keyboard.bundled_path,
        keyboardStatus: keyboard.status,
      });
      added++;
    } catch (error) {
      console.error(`Failed to import ${keyboard.name}:`, error);
      failed.push(keyboard.name);
    }
  }

  if (added > 0) {
    await window.__TAURI__.event.emit('keyboards-imported', { count: added });
  }
  if (failed.length === 0) {
    await closeWizard();
    return;
  }

  // Leave the window open so the failure is seen; Skip becomes Close.
  setBusy(false);
  list.querySelectorAll('input').forEach((box) => { box.disabled = true; });
  message.textContent = `Couldn't add ${failed.join(', ')}.`;
  message.hidden = false;
  importBtn.hidden = true;
  skipBtn.textContent = 'Close';
  skipBtn.classList.replace('btn-secondary', 'btn-primary');
  countLabel.textContent = added ? `${added} added` : '';
  skipBtn.focus();
}

async function closeWizard() {
  try {
    // Don't offer these keyboards again for this version
    await invoke('mark_bundled_keyboards_scanned');
  } catch (error) {
    console.error('Failed to clear first run flag:', error);
  }
  // Hide first and let WebKit finish drawing before the window goes away:
  // closing a window from its own page while a frame is still being
  // committed crashed the app on macOS (EXC_BAD_ACCESS in
  // RemoteLayerTreeDrawingAreaProxyMac::didCommitLayerTree).
  const win = getCurrentWebviewWindow();
  try {
    await win.hide();
    await new Promise((resolve) => setTimeout(resolve, 250));
    await win.close();
  } catch (error) {
    console.error('Failed to close window:', error);
    window.close();
  }
}

init();
