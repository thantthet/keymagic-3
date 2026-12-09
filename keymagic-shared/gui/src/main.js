const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
import { checkMacOSSetup } from './js/macos-setup.js';
import { offerLegacyRemoval } from './js/legacy-keymagic.js';
import { escapeHtml, jsArg } from './js/html.js';
import { colorForName, keyboardIconHtml } from './js/kb-icon.js';
import { keyboardHtml, keyOutput, allKeys, codepoints, printLayout, displayOutput } from './js/keyboard-view.js';

// Tag the page with the platform before first paint so the platform styles
// (title bar, sidebar material, fonts) apply straight away. loadPlatformInfo()
// corrects it if the guess was wrong.
function setPlatformClass(os) {
  const root = document.documentElement;
  root.classList.remove('platform-macos', 'platform-windows', 'platform-linux');
  root.classList.add(`platform-${os}`);
}
setPlatformClass(/Mac/i.test(navigator.userAgent) ? 'macos'
  : /Windows/i.test(navigator.userAgent) ? 'windows' : 'linux');

// On Windows 11 the backend puts Mica behind the window; the title bar and
// sidebar only go see-through once it confirms, so other systems stay solid.
invoke('window_backdrop').then((backdrop) => {
  if (backdrop) document.documentElement.classList.add(`backdrop-${backdrop}`);
}).catch(() => {});

function setupTitleBar() {
  const { getCurrentWindow } = window.__TAURI__.window;
  const appWindow = getCurrentWindow();
  document.getElementById('titlebar-minimize')?.addEventListener('click', () => appWindow.minimize());
  document.getElementById('titlebar-maximize')?.addEventListener('click', () => appWindow.toggleMaximize());
  document.getElementById('titlebar-close')?.addEventListener('click', () => appWindow.close());
}

// State management
let keyboards = [];
let activeKeyboardId = null;
let selectedKeyboardId = null;
let recentlyAddedKeyboardIds = new Set(); // Track recently added keyboards
let platformInfo = null; // Platform capabilities

// Helper function to format hotkey for display based on platform
function formatHotkeyForDisplay(hotkey) {
  if (!hotkey || !platformInfo) return hotkey;
  
  // Replace generic meta key names with platform-specific ones
  let formatted = hotkey;
  
  // Handle different meta key variations
  if (platformInfo.os === 'windows') {
    formatted = formatted.replace(/\b(Meta|Cmd|Command|Super)\b/gi, 'Win');
  } else if (platformInfo.os === 'macos') {
    formatted = formatted.replace(/\b(Meta|Win|Windows|Super)\b/gi, 'Cmd');
  } else {
    // Linux/other
    formatted = formatted.replace(/\b(Meta|Win|Windows|Cmd|Command)\b/gi, 'Super');
  }
  
  return formatted;
}
// DOM Elements
let keyboardList;
let addKeyboardBtn;
let modal;

// Navigation
// Sidebar items are list items; make them reachable with Tab and open them
// with Enter or Space, like links.
document.querySelectorAll('.nav-item').forEach(item => {
  item.tabIndex = 0;
  item.setAttribute('role', 'link');
  item.addEventListener('click', () => {
    const page = item.dataset.page;
    switchPage(page);
  });
  item.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      switchPage(item.dataset.page);
    }
  });
});

window.switchPage = function(pageName) {
  // Update navigation
  // The layout view belongs to the Keyboards section.
  const navPage = pageName === 'layout' ? 'keyboards' : pageName;
  document.querySelectorAll('.nav-item').forEach(item => {
    item.classList.toggle('active', item.dataset.page === navPage);
    if (item.dataset.page === navPage) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
  
  // Update pages
  document.querySelectorAll('.page').forEach(page => {
    page.classList.toggle('active', page.id === `${pageName}-page`);
  });
  
  // Reset scroll position to top for the main content area
  const mainContent = document.querySelector('.main-content');
  if (mainContent) {
    mainContent.scrollTop = 0;
  }
  
  // Load version for about page
  if (pageName === 'about') {
    loadAboutVersion();
  }
  
  if (pageName === 'settings') {
    loadSettingsPage();
  }

  if (pageName === 'keyboards') {
    updateSetupBanner();
  }

  // The install button's label depends on the keyboards installed since the
  // last compile.
  if (pageName === 'converter' && createState.preview) {
    renderCreateResults();
  }
}

// Keyboard Management
async function loadKeyboards() {
  try {
    keyboards = await invoke('get_keyboards');
    activeKeyboardId = await invoke('get_active_keyboard');
    
    // Auto-activate first enabled keyboard if none is active and keyboards exist
    if (!activeKeyboardId && keyboards.length > 0) {
      const enabledKeyboards = keyboards.filter(kb => kb.enabled !== false);
      if (enabledKeyboards.length > 0) {
        console.log('No active keyboard found, auto-activating first enabled keyboard');
        const firstKeyboard = enabledKeyboards[0];
        try {
          await invoke('set_active_keyboard', { keyboardId: firstKeyboard.id });
          activeKeyboardId = firstKeyboard.id;
          await updateTrayMenu();
          showToast(`Activated keyboard: ${firstKeyboard.name}`, 'info');
        } catch (error) {
          console.error('Failed to auto-activate keyboard:', error);
        }
      }
    }
    
    renderKeyboardList();
  } catch (error) {
    console.error('Failed to load keyboards:', error);
    showError('Failed to load keyboards');
  }
}

const ICON_CIRCLE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><circle cx="12" cy="12" r="9"/></svg>';
const ICON_CHECK_CIRCLE = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M12 2.25a9.75 9.75 0 1 0 0 19.5 9.75 9.75 0 0 0 0-19.5zm4.28 7.53a.75.75 0 0 0-1.06-1.06l-4.47 4.47-1.97-1.97a.75.75 0 1 0-1.06 1.06l2.5 2.5a.75.75 0 0 0 1.06 0l5-5z"/></svg>';
const ICON_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const ICON_CHEVRON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';

// Split a display hotkey into key caps. Windows and Linux use "Ctrl+Shift+Z";
// macOS uses symbols separated by thin spaces ("⌃ ⇧ Z").
function hotkeyParts(display) {
  if (!display) return [];
  const parts = [];
  for (const chunk of display.split(/[+\s]+/)) {
    let rest = chunk;
    while (rest.length > 1 && /^[⌃⌥⇧⌘]/.test(rest)) {
      parts.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest) parts.push(rest);
  }
  return parts;
}

function keycapsHtml(display) {
  const parts = hotkeyParts(display);
  if (!parts.length) return '';
  return `<span class="keycaps">${parts.map(k => `<span class="keycap">${escapeHtml(k)}</span>`).join('')}</span>`;
}

// The hotkey that actually applies: the user's own, else the keyboard's default.
function effectiveHotkey(keyboard) {
  if (keyboard.hotkey !== null && keyboard.hotkey !== undefined) {
    if (keyboard.hotkey === '') return { display: '', isDefault: false };
    return { display: keyboard.display_hotkey || formatHotkeyForDisplay(keyboard.hotkey), isDefault: false };
  }
  if (keyboard.default_hotkey) {
    return {
      display: keyboard.default_display_hotkey || formatHotkeyForDisplay(keyboard.default_hotkey),
      isDefault: true,
    };
  }
  return { display: '', isDefault: false };
}

function sortedKeyboards() {
  return [...keyboards].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  );
}

function renderKeyboardList() {
  const list = sortedKeyboards();

  // Keep a selection: the previous one if it still exists, else the keyboard in use.
  if (!list.some(k => k.id === selectedKeyboardId)) {
    const fallback = list.find(k => k.id === activeKeyboardId) || list[0];
    selectedKeyboardId = fallback ? fallback.id : null;
  }

  const count = document.getElementById('keyboard-count');
  if (count) {
    count.textContent = list.length === 1 ? '1 installed' : `${list.length} installed`;
  }

  keyboardList.textContent = '';
  if (list.length === 0) {
    keyboardList.innerHTML = `
      <div class="kb-empty">
        <p>No keyboards yet</p>
        <p>Click Add to choose from the KeyMagic keyboard collection, or to add a keyboard (.km2) file.</p>
      </div>
    `;
  } else {
    for (const keyboard of list) {
      keyboardList.appendChild(createKeyboardRow(keyboard));
    }
  }

  renderKeyboardDetail();
}

function createKeyboardRow(keyboard) {
  const isActive = keyboard.id === activeKeyboardId;
  const isEnabled = keyboard.enabled !== false;
  const isSelected = keyboard.id === selectedKeyboardId;
  const isRecentlyAdded = recentlyAddedKeyboardIds.has(keyboard.id);
  const hotkey = effectiveHotkey(keyboard);

  const row = document.createElement('div');
  row.className = `kb-row${isSelected ? ' selected' : ''}${isEnabled ? '' : ' disabled'}`;
  row.setAttribute('role', 'listitem');
  row.setAttribute('aria-current', isSelected ? 'true' : 'false');
  row.tabIndex = isSelected ? 0 : -1;
  row.dataset.keyboardId = keyboard.id;

  const trailing = !isEnabled
    ? '<span class="kb-off">Off</span>'
    : isActive
      ? `<button class="kb-radio checked" aria-label="In use" title="In use">${ICON_CHECK_CIRCLE}</button>`
      : `<button class="kb-radio" aria-label="Use ${escapeHtml(keyboard.name)}" title="Use this keyboard">${ICON_CIRCLE}</button>`;

  row.innerHTML = `
    ${keyboardIconHtml(keyboard)}
    <div class="kb-row-text">
      <div class="kb-row-name">${escapeHtml(keyboard.name)}${isRecentlyAdded ? '<span class="keyboard-badge-new">New</span>' : ''}</div>
      <div class="kb-row-desc">${escapeHtml(keyboard.description || keyboard.filename || '')}</div>
    </div>
    ${keycapsHtml(hotkey.display)}
    ${trailing}
  `;

  row.addEventListener('click', (e) => {
    if (e.target.closest('.kb-radio')) {
      if (!isActive) activateKeyboard(keyboard.id);
      return;
    }
    selectKeyboard(keyboard.id);
  });

  row.addEventListener('dblclick', (e) => {
    if (!e.target.closest('.kb-radio') && isEnabled && !isActive) {
      activateKeyboard(keyboard.id);
    }
  });

  row.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const sibling = e.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
      if (sibling && sibling.dataset.keyboardId) {
        selectKeyboard(sibling.dataset.keyboardId, true);
      }
    } else if (e.key === 'Enter' && isEnabled && !isActive) {
      e.preventDefault();
      activateKeyboard(keyboard.id);
    }
  });

  return row;
}

function renderKeyboardDetail() {
  const pane = document.getElementById('keyboard-detail');
  if (!pane) return;

  const keyboard = keyboards.find(k => k.id === selectedKeyboardId);
  if (!keyboard) {
    pane.innerHTML = '<p class="kb-detail-empty">Add a keyboard to get started.</p>';
    return;
  }

  const isActive = keyboard.id === activeKeyboardId;
  const isEnabled = keyboard.enabled !== false;
  const hotkey = effectiveHotkey(keyboard);
  const id = jsArg(keyboard.id);

  const status = !isEnabled
    ? '<span class="kb-badge muted">Disabled</span>'
    : isActive
      ? `<span class="kb-badge">${ICON_CHECK} In use</span>`
      : `<button class="btn btn-primary" onclick="activateKeyboard(${id})">Use this keyboard</button>`;

  const hotkeyValue = hotkey.display
    ? `${keycapsHtml(hotkey.display)}${hotkey.isDefault ? '<span class="kb-hint">Default</span>' : ''}`
    : '<span class="kb-muted">None</span>';

  const enableButton = !isEnabled
    ? `<button class="btn btn-secondary" onclick="toggleKeyboardEnabled(${id}, true)">Enable</button>`
    : isActive
      ? ''
      : `<button class="btn btn-secondary" onclick="toggleKeyboardEnabled(${id}, false)">Disable</button>`;

  pane.innerHTML = `
    <div class="kb-detail-header">
      ${keyboardIconHtml(keyboard, true)}
      <div class="kb-detail-title">
        <h2>${escapeHtml(keyboard.name)}</h2>
        ${keyboard.description ? `<p>${escapeHtml(keyboard.description)}</p>` : ''}
      </div>
      ${status}
    </div>

    <div class="kb-info">
      <div class="kb-info-row">
        <span class="kb-info-label">Hotkey</span>
        <span class="kb-info-value">${hotkeyValue}</span>
        <button class="kb-link" onclick="configureHotkey(${id})">Change</button>
      </div>
      <div class="kb-info-row">
        <span class="kb-info-label">Layout</span>
        <span class="kb-info-value">
          <button class="kb-link" onclick="showLayoutView(${id})">Show layout ${ICON_CHEVRON}</button>
        </span>
      </div>
      <div class="kb-info-row">
        <span class="kb-info-label">File</span>
        <span class="kb-info-value mono">${escapeHtml(keyboard.filename || '')}</span>
      </div>
    </div>

    ${isEnabled ? `
    <div class="kb-tryout">
      <label class="kb-tryout-title" for="tryout-field">Try it</label>
      <textarea id="tryout-field" class="kb-tryout-field" rows="3" spellcheck="false"
        autocomplete="off" autocorrect="off" autocapitalize="off"
        placeholder="Type here to try ${escapeHtml(keyboard.name)}"></textarea>
      <p class="kb-tryout-hint" id="tryout-hint">Types with ${escapeHtml(keyboard.name)} here without switching your system input.</p>
    </div>` : ''}

    <div class="kb-detail-footer">
      ${enableButton}
      <span class="spacer"></span>
      <button class="btn btn-text danger" onclick="removeKeyboard(${id})">Remove keyboard…</button>
    </div>
  `;

  const field = document.getElementById('tryout-field');
  if (field) setupTryoutField(field, keyboardTryoutSource(keyboard));
}

function selectKeyboard(keyboardId, focus = false) {
  selectedKeyboardId = keyboardId;
  renderKeyboardList();
  if (focus) {
    keyboardList.querySelector(`[data-keyboard-id="${CSS.escape(keyboardId)}"]`)?.focus();
  }
}

window.activateKeyboard = async function(keyboardId) {
  try {
    await invoke('set_active_keyboard', { keyboardId });
    activeKeyboardId = keyboardId;
    renderKeyboardList();
    await updateTrayMenu();
    showSuccess('Keyboard activated');
  } catch (error) {
    console.error('Failed to activate keyboard:', error);
    showError('Failed to activate keyboard');
  }
}

window.toggleKeyboardEnabled = async function(keyboardId, enabled) {
  try {
    await invoke('set_keyboard_enabled', { keyboardId, enabled });
    await loadKeyboards();
    await updateTrayMenu();
    showToast(enabled ? 'Keyboard enabled' : 'Keyboard disabled', 'info');
  } catch (error) {
    console.error('Failed to toggle keyboard:', error);
    showError('Failed to toggle keyboard: ' + error);
  }
}

