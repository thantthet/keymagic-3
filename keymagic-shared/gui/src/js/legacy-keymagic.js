// Offer to remove the old KeyMagic (1.x) on macOS and Linux. On Windows the
// KeyMagic 3 installer offers to uninstall KeyMagic 2 instead.
import { escapeHtml } from './html.js';

const { invoke } = window.__TAURI__.core;

const KEPT_KEY = 'keymagic.legacyKept';
const ICON_OK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m8 12.5 2.5 2.5L16 9.5"/></svg>';
const ICON_ERROR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 7.5v5.5"/><path d="M12 16.5h.01"/></svg>';

let dialog = null;
let offered = false;

// Ask once per launch, unless the person chose to keep the old version.
export async function offerLegacyRemoval(platformInfo) {
    const os = platformInfo?.os;
    if (offered || dialog || (os !== 'macos' && os !== 'linux')) return;
    offered = true;
    let legacy;
    try {
        legacy = await invoke('find_legacy_keymagic');
    } catch (error) {
        console.error('Failed to look for the old KeyMagic:', error);
        return;
    }
    if (!legacy) return;
    if (localStorage.getItem(KEPT_KEY) === legacy.paths.join('\n')) return;
    showDialog(legacy, os);
}

function closeDialog() {
    dialog?.remove();
    dialog = null;
}

function showDialog(legacy, os) {
    const name = legacy.version ? `KeyMagic ${legacy.version}` : 'An older KeyMagic';
    const place = os === 'macos' ? 'this Mac' : 'this computer';
    const why = 'KeyMagic 3 replaces it, and having both in your input sources can be confusing.';
    const password = legacy.needs_password
        ? (os === 'macos' ? ' macOS will ask for your password to remove it.' : ' You’ll be asked for your password to remove it.')
        : '';
    const extraPackages = legacy.packages.slice(1);
    const packagesNote = extraPackages.length
        ? `<p class="setup-text">This also removes its keyboard packages: ${escapeHtml(extraPackages.join(', '))}. KeyMagic 3 can install keyboards from the keyboard collection.</p>`
        : '';

    dialog = document.createElement('div');
    dialog.className = 'modal show modal-setup';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'legacy-title');
    dialog.innerHTML = `
        <div class="modal-content">
            <div class="setup-body">
                <img class="setup-logo" src="assets/keymagic-logo.png" alt="">
                <h2 id="legacy-title">${legacy.manual ? 'The old KeyMagic is still installed' : 'Remove the old KeyMagic?'}</h2>
                <p class="setup-text">${escapeHtml(name)} is still installed on ${place}. ${why}${legacy.manual ? '' : password}</p>
                ${legacy.manual ? `<p class="setup-text">${escapeHtml(legacy.manual)}</p>` : packagesNote}
                <p class="setup-text">Your old keyboard files are kept in the hidden <code>.keymagic</code> folder in your home folder.</p>
                <div class="setup-result" id="legacy-result" role="status" hidden></div>
            </div>
            <div class="modal-footer">
                <button type="button" class="btn btn-secondary" id="legacy-keep-btn">${legacy.manual ? 'Don’t Show Again' : 'Keep It'}</button>
                <button type="button" class="btn btn-primary" id="legacy-remove-btn">${legacy.manual ? 'OK' : 'Remove'}</button>
            </div>
        </div>`;
    document.body.appendChild(dialog);

    const keepBtn = dialog.querySelector('#legacy-keep-btn');
    const removeBtn = dialog.querySelector('#legacy-remove-btn');
    keepBtn.addEventListener('click', () => {
        localStorage.setItem(KEPT_KEY, legacy.paths.join('\n'));
        closeDialog();
    });
    removeBtn.addEventListener('click', () => {
        if (legacy.manual || removeBtn.dataset.done) closeDialog();
        else remove(keepBtn, removeBtn);
    });
    dialog.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !removeBtn.disabled) closeDialog();
    });
    removeBtn.focus();
}

async function remove(keepBtn, removeBtn) {
    const result = dialog.querySelector('#legacy-result');
    const show = (ok, title, detail) => {
        result.className = `setup-result ${ok ? 'ok' : 'error'}`;
        result.innerHTML = `${ok ? ICON_OK : ICON_ERROR}
            <div><strong>${escapeHtml(title)}</strong>${detail ? `<p>${escapeHtml(detail)}</p>` : ''}</div>`;
        result.hidden = false;
    };

    keepBtn.disabled = true;
    removeBtn.disabled = true;
    removeBtn.textContent = 'Removing…';
    let removed;
    try {
        removed = await invoke('remove_legacy_keymagic');
    } catch (error) {
        show(false, 'Couldn’t remove the old KeyMagic', String(error));
        keepBtn.disabled = false;
        removeBtn.disabled = false;
        removeBtn.textContent = 'Try Again';
        return;
    }
    if (!removed) {
        // The password prompt was cancelled.
        keepBtn.disabled = false;
        removeBtn.disabled = false;
        removeBtn.textContent = 'Remove';
        removeBtn.focus();
        return;
    }

    // The text above describes it as still installed.
    dialog.querySelectorAll('.setup-text').forEach((p) => { p.hidden = true; });
    dialog.querySelector('#legacy-title').textContent = 'The old KeyMagic is removed';
    show(true, 'Removed', 'Log out and back in to finish removing it.');
    keepBtn.remove();
    removeBtn.textContent = 'Done';
    removeBtn.disabled = false;
    removeBtn.dataset.done = 'true';
    removeBtn.focus();
}
