//! The daily update check.
//!
//! The configurator checks once a day while it is open. The parts of KeyMagic that
//! are always running (the input method on macOS and Linux, the tray manager on
//! Windows) start it with `--check-for-updates` once a day as well. In that mode no
//! main window opens: the configurator checks, shows the update window if there is
//! a newer version, and otherwise quits.
//!
//! `last_update_check` and `update_remind_after` in the config hold milliseconds
//! since the Unix epoch, as strings. The input methods read `last_update_check`
//! too, so they don't start the configurator when no check is due.

use crate::commands::AppState;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// The argument the input methods and tray manager pass to start a background check.
pub const CHECK_FLAG: &str = "--check-for-updates";

/// How long after one check the next one is due.
const CHECK_INTERVAL_MS: u64 = 24 * 60 * 60 * 1000;

/// How often an open configurator looks whether a check is due.
const POLL_INTERVAL: Duration = Duration::from_secs(60 * 60);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn parse_ms(value: &Option<String>) -> Option<u64> {
    value.as_deref().and_then(|v| v.trim().parse().ok())
}

/// Whether a check is due. A time in the future (the clock was set back) counts as due.
fn is_due(last_check: Option<u64>, now: u64) -> bool {
    match last_check {
        Some(last) => last > now || now - last >= CHECK_INTERVAL_MS,
        None => true,
    }
}

/// Checks for an update if automatic checks are on and one is due, and opens the
/// update window when there is a newer version the user hasn't put off.
/// Returns whether an update window is open afterwards.
pub async fn check_if_due(app: &AppHandle) -> bool {
    let now = now_ms();
    {
        let state = app.state::<AppState>();
        let config = match state.get_platform().load_config() {
            Ok(config) => config,
            Err(e) => {
                log::error!("Update check: couldn't read the config: {}", e);
                return false;
            }
        };
        if !config.general.check_for_updates
            || !is_due(parse_ms(&config.general.last_update_check), now)
        {
            return false;
        }
    }

    let info = match crate::updater::check_for_updates_async().await {
        Ok(info) => info,
        Err(e) => {
            // Not recorded, so the next attempt tries again instead of waiting a day.
            log::warn!("Update check failed: {}", e);
            return false;
        }
    };

    let remind_after = {
        let state = app.state::<AppState>();
        let platform = state.get_platform();
        match platform.load_config() {
            Ok(mut config) => {
                config.general.last_update_check = Some(now_ms().to_string());
                if let Err(e) = platform.save_config(&config) {
                    log::error!("Update check: couldn't save the check time: {}", e);
                }
                parse_ms(&config.general.update_remind_after)
            }
            Err(e) => {
                log::error!("Update check: couldn't read the config: {}", e);
                None
            }
        }
    };

    if !info.update_available {
        log::info!(
            "Update check: {} is the latest version",
            info.current_version
        );
        return false;
    }
    if remind_after.is_some_and(|after| now_ms() < after) {
        log::info!(
            "Update check: {} is available, but the user asked to be reminded later",
            info.latest_version
        );
        return false;
    }
    open_update_window(app)
}

/// Opens the update window, unless one is open already. Returns whether one is open.
fn open_update_window(app: &AppHandle) -> bool {
    if let Some(window) = app
        .webview_windows()
        .into_iter()
        .find_map(|(label, window)| label.starts_with("update-window").then_some(window))
    {
        let _ = window.set_focus();
        return true;
    }

    let label = format!("update-window-{}", now_ms());
    match WebviewWindowBuilder::new(app, label, WebviewUrl::App("update-window.html".into()))
        .title("Update Available")
        .inner_size(540.0, 500.0)
        .center()
        .resizable(true)
        .maximizable(false)
        .build()
    {
        Ok(window) => {
            let _ = window.set_focus();
            true
        }
        Err(e) => {
            log::error!("Couldn't open the update window: {}", e);
            false
        }
    }
}

/// Runs the daily check for as long as the configurator is open. In background mode
/// the configurator quits after the first check unless it left a window open.
pub fn start(app: &AppHandle, background: bool) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if !background {
            // Let the main window load first
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        loop {
            check_if_due(&app).await;
            crate::telemetry::send_daily_if_due(&app).await;
            if background && app.webview_windows().is_empty() {
                app.exit(0);
                return;
            }
            tokio::time::sleep(POLL_INTERVAL).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn due_when_never_checked() {
        assert!(is_due(None, 1_000));
    }

    #[test]
    fn due_after_a_day() {
        let now = 10 * CHECK_INTERVAL_MS;
        assert!(!is_due(Some(now - CHECK_INTERVAL_MS + 1), now));
        assert!(is_due(Some(now - CHECK_INTERVAL_MS), now));
    }

    #[test]
    fn due_when_last_check_is_in_the_future() {
        assert!(is_due(Some(2_000), 1_000));
    }

    #[test]
    fn ignores_unparsable_times() {
        assert_eq!(parse_ms(&Some("2025-01-01T00:00:00Z".into())), None);
        assert_eq!(parse_ms(&Some(" 123 ".into())), Some(123));
    }
}
