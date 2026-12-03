// Hide the web view's right-click menu (Reload, Back, …), which makes the
// app feel like a web page. Keep it in text fields and over selected text,
// where it gives Cut, Copy and Paste.
document.addEventListener('contextmenu', (event) => {
  const target = event.target instanceof Element ? event.target : null;
  const editable = target?.closest('input, textarea, [contenteditable]:not([contenteditable="false"])');
  const selection = window.getSelection();
  const hasSelection = selection && !selection.isCollapsed && selection.toString().trim() !== '';
  if (!editable && !hasSelection) {
    event.preventDefault();
  }
});
