import { escapeHtml } from './js/html.js';
import { setPlatformClass, closeCurrentWindow } from './js/window.js';

const { invoke } = window.__TAURI__.core;

setPlatformClass();

let updateInfo = null;

function openUrl(url) {
  return invoke('plugin:opener|open_url', { url });
}

// A small Markdown subset for release notes. The text is escaped first, so
// nothing in the notes can add markup of its own; links must be http(s).
function inline(text) {
  return text
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_, a, b) => `<strong>${a || b}</strong>`)
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" data-external>$1</a>');
}

function renderMarkdown(markdown) {
  const lines = escapeHtml(markdown.replace(/\r\n/g, '\n')).split('\n');
  const out = [];
  let list = null;
  let para = [];
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`);
    para = [];
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const raw of lines) {
    const line = raw.trim();
    let m;
    if (!line) { flush(); continue; }
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      flush();
      out.push(`<h3>${inline(m[2])}</h3>`);
    } else if ((m = line.match(/^[-*]\s+(.*)$/)) || (m = line.match(/^\d+\.\s+(.*)$/))) {
      const kind = /^\d/.test(line) ? 'ol' : 'ul';
      if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = []; }
      if (list !== kind) { if (list) out.push(`</${list}>`); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${inline(m[1])}</li>`);
    } else if (/^-{3,}$/.test(line)) {
      flush();
      out.push('<hr>');
    } else {
      if (list) { out.push(`</${list}>`); list = null; }
      para.push(line);
    }
  }
  flush();
  return out.join('\n');
}

function formatDate(iso) {
  const date = iso ? new Date(iso) : null;
  return date && !isNaN(date) ? date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '';
}

async function load() {
  const notes = document.getElementById('release-notes-content');
  try {
    const param = new URLSearchParams(window.location.search).get('updateInfo');
    updateInfo = param ? JSON.parse(param) : await invoke('check_for_update');
    if (!updateInfo) throw new Error('No update information');
  } catch (error) {
    console.error('Failed to load update info:', error);
    document.getElementById('update-subtitle').textContent = 'Couldn\'t load the update details.';
    notes.innerHTML = '<p class="update-muted">Try again later from Settings.</p>';
    return;
  }

  document.getElementById('update-title').textContent = `KeyMagic ${updateInfo.latest_version} is available`;
  const released = formatDate(updateInfo.published_at);
  document.getElementById('update-subtitle').textContent =
    `You have ${updateInfo.current_version}.${released ? ` Released ${released}.` : ''}`;
  notes.innerHTML = updateInfo.release_notes
    ? renderMarkdown(updateInfo.release_notes)
    : '<p class="update-muted">No release notes for this version.</p>';
  document.getElementById('download-btn').disabled = !updateInfo.download_url;
}

async function download() {
  if (!updateInfo?.download_url) return;
  try {
    await openUrl(updateInfo.download_url);
    await closeCurrentWindow();
  } catch (error) {
    console.error('Failed to open download URL:', error);
  }
}

async function remindLater() {
  try {
    const remindAt = Date.now() + 24 * 60 * 60 * 1000;
    await invoke('set_update_remind_after', { value: remindAt.toString() });
  } catch (error) {
    console.error('Failed to set remind later:', error);
  }
  await closeCurrentWindow();
}

document.getElementById('download-btn').addEventListener('click', download);
document.getElementById('later-btn').addEventListener('click', remindLater);
document.getElementById('release-notes-content').addEventListener('click', (e) => {
  const link = e.target.closest('a[data-external]');
  if (link) {
    e.preventDefault();
    openUrl(link.href).catch((error) => console.error('Failed to open link:', error));
  }
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') remindLater();
});

load();