window.removeKeyboard = async function(keyboardId) {
  const keyboard = keyboards.find(k => k.id === keyboardId);
  if (!keyboard) return;
  
  const confirmed = await showConfirmDialog(
    `Remove “${keyboard.name}”?`,
    'You can add it again later from its .km2 file.',
    { okLabel: 'Remove' }
  );
  
  if (confirmed) {
    try {
      const wasActive = keyboardId === activeKeyboardId;
      await invoke('remove_keyboard', { keyboardId });
      
      // If we removed the active keyboard and there are other enabled keyboards, activate one
      if (wasActive) {
        const remainingKeyboards = await invoke('get_keyboards');
        const enabledKeyboards = remainingKeyboards.filter(kb => kb.enabled !== false);
        if (enabledKeyboards.length > 0) {
          console.log('Active keyboard was removed, activating another keyboard');
          const nextKeyboard = enabledKeyboards[0];
          try {
            await invoke('set_active_keyboard', { keyboardId: nextKeyboard.id });
            showToast(`Activated keyboard: ${nextKeyboard.name}`, 'info');
          } catch (error) {
            console.error('Failed to activate next keyboard:', error);
          }
        }
      }
      
      await loadKeyboards();
      await updateTrayMenu();
      showSuccess('Keyboard removed');
    } catch (error) {
      console.error('Failed to remove keyboard:', error);
      showError('Failed to remove keyboard');
    }
  }
}

window.viewKeyboardLayout = async function(keyboardId) {
  const keyboard = keyboards.find(k => k.id === keyboardId);
  if (!keyboard) return;

  try {
    const { WebviewWindow } = window.__TAURI__.webviewWindow;

    // Create a unique label for the window
    const windowLabel = `keyboard-layout-${keyboardId.replace(/[^a-zA-Z0-9]/g, '-')}`;

    // Check if window already exists and focus it
    const existing = await WebviewWindow.getByLabel(windowLabel);
    if (existing) {
      await existing.setFocus();
      return;
    }

    // Same window chrome as the main window: an overlay title bar on macOS,
    // our own title bar on Windows and the desktop's own on Linux.
    const os = platformInfo ? platformInfo.os : 'windows';
    const layoutWindow = new WebviewWindow(windowLabel, {
      url: `keyboard-layout.html?keyboardId=${encodeURIComponent(keyboardId)}`,
      title: `${keyboard.name} – Layout`,
      width: 900,
      height: 380,
      minWidth: 560,
      minHeight: 260,
      center: true,
      resizable: true,
      minimizable: true,
      maximizable: false,
      decorations: os !== 'windows',
      titleBarStyle: os === 'macos' ? 'Overlay' : undefined,
      hiddenTitle: os === 'macos' ? true : undefined,
      alwaysOnTop: localStorage.getItem('layout_popout_pinned') === 'true',
      skipTaskbar: false
    });

    layoutWindow.once('tauri://error', (error) => {
      console.error('Failed to create keyboard layout window:', error);
      showError('Failed to open keyboard layout window');
    });
  } catch (error) {
    console.error('Failed to open keyboard layout:', error);
    showError('Failed to open keyboard layout');
  }
}



// Event listener setup function
function setupEventListeners() {
  // Route external links (target="_blank") through the OS browser via the
  // opener plugin. WKWebView on macOS does not open _blank links on its own.
  document.addEventListener('click', async (e) => {
    const link = e.target.closest('a[target="_blank"]');
    if (!link || !link.href) return;
    e.preventDefault();
    try {
      await invoke('plugin:opener|open_url', { url: link.href });
    } catch (err) {
      console.error('Failed to open URL:', err);
    }
  });

  // Add keyboard: browse the keyboard collection (with Add from File… there)
  addKeyboardBtn.addEventListener('click', openKeyboardBrowser);

  

  
  // Modal event listeners
  modal.querySelector('.modal-close').addEventListener('click', hideModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      hideModal();
    }
  });
}


// Add a keyboard from a .km2 file the person picks.
async function addKeyboardFromFile() {
    try {
      // Use the invoke command to call the dialog through Tauri
      const selected = await invoke('plugin:dialog|open', {
        options: {
          multiple: false,
          filters: [{
            name: 'KeyMagic Keyboard',
            extensions: ['km2']
          }]
        }
      });
      
      if (selected) {
        try {
          // Check if this will be the first keyboard
          const wasEmpty = keyboards.length === 0;
          
          const keyboard = await invoke('import_keyboard', { filePath: selected });
          // Mark this keyboard as recently added
          recentlyAddedKeyboardIds.add(keyboard.id);
          
          // Auto-activate if it's the first keyboard
          if (wasEmpty) {
            try {
              await invoke('set_active_keyboard', { keyboardId: keyboard.id });
              showToast(`Activated first keyboard: ${keyboard.name}`, 'info');
            } catch (error) {
              console.error('Failed to auto-activate first keyboard:', error);
            }
          }
          
          await loadKeyboards();
          await updateTrayMenu();
          showSuccess('Keyboard added successfully');
          // Remove "just added" label after 60 seconds (1 minute)
          setTimeout(() => {
            recentlyAddedKeyboardIds.delete(keyboard.id);
            renderKeyboardList();
          }, 60000);
        } catch (error) {
          console.error('Failed to add keyboard:', error);
          showError('Failed to add keyboard: ' + error);
        }
      }
    } catch (error) {
      console.error('Failed to open file dialog:', error);
      showError('Failed to open file dialog');
    }
}

// Anonymous usage counts. On by default; nothing is sent until the notice has
// been shown. The notice stays until it's answered.
const TELEMETRY_ANSWERED = 'telemetryNoticeAnswered';

async function setupTelemetry() {
  let status;
  try {
    status = await invoke('get_telemetry');
  } catch (error) {
    console.error('Failed to read the telemetry setting:', error);
    return;
  }
  const toggle = document.getElementById('telemetry-toggle');
  if (toggle) toggle.checked = status.enabled;
  // Until the notice has been shown, show it whatever this page remembers.
  if (!status.notice_shown) localStorage.removeItem(TELEMETRY_ANSWERED);
  const answered = status.notice_shown &&
    (localStorage.getItem(TELEMETRY_ANSWERED) === '1' || !status.enabled);
  const banner = document.getElementById('telemetry-banner');
  if (banner) banner.hidden = answered;
  if (!answered && !status.notice_shown) {
    invoke('telemetry_notice_shown').catch(console.error);
  }
}

window.answerTelemetry = async function(enabled) {
  localStorage.setItem(TELEMETRY_ANSWERED, '1');
  document.getElementById('telemetry-banner').hidden = true;
  const toggle = document.getElementById('telemetry-toggle');
  if (toggle) toggle.checked = enabled;
  try {
    await invoke('set_telemetry_enabled', { enabled });
  } catch (error) {
    console.error('Failed to change the telemetry setting:', error);
  }
};

window.toggleTelemetry = async function() {
  const toggle = document.getElementById('telemetry-toggle');
  localStorage.setItem(TELEMETRY_ANSWERED, '1');
  document.getElementById('telemetry-banner').hidden = true;
  try {
    await invoke('set_telemetry_enabled', { enabled: toggle.checked });
  } catch (error) {
    console.error('Failed to change the telemetry setting:', error);
    toggle.checked = !toggle.checked;
  }
};

// Keyboard updates: keyboards installed from the online collection that have
// a newer version there. Checked quietly when the app opens; a failed check
// (no internet) shows nothing.
let keyboardUpdates = [];
let keyboardUpdatesDismissed = false;
let keyboardUpdatesBusy = false;

async function checkKeyboardUpdates() {
  try {
    keyboardUpdates = await invoke('check_keyboard_updates');
  } catch (error) {
    console.warn('Keyboard update check failed:', error);
    keyboardUpdates = [];
  }
  renderKeyboardUpdates();
}

function renderKeyboardUpdates() {
  const banner = document.getElementById('updates-banner');
  if (!banner) return;
  const count = keyboardUpdates.length;
  banner.hidden = count === 0 || keyboardUpdatesDismissed;
  if (banner.hidden) return;
  const names = keyboardUpdates.map(u => u.name);
  document.getElementById('updates-banner-title').textContent =
    count === 1 ? 'Keyboard update available' : `${count} keyboard updates available`;
  document.getElementById('updates-banner-text').textContent =
    (count === 1 ? `A newer version of ${names[0]} is available.`
      : count === 2 ? `Newer versions of ${names[0]} and ${names[1]} are available.`
      : `Newer versions of ${names[0]}, ${names[1]} and ${count - 2} more are available.`) +
    ' Updating keeps your hotkeys and settings.';
  const button = document.getElementById('updates-banner-btn');
  button.disabled = keyboardUpdatesBusy;
  button.innerHTML = keyboardUpdatesBusy
    ? '<span class="spinner" aria-hidden="true"></span>Updating…'
    : (count === 1 ? 'Update' : 'Update All');
}

window.updateCatalogKeyboards = async function() {
  if (keyboardUpdatesBusy) return;
  keyboardUpdatesBusy = true;
  renderKeyboardUpdates();
  const failed = [];
  for (const update of keyboardUpdates) {
    try {
      await invoke('install_catalog_keyboard', { keyboardId: update.id });
    } catch (error) {
      console.error(`Failed to update ${update.name}:`, error);
      failed.push(`${update.name}: ${error}`);
    }
  }
  const updated = keyboardUpdates.length - failed.length;
  keyboardUpdatesBusy = false;
  await loadKeyboards();
  await updateTrayMenu();
  await checkKeyboardUpdates();
  if (failed.length) {
    showError(failed.join('\n'));
  } else if (updated) {
    showSuccess(updated === 1 ? 'Keyboard updated' : `${updated} keyboards updated`);
  }
};

// Hidden until the app opens again.
window.dismissKeyboardUpdates = function() {
  keyboardUpdatesDismissed = true;
  renderKeyboardUpdates();
};

// The Browse Keyboards window: the online keyboard collection.
async function openKeyboardBrowser() {
  try {
    const { WebviewWindow } = window.__TAURI__.webviewWindow;
    const existing = await WebviewWindow.getByLabel('keyboard-browser');
    if (existing) {
      await existing.setFocus();
      return;
    }
    new WebviewWindow('keyboard-browser', {
      url: 'keyboard-browser.html',
      title: 'Browse Keyboards',
      width: 600,
      height: 640,
      minWidth: 460,
      minHeight: 420,
      center: true,
      resizable: true,
      maximizable: false,
      minimizable: false,
    });
  } catch (error) {
    console.error('Failed to open Browse Keyboards:', error);
    showError('Failed to open Browse Keyboards: ' + error);
  }
}

// Settings
async function loadSettings() {
  try {
    await loadCurrentVersion();
    if (platformInfo.os === 'windows') {
      await loadPreviewWindowSetting();
    }
  } catch (error) {
    console.error('Failed to load settings:', error);
  }
}

// Refresh the parts of the Settings page that can change while the app runs.
function loadSettingsPage() {
  loadAutoUpdateSetting();
  loadCycleHotkeys();
  loadShowSwitchNotice();
  updateTypingAccess();
  if (!platformInfo) return;
  loadKeyboardsFolder();
  if (platformInfo.features && platformInfo.features.composition_mode) {
    loadCompositionModeHosts();
  }
  if (platformInfo.os === 'macos') loadIMKStatus();
  if (platformInfo.os === 'linux') loadIBusConfig();
}

// Daily update check (the configurator and the input method both honour it)
async function loadAutoUpdateSetting() {
  const checkbox = document.getElementById('auto-update-check');
  try {
    checkbox.checked = await invoke('get_auto_update_check');
  } catch (error) {
    console.error('Failed to load the update check setting:', error);
  }
}

window.toggleAutoUpdateCheck = async function() {
  const checkbox = document.getElementById('auto-update-check');
  try {
    await invoke('set_auto_update_check', { enabled: checkbox.checked });
  } catch (error) {
    console.error('Failed to save the update check setting:', error);
    showError('Couldn\'t save the setting');
    checkbox.checked = !checkbox.checked;
  }
}

// Next/previous keyboard hotkeys (off until set)
let cycleHotkeys = { next: null, previous: null, next_display: null, previous_display: null };

async function loadCycleHotkeys() {
  try {
    cycleHotkeys = await invoke('get_cycle_hotkeys');
  } catch (error) {
    console.error('Failed to load the next/previous keyboard hotkeys:', error);
    return;
  }
  for (const direction of ['next', 'previous']) {
    const element = document.getElementById(`${direction}-keyboard-hotkey`);
    if (!element) continue;
    const display = cycleHotkeys[`${direction}_display`];
    element.innerHTML = display ? keycapsHtml(display) : '<span class="kb-muted">Off</span>';
  }
}

async function loadShowSwitchNotice() {
  const checkbox = document.getElementById('show-switch-notice');
  if (!checkbox) return;
  try {
    checkbox.checked = await invoke('get_show_switch_notice');
  } catch (error) {
    console.error('Failed to load the switch notice setting:', error);
  }
}

window.toggleShowSwitchNotice = async function() {
  const checkbox = document.getElementById('show-switch-notice');
  try {
    await invoke('set_show_switch_notice', { enabled: checkbox.checked });
  } catch (error) {
    console.error('Failed to save the switch notice setting:', error);
    showError('Couldn\'t save the setting');
    checkbox.checked = !checkbox.checked;
  }
}

// macOS: KeyMagic types by sending key presses, which needs Accessibility access for the
// input method (KeyMagic3-Server). Without it, the input method uses composition mode. It
// records its access every couple of seconds; show it, and keep looking, since access can be
// given or taken away in System Settings at any time.
let typingAccessTimer = null;
let typingAccessRequested = false;
let imkInstalled = false;
async function updateTypingAccess() {
  const pill = document.getElementById('typing-access-pill');
  const text = document.getElementById('typing-access-text');
  const button = document.getElementById('typing-access-btn');
  if (!pill || !text || !button || !platformInfo || platformInfo.os !== 'macos') return;
  let allowed = false;
  try {
    allowed = await invoke('input_method_has_accessibility');
  } catch (error) {
    console.error('Failed to check Accessibility access:', error);
  }
  pill.hidden = false;
  pill.className = `status-pill ${allowed ? 'ok' : 'warn'}`;
  pill.textContent = allowed ? 'Allowed' : 'Not allowed';
  text.textContent = allowed
    ? 'KeyMagic types by sending key presses.'
    : 'KeyMagic types by sending key presses, which macOS has to allow: in Privacy & Security, ' +
      'open Device Control and Data Access (Accessibility on older macOS) and turn on KeyMagic3-Server. ' +
      'Until then, KeyMagic underlines the text as you type, in every app.';
  button.hidden = allowed;
  button.textContent = typingAccessRequested ? 'Open System Settings…' : 'Allow…';
  // The Keyboards page says so too, once the input method is installed
  const banner = document.getElementById('access-banner');
  if (banner) banner.hidden = allowed || !imkInstalled;
  const bannerButton = document.getElementById('access-banner-btn');
  if (bannerButton) bannerButton.textContent = button.textContent;
  updateSecureInput();
  if (!typingAccessTimer) {
    typingAccessTimer = setInterval(updateTypingAccess, 2000);
  }
}

