const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
import { checkMacOSSetup } from './js/macos-setup.js';
import { escapeHtml, jsArg } from './js/html.js';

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
document.querySelectorAll('.nav-item').forEach(item => {
  item.addEventListener('click', () => {
    const page = item.dataset.page;
    switchPage(page);
  });
});

window.switchPage = function(pageName) {
  // Update navigation
  // The layout view belongs to the Keyboards section.
  const navPage = pageName === 'layout' ? 'keyboards' : pageName;
  document.querySelectorAll('.nav-item').forEach(item => {
    item.classList.toggle('active', item.dataset.page === navPage);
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

// Keyboards without an icon get a coloured tile with their first letter.
const KEYBOARD_COLORS = ['#C2410C', '#0E7490', '#15803D', '#7C3AED', '#B91C1C', '#0369A1', '#A16207', '#BE185D'];

function colorForName(name) {
  let hash = 0;
  for (const ch of name) {
    hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  }
  return KEYBOARD_COLORS[hash % KEYBOARD_COLORS.length];
}

function keyboardIconHtml(keyboard, large = false) {
  const cls = `kb-icon${large ? ' large' : ''}`;
  if (keyboard.icon_data) {
    return `<div class="${cls}">${createIconElement(keyboard.icon_data)}</div>`;
  }
  const first = Array.from(keyboard.name.trim())[0] || '?';
  return `<div class="${cls} lettered" style="background:${colorForName(keyboard.name)}" aria-hidden="true">${escapeHtml(first.toUpperCase())}</div>`;
}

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
        <p>Click Add to install a keyboard (.km2) file.</p>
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
  if (field) setupTryoutField(field, keyboard);
}

function createIconElement(iconData) {
  // Handle both base64 string and raw bytes
  let base64;
  if (typeof iconData === 'string') {
    base64 = iconData;
  } else {
    base64 = btoa(String.fromCharCode(...new Uint8Array(iconData)));
  }
  return `<img src="data:image/bmp;base64,${escapeHtml(base64)}" alt="">`;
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
    'Remove Keyboard',
    `Are you sure you want to remove "${keyboard.name}"?`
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

    // Detect platform for decorations
    const platformInfo = await invoke('get_platform_info');
    const isMac = platformInfo && platformInfo.os === 'macos';

    // Custom titlebar on all platforms.
    // Windows/Linux: decorations: false hides native chrome — we draw the whole bar.
    // macOS: keep native chrome for traffic lights, but use Overlay style + hiddenTitle
    //        so our custom titlebar shares the same row as the traffic lights.
    const layoutWindow = new WebviewWindow(windowLabel, {
      url: `keyboard-layout.html?keyboardId=${encodeURIComponent(keyboardId)}`,
      title: `${keyboard.name} - Keyboard Layout`,
      width: 1000,
      height: 600,
      minWidth: 400,
      minHeight: 200,
      center: true,
      resizable: true,
      minimizable: true,
      maximizable: true,
      decorations: isMac,
      titleBarStyle: isMac ? 'Overlay' : undefined,
      hiddenTitle: isMac ? true : undefined,
      alwaysOnTop: false,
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

  // Add keyboard
  addKeyboardBtn.addEventListener('click', async () => {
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
  });

  

  
  // Modal event listeners
  modal.querySelector('.modal-close').addEventListener('click', hideModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      hideModal();
    }
  });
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
  if (!platformInfo) return;
  loadKeyboardsFolder();
  if (platformInfo.features && platformInfo.features.composition_mode) {
    loadCompositionModeHosts();
  }
  if (platformInfo.os === 'macos') loadIMKStatus();
  if (platformInfo.os === 'linux') loadIBusConfig();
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
  modal.classList.remove('modal-compact');
}


async function showConfirmDialog(title, message) {
  return new Promise(resolve => {
    showModal(
      title,
      `<p>${escapeHtml(message)}</p>`,
      `
        <button class="btn btn-secondary" onclick="hideModal(); window.confirmResolve(false);">Cancel</button>
        <button class="btn btn-primary" onclick="hideModal(); window.confirmResolve(true);">Confirm</button>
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

// Hotkey configuration
let currentHotkeyKeyboard = null;
let recordedKeys = [];

window.configureHotkey = function(keyboardId) {
  const keyboard = keyboards.find(k => k.id === keyboardId);
  if (!keyboard) return;
  
  currentHotkeyKeyboard = keyboard;
  recordedKeys = [];
  
  // Determine initial display value and state
  let initialValue = '';
  let statusText = '';
  
  if (keyboard.hotkey !== null && keyboard.hotkey !== undefined) {
    // Custom hotkey is set
    if (keyboard.hotkey === '') {
      // Explicitly no hotkey
      initialValue = '';
      statusText = '<span style="color: var(--warning-color)">Currently: No hotkey (explicitly disabled)</span>';
    } else {
      // Custom hotkey
      initialValue = keyboard.display_hotkey || formatHotkeyForDisplay(keyboard.hotkey);
      recordedKeys = keyboard.hotkey.split('+');
      statusText = '<span style="color: var(--success-color)">Currently: Custom hotkey</span>';
    }
  } else if (keyboard.default_hotkey) {
    // Using default hotkey
    initialValue = keyboard.default_display_hotkey || formatHotkeyForDisplay(keyboard.default_hotkey);
    recordedKeys = keyboard.default_hotkey.split('+');
    statusText = '<span style="color: var(--primary-color)">Currently: Using default hotkey</span>';
  } else {
    // No hotkey at all
    initialValue = '';
    statusText = '<span style="color: var(--text-secondary)">Currently: No hotkey available</span>';
  }
  
  // Add compact class to modal for hotkey configuration
  modal.classList.add('modal-compact');
  
  showModal(
    'Configure Hotkey',
    `
      <p>Configuring hotkey for: <strong>${escapeHtml(keyboard.name)}</strong></p>
      ${statusText}
      <div class="hotkey-input-container">
        <input type="text" id="hotkey-input" class="hotkey-input" 
               placeholder="Press key combination or leave empty..." 
               value="${escapeHtml(initialValue)}"
               readonly>
        <button class="btn btn-secondary" onclick="clearHotkey()">Clear</button>
        ${keyboard.default_hotkey ? 
          `<button class="btn btn-secondary" onclick="useDefaultHotkey()">Use Default</button>` : 
          ''
        }
      </div>
      <div id="hotkey-validation-error" class="validation-error" style="display: none; margin-top: 10px;"></div>
      <p class="hotkey-hint">Press the desired key combination (e.g., Ctrl+Shift+M) or click Clear to remove hotkey</p>
      ${keyboard.default_hotkey ? 
        `<p class="hotkey-default">Default hotkey: ${escapeHtml(keyboard.default_display_hotkey || formatHotkeyForDisplay(keyboard.default_hotkey))}</p>` : 
        '<p class="hotkey-default">No default hotkey available</p>'}
    `,
    `
      <button class="btn btn-secondary" onclick="cancelHotkeyConfig()">Cancel</button>
      <button class="btn btn-primary" onclick="saveHotkey()">Save</button>
    `
  );
  
  // Focus on the input and set up key listeners
  setTimeout(() => {
    const input = document.getElementById('hotkey-input');
    input.focus();
    input.addEventListener('keydown', recordHotkey);
  }, 100);
}

function recordHotkey(e) {
  e.preventDefault();
  e.stopPropagation();
  
  // Clear any validation error
  const errorDiv = document.getElementById('hotkey-validation-error');
  if (errorDiv) {
    errorDiv.style.display = 'none';
  }
  
  recordedKeys = [];
  
  // Record modifiers
  if (e.ctrlKey) recordedKeys.push('Ctrl');
  if (e.shiftKey) recordedKeys.push('Shift');
  if (e.altKey) recordedKeys.push('Alt');
  if (e.metaKey) {
    // Platform-specific meta key name
    if (platformInfo && platformInfo.os === 'windows') {
      recordedKeys.push('Win');
    } else if (platformInfo && platformInfo.os === 'macos') {
      recordedKeys.push('Cmd');
    } else {
      recordedKeys.push('Super');
    }
  }
  
  // Record the main key - use e.code for reliability, especially with Ctrl+Alt
  if (e.code) {
    // Special keys mapping
    const keyMap = {
      'F1': 'F1', 'F2': 'F2', 'F3': 'F3', 'F4': 'F4',
      'F5': 'F5', 'F6': 'F6', 'F7': 'F7', 'F8': 'F8',
      'F9': 'F9', 'F10': 'F10', 'F11': 'F11', 'F12': 'F12',
      'Space': 'Space', 'Enter': 'Enter', 'Tab': 'Tab',
      'Escape': 'Esc', 'Backspace': 'Backspace', 'Delete': 'Delete',
      'Home': 'Home', 'End': 'End', 'PageUp': 'PageUp', 'PageDown': 'PageDown',
      'ArrowUp': 'Up', 'ArrowDown': 'Down', 'ArrowLeft': 'Left', 'ArrowRight': 'Right'
    };
    
    // Check if it's a special key
    if (keyMap[e.code]) {
      recordedKeys.push(keyMap[e.code]);
    }
    // Handle digit keys (Digit0-Digit9)
    else if (e.code.startsWith('Digit')) {
      recordedKeys.push(e.code.replace('Digit', ''));
    }
    // Handle letter keys (KeyA-KeyZ)
    else if (e.code.startsWith('Key')) {
      recordedKeys.push(e.code.replace('Key', ''));
    }
    // Handle numpad keys
    else if (e.code.startsWith('Numpad')) {
      recordedKeys.push('Num' + e.code.replace('Numpad', ''));
    }
    // Handle other keys by code
    else if (e.code && !e.code.includes('Shift') && !e.code.includes('Control') && !e.code.includes('Alt') && !e.code.includes('Meta')) {
      // For other keys, try to extract a meaningful name
      recordedKeys.push(e.code);
    }
  } else if (e.key && e.key.length === 1) {
    // Fallback to e.key only if e.code is not available
    recordedKeys.push(e.key.toUpperCase());
  }
  
  // Update the input display
  const hotkeyString = recordedKeys.join('+');
  document.getElementById('hotkey-input').value = hotkeyString;
}

window.clearHotkey = function() {
  recordedKeys = [];
  document.getElementById('hotkey-input').value = '';
  // Clear any validation error
  const errorDiv = document.getElementById('hotkey-validation-error');
  if (errorDiv) {
    errorDiv.style.display = 'none';
  }
}

window.useDefaultHotkey = function() {
  if (currentHotkeyKeyboard && currentHotkeyKeyboard.default_hotkey) {
    // Set special marker to indicate we want to use default
    recordedKeys = ['USE_DEFAULT'];
    document.getElementById('hotkey-input').value = currentHotkeyKeyboard.default_display_hotkey || formatHotkeyForDisplay(currentHotkeyKeyboard.default_hotkey);
    // Clear any validation error
    const errorDiv = document.getElementById('hotkey-validation-error');
    if (errorDiv) {
      errorDiv.style.display = 'none';
    }
  }
}

window.cancelHotkeyConfig = function() {
  const input = document.getElementById('hotkey-input');
  if (input) {
    input.removeEventListener('keydown', recordHotkey);
  }
  currentHotkeyKeyboard = null;
  recordedKeys = [];
  hideModal();
}

// Validate hotkey using backend logic
async function validateHotkey(hotkeyString, recordedKeys) {
  if (!hotkeyString) {
    return { valid: true }; // Empty hotkey is valid (removes hotkey)
  }
  
  // Special case for "use default" - don't validate the displayed string
  if (recordedKeys && recordedKeys.length === 1 && recordedKeys[0] === 'USE_DEFAULT') {
    return { valid: true };
  }
  
  try {
    await invoke('validate_hotkey', { hotkey: hotkeyString });
    return { valid: true };
  } catch (error) {
    return { 
      valid: false, 
      error: error.toString().replace('Error: ', '')
    };
  }
}

window.saveHotkey = async function() {
  const input = document.getElementById('hotkey-input');
  if (input) {
    input.removeEventListener('keydown', recordHotkey);
  }
  
  if (currentHotkeyKeyboard) {
    try {
      let hotkeyValue;
      let successMessage;
      
      if (recordedKeys.length === 1 && recordedKeys[0] === 'USE_DEFAULT') {
        // User wants to use default hotkey - send null
        hotkeyValue = null;
        successMessage = 'Restored default hotkey';
      } else if (recordedKeys.length === 0) {
        // User cleared the hotkey - send empty string
        hotkeyValue = "";
        successMessage = 'Hotkey removed';
      } else {
        // User set a custom hotkey
        hotkeyValue = recordedKeys.join('+');
        
        // Validate the hotkey before saving
        const validation = await validateHotkey(hotkeyValue, recordedKeys);
        
        if (!validation.valid) {
          // Show error in the modal
          const errorDiv = document.getElementById('hotkey-validation-error');
          if (errorDiv) {
            errorDiv.textContent = validation.error;
            errorDiv.style.display = 'block';
            errorDiv.className = 'validation-error';
          }
          // Re-add the event listener since we removed it at the start
          if (input) {
            input.addEventListener('keydown', recordHotkey);
          }
          return; // Don't close the dialog
        }
        
        // Check if hotkey has modifiers (warning only)
        const hasModifier = /Ctrl|Alt|Shift|Win|Cmd|Meta|Super/i.test(hotkeyValue);
        if (!hasModifier) {
          const errorDiv = document.getElementById('hotkey-validation-error');
          if (errorDiv) {
            errorDiv.textContent = '⚠️ Warning: Hotkey without modifiers may interfere with normal typing. Consider adding Ctrl, Alt, or Shift.';
            errorDiv.style.display = 'block';
            errorDiv.className = 'validation-warning';
          }
        }
        
        successMessage = 'Hotkey configured';
      }
      
      await invoke('update_hotkey', {
        keyboardId: currentHotkeyKeyboard.id,
        hotkey: hotkeyValue
      });
      
      // Reload keyboard list to get the updated display_hotkey from backend
      await loadKeyboards();
      await updateTrayMenu();
      
      showSuccess(successMessage);
      
      // Only close modal on success
      currentHotkeyKeyboard = null;
      recordedKeys = [];
      hideModal();
    } catch (error) {
      console.error('Failed to save hotkey:', error);
      showError('Failed to save hotkey: ' + (error.message || error));
      // Don't close the dialog on error
    }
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
      await showUpdateWindow(updateInfo, true);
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
window.showUpdateWindow = async function(updateInfo, isManualCheck = false) {
  try {
    // Only check remind later setting for automatic checks
    if (!isManualCheck) {
      // Check if we should show the update (remind me later logic)
      try {
        const remindAfterStr = await invoke('get_update_remind_after');
        if (remindAfterStr) {
          const remindAfter = parseInt(remindAfterStr);
          if (!isNaN(remindAfter) && Date.now() < remindAfter) {
            // Still in "remind later" period, don't show window
            console.log('Update window skipped due to remind later setting');
            return;
          }
        }
      } catch (e) {
        // If get_update_remind_after fails, continue showing the update
        console.log('Could not check remind later setting:', e);
      }
    }
    
    const { WebviewWindow } = window.__TAURI__.webviewWindow;
    
    // Create update window with unique label using timestamp
    const windowLabel = `update-window-${Date.now()}`;
    
    const updateWindow = new WebviewWindow(windowLabel, {
      url: `update-window.html?updateInfo=${encodeURIComponent(JSON.stringify(updateInfo))}`,
      title: 'KeyMagic Update Available',
      width: 600,
      height: 450,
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
  try {
    const aboutVersionElement = document.getElementById('about-version');
    if (aboutVersionElement) {
      try {
        const version = await invoke('get_app_version');
        aboutVersionElement.textContent = version;
      } catch (error) {
        console.error('Failed to get app version:', error);
        aboutVersionElement.textContent = '2.0.0';
      }
    }
  } catch (error) {
    console.error('Failed to load about version:', error);
    const aboutVersionElement = document.getElementById('about-version');
    if (aboutVersionElement) {
      aboutVersionElement.textContent = '-';
    }
  }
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
    
    if (result.success) {
      if (result.already_enabled === false) {
        // Show button to open system settings
        const message = result.message + '<br><br><button class="btn btn-primary" onclick="openInputSourcesSettings(); hideModal();">Open System Settings</button>';
        showModal(
          'Success',
          message,
          '<button class="btn btn-secondary" onclick="hideModal()">Close</button>'
        );
      } else {
        showSuccess(result.message.replace(/<[^>]*>/g, ''));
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
    'Uninstall Input Method?',
    'This will remove the KeyMagic Input Method component. You won\'t be able to type using KeyMagic until it\'s reinstalled. Are you sure you want to continue?'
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
          `<p>${result.message}</p>`,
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
  
  // Set up event listeners
  setupEventListeners();
  setupTitleBar();
  setupLayoutView();
  
  
  // Initialize converter
  initializeConverter();
  
  // Listen for keyboard import events
  const { listen } = window.__TAURI__.event;
  listen('keyboards-imported', async (event) => {
    console.log('Keyboards imported event received:', event);
    await loadKeyboards();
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
  
  // Listen for update available notification
  await listen('update_available', async (event) => {
    const updateInfo = event.payload;
    // Show update window directly on automatic check
    await showUpdateWindow(updateInfo);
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
      title: 'Keyboard Import Wizard',
      width: 600,
      height: 500,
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

function initializeConverter() {
  const fileInput = document.getElementById('kms-file-input');
  const fileLabel = document.querySelector('.file-input-label');
  const selectedFileInfo = document.getElementById('selected-file-info');
  const validationResult = document.getElementById('validation-result');
  const convertBtn = document.getElementById('convert-btn');
  const convertAndImportBtn = document.getElementById('convert-and-import-btn');
  const conversionResult = document.getElementById('conversion-result');
  
  if (!fileInput) return; // Converter page not loaded yet
  
  // Replace file input with button click to use dialog
  fileLabel.addEventListener('click', async (e) => {
    e.preventDefault();
    
    const { open } = window.__TAURI__.dialog;
    
    // Open file dialog
    const selected = await open({
      multiple: false,
      filters: [{
        name: 'KeyMagic Script',
        extensions: ['kms']
      }],
      title: 'Select KMS File'
    });
    
    if (!selected) {
      resetConverterUI();
      return;
    }
    
    selectedKmsFile = selected;
    const fileName = selected.split(/[\\/]/).pop(); // Get file name from path
    
    // Create a more refined file display
    selectedFileInfo.innerHTML = `
      <div class="selected-file-display">
        <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" class="file-icon">
          <path fill-rule="evenodd" d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4zm2 0v12h8V8h-3a1 1 0 01-1-1V4H6zm5 0v2h2.586L11 3.414V4z" clip-rule="evenodd"/>
        </svg>
        <span class="file-name">${escapeHtml(fileName)}</span>
        <button class="clear-file-btn" onclick="window.clearSelectedFile()">
          <svg width="14" height="14" viewBox="0 0 20 20" fill="currentColor">
            <path fill-rule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clip-rule="evenodd"/>
          </svg>
        </button>
      </div>
    `;
    selectedFileInfo.style.display = 'block';
    
    // Validate the KMS file
    try {
      const validationMsg = await invoke('validate_kms_file', { 
        filePath: selected
      });
      
      validationResult.innerHTML = `
        <div class="validation-success">
          <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor">
            <path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clip-rule="evenodd"/>
          </svg>
          ${escapeHtml(validationMsg).replace(/\n/g, '<br>')}
        </div>
      `;
      validationResult.style.display = 'block';
      
      // Enable convert buttons
      convertBtn.disabled = false;
      convertAndImportBtn.disabled = false;
    } catch (error) {
      showValidationError(error.toString());
      convertBtn.disabled = true;
      convertAndImportBtn.disabled = true;
    }
  });
  
  convertBtn.addEventListener('click', async () => {
    await convertKmsFile(false);
  });
  
  convertAndImportBtn.addEventListener('click', async () => {
    await convertKmsFile(true);
  });
  
  function resetConverterUI() {
    selectedKmsFile = null;
    selectedFileInfo.textContent = '';
    selectedFileInfo.style.display = 'none';
    validationResult.style.display = 'none';
    conversionResult.style.display = 'none';
    convertBtn.disabled = true;
    convertAndImportBtn.disabled = true;
  }
  
  // Clear selected file function
  window.clearSelectedFile = function() {
    resetConverterUI();
  }
  
  function showValidationError(error) {
    validationResult.innerHTML = `
      <div class="validation-error">
        <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor">
          <path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clip-rule="evenodd"/>
        </svg>
        ${escapeHtml(error)}
      </div>
    `;
    validationResult.style.display = 'block';
  }
}

async function convertKmsFile(shouldImport) {
  if (!selectedKmsFile) return;
  
  const conversionResult = document.getElementById('conversion-result');
  const convertBtn = document.getElementById('convert-btn');
  const convertAndImportBtn = document.getElementById('convert-and-import-btn');
  
  // Disable buttons during conversion
  convertBtn.disabled = true;
  convertAndImportBtn.disabled = true;
  
  try {
    // Get file name from path
    const fileName = selectedKmsFile.split(/[\\/]/).pop();
    const outputFileName = fileName.replace('.kms', '.km2');
    let outputPath;
    
    if (shouldImport) {
      // For import, we'll use a temporary path
      const { tempDir, join } = window.__TAURI__.path;
      const tempDirPath = await tempDir();
      outputPath = await join(tempDirPath, outputFileName);
    } else {
      // For save, let user choose location
      outputPath = await saveFileDialog(outputFileName);
      if (!outputPath) {
        // User cancelled save dialog
        convertBtn.disabled = false;
        convertAndImportBtn.disabled = false;
        return;
      }
    }
    
    // Convert the file
    await invoke('convert_kms_file', {
      inputPath: selectedKmsFile,
      outputPath: outputPath
    });
    
    // Show success message
    if (shouldImport) {
      // Import the converted keyboard
      try {
        // Check if this will be the first keyboard
        const wasEmpty = keyboards.length === 0;
        
        const keyboard = await invoke('import_keyboard', { filePath: outputPath });
        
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
        
        // Switch to keyboards page
        switchPage('keyboards');
        
        // Load keyboards to show the new one
        await loadKeyboards();
        await updateTrayMenu();
        
        showSuccess(`Keyboard "${keyboard.name}" has been imported successfully`);
        
        // Remove "just added" label after 60 seconds (1 minute)
        setTimeout(() => {
          recentlyAddedKeyboardIds.delete(keyboard.id);
          renderKeyboardList();
        }, 60000);
        
        // Re-enable buttons before returning
        convertBtn.disabled = false;
        convertAndImportBtn.disabled = false;
        
        return; // Don't show conversion result since we switched pages
      } catch (importError) {
        conversionResult.innerHTML = `
          <div class="conversion-warning">
            <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor">
              <path fill-rule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clip-rule="evenodd"/>
            </svg>
            <div>
              <strong>Conversion successful but import failed:</strong><br>
              ${escapeHtml(importError)}
            </div>
          </div>
        `;
      }
    } else {
      conversionResult.innerHTML = `
        <div class="conversion-success">
          <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor">
            <path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clip-rule="evenodd"/>
          </svg>
          <div>
            <strong>Conversion successful!</strong><br>
            File saved as: ${escapeHtml(outputFileName)}
          </div>
        </div>
      `;
    }
    
    conversionResult.style.display = 'block';
    
  } catch (error) {
    conversionResult.innerHTML = `
      <div class="conversion-error">
        <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor">
          <path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clip-rule="evenodd"/>
        </svg>
        <div>
          <strong>Conversion failed:</strong><br>
          ${escapeHtml(error)}
        </div>
      </div>
    `;
    conversionResult.style.display = 'block';
  } finally {
    // Re-enable buttons
    convertBtn.disabled = false;
    convertAndImportBtn.disabled = false;
  }
}

// Helper function for save file dialog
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
      title: 'Select Application',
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

// [code, label, normal char, shift char, width in key units]; null chars mark
// keys that type nothing on their own (Tab, Shift, ...).
const LAYOUT_ROWS = [
  [['Backquote', '`', '`', '~'], ['Digit1', '1', '1', '!'], ['Digit2', '2', '2', '@'], ['Digit3', '3', '3', '#'],
   ['Digit4', '4', '4', '$'], ['Digit5', '5', '5', '%'], ['Digit6', '6', '6', '^'], ['Digit7', '7', '7', '&'],
   ['Digit8', '8', '8', '*'], ['Digit9', '9', '9', '('], ['Digit0', '0', '0', ')'], ['Minus', '-', '-', '_'],
   ['Equal', '=', '=', '+'], ['Backspace', 'Backspace', null, null, 2]],
  [['Tab', 'Tab', null, null, 1.5], ...'QWERTYUIOP'.split('').map(c => [`Key${c}`, c, c.toLowerCase(), c]),
   ['BracketLeft', '[', '[', '{'], ['BracketRight', ']', ']', '}'], ['Backslash', '\\', '\\', '|', 1.5]],
  [['CapsLock', 'Caps', null, null, 1.75], ...'ASDFGHJKL'.split('').map(c => [`Key${c}`, c, c.toLowerCase(), c]),
   ['Semicolon', ';', ';', ':'], ['Quote', "'", "'", '"'], ['Enter', 'Enter', null, null, 2.25]],
  [['ShiftLeft', 'Shift', null, null, 2.25], ...'ZXCVBNM'.split('').map(c => [`Key${c}`, c, c.toLowerCase(), c]),
   ['Comma', ',', ',', '<'], ['Period', '.', '.', '>'], ['Slash', '/', '/', '?'], ['ShiftRight', 'Shift', null, null, 2.75]],
];

function bottomRow() {
  const os = platformInfo ? platformInfo.os : 'windows';
  const [ctrl, meta, alt] = os === 'macos' ? ['⌃ control', '⌘ command', '⌥ option']
    : os === 'linux' ? ['Ctrl', 'Super', 'Alt'] : ['Ctrl', 'Win', 'Alt'];
  const left = os === 'macos' ? [ctrl, alt, meta] : [ctrl, meta, alt];
  const right = os === 'macos' ? [meta, alt] : [os === 'windows' ? 'AltGr' : 'Alt', ctrl];
  return [
    ...left.map((l, i) => [`ModL${i}`, l, null, null, 1.25]),
    ['Space', 'Space', ' ', ' ', 15 - 1.25 * (left.length + right.length)],
    ...right.map((l, i) => [`ModR${i}`, l, null, null, 1.25]),
  ];
}

let layoutState = { keyboardId: null, data: null, layer: 'normal', selected: null };

function keyOutput(code, layer) {
  const mapping = layoutState.data && layoutState.data.keys[code];
  if (!mapping) return null;
  return layer === 'shift' ? mapping.shifted : mapping.unshifted;
}

function renderLayoutKeyboard() {
  const container = document.getElementById('layout-keyboard');
  if (!container) return;
  const layer = layoutState.layer;

  container.innerHTML = [...LAYOUT_ROWS, bottomRow()].map(row => `
    <div class="layout-row">
      ${row.map(([code, label, normal, shifted, units = 1]) => {
        const style = `flex-grow:${units}`;
        if (normal === null) {
          return `<div class="layout-key function" style="${style}" data-code="${code}"><span class="key-label">${escapeHtml(label)}</span></div>`;
        }
        const out = keyOutput(code, layer);
        const plain = layer === 'shift' ? shifted : normal;
        const mapped = out !== null && out !== undefined && out !== plain;
        const shown = out === null || out === undefined ? '' : out;
        const selected = layoutState.selected === code ? ' selected' : '';
        return `<button class="layout-key${mapped ? ' mapped' : ''}${selected}" style="${style}" data-code="${code}" title="${escapeHtml(label)}">
          <span class="key-label">${code === 'Space' ? '' : escapeHtml(label)}</span>
          <span class="key-output">${escapeHtml(shown.trim() === '' && code !== 'Space' ? '' : shown)}</span>
        </button>`;
      }).join('')}
    </div>
  `).join('');

  container.querySelectorAll('button.layout-key').forEach(key => {
    key.addEventListener('click', () => {
      layoutState.selected = key.dataset.code;
      renderLayoutKeyboard();
      renderLayoutDetails();
    });
  });
}

function codepoints(text) {
  return Array.from(text).map(ch => 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')).join(' ');
}

function renderLayoutDetails() {
  const pane = document.getElementById('layout-details');
  if (!pane) return;
  const code = layoutState.selected;
  const def = [...LAYOUT_ROWS, bottomRow()].flat().find(k => k[0] === code);
  if (!def) {
    pane.innerHTML = '';
    return;
  }
  const label = code === 'Space' ? 'Space' : def[1];
  const normal = keyOutput(code, 'normal') || '';
  const shifted = keyOutput(code, 'shift') || '';
  const current = layoutState.layer === 'shift' ? shifted : normal;
  const describe = (text) => text ? `${escapeHtml(text)} <span class="codepoint">${codepoints(text)}</span>` : '<span class="kb-muted">nothing</span>';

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

const tryout = { keyboardId: null, queue: Promise.resolve() };

async function ensureTryout(keyboardId) {
  if (tryout.keyboardId !== keyboardId) {
    await invoke('tryout_start', { keyboardId });
    tryout.keyboardId = keyboardId;
  }
}

function resetTryout() {
  if (tryout.keyboardId) {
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

function setTryoutWarning(keyboard, warn) {
  const hint = document.getElementById('tryout-hint');
  if (!hint) return;
  hint.classList.toggle('warn', warn);
  hint.textContent = warn
    ? 'Your system input method is handling these keys. Switch it to English (ABC / US) to try this keyboard here.'
    : `Types with ${keyboard.name} here without switching your system input.`;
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

function setupTryoutField(field, keyboard) {
  const keyboardId = keyboard.id;
  const passThrough = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Tab', 'Fn', 'OS']);
  const navigation = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

  field.addEventListener('focus', () => {
    tryout.queue = tryout.queue.then(() => ensureTryout(keyboardId)).catch(error => {
      console.error('Failed to start Try it:', error);
      showError('Could not load this keyboard for Try it');
    });
  });

  field.addEventListener('keydown', (e) => {
    // Another input method (possibly KeyMagic itself) already took the key.
    if (e.isComposing || e.key === 'Process' || e.keyCode === 229) {
      setTryoutWarning(keyboard, true);
      return;
    }
    if (passThrough.has(e.key)) return;

    // Moving the caret or using shortcuts breaks the engine's context.
    if (navigation.has(e.key) || e.metaKey || (e.ctrlKey && /^[acvxyz]$/i.test(e.key))) {
      resetTryout();
      return;
    }

    e.preventDefault();
    setTryoutWarning(keyboard, false);
    const key = {
      key: e.key,
      code: physicalCode(e),
      shift: e.shiftKey,
      ctrl: e.ctrlKey,
      alt: e.altKey,
      capsLock: e.getModifierState('CapsLock'),
    };
    tryout.queue = tryout.queue.then(async () => {
      await ensureTryout(keyboardId);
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
