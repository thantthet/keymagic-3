// Helpers for the small secondary windows (Add Keyboards, app picker,
// update notice).

export function setPlatformClass() {
  const ua = navigator.userAgent;
  const os = /Mac/i.test(ua) ? 'macos' : /Windows/i.test(ua) ? 'windows' : 'linux';
  document.documentElement.classList.add(`platform-${os}`);
}

// Close the window this page is in. Hide it first and let WebKit finish
// drawing: closing a window from its own page while a frame was still
// being committed crashed the app on macOS (EXC_BAD_ACCESS in
// RemoteLayerTreeDrawingAreaProxyMac::didCommitLayerTree).
export async function closeCurrentWindow() {
  const win = window.__TAURI__.webviewWindow.getCurrentWebviewWindow();
  try {
    await win.hide();
    await new Promise((resolve) => setTimeout(resolve, 250));
    await win.close();
  } catch (error) {
    console.error('Failed to close window:', error);
    window.close();
  }
}
