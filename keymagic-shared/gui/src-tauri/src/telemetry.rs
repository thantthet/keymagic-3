//! Anonymous usage counts, sent to PostHog.
//!
//! What's sent: a daily ping (app version, OS and version, CPU architecture,
//! which keyboards from the online collection are installed and in use, and
//! how many other keyboards there are) and catalog events (a keyboard
//! installed or updated, or an install that failed). Each comes with a
//! random install ID, so installs can be counted without knowing who they
//! are. Never sent: anything typed, keyboard names or files of the person's
//! own keyboards, file paths, or account details. GeoIP and person profiles
//! are turned off per event, and the project discards IP addresses.
//!
//! It's on by default, but nothing is sent until the configurator has shown
//! the notice explaining it. Turning it off deletes the install ID; turning
//! it back on makes a new one. Only the configurator sends anything; the
//! input methods never do.
//!
//! The settings live in `telemetry.json` in the data folder, apart from the
//! main config, which the input methods rewrite.

use crate::commands::AppState;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};

/// PostHog project API key (EU project 389365). It's public by design (it can
/// only send events).
/// Empty: nothing is sent, and events are only logged. Debug builds only log
/// too, unless KEYMAGIC_TELEMETRY_SEND is set; what they send is marked
/// `debug_build`.
const POSTHOG_KEY: &str = "phc_BzVtJ56brqhqkeBS4ZV6UtAdntWAx6StrtqRMQXwnjMw";
const POSTHOG_URL: &str = "https://eu.i.posthog.com/batch/";
const DAILY_INTERVAL_MS: u64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Settings {
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    install_id: Option<String>,
    /// The configurator has shown the notice explaining what's sent.
    #[serde(default)]
    notice_shown: bool,
    /// When the last daily ping was sent, in ms since the Unix epoch.
    #[serde(default)]
    last_daily: Option<u64>,
}

fn default_true() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Settings { enabled: true, install_id: None, notice_shown: false, last_daily: None }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn settings_path(state: &AppState) -> PathBuf {
    state.get_platform().get_data_dir().join("telemetry.json")
}

fn load(state: &AppState) -> Settings {
    std::fs::read(settings_path(state))
        .ok()
        .and_then(|data| serde_json::from_slice(&data).ok())
        .unwrap_or_default()
}

fn save(state: &AppState, settings: &Settings) {
    let path = settings_path(state);
    let result = path
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|_| std::fs::write(&path, serde_json::to_vec_pretty(settings).unwrap_or_default()));
    if let Err(e) = result {
        log::warn!("Couldn't save {}: {}", path.display(), e);
    }
}

/// The install ID to send with, if sending is allowed now. Makes the ID the
/// first time.
fn sending_id(state: &AppState) -> Option<String> {
    let mut settings = load(state);
    if !settings.enabled || !settings.notice_shown {
        return None;
    }
    if settings.install_id.is_none() {
        settings.install_id = Some(uuid::Uuid::new_v4().to_string());
        save(state, &settings);
    }
    settings.install_id
}

fn os_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "Mac OS X",
        "windows" => "Windows",
        "linux" => "Linux",
        other => other,
    }
}

/// Properties every event carries.
fn common_properties() -> Map<String, Value> {
    let info = os_info::get();
    let mut props = Map::new();
    props.insert("app_version".into(), json!(env!("CARGO_PKG_VERSION")));
    props.insert("$os".into(), json!(os_name()));
    props.insert("$os_version".into(), json!(info.version().to_string()));
    props.insert("arch".into(), json!(std::env::consts::ARCH));
    props.insert("$lib".into(), json!("keymagic-gui"));
    // Anonymous events: no person profiles, no location from the IP address.
    props.insert("$process_person_profile".into(), json!(false));
    props.insert("$geoip_disable".into(), json!(true));
    if cfg!(debug_assertions) {
        props.insert("debug_build".into(), json!(true));
    }
    props
}

/// Whether events go to PostHog, rather than only to the log.
fn sends() -> bool {
    !POSTHOG_KEY.is_empty()
        && (!cfg!(debug_assertions) || std::env::var_os("KEYMAGIC_TELEMETRY_SEND").is_some())
}

fn http_client() -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder()
        .user_agent(format!("KeyMagic/{}", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(20))
        .build()
}