// macOS: while an app has Secure Keyboard Entry on (usually for a password field), macOS
// greys out every input method that isn't Apple's, KeyMagic included, in all apps. Say which
// app, so people don't reinstall KeyMagic over it. Checked with the Accessibility status.
async function updateSecureInput() {
  const banner = document.getElementById('secure-input-banner');
  if (!banner || !platformInfo || platformInfo.os !== 'macos') return;
  let holder = null;
  try {
    holder = await invoke('secure_input_holder');
  } catch (error) {
    console.error('Failed to check for secure input:', error);
  }
  banner.hidden = !holder || !imkInstalled;
  if (!holder) return;
  document.getElementById('secure-input-title').textContent = `${holder.name} is blocking KeyMagic`;
  document.getElementById('secure-input-text').textContent =
    `${holder.name} has Secure Keyboard Entry on, usually for a password field, so macOS greys out ` +
    `KeyMagic in every app. Leave the password field, or quit ${holder.name}.`;
}

// The first click asks the input method to show macOS's request (it adds KeyMagic3-Server to
// the list); after that, the button opens System Settings.
window.allowTyping = async function() {
  try {
    if (!typingAccessRequested) {
      typingAccessRequested = true;
      await invoke('request_accessibility');
    } else {
      await invoke('open_accessibility_settings');
    }
  } catch (error) {
    console.error('Failed to ask for Accessibility access:', error);
  }
  updateTypingAccess();
}

window.openAccessibilitySettings = async function() {
  try {
    await invoke('open_accessibility_settings');
  } catch (error) {
    console.error('Failed to open Accessibility settings:', error);
  }
}

window.configureCycleHotkey = function(direction) {
  const hotkey = cycleHotkeys[direction];
  configureHotkey(null, {
    direction,
    keyboard: {
      name: direction === 'next' ? 'Next keyboard' : 'Previous keyboard',
      hotkey: hotkey || '',
      display_hotkey: cycleHotkeys[`${direction}_display`],
      default_hotkey: null,
    },
  });
}

// Preview Window Settings
async function loadPreviewWindowSetting() {
  try {
    const enabled = await invoke('get_setting', { key: 'preview_window_enabled' });
    const checkbox = document.getElementById('preview-window-enabled');
    if (checkbox) {
      // Default to true if not set
      checkbox.checked = enabled === '' || enabled === 'true';
    }
  } catch (error) {
    console.error('Failed to load preview window setting:', error);
    // Default to enabled on error
    const checkbox = document.getElementById('preview-window-enabled');
    if (checkbox) {
      checkbox.checked = true;
    }
  }
}

window.togglePreviewWindow = async function() {
  const checkbox = document.getElementById('preview-window-enabled');
  const enabled = checkbox.checked;
  
  try {
    await invoke('set_setting', { 
      key: 'preview_window_enabled', 
      value: enabled.toString() 
    });
    
    showSuccess(enabled ? 'Keyboard preview enabled' : 'Keyboard preview disabled');
  } catch (error) {
    console.error('Failed to save preview window setting:', error);
    showError('Failed to save preview window setting');
    // Revert checkbox on error
    checkbox.checked = !enabled;
  }
}

// Composition Mode Host Management
async function loadCompositionModeHosts() {
  try {
    const hosts = await invoke('get_composition_mode_hosts');
    renderHostList(hosts);
  } catch (error) {
    console.error('Failed to load composition mode hosts:', error);
    showError('Failed to load composition mode hosts');
  }
}

const ICON_APP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M3 9h18"/></svg>';
const ICON_X = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';

// Names and icons for listed apps, looked up once per identifier.
const appInfoCache = new Map();

async function lookupAppInfos(identifiers) {
  const missing = identifiers.filter(id => !appInfoCache.has(id));
  if (missing.length) {
    try {
      const infos = await invoke('lookup_apps', { identifiers: missing });
      infos.forEach(info => appInfoCache.set(info.identifier, info));
    } catch (error) {
      console.error('Failed to look up apps:', error);
    }
  }
  return identifiers.map(id => appInfoCache.get(id) || { identifier: id, display_name: id });
}

async function renderHostList(hosts) {
  const hostList = document.getElementById('composition-mode-process-list');
  if (!hostList) return;

  if (hosts.length === 0) {
    hostList.innerHTML = '<div class="settings-app-list-empty">No apps yet. Every app gets text directly as you type.</div>';
    return;
  }

  const infos = await lookupAppInfos(hosts);
  hostList.innerHTML = infos.map(info => {
    const icon = info.icon_base64
      ? `<span class="settings-app-icon"><img src="data:image/png;base64,${escapeHtml(info.icon_base64)}" alt=""></span>`
      : `<span class="settings-app-icon generic">${ICON_APP}</span>`;
    const showId = info.display_name !== info.identifier;
    return `
      <div class="settings-app-row">
        ${icon}
        <span class="settings-app-name">${escapeHtml(info.display_name)}</span>
        <span class="settings-app-id">${showId ? escapeHtml(info.identifier) : ''}</span>
        <button class="settings-app-remove" onclick="removeHostFromCompositionMode(${jsArg(info.identifier)})" title="Remove" aria-label="Remove ${escapeHtml(info.display_name)}">${ICON_X}</button>
      </div>
    `;
  }).join('');
}

async function addHostToCompositionMode() {
  // Open app picker window
  await openAppPickerWindow('composition');
}

async function removeHostFromCompositionMode(hostName) {
  try {
    await invoke('remove_composition_mode_host', { hostName });
    await loadCompositionModeHosts();
    showSuccess(`Removed ${appInfoCache.get(hostName)?.display_name || hostName}`);
  } catch (error) {
    console.error('Failed to remove host:', error);
    showError('Failed to remove host from composition mode');
  }
}

function showHostInputDialog() {
  return new Promise((resolve) => {
    // Store resolve function for later use
    window._hostInputResolve = resolve;
    
    showModal(
      'Add Application',
      `
        <p>Enter the application identifier (e.g., "ms-teams.exe" on Windows, "com.apple.Safari" on macOS):</p>
        <input type="text" id="host-name-input" class="modal-input" placeholder="application identifier" 
               autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" />
        <p class="modal-hint">The application will use composition mode (underlined text while typing).</p>
      `,
      `
        <button class="btn btn-secondary" onclick="hideModal(); window.cancelAddHost();">Cancel</button>
        <button class="btn btn-primary" onclick="window.confirmAddHost();">Add</button>
      `
    );
    
    // Focus the input field
    setTimeout(() => {
      const input = document.getElementById('host-name-input');
      if (input) {
        input.focus();
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            window.confirmAddHost();
          } else if (e.key === 'Escape') {
            hideModal();
            window.cancelAddHost();
          }
        });
      }
    }, 100);
  });
}

window.confirmAddHost = function() {
  const input = document.getElementById('host-name-input');
  const hostName = input ? input.value.trim() : '';
  
  if (hostName) {
    hideModal();
    if (window._hostInputResolve) {
      window._hostInputResolve(hostName);
      delete window._hostInputResolve;
    }
  }
};

window.cancelAddHost = function() {
  if (window._hostInputResolve) {
    window._hostInputResolve(null);
    delete window._hostInputResolve;
  }
};

// Direct Mode Host Management (for macOS)
async function loadDirectModeHosts() {
  try {
    const hosts = await invoke('get_direct_mode_hosts');
    renderDirectModeHostList(hosts);
  } catch (error) {
    console.error('Failed to load direct mode hosts:', error);
    showError('Failed to load direct mode hosts');
  }
}

function renderDirectModeHostList(hosts) {
  const hostList = document.getElementById('direct-mode-process-list');
  if (!hostList) return;
  
  hostList.innerHTML = '';
  
  if (hosts.length === 0) {
    hostList.innerHTML = `
      <div class="process-list-empty">
        <p>No app bundles configured for direct mode.<br>
        All applications will use composition mode.</p>
      </div>
    `;
    return;
  }
  
  hosts.forEach(hostName => {
    const item = document.createElement('div');
    item.className = 'process-item';
    item.innerHTML = `
      <span class="process-name">${escapeHtml(hostName)}</span>
      <button class="btn btn-link" onclick="removeHostFromDirectMode(${jsArg(hostName)})">Remove</button>
    `;
    hostList.appendChild(item);
  });
}

async function addHostToDirectMode() {
  // Open app picker window
  await openAppPickerWindow('direct');
}

async function removeHostFromDirectMode(hostName) {
  try {
    await invoke('remove_direct_mode_host', { hostName });
    await loadDirectModeHosts();
    showSuccess(`Removed "${hostName}" from direct mode`);
  } catch (error) {
    console.error('Failed to remove host:', error);
    showError('Failed to remove host from direct mode');
  }
}

function showDirectModeHostInputDialog() {
  return new Promise((resolve) => {
    // Store resolve function for later use
    window._hostInputResolve = resolve;
    
    showModal(
      'Add App Bundle',
      `
        <p>Enter the app bundle identifier (e.g., "com.apple.Safari", "com.microsoft.VSCode"):</p>
        <input type="text" id="host-name-input" class="modal-input" placeholder="com.example.app" 
               autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" />
        <p class="modal-hint">The application will use direct mode (no underlined text while typing).</p>
      `,
      `
        <button class="btn btn-secondary" onclick="hideModal(); window.cancelAddHost();">Cancel</button>
        <button class="btn btn-primary" onclick="window.confirmAddHost();">Add</button>
      `
    );
    
    // Focus on input
    setTimeout(() => {
      const input = document.getElementById('host-name-input');
      if (input) {
        input.focus();
        input.addEventListener('keypress', function(e) {
          if (e.key === 'Enter') {
            window.confirmAddHost();
          } else if (e.key === 'Escape') {
            hideModal();
            window.cancelAddHost();
          }
        });
      }
    }, 100);
  });
}

// Make these functions available globally
window.addHostToCompositionMode = addHostToCompositionMode;
window.removeHostFromCompositionMode = removeHostFromCompositionMode;
window.addHostToDirectMode = addHostToDirectMode;
window.removeHostFromDirectMode = removeHostFromDirectMode;


// Modal functions
function showModal(title, content, footer) {
  const modalTitle = modal.querySelector('.modal-title');
  const modalBody = modal.querySelector('.modal-body');
  const modalFooter = modal.querySelector('.modal-footer');
  
  modalTitle.textContent = title;
  modalBody.innerHTML = content;
  modalFooter.innerHTML = footer || '';
  
  modal.classList.add('show');
}

window.hideModal = function() {
  modal.classList.remove('show');
  // Remove any special modal classes
  modal.classList.remove('modal-compact', 'modal-guide', 'modal-hotkey');
}


// Yes/no questions use the system's own dialog (an alert on macOS, a task
// dialog on Windows, a GTK dialog on Linux). The in-page modal is only a
// fallback for when the dialog plugin isn't there.
async function showConfirmDialog(title, message, { okLabel = 'OK', cancelLabel = 'Cancel', kind = 'warning' } = {}) {
  const dialog = window.__TAURI__?.dialog;
  if (dialog?.ask) {
    try {
      return await dialog.ask(message, { title, kind, okLabel, cancelLabel });
    } catch (error) {
      console.error('Native dialog failed, using the in-page one:', error);
    }
  }
  return new Promise(resolve => {
    showModal(
      title,
      `<p>${escapeHtml(message)}</p>`,
      `
        <button class="btn btn-secondary" onclick="hideModal(); window.confirmResolve(false);">${escapeHtml(cancelLabel)}</button>
        <button class="btn btn-primary" onclick="hideModal(); window.confirmResolve(true);">${escapeHtml(okLabel)}</button>
      `
    );
    window.confirmResolve = resolve;
  });
}

// Toast notification functions
let toastContainer = null;

function ensureToastContainer() {
  if (!toastContainer) {
    toastContainer = document.createElement('div');
    toastContainer.className = 'toast-container';
    document.body.appendChild(toastContainer);
  }
  return toastContainer;
}

function showToast(message, type = 'info', duration = 3000) {
  const container = ensureToastContainer();
  
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  
  // Add icon based on type
  const icon = type === 'success' ? '✓' : type === 'error' ? '✕' : 'ℹ';
  
  toast.innerHTML = `
    <span class="toast-icon">${icon}</span>
    <span class="toast-message">${escapeHtml(message)}</span>
    <button class="toast-close" onclick="this.parentElement.remove()">×</button>
  `;
  
  container.appendChild(toast);
  
  // Trigger reflow to enable transition
  toast.offsetHeight;
  
  // Add show class for animation
  toast.classList.add('show');
  
  // Auto-remove after duration
  const timeoutId = setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 300);
  }, duration);
  
  // Clear timeout if manually closed
  toast.querySelector('.toast-close').addEventListener('click', () => {
    clearTimeout(timeoutId);
  });
}

function showSuccess(message) {
  showToast(message, 'success');
}

function showError(message) {
  showToast(message, 'error');
}

// Hotkey dialog
//
// The field records a shortcut as it's pressed: modifiers show while held,
// and the shortcut is taken once a non-modifier key goes down. Esc cancels,
// Backspace or Delete on its own removes the hotkey.
const MODIFIER_CODES = /^(Shift|Control|Alt|Meta|OS)(Left|Right)?$/;
const MAC_SYMBOLS = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Cmd: '⌘' };
const MAC_ORDER = ['Ctrl', 'Alt', 'Shift', 'Cmd'];

let hotkeyDialog = null; // { keyboard, initial, choice: {kind, keys}, held: [] }

function metaKeyName() {
  const os = platformInfo?.os;
  return os === 'windows' ? 'Win' : os === 'macos' ? 'Cmd' : 'Super';
}

// "Ctrl+Shift+Z" style parts for a key event's modifiers
function heldModifiers(e) {
  const keys = [];
  if (e.ctrlKey) keys.push('Ctrl');
  if (e.shiftKey) keys.push('Shift');
  if (e.altKey) keys.push('Alt');
  if (e.metaKey) keys.push(metaKeyName());
  return keys;
}

// The hotkey name for a non-modifier key, from its physical code
function hotkeyKeyName(e) {
  const code = e.code || '';
  const named = {
    Space: 'Space', Enter: 'Enter', Tab: 'Tab', Escape: 'Esc', Backspace: 'Backspace',
    Delete: 'Delete', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  };
  if (named[code]) return named[code];
  if (/^F\d{1,2}$/.test(code)) return code;
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Numpad')) return 'Num' + code.slice(6);
  if (code) return code;
  return e.key && e.key.length === 1 ? e.key.toUpperCase() : '';
}

