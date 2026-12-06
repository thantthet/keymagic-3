// macOS IMK setup handler
import { escapeHtml } from './html.js';
import { offerLegacyRemoval } from './legacy-keymagic.js';

const { invoke } = window.__TAURI__.core;

let setupDialog = null;

// Check if we're on macOS
export async function checkMacOSSetup(platformInfo) {
    if (!platformInfo || platformInfo.os !== 'macos') {
        return;
    }

    try {
        const imkInfo = await invoke('check_imk_status');
        
        // Show setup if not installed or needs update. The old KeyMagic is
        // offered for removal once that dialog closes.
        if (!imkInfo.installed || imkInfo.needs_update) {
            showSetupDialog(imkInfo);
            return;
        }
    } catch (error) {
        console.error('Failed to check IMK status:', error);
    }
    offerLegacyRemoval(platformInfo);
}

const ICON_OK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m8 12.5 2.5 2.5L16 9.5"/></svg>';
const ICON_ERROR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 7.5v5.5"/><path d="M12 16.5h.01"/></svg>';

function closeSetupDialog() {
    const wasOpen = Boolean(setupDialog);
    setupDialog?.remove();
    setupDialog = null;
    if (wasOpen) offerLegacyRemoval({ os: 'macos' });
}

function showSetupDialog(imkInfo) {
    closeSetupDialog();
    const update = imkInfo.installed;

    setupDialog = document.createElement('div');
    setupDialog.className = 'modal show modal-setup';
    setupDialog.setAttribute('role', 'dialog');
    setupDialog.setAttribute('aria-modal', 'true');
    setupDialog.setAttribute('aria-labelledby', 'setup-title');
    setupDialog.innerHTML = `
        <div class="modal-content">
            <div class="setup-body">
                <img class="setup-logo" src="assets/keymagic-logo.png" alt="">
                <h2 id="setup-title">${update ? 'Update the KeyMagic input method' : 'Install the KeyMagic input method'}</h2>
                <p class="setup-text">${update
                    ? 'A newer version of the input method that KeyMagic types through is included with this app.'
                    : 'KeyMagic types through a macOS input method. Install it once, then add KeyMagic in System Settings › Keyboard › Input Sources.'}</p>
                <div class="setup-result" id="setup-result" role="status" hidden></div>
            </div>
            <div class="modal-footer">
                <button type="button" class="btn btn-secondary" id="setup-later-btn">Not Now</button>
                <button type="button" class="btn btn-primary" id="setup-install-btn">${update ? 'Update' : 'Install'}</button>
            </div>
        </div>`;
    document.body.appendChild(setupDialog);

    setupDialog.querySelector('#setup-later-btn').addEventListener('click', closeSetupDialog);
    setupDialog.querySelector('#setup-install-btn').addEventListener('click', installIMK);
    setupDialog.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeSetupDialog();
    });
    setupDialog.querySelector('#setup-install-btn').focus();
}

function showResult(ok, title, detail) {
    const result = setupDialog.querySelector('#setup-result');
    result.className = `setup-result ${ok ? 'ok' : 'error'}`;
    result.innerHTML = `${ok ? ICON_OK : ICON_ERROR}
        <div><strong>${escapeHtml(title)}</strong>${detail ? `<p>${detail}</p>` : ''}</div>`;
    result.hidden = false;
}

async function installIMK() {
    const installBtn = setupDialog.querySelector('#setup-install-btn');
    const laterBtn = setupDialog.querySelector('#setup-later-btn');
    const label = installBtn.textContent;
    installBtn.disabled = true;
    laterBtn.disabled = true;
    installBtn.textContent = 'Installing…';

    let result;
    try {
        result = await invoke('install_imk_bundle');
    } catch (error) {
        result = { success: false, message: String(error) };
    }
    laterBtn.disabled = false;
    installBtn.disabled = false;

    const message = escapeHtml(result.message || '').replace(/\n/g, '<br>');
    if (!result.success) {
        showResult(false, 'Couldn’t install the input method', message);
        installBtn.textContent = 'Try Again';
        return;
    }

    let detail = message;
    if (result.requires_logout) {
        detail += `${detail ? '<br>' : ''}Log out and back in for it to take effect.`;
    }
    let allowed = true;
    try {
        allowed = await invoke('input_method_has_accessibility');
    } catch (error) {
        console.error('Failed to check Accessibility access:', error);
    }
    if (!allowed) {
        detail += `${detail ? '<br><br>' : ''}<strong>Let KeyMagic type.</strong> KeyMagic types by sending key presses, `
            + 'so macOS has to allow it. Click Allow…, then in the request from macOS open System Settings '
            + 'and turn on KeyMagic3-Server. Until then, KeyMagic underlines the text as you type.';
    }
    showResult(true, 'Input method installed', detail);
    laterBtn.remove();
    installBtn.removeEventListener('click', installIMK);

    // The steps left, one per click of the main button: allow typing, then add KeyMagic to
    // Input Sources if it isn't there yet
    const steps = [];
    if (!allowed) {
        steps.push({ label: 'Allow…', run: () => invoke('request_accessibility') });
    }
    if (!result.already_enabled) {
        steps.push({ label: 'Open Input Sources', run: () => invoke('open_input_sources_settings') });
    }
    const done = document.createElement('button');
    done.type = 'button';
    done.className = 'btn btn-secondary';
    done.textContent = 'Done';
    done.addEventListener('click', closeSetupDialog);
    const next = () => {
        const step = steps.shift();
        if (!step) {
            closeSetupDialog();
            return;
        }
        step.run().catch((error) => console.error('Setup step failed:', error));
        if (steps.length) {
            installBtn.textContent = steps[0].label;
        } else {
            done.remove();
            installBtn.textContent = 'Done';
        }
    };
    if (steps.length) {
        installBtn.textContent = steps[0].label;
        installBtn.before(done);
    } else {
        installBtn.textContent = 'Done';
    }
    installBtn.onclick = next;
    installBtn.focus();
}