/// Send one event. Returns whether it was delivered (or, without a project
/// key, logged).
async fn send(event: &str, distinct_id: &str, properties: Map<String, Value>) -> bool {
    let mut all = common_properties();
    all.extend(properties);
    let payload = json!({
        "api_key": POSTHOG_KEY,
        "batch": [{
            "event": event,
            "distinct_id": distinct_id,
            "properties": all,
        }],
    });
    if !sends() {
        log::info!("Telemetry (not sent): {}", payload["batch"][0]);
        return true;
    }
    let result = match http_client() {
        Ok(client) => client.post(POSTHOG_URL).json(&payload).send().await,
        Err(e) => Err(e),
    };
    match result {
        Ok(response) if response.status().is_success() => {
            log::debug!("Telemetry: sent {}", event);
            true
        }
        Ok(response) => {
            log::warn!("Telemetry: {} wasn't accepted ({})", event, response.status());
            false
        }
        Err(e) => {
            log::warn!("Telemetry: couldn't send {}: {}", event, e);
            false
        }
    }
}

/// Send an event if telemetry is on. Failures are dropped.
pub async fn track(state: &AppState, event: &str, properties: Map<String, Value>) {
    if let Some(id) = sending_id(state) {
        send(event, &id, properties).await;
    }
}

/// The daily ping's keyboard properties: catalog ids of installed catalog
/// keyboards, the one in use, and a count of the rest (never their names).
fn keyboard_properties(state: &AppState) -> Map<String, Value> {
    let sources = crate::catalog::installed_catalog_ids(state);
    let keyboards = state.get_keyboards();
    let active = state.get_active_keyboard();
    let mut catalog: Vec<&str> = Vec::new();
    let mut custom = 0;
    for kb in keyboards.iter().filter(|kb| kb.enabled) {
        match sources.get(&kb.id) {
            Some(catalog_id) => catalog.push(catalog_id),
            None => custom += 1,
        }
    }
    catalog.sort_unstable();
    catalog.dedup();
    let active = match active {
        Some(id) => sources.get(&id).cloned().unwrap_or_else(|| "custom".into()),
        None => "none".into(),
    };
    let mut props = Map::new();
    props.insert("keyboards".into(), json!(catalog));
    props.insert("custom_keyboards".into(), json!(custom));
    props.insert("keyboard_count".into(), json!(keyboards.len()));
    props.insert("active_keyboard".into(), json!(active));
    props
}

/// Send the daily ping if one is due.
pub async fn send_daily_if_due(app: &AppHandle) {
    let state = app.state::<AppState>();
    let Some(id) = sending_id(&state) else { return };
    let now = now_ms();
    let last = load(&state).last_daily;
    // A time in the future (the clock was set back) counts as due.
    if last.is_some_and(|last| last <= now && now - last < DAILY_INTERVAL_MS) {
        return;
    }
    crate::catalog::refresh_links(&state).await;
    if send("daily", &id, keyboard_properties(&state)).await {
        let mut settings = load(&state);
        settings.last_daily = Some(now);
        save(&state, &settings);
    }
}

#[derive(Debug, Serialize)]
pub struct TelemetryStatus {
    pub enabled: bool,
    pub notice_shown: bool,
}

#[tauri::command]
pub fn get_telemetry(state: State<'_, AppState>) -> TelemetryStatus {
    let settings = load(&state);
    TelemetryStatus { enabled: settings.enabled, notice_shown: settings.notice_shown }
}

/// Turn telemetry on or off. Off deletes the install ID.
#[tauri::command]
pub async fn set_telemetry_enabled(app: AppHandle, enabled: bool) -> Result<(), String> {
    {
        let state = app.state::<AppState>();
        let mut settings = load(&state);
        settings.enabled = enabled;
        settings.notice_shown = true;
        if !enabled {
            settings.install_id = None;
            settings.last_daily = None;
        }
        save(&state, &settings);
    }
    if enabled {
        send_daily_if_due(&app).await;
    }
    Ok(())
}

/// The notice has been shown; sending may start.
#[tauri::command]
pub async fn telemetry_notice_shown(app: AppHandle) -> Result<(), String> {
    {
        let state = app.state::<AppState>();
        let mut settings = load(&state);
        if settings.notice_shown {
            return Ok(());
        }
        settings.notice_shown = true;
        save(&state, &settings);
    }
    send_daily_if_due(&app).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_on_but_unannounced() {
        let settings: Settings = serde_json::from_str("{}").unwrap();
        assert!(settings.enabled);
        assert!(!settings.notice_shown);
        assert!(settings.install_id.is_none());
    }

    #[test]
    fn common_properties_are_anonymous() {
        let props = common_properties();
        assert_eq!(props["$process_person_profile"], json!(false));
        assert_eq!(props["$geoip_disable"], json!(true));
        assert!(props.keys().all(|k| !k.contains("user") && !k.contains("path")));
    }
}