// Stored hotkeys may be upper case ("CTRL+SHIFT+M"); use one spelling
function normalizeHotkeyKey(key) {
  const k = String(key).toLowerCase();
  if (k === 'ctrl' || k === 'control') return 'Ctrl';
  if (k === 'shift') return 'Shift';
  if (k === 'alt' || k === 'option' || k === 'opt') return 'Alt';
  if (['cmd', 'command', 'meta', 'super', 'win', 'windows'].includes(k)) return metaKeyName();
  return key.length === 1 ? key.toUpperCase() : key;
}

// Keycap labels for recorded keys: symbols on macOS, names elsewhere
function hotkeyCapLabels(rawKeys) {
  const keys = rawKeys.map(normalizeHotkeyKey);
  if (platformInfo?.os !== 'macos') return keys;
  const mods = MAC_ORDER.filter(m => keys.includes(m));
  const rest = keys.filter(k => !MAC_ORDER.includes(k));
  return [...mods.map(m => MAC_SYMBOLS[m]), ...rest];
}

function hotkeyCapsHtml(labels, pending = false) {
  const caps = labels.map(k => `<span class="hk-cap">${escapeHtml(k)}</span>`);
  if (pending) caps.push('<span class="hk-cap hk-cap-pending"></span>');
  return caps.join('');
}

// The keyboard's hotkey when the dialog opens
function hotkeyChoiceFor(keyboard) {
  if (keyboard.hotkey !== null && keyboard.hotkey !== undefined) {
    return keyboard.hotkey === ''
      ? { kind: 'none', keys: [] }
      : { kind: 'custom', keys: keyboard.hotkey.split('+'),
          labels: keyboard.display_hotkey ? hotkeyParts(keyboard.display_hotkey) : null };
  }
  if (keyboard.default_hotkey) return { kind: 'default', keys: keyboard.default_hotkey.split('+') };
  return { kind: 'none', keys: [] };
}

function defaultHotkeyLabels(keyboard) {
  if (!keyboard.default_hotkey) return [];
  return hotkeyParts(keyboard.default_display_hotkey || formatHotkeyForDisplay(keyboard.default_hotkey));
}

function renderHotkeyDialog() {
  if (!hotkeyDialog) return;
  const { keyboard, choice, held, initial } = hotkeyDialog;
  const field = document.getElementById('hk-field');
  const status = document.getElementById('hk-status');
  if (!field || !status) return;

  let caps;
  if (held.length) {
    caps = hotkeyCapsHtml(hotkeyCapLabels(held), true);
  } else if (choice.kind === 'none') {
    caps = '<span class="hk-empty">No hotkey</span>';
  } else if (choice.kind === 'default') {
    caps = hotkeyCapsHtml(defaultHotkeyLabels(keyboard));
  } else {
    caps = hotkeyCapsHtml(choice.labels || hotkeyCapLabels(choice.keys));
  }
  document.getElementById('hk-keys').innerHTML = caps;

  const recording = document.activeElement === field;
  field.classList.toggle('recording', recording);
  if (held.length) {
    status.textContent = 'Now press a key to finish the shortcut.';
  } else if (recording) {
    status.textContent = 'Press the new shortcut. Esc cancels, Delete removes it.';
  } else if (choice.kind === 'default') {
    status.textContent = "This keyboard's default hotkey.";
  } else if (choice.kind === 'custom') {
    status.textContent = 'Your own hotkey.';
  } else {
    status.textContent = hotkeyDialog.cycle
      ? 'Off. Press a shortcut to turn it on.'
      : keyboard.default_hotkey
        ? 'Switching to this keyboard by hotkey is turned off.'
        : 'This keyboard has no default hotkey.';
  }

  const useDefault = document.getElementById('hk-use-default');
  if (useDefault) useDefault.disabled = choice.kind === 'default';
  document.getElementById('hk-remove').disabled = choice.kind === 'none';

  const sameKeys = (a, b) => a.map(normalizeHotkeyKey).join('+') === b.map(normalizeHotkeyKey).join('+');
  const changed = choice.kind !== initial.kind || !sameKeys(choice.keys, initial.keys);
  document.getElementById('hk-save').disabled = !changed;
}

function showHotkeyMessage(text, kind = 'error') {
  const box = document.getElementById('hk-message');
  if (!box) return;
  box.hidden = !text;
  box.className = `hk-message ${kind}`;
  box.textContent = text || '';
}

function setHotkeyChoice(kind, keys = []) {
  hotkeyDialog.choice = { kind, keys };
  hotkeyDialog.held = [];
  showHotkeyMessage('');
  renderHotkeyDialog();
}

function onHotkeyFieldKeyDown(e) {
  // Leave Tab and Shift+Tab to move focus, so the dialog works from the keyboard
  if (e.code === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.repeat) return;
  const modifiers = heldModifiers(e);

  if (MODIFIER_CODES.test(e.code) || e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta') {
    hotkeyDialog.held = modifiers;
    showHotkeyMessage('');
    renderHotkeyDialog();
    return;
  }

  if (!modifiers.length && e.code === 'Escape') {
    window.cancelHotkeyConfig();
    return;
  }
  if (!modifiers.length && (e.code === 'Backspace' || e.code === 'Delete')) {
    setHotkeyChoice('none');
    return;
  }

  const key = hotkeyKeyName(e);
  if (!key) return;
  hotkeyDialog.held = [];
  if (!modifiers.length && !/^F\d{1,2}$/.test(key)) {
    const mods = platformInfo?.os === 'macos' ? '⌃, ⌥ or ⌘' : 'Ctrl or Alt';
    showHotkeyMessage(`Add ${mods} so the hotkey doesn't get in the way of typing.`);
    renderHotkeyDialog();
    return;
  }
  setHotkeyChoice('custom', [...modifiers, key]);
}

function onHotkeyFieldKeyUp(e) {
  if (!hotkeyDialog || !hotkeyDialog.held.length) return;
  hotkeyDialog.held = heldModifiers(e);
  renderHotkeyDialog();
}

window.configureHotkey = function(keyboardId, cycle = null) {
  // cycle: { direction, keyboard } for the next/previous keyboard hotkeys
  const keyboard = cycle ? cycle.keyboard : keyboards.find(k => k.id === keyboardId);
  if (!keyboard) return;

  const initial = hotkeyChoiceFor(keyboard);
  hotkeyDialog = { keyboard, initial, choice: { ...initial }, held: [], cycle };
  const intro = cycle
    ? `Press it while typing with KeyMagic to switch to the ${cycle.direction} keyboard in your list.`
    : `Press it anywhere to switch to <strong>${escapeHtml(keyboard.name)}</strong>.`;

  const defaultCaps = defaultHotkeyLabels(keyboard);
  modal.classList.add('modal-compact', 'modal-hotkey');
  showModal(
    cycle ? `${keyboard.name} hotkey` : `Hotkey for ${keyboard.name}`,
    `
      <p class="hk-intro">${intro}</p>
      <button type="button" class="hk-field" id="hk-field" aria-label="Hotkey for ${escapeHtml(keyboard.name)}. Press a new shortcut to change it.">
        <span class="hk-keys" id="hk-keys"></span>
      </button>
      <p class="hk-status" id="hk-status" aria-live="polite"></p>
      <div class="hk-message" id="hk-message" role="alert" hidden></div>
      <div class="hk-options">
        ${keyboard.default_hotkey ? `
          <button type="button" class="hk-option" id="hk-use-default">
            Use default <span class="hk-option-caps">${hotkeyCapsHtml(defaultCaps)}</span>
          </button>` : ''}
        <button type="button" class="hk-option" id="hk-remove">${cycle ? 'Turn off' : 'No hotkey'}</button>
      </div>
    `,
    `
      <button class="btn btn-secondary" onclick="cancelHotkeyConfig()">Cancel</button>
      <button class="btn btn-primary" id="hk-save" onclick="saveHotkey()">Save</button>
    `
  );

  const field = document.getElementById('hk-field');
  field.addEventListener('keydown', onHotkeyFieldKeyDown);
  field.addEventListener('keyup', onHotkeyFieldKeyUp);
  field.addEventListener('focus', renderHotkeyDialog);
  field.addEventListener('blur', () => {
    if (hotkeyDialog) hotkeyDialog.held = [];
    renderHotkeyDialog();
  });
  document.getElementById('hk-use-default')?.addEventListener('click', () => setHotkeyChoice('default', initial.kind === 'default' ? initial.keys : keyboard.default_hotkey.split('+')));
  document.getElementById('hk-remove').addEventListener('click', () => setHotkeyChoice('none'));

  renderHotkeyDialog();
  setTimeout(() => field.focus(), 50);
}

window.cancelHotkeyConfig = function() {
  hotkeyDialog = null;
  hideModal();
}

window.saveHotkey = async function() {
  if (!hotkeyDialog) return;
  const { keyboard, choice } = hotkeyDialog;
  const saveButton = document.getElementById('hk-save');

  let hotkeyValue;
  let successMessage;
  if (choice.kind === 'default') {
    hotkeyValue = null;
    successMessage = 'Using the default hotkey';
  } else if (choice.kind === 'none') {
    hotkeyValue = '';
    successMessage = 'Hotkey removed';
  } else {
    hotkeyValue = choice.keys.join('+');
    successMessage = 'Hotkey saved';
    try {
      await invoke('validate_hotkey', { hotkey: hotkeyValue });
    } catch (error) {
      showHotkeyMessage(String(error).replace(/^Error:\s*/, ''));
      document.getElementById('hk-field')?.focus();
      return;
    }
  }

  if (saveButton) saveButton.disabled = true;
  if (hotkeyDialog.cycle) {
    try {
      await invoke('set_cycle_hotkey', { direction: hotkeyDialog.cycle.direction, hotkey: hotkeyValue || null });
      await loadCycleHotkeys();
      hotkeyDialog = null;
      hideModal();
      showSuccess(hotkeyValue ? 'Hotkey saved' : 'Hotkey turned off');
    } catch (error) {
      console.error('Failed to save hotkey:', error);
      showHotkeyMessage('Couldn\'t save the hotkey: ' + (error.message || error));
      if (saveButton) saveButton.disabled = false;
    }
    return;
  }
  try {
    await invoke('update_hotkey', { keyboardId: keyboard.id, hotkey: hotkeyValue });
    // Reload so the list shows the backend's display form of the hotkey
    await loadKeyboards();
    await updateTrayMenu();
    hotkeyDialog = null;
    hideModal();
    showSuccess(successMessage);
  } catch (error) {
    console.error('Failed to save hotkey:', error);
    showHotkeyMessage('Couldn\'t save the hotkey: ' + (error.message || error));
    if (saveButton) saveButton.disabled = false;
  }
}

// Function to open Windows input settings
window.openWindowsInputSettings = async function() {
  if (platformInfo && platformInfo.os !== 'windows') {
    showError('This feature is only available on Windows');
    return;
  }
  
  try {
    // Use rundll32 to open the language settings
    await invoke('run_command', {
      command: 'rundll32.exe',
      args: ['Shell32.dll,Control_RunDLL', 'input.dll,,{C07337D3-DB2C-4D0B-9A93-B722A6C106E2}{HOTKEYS}']
    });
  } catch (error) {
    console.error('Failed to open Windows input settings:', error);
    showError('Failed to open Windows input settings');
  }
}

// Function to toggle collapsible sections
window.toggleCollapsible = function(header) {
  const section = header.parentElement;
  section.classList.toggle('collapsed');
}

// Update checking functionality
let updateInfo = null;

window.checkForUpdates = async function() {
  const button = document.getElementById('check-updates-btn');
  const statusElement = document.getElementById('update-status');

  button.disabled = true;
  button.textContent = 'Checking…';
  statusElement.textContent = 'Checking for updates…';

  try {
    updateInfo = await invoke('check_for_update');
    document.getElementById('current-version').textContent = updateInfo.current_version;

    if (updateInfo.update_available) {
      statusElement.textContent = `Version ${updateInfo.latest_version} is available`;
      await showUpdateWindow(updateInfo);
    } else {
      const time = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      statusElement.textContent = `Up to date · checked at ${time}`;
    }
  } catch (error) {
    console.error('Failed to check for updates:', error);
    statusElement.textContent = 'Could not check for updates. Try again later.';
  } finally {
    button.disabled = false;
    button.textContent = 'Check for Updates';
  }
}

// Show update window
window.showUpdateWindow = async function(updateInfo) {
  try {
    const { WebviewWindow } = window.__TAURI__.webviewWindow;
    
    // Create update window with unique label using timestamp
    const windowLabel = `update-window-${Date.now()}`;
    
    const updateWindow = new WebviewWindow(windowLabel, {
      url: `update-window.html?updateInfo=${encodeURIComponent(JSON.stringify(updateInfo))}`,
      title: 'Update Available',
      width: 540,
      height: 500,
      center: true,
      resizable: true,
      alwaysOnTop: false,
      decorations: true,
      transparent: false,
      maximizable: false,
      minimizable: true,
    });
    
  } catch (error) {
    console.error('Failed to show update window:', error);
  }
}

// Load current version on settings page
async function loadCurrentVersion() {
  try {
    const currentVersionElement = document.getElementById('current-version');
    if (currentVersionElement) {
      try {
        const version = await invoke('get_app_version');
        currentVersionElement.textContent = version;
      } catch (error) {
        console.error('Failed to get app version:', error);
        currentVersionElement.textContent = '2.0.0';
      }
    }
  } catch (error) {
    console.error('Failed to load current version:', error);
    const currentVersionElement = document.getElementById('current-version');
    if (currentVersionElement) {
      currentVersionElement.textContent = '-';
    }
  }
}

// Load version on about page
async function loadAboutVersion() {
  const versionElement = document.getElementById('about-version');
  const platformElement = document.getElementById('about-platform');
  try {
    versionElement.textContent = `Version ${await invoke('get_app_version')}`;
  } catch (error) {
    console.error('Failed to get app version:', error);
    versionElement.textContent = '';
  }
  const names = { macos: 'macOS', windows: 'Windows', linux: 'Linux' };
  const os = platformInfo && names[platformInfo.os];
  platformElement.textContent = os ? ` · ${os}` : '';
}

// Language profile management
let allLanguages = [];
let enabledLanguageCodes = new Set();
let originalEnabledLanguageCodes = new Set();
let languageSearchTimeout = null;
let hasPendingLanguageChanges = false;

async function loadLanguageProfiles() {
  // Skip if platform doesn't support language profiles
  if (!platformInfo || !platformInfo.features.language_profiles) {
    return;
  }
  try {
    // Get all supported languages
    allLanguages = await invoke('get_supported_languages');
    
    // Get currently enabled languages
    const enabledLanguages = await invoke('get_enabled_languages');
    enabledLanguageCodes = new Set(enabledLanguages);
    originalEnabledLanguageCodes = new Set(enabledLanguages);
    hasPendingLanguageChanges = false;
    
    // Render enabled languages
    renderEnabledLanguages();
    
    // Setup search functionality
    setupLanguageSearch();
  } catch (error) {
    console.error('Failed to load language profiles:', error);
  }
}

