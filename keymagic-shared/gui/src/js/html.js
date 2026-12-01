// Helpers for building HTML strings from untrusted values.
//
// Keyboard names, descriptions and rule outputs come from .km2 files that
// users download from anywhere, so they must never be inserted as raw HTML:
// this page can call Tauri commands.

const HTML_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

// Escape a value for use as HTML text or inside a quoted attribute.
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]);
}

// Encode a value as a JavaScript string literal for an inline handler,
// e.g. onclick="removeKeyboard(${jsArg(id)})".
export function jsArg(value) {
  return escapeHtml(JSON.stringify(String(value ?? '')));
}
