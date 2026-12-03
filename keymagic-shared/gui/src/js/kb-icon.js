import { escapeHtml } from './html.js';

// Keyboards without an icon get a coloured tile with their first letter.
const KEYBOARD_COLORS = ['#C2410C', '#0E7490', '#15803D', '#7C3AED', '#B91C1C', '#0369A1', '#A16207', '#BE185D'];

export function colorForName(name) {
  let hash = 0;
  for (const ch of name) {
    hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  }
  return KEYBOARD_COLORS[hash % KEYBOARD_COLORS.length];
}

// The icon arrives as base64 or as raw BMP bytes.
export function createIconElement(iconData) {
  const base64 = typeof iconData === 'string'
    ? iconData
    : btoa(String.fromCharCode(...new Uint8Array(iconData)));
  return `<img src="data:image/bmp;base64,${escapeHtml(base64)}" alt="">`;
}

export function keyboardIconHtml(keyboard, large = false) {
  const cls = `kb-icon${large ? ' large' : ''}`;
  if (keyboard.icon_data && keyboard.icon_data.length) {
    return `<div class="${cls}">${createIconElement(keyboard.icon_data)}</div>`;
  }
  const first = Array.from((keyboard.name || '').trim())[0] || '?';
  return `<div class="${cls} lettered" style="background:${colorForName(keyboard.name || '?')}" aria-hidden="true">${escapeHtml(first.toUpperCase())}</div>`;
}