function checkForPendingChanges() {
  // Check if the sets are different
  if (enabledLanguageCodes.size !== originalEnabledLanguageCodes.size) {
    return true;
  }
  
  // Check if all elements in enabledLanguageCodes are in originalEnabledLanguageCodes
  for (const code of enabledLanguageCodes) {
    if (!originalEnabledLanguageCodes.has(code)) {
      return true;
    }
  }
  
  return false;
}

function updateLanguageChangesUI() {
  hasPendingLanguageChanges = checkForPendingChanges();
  const actionsDiv = document.getElementById('language-changes-actions');
  
  if (hasPendingLanguageChanges) {
    actionsDiv.classList.remove('hidden');
  } else {
    actionsDiv.classList.add('hidden');
  }
}

function renderEnabledLanguages() {
  const enabledList = document.getElementById('enabled-languages-list');
  enabledList.innerHTML = '';

  if (enabledLanguageCodes.size === 0) {
    enabledList.innerHTML = '<span class="settings-row-sub">No languages yet. Add one above.</span>';
    updateLanguageChangesUI();
    return;
  }

  const enabledLanguages = allLanguages
    .filter(([code]) => enabledLanguageCodes.has(code))
    .sort((a, b) => a[1].localeCompare(b[1]));

  enabledLanguages.forEach(([code, name]) => {
    const chip = document.createElement('span');
    chip.className = 'language-chip';

    const nameSpan = document.createElement('span');
    nameSpan.textContent = name;

    const removeBtn = document.createElement('button');
    removeBtn.textContent = '×';
    removeBtn.title = `Remove ${name}`;
    removeBtn.setAttribute('aria-label', `Remove ${name}`);
    removeBtn.onclick = () => removeLanguage(code);

    chip.appendChild(nameSpan);
    chip.appendChild(removeBtn);
    enabledList.appendChild(chip);
  });

  updateLanguageChangesUI();
}

function setLanguageSearchOpen(open) {
  const wrap = document.getElementById('language-search-wrap');
  const input = document.getElementById('language-search');
  wrap.hidden = !open;
  if (open) {
    input.focus();
  } else {
    input.value = '';
    document.getElementById('language-search-results').classList.add('hidden');
  }
}

function setupLanguageSearch() {
  const searchInput = document.getElementById('language-search');
  const searchResults = document.getElementById('language-search-results');
  const addButton = document.getElementById('add-language-btn');

  addButton.addEventListener('click', () => {
    setLanguageSearchOpen(document.getElementById('language-search-wrap').hidden);
  });

  searchInput.addEventListener('input', (e) => {
    clearTimeout(languageSearchTimeout);
    const query = e.target.value.trim();
    if (query.length === 0) {
      searchResults.classList.add('hidden');
      return;
    }
    languageSearchTimeout = setTimeout(async () => {
      await performLanguageSearch(query);
    }, 300);
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setLanguageSearchOpen(false);
  });

  // Close search results when clicking outside
  document.addEventListener('click', (e) => {
    if (!searchInput.contains(e.target) && !searchResults.contains(e.target)) {
      searchResults.classList.add('hidden');
    }
  });
}

async function performLanguageSearch(query) {
  const searchResults = document.getElementById('language-search-results');
  
  try {
    // Use the search command for better performance
    const results = await invoke('search_languages', { query });
    
    if (results.length === 0) {
      searchResults.innerHTML = '<div class="language-search-no-results">No languages found</div>';
      searchResults.classList.remove('hidden');
      return;
    }
    
    searchResults.innerHTML = '';
    
    // Show up to 10 results
    results.slice(0, 10).forEach(([code, name]) => {
      const isEnabled = enabledLanguageCodes.has(code);
      
      const resultDiv = document.createElement('div');
      resultDiv.className = 'language-search-result' + (isEnabled ? ' selected' : '');
      
      const nameSpan = document.createElement('span');
      nameSpan.className = 'language-search-result-name';
      nameSpan.textContent = name;
      
      const codeSpan = document.createElement('span');
      codeSpan.className = 'language-search-result-code';
      codeSpan.textContent = code;
      
      const actionSpan = document.createElement('span');
      actionSpan.className = 'language-search-result-action';
      actionSpan.textContent = isEnabled ? 'Added' : 'Add';
      
      resultDiv.appendChild(nameSpan);
      resultDiv.appendChild(codeSpan);
      resultDiv.appendChild(actionSpan);
      
      if (!isEnabled) {
        resultDiv.onclick = () => addLanguage(code);
      }
      
      searchResults.appendChild(resultDiv);
    });
    
    searchResults.classList.remove('hidden');
  } catch (error) {
    console.error('Language search failed:', error);
    searchResults.innerHTML = '<div class="language-search-no-results">Search failed</div>';
    searchResults.classList.remove('hidden');
  }
}

async function addLanguage(code) {
  enabledLanguageCodes.add(code);
  
  // Update UI
  renderEnabledLanguages();
  
  setLanguageSearchOpen(false);
  
  // Find language name for notification
  const language = allLanguages.find(([c]) => c === code);
  if (language) {
    showSuccess(`Added ${language[1]} (pending)`);
  }
}

async function removeLanguage(code) {
  // Ensure at least one language remains
  if (enabledLanguageCodes.size === 1) {
    showError('At least one language must be enabled');
    return;
  }
  
  enabledLanguageCodes.delete(code);
  
  // Update UI
  renderEnabledLanguages();
  
  // Find language name for notification
  const language = allLanguages.find(([c]) => c === code);
  if (language) {
    showSuccess(`Removed ${language[1]} (pending)`);
  }
}

// Apply language changes
window.applyLanguageChanges = async function() {
  const languages = Array.from(enabledLanguageCodes);
  
  try {
    // First try to update directly
    await invoke('set_enabled_languages', { languages });
    
    // If successful, update the original set
    originalEnabledLanguageCodes = new Set(languages);
    hasPendingLanguageChanges = false;
    updateLanguageChangesUI();
    showSuccess('Language changes applied successfully');
  } catch (error) {
    console.error('Failed to apply language changes:', error);
    
    if (error.includes && error.includes('ELEVATION_REQUIRED')) {
      // Need elevation, launch elevated process
      try {
        await invoke('apply_language_changes_elevated', { languages });
        
        // If successful, update the original set
        originalEnabledLanguageCodes = new Set(languages);
        hasPendingLanguageChanges = false;
        updateLanguageChangesUI();
        showSuccess('Language changes applied successfully');
      } catch (elevatedError) {
        if (elevatedError === 'ELEVATION_CANCELLED') {
          // User cancelled UAC prompt, keep changes pending
          showError('Administrator privileges required. Changes not applied.');
        } else {
          console.error('Failed to apply changes with elevation:', elevatedError);
          showError('Failed to apply language changes');
        }
      }
    } else {
      showError('Failed to apply language changes');
    }
  }
}

// Cancel language changes
window.cancelLanguageChanges = function() {
  // Restore original languages
  enabledLanguageCodes = new Set(originalEnabledLanguageCodes);
  hasPendingLanguageChanges = false;
  
  // Update UI
  renderEnabledLanguages();
  showSuccess('Changes cancelled');
}

// Platform detection
async function loadPlatformInfo() {
  try {
    platformInfo = await invoke('get_platform_info');
    console.log('Platform info:', platformInfo);
    if (['macos', 'windows', 'linux'].includes(platformInfo.os)) {
      setPlatformClass(platformInfo.os);
    }
    
    // Update UI based on platform
    updatePlatformSpecificUI();
  } catch (error) {
    console.error('Failed to load platform info:', error);
    // Default to basic features
    platformInfo = {
      os: 'unknown',
      features: {
        language_profiles: false,
        composition_mode: false,
        global_hotkeys: false,
        system_tray: true
      }
    };
  }
}

function updatePlatformSpecificUI() {
  // Elements marked data-os="macos windows" only show on those platforms;
  // data-feature additionally requires that platform feature.
  const os = platformInfo.os;
  const features = platformInfo.features || {};
  document.querySelectorAll('[data-os]').forEach(el => {
    const platforms = el.dataset.os.split(/\s+/);
    const feature = el.dataset.feature;
    el.hidden = !(platforms.includes(os) && (!feature || features[feature]));
  });
}

// IMK Management Functions (macOS)
async function loadIMKStatus() {
  if (!platformInfo || platformInfo.os !== 'macos') return;

  const statusText = document.getElementById('imk-status-text');
  const pill = document.getElementById('imk-status-pill');
  const reinstallBtn = document.getElementById('reinstall-imk-btn');
  const reinstallLabel = document.getElementById('reinstall-imk-label');
  const reinstallSub = document.getElementById('reinstall-imk-sub');
  const uninstallRow = document.getElementById('uninstall-imk-row');
  const uninstallBtn = document.getElementById('uninstall-imk-btn');
  if (!statusText) return;

  const setPill = (text, kind) => {
    pill.hidden = false;
    pill.textContent = text;
    pill.className = `status-pill ${kind}`;
  };

  try {
    const imkInfo = await invoke('check_imk_status');
    imkInstalled = !!imkInfo.installed;
    updateTypingAccess();
    const version = imkInfo.version || 'unknown';

    if (!imkInfo.installed) {
      statusText.textContent = 'Not installed. KeyMagic can\'t type until it is installed.';
      setPill('Not installed', 'error');
      reinstallLabel.textContent = 'Install';
      reinstallSub.textContent = 'Install the KeyMagic input method';
      reinstallBtn.textContent = 'Install';
      uninstallRow.hidden = true;
    } else if (imkInfo.needs_update) {
      statusText.textContent = `Version ${version} installed · a newer version is included with this app`;
      setPill('Update available', 'warn');
      reinstallLabel.textContent = 'Update';
      reinstallSub.textContent = 'Install the newer input method';
      reinstallBtn.textContent = 'Update';
      uninstallRow.hidden = false;
    } else {
      statusText.textContent = `Installed · version ${version}${imkInfo.enabled_in_system ? ' · enabled in Input Sources' : ' · not added to Input Sources yet'}`;
      setPill(imkInfo.enabled_in_system ? 'Ready' : 'Not enabled', imkInfo.enabled_in_system ? 'ok' : 'warn');
      reinstallLabel.textContent = 'Repair';
      reinstallSub.textContent = 'Reinstall the input method if typing stops working';
      reinstallBtn.textContent = 'Reinstall';
      uninstallRow.hidden = false;
    }
    if (uninstallBtn) uninstallBtn.textContent = 'Uninstall…';
  } catch (error) {
    console.error('Failed to check IMK status:', error);
    statusText.textContent = 'Could not check the input method';
    setPill('Unknown', 'error');
  }
}

window.reinstallIMK = async function() {
  const reinstallBtn = document.getElementById('reinstall-imk-btn');
  const statusText = document.getElementById('imk-status-text');
  
  if (reinstallBtn) {
    reinstallBtn.disabled = true;
    reinstallBtn.textContent = 'Installing...';
  }
  
  try {
    const result = await invoke('install_imk_bundle');
    
    let allowed = true;
    if (result.success) {
      try {
        allowed = await invoke('input_method_has_accessibility');
      } catch (error) {
        console.error('Failed to check Accessibility access:', error);
      }
    }
    if (result.success && !allowed) {
      // Explain before macOS asks: the request only comes when the user clicks Allow
      showModal(
        'Let KeyMagic type',
        `<p>${escapeHtml(result.message)}</p><p>KeyMagic types by sending key presses, so macOS has to allow it. `
          + 'Click Allow…, then in the request from macOS open System Settings and turn on KeyMagic3-Server. '
          + 'Until then, KeyMagic underlines the text as you type.</p>',
        '<button class="btn btn-secondary" onclick="hideModal()">Not Now</button>'
          + '<button class="btn btn-primary" onclick="allowTyping(); hideModal();">Allow…</button>'
      );
    } else if (result.success) {
      if (result.already_enabled === false) {
        // Show button to open system settings
        showModal(
          'Input method installed',
          `<p>${escapeHtml(result.message)}</p>`,
          '<button class="btn btn-secondary" onclick="hideModal()">Done</button>'
            + '<button class="btn btn-primary" onclick="openInputSourcesSettings(); hideModal();">Open Input Sources</button>'
        );
      } else {
        showSuccess(result.message);
      }
    } else {
      showError(result.message);
    }
    
    // Reload status
    await loadIMKStatus();
  } catch (error) {
    showError('Failed to install IMK: ' + error);
  } finally {
    if (reinstallBtn) {
      reinstallBtn.disabled = false;
    }
  }
}

window.uninstallIMK = async function() {
  // Confirm before uninstalling
  const confirmed = await showConfirmDialog(
    'Uninstall the KeyMagic input method?',
    'You won\'t be able to type with KeyMagic in any app until you install it again from Settings.',
    { okLabel: 'Uninstall' }
  );
  
  if (!confirmed) return;
  
  const uninstallBtn = document.getElementById('uninstall-imk-btn');
  const statusText = document.getElementById('imk-status-text');
  
  if (uninstallBtn) {
    uninstallBtn.disabled = true;
    uninstallBtn.textContent = 'Uninstalling...';
  }
  
  try {
    const result = await invoke('uninstall_imk_bundle');
    
    if (result.success) {
      if (result.requires_logout) {
        showModal(
          'Uninstall Complete', 
          `<p>${escapeHtml(result.message)}</p>`,
          '<button class="btn btn-primary" onclick="hideModal()">Close</button>'
        );
      } else {
        showSuccess(result.message);
      }
    } else {
      showError(result.message);
    }
    
    // Reload status
    await loadIMKStatus();
  } catch (error) {
    showError('Failed to uninstall IMK: ' + error);
  } finally {
    if (uninstallBtn) {
      uninstallBtn.disabled = false;
    }
  }
}

window.openInputSourcesSettings = async function() {
  try {
    await invoke('open_input_sources_settings');
  } catch (error) {
    console.error('Failed to open input sources settings:', error);
  }
}

// IBus Configuration Functions (Linux)
async function loadIBusConfig() {
  if (!platformInfo || platformInfo.os !== 'linux') return;

  const symbolElement = document.getElementById('ibus-symbol');
  const statusText = document.getElementById('ibus-status-text');
  const pill = document.getElementById('ibus-status-pill');
  if (!statusText) return;

  try {
    const ibusConfig = await invoke('get_ibus_config');
    pill.hidden = false;
    if (ibusConfig.config_exists) {
      symbolElement.textContent = ibusConfig.symbol;
      statusText.textContent = 'Registered with IBus';
      pill.textContent = 'Ready';
      pill.className = 'status-pill ok';
    } else {
      symbolElement.textContent = '';
      statusText.textContent = `Not registered: ${ibusConfig.config_path} is missing. Reinstall KeyMagic.`;
      pill.textContent = 'Not installed';
      pill.className = 'status-pill error';
    }
  } catch (error) {
    console.error('Failed to load IBus config:', error);
    statusText.textContent = 'Could not read the IBus configuration';
  }
}

