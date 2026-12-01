// Draws a keyboard showing what each key types, for the Layout view and the
// pop-out layout window.
import { escapeHtml } from './html.js';

// [code, label, normal char, shift char, width in key units]; null chars mark
// keys that type nothing on their own (Tab, Shift, ...).
export const LAYOUT_ROWS = [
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

// The modifier row, with each platform's key names and order.
export function bottomRow(os) {
  const [ctrl, meta, alt] = os === 'macos' ? ['⌃ control', '⌘ command', '⌥ option']
    : os === 'linux' ? ['Ctrl', 'Super', 'Alt'] : ['Ctrl', 'Win', 'Alt'];
  const left = os === 'macos' ? [ctrl, alt, meta] : [ctrl, meta, alt];
  const right = os === 'macos' ? [meta, alt] : [os === 'windows' ? 'AltGr' : 'Alt', ctrl];
  return [
    ...left.map((l, i) => [i === 0 ? 'ControlLeft' : `ModL${i}`, l, null, null, 1.25]),
    ['Space', 'Space', ' ', ' ', 15 - 1.25 * (left.length + right.length)],
    ...right.map((l, i) => [`ModR${i}`, l, null, null, 1.25]),
  ];
}

export function allKeys(os) {
  return [...LAYOUT_ROWS, bottomRow(os)].flat();
}

// What `code` types on `layer` ('normal' or 'shift') according to the data
// from get_keyboard_layout; null when the keyboard types nothing.
export function keyOutput(data, code, layer) {
  const mapping = data && data.keys[code];
  if (!mapping) return null;
  return layer === 'shift' ? mapping.shifted : mapping.unshifted;
}

// How a key's output is shown on a key cap. Keyboards often type a vowel
// sign after a no-break or zero-width space so it has something to sit on;
// show the usual dotted circle instead, since not every font has a glyph for
// the space (Padauk on Linux draws a box). Other lone marks get the circle
// from the text shaper already.
export function displayOutput(text) {
  return text ? text.replace(/[\u00A0\u200B\u200C\u200D](?=\p{M})/gu, '\u25CC') : text;
}

export function keyboardHtml(data, { os, layer, selected = null }) {
  return [...LAYOUT_ROWS, bottomRow(os)].map(row => `
    <div class="layout-row">
      ${row.map(([code, label, normal, shifted, units = 1]) => {
        const style = `flex-grow:${units}`;
        if (normal === null) {
          return `<div class="layout-key function" style="${style}" data-code="${code}"><span class="key-label">${escapeHtml(label)}</span></div>`;
        }
        const out = keyOutput(data, code, layer);
        const plain = layer === 'shift' ? shifted : normal;
        const mapped = out !== null && out !== undefined && out !== plain;
        const shown = out === null || out === undefined ? '' : out;
        return `<button class="layout-key${mapped ? ' mapped' : ''}${selected === code ? ' selected' : ''}" style="${style}" data-code="${code}" title="${escapeHtml(label)}">
          <span class="key-label">${code === 'Space' ? '' : escapeHtml(label)}</span>
          <span class="key-output">${escapeHtml(shown.trim() === '' && code !== 'Space' ? '' : displayOutput(shown))}</span>
        </button>`;
      }).join('')}
    </div>
  `).join('');
}

export function codepoints(text) {
  return Array.from(text).map(ch => 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')).join(' ');
}

// A printable sheet with both layers, for Print / Save as PDF.
export function printSheetHtml({ name, description, data, os }) {
  const layer = (title, key) => `
    <section class="print-layer">
      <h2>${title}</h2>
      <div class="layout-keyboard">${keyboardHtml(data, { os, layer: key })}</div>
    </section>`;
  return `
    <header class="print-header">
      <h1>${escapeHtml(name)}</h1>
      ${description ? `<p>${escapeHtml(description)}</p>` : ''}
    </header>
    ${layer('Normal', 'normal')}
    ${layer('Shift', 'shift')}
    <footer class="print-footer">KeyMagic keyboard layout · keymagic.net</footer>
  `;
}

// Opens the system print dialog, where the layout can also be saved as a PDF.
export async function printLayout(options) {
  let root = document.getElementById('print-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'print-root';
    root.className = 'print-root';
    document.body.appendChild(root);
  }
  root.innerHTML = printSheetHtml(options);
  try {
    await window.__TAURI__.webview.getCurrentWebview().print();
  } catch (error) {
    console.error('Webview print failed, using window.print():', error);
    window.print();
  }
}