window.restartIBus = async function() {
  const button = document.getElementById('restart-ibus-btn');
  button.disabled = true;
  button.textContent = 'Restarting…';
  try {
    await invoke('restart_ibus');
    showSuccess('IBus restarted');
  } catch (error) {
    console.error('Failed to restart IBus:', error);
    showError('Failed to restart IBus: ' + error);
  } finally {
    button.disabled = false;
    button.textContent = 'Restart';
  }
}

window.openLinuxKeyboardSettings = async function() {
  try {
    await invoke('open_linux_keyboard_settings');
  } catch (error) {
    showError(String(error));
  }
}

async function loadKeyboardsFolder() {
  const pathElement = document.getElementById('keyboards-folder-path');
  if (!pathElement) return;
  try {
    pathElement.textContent = await invoke('get_keyboards_folder');
  } catch (error) {
    console.error('Failed to get keyboards folder:', error);
  }
  const button = document.getElementById('open-folder-btn');
  if (button && platformInfo) {
    button.textContent = platformInfo.os === 'macos' ? 'Show in Finder' : 'Open Folder';
  }
}

window.openKeyboardsFolder = async function() {
  try {
    await invoke('open_keyboards_folder');
  } catch (error) {
    showError('Failed to open the keyboards folder: ' + error);
  }
}

// Toggle collapsible sections
window.toggleCollapsible = function(header) {
  const section = header.parentElement;
  section.classList.toggle('collapsed');
}

// Copy code to clipboard
window.copyCode = async function(button) {
  const codeBlock = button.parentElement.querySelector('code');
  const text = codeBlock.textContent;
  
  try {
    await navigator.clipboard.writeText(text);
    
    // Show success feedback
    const originalHTML = button.innerHTML;
    button.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M13.78 4.22a.75.75 0 010 1.06l-7.25 7.25a.75.75 0 01-1.06 0L2.22 9.28a.75.75 0 011.06-1.06L6 10.94l6.72-6.72a.75.75 0 011.06 0z"/></svg>';
    button.classList.add('copied');
    
    // Reset after 2 seconds
    setTimeout(() => {
      button.innerHTML = originalHTML;
      button.classList.remove('copied');
    }, 2000);
  } catch (err) {
    console.error('Failed to copy:', err);
    // Fallback: select text
    const range = document.createRange();
    range.selectNode(codeBlock);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  }
}


// Initialize
async function init() {
  // Initialize DOM elements
  keyboardList = document.getElementById('keyboard-list');
  addKeyboardBtn = document.getElementById('add-keyboard-btn');
  modal = document.getElementById('modal');
  
  // Load platform info first
  await loadPlatformInfo();
  
  // Check macOS setup if needed
  await checkMacOSSetup(platformInfo);
  // Linux: offer to remove the old KeyMagic. (macOS does this after its own setup.)
  if (platformInfo?.os === 'linux') offerLegacyRemoval(platformInfo);
  
  // Set up event listeners
  setupEventListeners();
  setupTitleBar();
  setupLayoutView();
  
  
  // Initialize converter
  initializeConverter();

  // Look for newer versions of keyboards from the online collection
  checkKeyboardUpdates();
  setupTelemetry();
  
  // Listen for keyboard import events
  const { listen } = window.__TAURI__.event;
  listen('keyboards-imported', async (event) => {
    console.log('Keyboards imported event received:', event);
    await loadKeyboards();
    await updateTrayMenu();
    if (keyboardUpdates.length) checkKeyboardUpdates();
  });

  // Browse Keyboards asks for the file picker as it closes. Wait until it's
  // gone: on macOS a window still closing while the picker is open comes
  // back blank once the picker is dismissed.
  listen('add-keyboard-from-file', async () => {
    const { WebviewWindow } = window.__TAURI__.webviewWindow;
    const browser = await WebviewWindow.getByLabel('keyboard-browser');
    if (browser) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        browser.once('tauri://destroyed', () => { clearTimeout(timer); resolve(); });
      });
    }
    addKeyboardFromFile();
  });
  
  // Listen for open keyboard file events (when .km2 file is opened)
  listen('open-keyboard-file', async (event) => {
    console.log('Open keyboard file event received:', event);
    const filePath = event.payload;
    
    try {
      // Check if this will be the first keyboard
      const wasEmpty = keyboards.length === 0;
      
      // Add the keyboard
      const keyboard = await invoke('import_keyboard', { filePath: filePath });
      // Mark this keyboard as recently added
      recentlyAddedKeyboardIds.add(keyboard.id);
      
      // Auto-activate if it's the first keyboard
      if (wasEmpty) {
        try {
          await invoke('set_active_keyboard', { keyboardId: keyboard.id });
          showToast(`Activated first keyboard: ${keyboard.name}`, 'info');
        } catch (error) {
          console.error('Failed to auto-activate first keyboard:', error);
        }
      }
      
      await loadKeyboards();
      await updateTrayMenu();
      showSuccess('Keyboard added successfully');
      
      // Show the main window if it's hidden
      const { getCurrentWindow } = window.__TAURI__.window;
      const mainWindow = getCurrentWindow();
      await mainWindow.show();
      await mainWindow.unminimize();
      await mainWindow.setFocus();
      
      // Remove "just added" label after 60 seconds (1 minute)
      setTimeout(() => {
        recentlyAddedKeyboardIds.delete(keyboard.id);
        renderKeyboardList();
      }, 60000);
    } catch (error) {
      console.error('Failed to add keyboard from file:', error);
      showError('Failed to add keyboard: ' + error);
    }
  });
  
  try {
    await loadKeyboards();
    await loadSettings();
    updateSetupBanner();
    
    // Only load language profiles if supported
    if (platformInfo && platformInfo.features.language_profiles) {
      await loadLanguageProfiles();
    }
    
    // Check for first run keyboard scan
    await checkFirstRunImport();
    
    // Load version for about page if it's the active page
    const activeNavItem = document.querySelector('.nav-item.active');
    if (activeNavItem && activeNavItem.dataset.page === 'about') {
      await loadAboutVersion();
    }
    
    // Set up event listeners for system tray interactions
    await setupTrayEventListeners();
  } catch (error) {
    console.error('Failed to initialize:', error);
    showError('Failed to initialize application');
  }
}

// System tray event listeners
async function setupTrayEventListeners() {
  // Listen for navigation events from system tray
  await listen('navigate', (event) => {
    const page = event.payload;
    switchPage(page);
  });
  
  // Listen for active keyboard changes from any source (tray, hotkey, or command)
  await listen('active_keyboard_changed', async (event) => {
    activeKeyboardId = event.payload;
    renderKeyboardList();
  });
  
  // Listen for check for updates event from tray
  await listen('check_for_updates', async () => {
    // Delay slightly to ensure settings page is loaded
    setTimeout(() => {
      checkForUpdates();
    }, 100);
  });

}

// Update tray menu when keyboards change
async function updateTrayMenu() {
  try {
    await invoke('update_tray_menu');
  } catch (error) {
    console.error('Failed to update tray menu:', error);
  }
}

// Start the app when DOM is loaded
// Import Wizard Functions
async function checkFirstRunImport() {
  try {
    const shouldShowWizard = await invoke('should_scan_bundled_keyboards');
    if (shouldShowWizard) {
      // Check if there are actually keyboards to import
      const bundledKeyboards = await invoke('get_bundled_keyboards');
      
      // Filter for keyboards that need importing (new or updated)
      const keyboardsToImport = bundledKeyboards.filter(kb => 
        kb.status === 'New' || kb.status === 'Updated'
      );
      
      if (keyboardsToImport.length > 0) {
        // Show wizard only if there are keyboards to import
        await showImportWizard();
      } else {
        // No keyboards to import, clear the flag without showing wizard
        await invoke('mark_bundled_keyboards_scanned');
        console.log('No keyboards to import, skipping wizard');
      }
    }
  } catch (error) {
    console.error('Failed to check first run:', error);
  }
}

async function showImportWizard() {
  try {
    // Create a new window for the import wizard
    const { WebviewWindow } = window.__TAURI__.webviewWindow;
    
    const wizardWindow = new WebviewWindow('import-wizard', {
      url: 'import-wizard.html',
      title: 'Add Keyboards',
      width: 540,
      height: 460,
      center: true,
      resizable: true,
      skipTaskbar: false,
      alwaysOnTop: false,
      decorations: true,
      transparent: false,
      maximizable: false,
      minimizable: false,
    });
    
    // Listen for window close to reload keyboards
    wizardWindow.once('tauri://closed', async () => {
      console.log('Import wizard closed, reloading keyboards...');
      // Reload keyboards after wizard closes
      await loadKeyboards();
      console.log('Keyboards reloaded');
    });
    
  } catch (error) {
    console.error('Failed to show import wizard:', error);
    showError('Failed to open import wizard: ' + error.message);
  }
}

// Converter Page Functions
let selectedKmsFile = null;

// ------------------------------------------------------------------
// Create Keyboard: open a .kms script, compile it on every save, show
// errors with the lines around them, and install or save the result.
// ------------------------------------------------------------------

const KMS_GUIDE_URL = 'https://github.com/thantthet/keymagic-3/blob/master/docs/KMS_FORMAT.md';
const RECENT_KMS_KEY = 'recent_kms';
const RECENT_KMS_MAX = 6;

const ICON_WARN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4M12 17h.01"/></svg>';
const ICON_OK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>';
const ICON_ERR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6M9 9l6 6"/></svg>';

const createState = { path: null, preview: null, mtime: 0, compiledAt: null, watchTimer: null, recent: [] };

const fileName = (path) => path.split(/[\\/]/).pop();

// Recent scripts are page state, so they live in the web view's storage,
// which persists on every platform.
function loadRecentScripts() {
  try {
    createState.recent = JSON.parse(localStorage.getItem(RECENT_KMS_KEY) || '[]');
  } catch (error) {
    createState.recent = [];
  }
}

function saveRecentScripts() {
  try {
    localStorage.setItem(RECENT_KMS_KEY, JSON.stringify(createState.recent));
  } catch (error) {
    console.error('Failed to save recent scripts:', error);
  }
}

function recentEntry(path) {
  return createState.recent.find(entry => entry.path === path);
}

function rememberScript(path, changes) {
  const existing = recentEntry(path) || { path };
  const entry = { ...existing, ...changes, time: Date.now() };
  createState.recent = [entry, ...createState.recent.filter(e => e.path !== path)].slice(0, RECENT_KMS_MAX);
  saveRecentScripts();
  renderRecentScripts();
}

function relativeTime(ms) {
  const seconds = Math.round((Date.now() - ms) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

function renderRecentScripts() {
  const section = document.getElementById('create-recent-section');
  const list = document.getElementById('create-recent-list');
  if (!section || !list) return;
  const others = createState.recent.filter(e => e.path !== createState.path);
  section.hidden = others.length === 0;
  list.innerHTML = others.map(entry => {
    const icon = entry.status === 'error' ? ICON_ERR : ICON_OK;
    const folder = entry.path.slice(0, entry.path.length - fileName(entry.path).length);
    return `
      <button class="create-recent-row" data-path="${escapeHtml(entry.path)}">
        <span class="create-recent-icon ${entry.status === 'error' ? 'error' : 'ok'}">${icon}</span>
        <span class="create-recent-name">${escapeHtml(fileName(entry.path))}</span>
        <span class="create-recent-path">${escapeHtml(folder)}</span>
        <span class="create-recent-time">${escapeHtml(relativeTime(entry.time))}</span>
      </button>
    `;
  }).join('');
  list.querySelectorAll('.create-recent-row').forEach(row => {
    row.addEventListener('click', () => openKmsScript(row.dataset.path));
  });
}

async function chooseKmsScript() {
  const { open } = window.__TAURI__.dialog;
  const selected = await open({
    multiple: false,
    filters: [{ name: 'KeyMagic Script', extensions: ['kms'] }],
    title: 'Open KeyMagic Script',
  });
  if (selected) await openKmsScript(selected);
}

async function openKmsScript(path) {
  createState.path = path;
  createState.preview = null;
  createState.mtime = 0;
  document.getElementById('create-empty').hidden = true;
  document.getElementById('create-workspace').hidden = false;
  document.getElementById('create-file-name').textContent = fileName(path);
  document.getElementById('create-file-path').textContent = path;
  await compileCurrentScript();
  startScriptWatch();
}

function closeKmsScript() {
  createState.path = null;
  createState.preview = null;
  stopScriptWatch();
  document.getElementById('create-empty').hidden = false;
  document.getElementById('create-workspace').hidden = true;
  renderRecentScripts();
}

async function compileCurrentScript() {
  const path = createState.path;
  if (!path) return;
  try {
    createState.mtime = await invoke('file_modified_ms', { filePath: path });
    createState.preview = await invoke('compile_kms_preview', { filePath: path });
    createState.compiledAt = Date.now();
    rememberScript(path, { status: createState.preview.ok ? 'ok' : 'error' });
  } catch (error) {
    // The file is gone or unreadable
    createState.preview = { ok: false, error: { message: String(error), line: null, excerpt: [] } };
    rememberScript(path, { status: 'error' });
  }
  renderCreateResults();
}

function startScriptWatch() {
  stopScriptWatch();
  createState.watchTimer = setInterval(async () => {
    const page = document.getElementById('converter-page');
    if (!createState.path || !page.classList.contains('active')) return;
    try {
      const mtime = await invoke('file_modified_ms', { filePath: createState.path });
      if (mtime !== createState.mtime) {
        await compileCurrentScript();
      } else {
        updateWatchBadge();
      }
    } catch (error) {
      // File moved or deleted; show it on the next compile
    }
  }, 1500);
}

function stopScriptWatch() {
  if (createState.watchTimer) clearInterval(createState.watchTimer);
  createState.watchTimer = null;
}

function updateWatchBadge() {
  const badge = document.getElementById('create-watch');
  if (!badge || !createState.compiledAt) return;
  badge.textContent = `Watching · compiled ${relativeTime(createState.compiledAt)}`;
}

function renderCreateResults() {
  const preview = createState.preview;
  const status = document.getElementById('create-status');
  const diagnostic = document.getElementById('create-diagnostic');
  const info = document.getElementById('create-info');
  updateWatchBadge();

  if (preview.ok) {
    status.className = 'create-status ok';
    status.innerHTML = `
      ${ICON_OK}<span class="create-status-text">Compiled successfully</span>
      <span class="create-status-stats">${preview.rules} rules · ${preview.variables} variables · ${preview.states} states</span>
    `;
    diagnostic.hidden = true;
  } else {
    const err = preview.error;
    status.className = 'create-status error';
    status.innerHTML = `${ICON_ERR}<span class="create-status-text">Couldn't compile</span>`;
    diagnostic.hidden = false;
    diagnostic.innerHTML = `
      <div class="create-diag-message">
        <span class="create-diag-tag">error</span>
        <span class="create-diag-text">${escapeHtml(err.message)}</span>
        ${err.line ? `<span class="create-diag-line">line ${err.line}</span>` : ''}
      </div>
      ${err.excerpt && err.excerpt.length ? `
        <div class="create-code">
          ${err.excerpt.map(([n, text]) => `
            <div class="create-code-line${n === err.line ? ' highlight' : ''}">
              <span class="create-code-no">${n}</span><span class="create-code-text">${escapeHtml(text)}</span>
            </div>`).join('')}
        </div>` : ''}
    `;
  }

  renderCreateTryout(preview);
  info.innerHTML = renderCreateInfo(preview);
  document.getElementById('create-install-btn')?.addEventListener('click', installCurrentScript);
  document.getElementById('create-save-btn')?.addEventListener('click', saveCurrentScriptAsKm2);
}

// Try it for the open script: types with the version just compiled, and
// picks up each recompile. The field keeps its text across recompiles.
function renderCreateTryout(preview) {
  const wrap = document.getElementById('create-tryout');
  if (!wrap) return;
  wrap.hidden = !preview.ok;
  if (!preview.ok) return;
  const name = preview.name || fileName(createState.path).replace(/\.kms$/i, '');
  const source = {
    key: `kms:${createState.path}:${createState.compiledAt}`,
    name,
    hintId: 'create-tryout-hint',
    start: () => invoke('tryout_start_kms', { filePath: createState.path }),
  };
  createState.tryoutSource = source;
  const hint = document.getElementById('create-tryout-hint');
  if (hint && !hint.classList.contains('warn')) {
    hint.textContent = `Types with this script as last compiled. Nothing is installed.`;
  }
  // If the field has focus, restart on the next key with the new version.
  const field = document.getElementById('create-tryout-field');
  if (!field.dataset.ready) {
    field.dataset.ready = '1';
    setupTryoutField(field, {
      get key() { return createState.tryoutSource.key; },
      get name() { return createState.tryoutSource.name; },
      idleHint: 'Types with this script as last compiled. Nothing is installed.',
      hintId: 'create-tryout-hint',
      start: () => createState.tryoutSource.start(),
    });
  }
}

// Scripts write hotkeys like "CTRL + SHIFT + Z"; show them as Ctrl+Shift+Z.
function scriptHotkeyDisplay(hotkey) {
  return formatHotkeyForDisplay(
    hotkey.split('+')
      .map(part => part.trim())
      .filter(Boolean)
      .map(part => part.length > 1 ? part[0].toUpperCase() + part.slice(1).toLowerCase() : part.toUpperCase())
      .join('+')
  );
}

function renderCreateInfo(preview) {
  const disabled = preview.ok ? '' : 'disabled';
  const name = preview.name || (createState.path ? fileName(createState.path).replace(/\.kms$/i, '') : '');
  const icon = preview.icon_base64
    ? `<div class="kb-icon"><img src="data:image/bmp;base64,${escapeHtml(preview.icon_base64)}" alt=""></div>`
    : `<div class="kb-icon lettered" style="background:${colorForName(name || '?')}">${escapeHtml((Array.from(name)[0] || '?').toUpperCase())}</div>`;
  const field = (label, value, mono) => `
    <div class="create-field">
      <span class="create-field-label">${label}</span>
      <span class="create-field-value${mono ? ' mono' : ''}">${value ? escapeHtml(value) : '<span class="kb-muted">Not set</span>'}</span>
    </div>`;
  const options = preview.options;
  const option = (label, on) => `
    <div class="create-option${on ? ' on' : ''}">${on ? ICON_CHECK : '<span class="create-option-off">–</span>'}<span>${label}</span></div>`;
  const installedId = recentEntry(createState.path)?.installedId;
  const installed = installedId && keyboards.some(k => k.id === installedId);

  return `
    <div class="create-identity">
      ${icon}
      <div class="create-identity-text">
        <div class="create-identity-name">${escapeHtml(name)}</div>
        <div class="create-identity-desc">${escapeHtml(preview.description || '')}</div>
      </div>
    </div>
    ${field('Font', preview.font)}
    <div class="create-field">
      <span class="create-field-label">Hotkey</span>
      <span class="create-field-value">${preview.hotkey ? keycapsHtml(scriptHotkeyDisplay(preview.hotkey)) : '<span class="kb-muted">Not set</span>'}</span>
    </div>
    <div class="create-divider"></div>
    <div class="create-options-title">Options</div>
    ${options ? [
      option('Track Caps Lock', options.track_caps),
      option('Smart backspace', options.smart_backspace),
      option('Eat unused keys', options.eat_unused_keys),
      option('US layout based', options.us_layout_based),
      option('Ctrl+Alt as AltGr', options.ctrl_alt_as_altgr),
    ].join('') : '<p class="kb-muted">Fix the error to see the options.</p>'}
    <div class="create-actions">
      <button class="btn btn-primary" id="create-install-btn" ${disabled}>${installed ? 'Update and Try' : 'Install and Try'}</button>
      <button class="btn btn-secondary" id="create-save-btn" ${disabled}>Save .km2…</button>
    </div>
  `;
}

async function installCurrentScript() {
  const path = createState.path;
  if (!path || !createState.preview?.ok) return;
  const button = document.getElementById('create-install-btn');
  button.disabled = true;
  try {
    const wasEmpty = keyboards.length === 0;
    const replaceId = recentEntry(path)?.installedId || null;
    const keyboard = await invoke('install_kms', { filePath: path, replaceId });
    rememberScript(path, { installedId: keyboard.id });
    if (wasEmpty) {
      await invoke('set_active_keyboard', { keyboardId: keyboard.id });
    }
    await loadKeyboards();
    await updateTrayMenu();
    showSuccess(replaceId === keyboard.id ? `Updated ${keyboard.name}` : `Installed ${keyboard.name}`);

    // Show it on the Keyboards page with Try it ready
    switchPage('keyboards');
    selectKeyboard(keyboard.id);
    document.getElementById('tryout-field')?.focus();
  } catch (error) {
    console.error('Failed to install keyboard:', error);
    showError('Failed to install: ' + error);
    button.disabled = false;
  }
}

async function saveCurrentScriptAsKm2() {
  const path = createState.path;
  if (!path) return;
  const output = await saveFileDialog(fileName(path).replace(/\.kms$/i, '') + '.km2');
  if (!output) return;
  try {
    await invoke('convert_kms_file', { inputPath: path, outputPath: output });
    showSuccess(`Saved ${fileName(output)}`);
  } catch (error) {
    showError('Failed to save: ' + error);
  }
}

async function createFromTemplate() {
  const { save } = window.__TAURI__.dialog;
  const path = await save({
    defaultPath: 'my-keyboard.kms',
    filters: [{ name: 'KeyMagic Script', extensions: ['kms'] }],
  });
  if (!path) return;
  try {
    await invoke('create_kms_template', { filePath: path });
    await openKmsScript(path);
    showSuccess(`Created ${fileName(path)}. Open it in your editor to start.`);
  } catch (error) {
    showError('Failed to create the script: ' + error);
  }
}

async function initializeConverter() {
  document.getElementById('create-choose-btn')?.addEventListener('click', chooseKmsScript);
  document.getElementById('create-change-btn')?.addEventListener('click', chooseKmsScript);
  document.getElementById('create-template-btn')?.addEventListener('click', createFromTemplate);
  document.getElementById('create-guide-btn')?.addEventListener('click', () => {
    invoke('plugin:opener|open_url', { url: KMS_GUIDE_URL }).catch(console.error);
  });

  loadRecentScripts();
  renderRecentScripts();

  // Dropping a .kms file anywhere in the window opens it here.
  try {
    const { getCurrentWebview } = window.__TAURI__.webview;
    await getCurrentWebview().onDragDropEvent((event) => {
      const drop = document.getElementById('create-drop');
      if (event.payload.type === 'over' || event.payload.type === 'enter') {
        drop?.classList.add('dragging');
      } else if (event.payload.type === 'leave') {
        drop?.classList.remove('dragging');
      } else if (event.payload.type === 'drop') {
        drop?.classList.remove('dragging');
        const script = (event.payload.paths || []).find(p => /\.kms$/i.test(p));
        if (script) {
          switchPage('converter');
          openKmsScript(script);
        }
      }
    });
  } catch (error) {
    console.error('Drag and drop unavailable:', error);
  }
}

async function saveFileDialog(defaultFileName) {
  const { save } = window.__TAURI__.dialog;
  
  const filePath = await save({
    defaultPath: defaultFileName,
    filters: [{
      name: 'KeyMagic Binary File',
      extensions: ['km2']
    }]
  });
  
  return filePath;
}

// App Picker Window Function
async function openAppPickerWindow(mode) {
  const { WebviewWindow } = window.__TAURI__.webviewWindow;
  
  // Create unique window label
  const windowLabel = `app-picker-${Date.now()}`;
  
  try {
    const pickerWindow = new WebviewWindow(windowLabel, {
      url: `app-picker.html?mode=${mode}`,
      title: 'Add an App',
      width: 480,
      height: 550,
      center: true,
      resizable: true,
      alwaysOnTop: false,
      decorations: true,
      transparent: false,
      maximizable: false,
      minimizable: true,
      minWidth: 400,
      minHeight: 450,
    });
    
    // Listen for app-added event from picker window
    const { once } = window.__TAURI__.event;
    once('app-added', async (event) => {
      // Reload the appropriate host list
      if (event.payload.mode === 'composition') {
        await loadCompositionModeHosts();
        showSuccess(`Added "${event.payload.appId}" to composition mode`);
      } else if (event.payload.mode === 'direct') {
        await loadDirectModeHosts();
        showSuccess(`Added "${event.payload.appId}" to direct mode`);
      }
    });
    
  } catch (error) {
    console.error('Failed to open app picker window:', error);
    showError('Failed to open application picker');
  }
}

window.addEventListener('DOMContentLoaded', init);
// ------------------------------------------------------------------
// Layout view: shows what each key types for one keyboard
// ------------------------------------------------------------------

let layoutState = { keyboardId: null, data: null, layer: 'normal', selected: null };

function renderLayoutKeyboard() {
  const container = document.getElementById('layout-keyboard');
  if (!container) return;
  container.innerHTML = keyboardHtml(layoutState.data, {
    os: platformInfo ? platformInfo.os : 'windows',
    layer: layoutState.layer,
    selected: layoutState.selected,
  });
  container.querySelectorAll('button.layout-key').forEach(key => {
    key.addEventListener('click', () => {
      layoutState.selected = key.dataset.code;
      renderLayoutKeyboard();
      renderLayoutDetails();
    });
  });
}

function renderLayoutDetails() {
  const pane = document.getElementById('layout-details');
  if (!pane) return;
  const code = layoutState.selected;
  const def = allKeys(platformInfo ? platformInfo.os : 'windows').find(k => k[0] === code);
  if (!def) {
    pane.innerHTML = '';
    return;
  }
  const label = code === 'Space' ? 'Space' : def[1];
  const normal = keyOutput(layoutState.data, code, 'normal') || '';
  const shifted = keyOutput(layoutState.data, code, 'shift') || '';
  const current = layoutState.layer === 'shift' ? shifted : normal;
  const describe = (text) => text ? `${escapeHtml(displayOutput(text))} <span class="codepoint">${codepoints(text)}</span>` : '<span class="kb-muted">nothing</span>';

  pane.innerHTML = `
    <div class="layout-details-glyph">${escapeHtml(current.trim() ? current : '·')}</div>
    <div class="layout-details-text">
      <strong>${escapeHtml(label)} → ${describe(normal)}</strong>
      <span>Shift+${escapeHtml(label)} → ${describe(shifted)}</span>
    </div>
  `;
}

function setLayoutLayer(layer) {
  layoutState.layer = layer;
  document.querySelectorAll('#layout-page .segmented-item').forEach(b => {
    b.classList.toggle('active', b.dataset.layer === layer);
  });
  renderLayoutKeyboard();
  renderLayoutDetails();
}

window.showLayoutView = async function(keyboardId) {
  const keyboard = keyboards.find(k => k.id === keyboardId);
  if (!keyboard) return;
  try {
    const data = await invoke('get_keyboard_layout', { keyboardId });
    layoutState = { keyboardId, data, layer: 'normal', selected: null };
    document.getElementById('layout-title').textContent = keyboard.name;
    setLayoutLayer('normal');
    switchPage('layout');
  } catch (error) {
    console.error('Failed to load keyboard layout:', error);
    showError('Failed to load keyboard layout');
  }
};

function setupLayoutView() {
  document.getElementById('layout-back')?.addEventListener('click', () => switchPage('keyboards'));
  document.getElementById('layout-print')?.addEventListener('click', () => {
    const keyboard = keyboards.find(k => k.id === layoutState.keyboardId);
    if (!keyboard || !layoutState.data) return;
    printLayout({
      name: keyboard.name,
      description: keyboard.description,
      data: layoutState.data,
      os: platformInfo ? platformInfo.os : 'windows',
    });
  });
  document.getElementById('layout-popout')?.addEventListener('click', () => {
    if (layoutState.keyboardId) viewKeyboardLayout(layoutState.keyboardId);
  });
  document.querySelectorAll('#layout-page .segmented-item').forEach(b => {
    b.addEventListener('click', () => setLayoutLayer(b.dataset.layer));
  });

  // While the view is open, holding Shift shows the Shift layer and the
  // physical key being pressed is outlined.
  const isOpen = () => document.getElementById('layout-page')?.classList.contains('active');
  let layerBeforeShift = null;
  document.addEventListener('keydown', (e) => {
    if (!isOpen()) return;
    if (e.key === 'Shift' && layerBeforeShift === null) {
      layerBeforeShift = layoutState.layer;
      setLayoutLayer('shift');
    }
    document.querySelector(`#layout-keyboard [data-code="${CSS.escape(e.code)}"]`)?.classList.add('pressed');
  });
  document.addEventListener('keyup', (e) => {
    if (!isOpen()) return;
    if (e.key === 'Shift' && layerBeforeShift !== null) {
      setLayoutLayer(layerBeforeShift);
      layerBeforeShift = null;
    }
    document.querySelector(`#layout-keyboard [data-code="${CSS.escape(e.code)}"]`)?.classList.remove('pressed');
  });
}


// ------------------------------------------------------------------
// Try it: types through a private engine in the Rust side, so a keyboard
// can be tested without switching the system input method.
// ------------------------------------------------------------------

// A source says what Try it types with: { key, name, hintId, start() }.
// The engine restarts whenever the key changes (another keyboard, or the
// script was recompiled).
const tryout = { sourceKey: null, queue: Promise.resolve() };

async function ensureTryout(source) {
  if (tryout.sourceKey !== source.key) {
    await source.start();
    tryout.sourceKey = source.key;
  }
}

function keyboardTryoutSource(keyboard) {
  return {
    key: 'keyboard:' + keyboard.id,
    name: keyboard.name,
    hintId: 'tryout-hint',
    start: () => invoke('tryout_start', { keyboardId: keyboard.id }),
  };
}

function resetTryout() {
  if (tryout.sourceKey) {
    tryout.queue = tryout.queue.then(() => invoke('tryout_reset')).catch(console.error);
  }
}

// Delete `count` characters (code points) before the caret, then insert text.
function applyTryoutEdit(field, count, text) {
  let start = field.selectionStart;
  let end = field.selectionEnd;
  if (start === end && count > 0) {
    const before = Array.from(field.value.slice(0, start));
    const removed = before.splice(Math.max(0, before.length - count)).join('');
    start -= removed.length;
  }
  field.setRangeText(text, start, end, 'end');
}

function defaultTryoutEdit(field, key) {
  const { selectionStart: start, selectionEnd: end } = field;
  if (key.key === 'Backspace') {
    if (start !== end) field.setRangeText('', start, end, 'end');
    else applyTryoutEdit(field, 1, '');
  } else if (key.key === 'Delete') {
    if (start !== end) {
      field.setRangeText('', start, end, 'end');
    } else {
      const next = Array.from(field.value.slice(start))[0] || '';
      field.setRangeText('', start, start + next.length, 'end');
    }
  } else if (key.key === 'Enter') {
    field.setRangeText('\n', start, end, 'end');
  } else if (key.key.length > 0 && Array.from(key.key).length === 1) {
    field.setRangeText(key.key, start, end, 'end');
  }
}

function setTryoutWarning(source, warn) {
  const hint = document.getElementById(source.hintId);
  if (!hint) return;
  hint.classList.toggle('warn', warn);
  hint.textContent = warn
    ? 'Your system input method is handling these keys. Switch it to English (ABC / US) to try this keyboard here.'
    : (source.idleHint || `Types with ${source.name} here without switching your system input.`);
}

// Some virtual and remote keyboards send keys without a scan code, which
// leaves KeyboardEvent.code empty. Recover the physical key from keyCode.
const KEYCODE_TO_CODE = {
  8: 'Backspace', 9: 'Tab', 13: 'Enter', 27: 'Escape', 32: 'Space', 46: 'Delete',
  186: 'Semicolon', 187: 'Equal', 188: 'Comma', 189: 'Minus', 190: 'Period', 191: 'Slash',
  192: 'Backquote', 219: 'BracketLeft', 220: 'Backslash', 221: 'BracketRight', 222: 'Quote',
};

function physicalCode(e) {
  if (e.code) return e.code;
  if (e.keyCode >= 65 && e.keyCode <= 90) return 'Key' + String.fromCharCode(e.keyCode);
  if (e.keyCode >= 48 && e.keyCode <= 57) return 'Digit' + String.fromCharCode(e.keyCode);
  return KEYCODE_TO_CODE[e.keyCode] || '';
}

function setupTryoutField(field, source) {
  const passThrough = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Tab', 'Fn', 'OS']);
  const navigation = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

  field.addEventListener('focus', () => {
    tryout.queue = tryout.queue.then(() => ensureTryout(source)).catch(error => {
      console.error('Failed to start Try it:', error);
      showError('Could not load this keyboard for Try it');
    });
  });

  field.addEventListener('keydown', (e) => {
    // Another input method (possibly KeyMagic itself) already took the key.
    if (e.isComposing || e.key === 'Process' || e.keyCode === 229) {
      setTryoutWarning(source, true);
      return;
    }
    if (passThrough.has(e.key)) return;

    // Moving the caret or using shortcuts breaks the engine's context.
    if (navigation.has(e.key) || e.metaKey || (e.ctrlKey && /^[acvxyz]$/i.test(e.key))) {
      resetTryout();
      return;
    }

    e.preventDefault();
    setTryoutWarning(source, false);
    const key = {
      key: e.key,
      code: physicalCode(e),
      shift: e.shiftKey,
      ctrl: e.ctrlKey,
      alt: e.altKey,
      capsLock: e.getModifierState('CapsLock'),
    };
    tryout.queue = tryout.queue.then(async () => {
      await ensureTryout(source);
      const result = await invoke('tryout_key', {
        code: key.code, shift: key.shift, ctrl: key.ctrl, alt: key.alt, capsLock: key.capsLock,
      });
      if (result.processed) {
        applyTryoutEdit(field, result.delete_count, result.insert);
      } else {
        defaultTryoutEdit(field, key);
      }
    }).catch(error => console.error('Try it key failed:', error));
  });

  // Clicking, pasting or cutting moves the caret or changes text the engine
  // doesn't know about.
  field.addEventListener('mousedown', resetTryout);
  field.addEventListener('paste', resetTryout);
  field.addEventListener('cut', resetTryout);
}

// ------------------------------------------------------------------
// Setup guide: how to turn KeyMagic on as an input method, per platform
// ------------------------------------------------------------------

const SETUP_DISMISSED_KEY = 'setup_guide_dismissed';

function guideStep(n, title, body) {
  return `
    <li class="guide-step">
      <span class="guide-step-no">${n}</span>
      <div class="guide-step-text"><strong>${title}</strong><p>${body}</p></div>
    </li>`;
}

async function setupGuideContent() {
  const os = platformInfo ? platformInfo.os : 'windows';
  // Keys of one shortcut stay on one line.
  const kbd = (...keys) => `<span class="guide-keys">${keys.map(k => `<span class="keycap">${k}</span>`).join(' ')}</span>`;
  const chooseKeyboard = guideStep(3, 'Choose a keyboard',
    'KeyMagic types with the keyboard marked <em>In use</em> on the Keyboards page. Switch from there, with a keyboard\'s hotkey, or from KeyMagic\'s menu.');

  if (os === 'macos') {
    let status = '';
    try {
      const imk = await invoke('check_imk_status');
      status = imk.enabled_in_system
        ? '<p class="guide-status ok">KeyMagic is already in your input sources.</p>'
        : '<p class="guide-status warn">KeyMagic isn\'t in your input sources yet.</p>';
    } catch (error) { /* leave the status out */ }
    return {
      status,
      steps: guideStep(1, 'Add KeyMagic to your input sources',
          'Open System Settings › Keyboard, and under Text Input click <em>Edit…</em>. Click <strong>+</strong>, search for “KeyMagic”, select it and click <em>Add</em>.')
        + guideStep(2, 'Switch to KeyMagic',
          `Click the input menu in the menu bar and choose <em>KeyMagic3</em>, or press ${kbd('⌃', 'Space')} (or the ${kbd('🌐')} key) to move between input sources.`)
        + chooseKeyboard,
      action: '<button class="btn btn-secondary" onclick="hideModal(); openInputSourcesSettings();">Open Keyboard Settings</button>',
    };
  }

  if (os === 'linux') {
    return {
      status: '',
      steps: guideStep(1, 'Add KeyMagic as an input source',
          'In Settings › Keyboard › Input Sources, click <strong>+ Add Input Source</strong>, then ⋮ › <em>Other</em>. Search for “KeyMagic”, pick <em>Other (KeyMagic 3)</em> and click <em>Add</em>. If it isn\'t listed, restart IBus from Settings here, or log out and back in.')
        + guideStep(2, 'Switch to KeyMagic',
          `Press ${kbd('Super', 'Space')}, or click the input indicator in the top bar and choose <em>Other (KeyMagic 3)</em>.`)
        + chooseKeyboard,
      action: '<button class="btn btn-secondary" onclick="hideModal(); openLinuxKeyboardSettings();">Open Keyboard Settings</button>',
    };
  }

  // Windows
  let languages = '';
  if (platformInfo && platformInfo.features && platformInfo.features.language_profiles) {
    try {
      const codes = await invoke('get_enabled_languages');
      const all = await invoke('get_supported_languages');
      const names = all.filter(([code]) => codes.includes(code)).map(([, name]) => name);
      if (names.length) languages = ` It's listed under ${escapeHtml(names.join(', '))}.`;
    } catch (error) { /* leave the list out */ }
  }
  return {
    status: '',
    steps: guideStep(1, 'KeyMagic is already added',
        `The installer adds KeyMagic to Windows' input methods.${languages} To list it under other languages, use Languages in KeyMagic's Settings.`)
      + guideStep(2, 'Switch to KeyMagic',
        `Press ${kbd('Win', 'Space')}, or click the language indicator on the taskbar, and choose <em>KeyMagic 3</em>. The KeyMagic icon then appears in the system tray.`)
      + chooseKeyboard,
    action: '<button class="btn btn-secondary" onclick="hideModal(); openWindowsInputSettings();">Open Windows Input Settings</button>',
  };
}

window.showSetupGuide = async function() {
  const guide = await setupGuideContent();
  modal.classList.add('modal-guide');
  showModal(
    'Type with KeyMagic',
    `${guide.status}${guideIllustration(platformInfo ? platformInfo.os : 'windows')}<ol class="guide-steps">${guide.steps}</ol>`,
    `${guide.action}<button class="btn btn-primary" onclick="hideModal()">Done</button>`
  );
};

// A banner on the Keyboards page: on macOS while KeyMagic isn't an input
// source, elsewhere until dismissed.
async function updateSetupBanner() {
  const banner = document.getElementById('setup-banner');
  if (!banner || !platformInfo) return;
  let show = false;
  if (platformInfo.os === 'macos') {
    try {
      const imk = await invoke('check_imk_status');
      show = imk.installed && !imk.enabled_in_system;
      imkInstalled = !!imk.installed;  // for the access banner
      updateTypingAccess();
    } catch (error) {
      show = false;
    }
  } else {
    show = localStorage.getItem(SETUP_DISMISSED_KEY) !== 'true';
  }
  banner.hidden = !show;
}

window.dismissSetupBanner = function() {
  localStorage.setItem(SETUP_DISMISSED_KEY, 'true');
  document.getElementById('setup-banner').hidden = true;
};

// Drawn illustrations for the setup guide: grey placeholders stand in for the
// rest of the system UI, and only the parts to look for are drawn and
// highlighted. They follow the light/dark theme and don't go stale like
// screenshots.
function guideIllustration(os) {
  const ph = (w, cls = '') => `<span class="ill-ph ${cls}" style="width:${w}px"></span>`;
  const logo = '<img class="ill-logo" src="assets/keymagic-logo.png" alt="">';
  const icon = (paths, cls = '') => `<svg class="ill-sys ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const wifi = icon('<path d="M5 12.55a11 11 0 0 1 14.08 0M1.42 9a16 16 0 0 1 21.16 0M8.53 16.11a6 6 0 0 1 6.95 0"/><circle cx="12" cy="20" r="1" fill="currentColor"/>');
  const volume = icon('<path d="M11 5 6 9H2v6h4l5 4V5z" fill="currentColor"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14"/>');
  const battery = icon('<rect x="2" y="7" width="17" height="10" rx="2"/><rect x="4.5" y="9.5" width="10" height="5" rx="1" fill="currentColor" stroke="none"/><path d="M22 11v2"/>');
  const search = icon('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>');
  const bluetooth = icon('<path d="m7 7 10 10-5 5V2l5 5L7 17"/>');
  const power = icon('<path d="M12 2v10M18.36 6.64a9 9 0 1 1-12.73 0"/>');
  const grid = '<span class="ill-start" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';

  if (os === 'macos') {
    return `
      <figure class="ill ill-macos" aria-label="The input menu in the macOS menu bar, with KeyMagic3 in it">
        <div class="ill-menubar">
          <span class="ill-appname">Finder</span>
          <span class="ill-menu-word">File</span><span class="ill-menu-word">Edit</span><span class="ill-menu-word">View</span>
          <span class="ill-spacer"></span>
          ${bluetooth}${wifi}
          <span class="ill-input-icon ill-focus">A</span>
          ${battery}${search}
          <span class="ill-clock">Tue 9:41 AM</span>
        </div>
        <div class="ill-menu ill-menu-macos">
          <div class="ill-menu-item"><span class="ill-check">✓</span><span class="ill-input-icon small">A</span><span>ABC</span></div>
          <div class="ill-menu-item ill-focus">${logo}<span>KeyMagic3</span></div>
          <div class="ill-menu-sep"></div>
          <div class="ill-menu-item ill-muted">${ph(14, 'icon')}<span>Show Emoji &amp; Symbols</span></div>
          <div class="ill-menu-item ill-muted">${ph(14, 'icon')}<span>Show Keyboard Viewer</span></div>
        </div>
      </figure>`;
  }

  if (os === 'linux') {
    return `
      <figure class="ill ill-linux" aria-label="The input menu in the GNOME top bar, with Other (KeyMagic 3) in it">
        <div class="ill-topbar">
          <span class="ill-activities">Activities</span>
          <span class="ill-spacer"></span>
          <span class="ill-clock">Dec 2  09:41</span>
          <span class="ill-spacer"></span>
          <span class="ill-input-text ill-pill ill-focus">en</span>
          ${wifi}${volume}${battery}
        </div>
        <div class="ill-menu ill-menu-linux">
          <div class="ill-menu-item"><span class="ill-check">•</span><span>English (US)</span><span class="ill-trail">en</span></div>
          <div class="ill-menu-item ill-focus"><span class="ill-check"></span><span>Other (KeyMagic 3)</span><span class="ill-trail">${ph(14, 'icon')}</span></div>
          <div class="ill-menu-sep"></div>
          <div class="ill-menu-item ill-muted"><span class="ill-check"></span><span>Show Keyboard Layout</span></div>
        </div>
      </figure>`;
  }

  return `
    <figure class="ill ill-windows" aria-label="The Windows input flyout above the taskbar, with KeyMagic 3 in it">
      <div class="ill-flyout">
        <div class="ill-flyout-title">Keyboard layout <span class="keycap">Win</span> <span class="keycap">Space</span></div>
        <div class="ill-menu-item"><span class="ill-lang">ENG</span><span class="ill-two"><span>English (United States)</span><span class="ill-sub">US</span></span></div>
        <div class="ill-menu-item ill-focus"><span class="ill-lang">ENG</span><span class="ill-two"><span>English (United States)</span><span class="ill-sub">KeyMagic 3</span></span></div>
      </div>
      <div class="ill-taskbar">
        <span class="ill-spacer"></span>
        ${grid}
        <span class="ill-searchbox">${search}<span>Search</span></span>
        ${ph(18, 'icon')}${ph(18, 'icon')}${ph(18, 'icon')}
        <span class="ill-spacer"></span>
        ${logo.replace('ill-logo', 'ill-logo ill-tray')}
        <span class="ill-input-text ill-focus">ENG</span>
        ${wifi}${volume}${battery}
        <span class="ill-clock ill-clock-two"><span>9:41 AM</span><span>12/2/2026</span></span>
      </div>
    </figure>`;
}
