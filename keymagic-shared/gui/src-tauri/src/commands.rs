use crate::core::{KeyboardInfo, KeyboardManager};
use crate::hotkey::HotkeyManager;
use crate::platform::PlatformInfo;
use keymagic_core::{KeyInput, VirtualKey};
use keymagic_core::engine::ModifierState;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

pub type AppState = Arc<KeyboardManager>;

/// Physical keys the configurator knows about: the engine's key, the DOM
/// `KeyboardEvent.code`, and the US-layout characters without and with Shift.
const KEY_MAPPINGS: &[(VirtualKey, &str, char, char)] = &[
    // Number row (unshifted, shifted characters)
    (VirtualKey::Oem3, "Backquote", '`', '~'),
    (VirtualKey::Key1, "Digit1", '1', '!'),
    (VirtualKey::Key2, "Digit2", '2', '@'),
    (VirtualKey::Key3, "Digit3", '3', '#'),
    (VirtualKey::Key4, "Digit4", '4', '$'),
    (VirtualKey::Key5, "Digit5", '5', '%'),
    (VirtualKey::Key6, "Digit6", '6', '^'),
    (VirtualKey::Key7, "Digit7", '7', '&'),
    (VirtualKey::Key8, "Digit8", '8', '*'),
    (VirtualKey::Key9, "Digit9", '9', '('),
    (VirtualKey::Key0, "Digit0", '0', ')'),
    (VirtualKey::OemMinus, "Minus", '-', '_'),
    (VirtualKey::OemPlus, "Equal", '=', '+'),
    
    // Top row (QWERTY)
    (VirtualKey::KeyQ, "KeyQ", 'q', 'Q'),
    (VirtualKey::KeyW, "KeyW", 'w', 'W'),
    (VirtualKey::KeyE, "KeyE", 'e', 'E'),
    (VirtualKey::KeyR, "KeyR", 'r', 'R'),
    (VirtualKey::KeyT, "KeyT", 't', 'T'),
    (VirtualKey::KeyY, "KeyY", 'y', 'Y'),
    (VirtualKey::KeyU, "KeyU", 'u', 'U'),
    (VirtualKey::KeyI, "KeyI", 'i', 'I'),
    (VirtualKey::KeyO, "KeyO", 'o', 'O'),
    (VirtualKey::KeyP, "KeyP", 'p', 'P'),
    (VirtualKey::Oem4, "BracketLeft", '[', '{'),
    (VirtualKey::Oem6, "BracketRight", ']', '}'),
    (VirtualKey::Oem5, "Backslash", '\\', '|'),
    
    // Home row (ASDF)
    (VirtualKey::KeyA, "KeyA", 'a', 'A'),
    (VirtualKey::KeyS, "KeyS", 's', 'S'),
    (VirtualKey::KeyD, "KeyD", 'd', 'D'),
    (VirtualKey::KeyF, "KeyF", 'f', 'F'),
    (VirtualKey::KeyG, "KeyG", 'g', 'G'),
    (VirtualKey::KeyH, "KeyH", 'h', 'H'),
    (VirtualKey::KeyJ, "KeyJ", 'j', 'J'),
    (VirtualKey::KeyK, "KeyK", 'k', 'K'),
    (VirtualKey::KeyL, "KeyL", 'l', 'L'),
    (VirtualKey::Oem1, "Semicolon", ';', ':'),
    (VirtualKey::Oem7, "Quote", '\'', '"'),
    
    // Bottom row (ZXCV)
    (VirtualKey::KeyZ, "KeyZ", 'z', 'Z'),
    (VirtualKey::KeyX, "KeyX", 'x', 'X'),
    (VirtualKey::KeyC, "KeyC", 'c', 'C'),
    (VirtualKey::KeyV, "KeyV", 'v', 'V'),
    (VirtualKey::KeyB, "KeyB", 'b', 'B'),
    (VirtualKey::KeyN, "KeyN", 'n', 'N'),
    (VirtualKey::KeyM, "KeyM", 'm', 'M'),
    (VirtualKey::OemComma, "Comma", ',', '<'),
    (VirtualKey::OemPeriod, "Period", '.', '>'),
    (VirtualKey::Oem2, "Slash", '/', '?'),
    
    // Space
    (VirtualKey::Space, "Space", ' ', ' '),
];

// Re-export UpdateInfo from updater module
pub use crate::updater::UpdateInfo;

#[derive(Debug, Serialize, Deserialize)]
pub struct KeyMapping {
    pub shifted: Option<String>,
    pub unshifted: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct KeyboardLayoutData {
    pub keyboard_name: String,
    pub keyboard_id: String,
    pub keys: HashMap<String, KeyMapping>,
}

#[tauri::command]
pub fn get_platform_info(state: State<AppState>) -> Result<PlatformInfo, String> {
    // Get platform info from the keyboard manager
    Ok(state.get_platform_info())
}

/// The system backdrop behind the main window, if any. The page only turns
/// its title bar and sidebar see-through when this is set, so Windows 10 and
/// older builds keep the solid look.
static WINDOW_BACKDROP: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();

/// Puts Mica behind the main window on Windows 11 (build 22000 and later).
#[cfg(target_os = "windows")]
pub fn apply_window_backdrop(window: &tauri::WebviewWindow) {
    use tauri::window::{Effect, EffectsBuilder};
    use winreg::{enums::HKEY_LOCAL_MACHINE, RegKey};

    let build = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
        .and_then(|key| key.get_value::<String, _>("CurrentBuildNumber"))
        .ok()
        .and_then(|build| build.parse::<u32>().ok())
        .unwrap_or(0);
    if build < 22000 {
        return;
    }
    match window.set_effects(EffectsBuilder::new().effect(Effect::Mica).build()) {
        Ok(()) => {
            let _ = WINDOW_BACKDROP.set("mica");
        }
        Err(e) => log::warn!("Failed to apply Mica: {}", e),
    }
}

#[tauri::command]
pub fn window_backdrop() -> Option<String> {
    WINDOW_BACKDROP.get().map(|backdrop| backdrop.to_string())
}

#[tauri::command]
pub fn get_keyboards(state: State<AppState>) -> Result<Vec<KeyboardInfo>, String> {
    Ok(state.get_keyboards())
}

#[tauri::command]
pub fn get_active_keyboard(state: State<AppState>) -> Result<Option<String>, String> {
    Ok(state.get_active_keyboard())
}

#[tauri::command]
pub fn set_active_keyboard(
    app: AppHandle,
    state: State<AppState>,
    keyboard_id: String,
) -> Result<(), String> {
    state
        .set_active_keyboard(&keyboard_id)
        .map_err(|e| e.to_string())?;
    
    
    // Emit event to notify all UI components
    let _ = app.emit("active_keyboard_changed", &keyboard_id);
    
    Ok(())
}

#[tauri::command]
pub fn scan_keyboards(state: State<AppState>) -> Result<Vec<KeyboardInfo>, String> {
    state.scan_keyboards().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_keyboard_layout(
    state: State<AppState>,
    keyboard_id: String,
) -> Result<KeyboardLayoutData, String> {
    let keyboards = state.get_keyboards();
    let keyboard = keyboards
        .iter()
        .find(|k| k.id == keyboard_id)
        .ok_or_else(|| format!("Keyboard not found: {}", keyboard_id))?;

    // Load the keyboard file to get the actual engine
    let layout = state.load_keyboard_file(&keyboard.path)
        .map_err(|e| format!("Failed to load keyboard file: {}", e))?;
    
    // Create a temporary engine for this keyboard
    let mut engine = keymagic_core::KeyMagicEngine::new(layout)
        .map_err(|e| format!("Failed to create engine: {}", e))?;
    
    let mut keys = HashMap::new();
    
    // Helper function to get output for a key with specific modifiers
    let mut get_key_output = |vk: VirtualKey, modifiers: ModifierState, character: Option<char>| -> Option<String> {
        // Reset engine state before each test
        engine.reset();
        
        let input = KeyInput::new(vk as u16, modifiers, character);
        match engine.process_key_test(input) {
            Ok(output) => {
                if output.composing_text.is_empty() {
                    None
                } else {
                    Some(output.composing_text)
                }
            }
            Err(_) => None,
        }
    };

    // Define key mappings from VirtualKey to DOM key names with their default characters
    let key_mappings = KEY_MAPPINGS;

    // Generate key mappings using the engine
    for (vk, dom_key, unshifted_char, shifted_char) in key_mappings.iter() {
        let unshifted = get_key_output(*vk, ModifierState::new(false, false, false, false), Some(*unshifted_char));
        let shifted = get_key_output(*vk, ModifierState::new(true, false, false, false), Some(*shifted_char));
        
        keys.insert(dom_key.to_string(), KeyMapping {
            shifted,
            unshifted,
        });
    }

    Ok(KeyboardLayoutData {
        keyboard_name: keyboard.name.clone(),
        keyboard_id: keyboard.id.clone(),
        keys,
    })
}

#[tauri::command]
pub fn import_keyboard(
    app: AppHandle,
    state: State<AppState>,
    file_path: PathBuf,
) -> Result<KeyboardInfo, String> {
    let keyboard_info = state
        .import_keyboard(&file_path)
        .map_err(|e| e.to_string())?;
    
    
    Ok(keyboard_info)
}

#[tauri::command]
pub fn remove_keyboard(
    app: AppHandle,
    state: State<AppState>,
    keyboard_id: String,
) -> Result<(), String> {
    
    state
        .remove_keyboard(&keyboard_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_keyboard_enabled(
    app: AppHandle,
    state: State<AppState>,
    keyboard_id: String,
    enabled: bool,
) -> Result<(), String> {
    state
        .set_keyboard_enabled(&keyboard_id, enabled)
        .map_err(|e| e.to_string())?;

    // Emit event so UI and tray can refresh
    let _ = app.emit("keyboards_changed", ());
    Ok(())
}

#[tauri::command]
pub fn update_hotkey(
    state: State<AppState>,
    keyboard_id: String,
    hotkey: Option<String>,
) -> Result<(), String> {
    // Update the keyboard hotkey
    state
        .update_hotkey(&keyboard_id, hotkey)
        .map_err(|e| e.to_string())
}


#[tauri::command]
pub fn validate_hotkey(app: AppHandle, hotkey: String) -> Result<(), String> {
    // Empty hotkey is always valid
    if hotkey.is_empty() {
        return Ok(());
    }
    
    if let Some(hotkey_manager) = app.try_state::<Arc<HotkeyManager>>() {
        hotkey_manager
            .validate_hotkey(&hotkey)
            .map_err(|e| e.to_string())
    } else {
        Err("Hotkey manager not available".to_string())
    }
}



#[tauri::command]
pub async fn check_for_updates() -> Result<Option<UpdateInfo>, String> {
    match crate::updater::check_for_updates_async().await {
        Ok(update_info) => Ok(Some(update_info)),
        Err(e) => {
            log::error!("Failed to check for updates: {}", e);
            // Return None instead of error to allow graceful degradation
            Ok(None)
        }
    }
}

#[tauri::command]
pub fn restart_app(app_handle: tauri::AppHandle) -> Result<(), String> {
    app_handle.restart();
}

#[tauri::command]
pub fn quit_app(app_handle: tauri::AppHandle) -> Result<(), String> {
    app_handle.exit(0);
    Ok(())
}

#[tauri::command]
pub fn get_keyboards_folder(state: State<AppState>) -> Result<String, String> {
    Ok(state.get_platform().get_keyboards_dir().to_string_lossy().to_string())
}

#[tauri::command]
pub fn open_keyboards_folder(state: State<AppState>) -> Result<(), String> {
    let dir = state.get_platform().get_keyboards_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    #[cfg(target_os = "windows")]
    let opener = "explorer";
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(target_os = "linux")]
    let opener = "xdg-open";

    std::process::Command::new(opener)
        .arg(&dir)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Names and icons for the apps in the composition mode list.
#[tauri::command]
pub async fn lookup_apps(identifiers: Vec<String>) -> Result<Vec<AppInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || crate::app_enumerator::lookup_apps(&identifiers))
        .await
        .map_err(|e| e.to_string())
}

/// Open the desktop's keyboard / input source settings (Linux).
#[tauri::command]
pub fn open_linux_keyboard_settings() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let attempts: [(&str, &[&str]); 3] = [
            ("gnome-control-center", &["keyboard"]),
            ("systemsettings", &["kcm_keyboard"]),
            ("ibus-setup", &[]),
        ];
        for (program, args) in attempts {
            if std::process::Command::new(program).args(args).spawn().is_ok() {
                return Ok(());
            }
        }
        Err("Could not find the keyboard settings for this desktop".to_string())
    }
    #[cfg(not(target_os = "linux"))]
    {
        Err("Only available on Linux".to_string())
    }
}

/// Restart the IBus daemon so it reloads KeyMagic (Linux).
#[tauri::command]
pub fn restart_ibus() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let status = std::process::Command::new("ibus")
            .arg("restart")
            .status()
            .map_err(|e| format!("Failed to run ibus: {}", e))?;
        if status.success() {
            Ok(())
        } else {
            Err(format!("ibus restart exited with {}", status))
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        Err("Only available on Linux".to_string())
    }
}

#[tauri::command]
pub fn get_composition_mode_hosts(state: State<AppState>) -> Result<Vec<String>, String> {
    let config = state.get_config();
    Ok(config.composition_mode.enabled_hosts.clone())
}

#[tauri::command]
pub fn set_composition_mode_hosts(
    state: State<AppState>,
    hosts: Vec<String>,
) -> Result<(), String> {
    let mut config = state.get_config();
    config.composition_mode.enabled_hosts = hosts;
    state.save_config(&config).map_err(|e| e.to_string())
}



// Version info
#[tauri::command]
pub fn get_app_version() -> Result<String, String> {
    Ok(env!("CARGO_PKG_VERSION").to_string())
}

// Import wizard commands
#[tauri::command]
pub fn should_scan_bundled_keyboards(state: State<AppState>) -> Result<bool, String> {
    // Check if we need to scan bundled keyboards based on version
    let current_version = env!("CARGO_PKG_VERSION");
    
    let config = state.get_platform()
        .load_config()
        .map_err(|e| e.to_string())?;
    
    match &config.general.last_scanned_version {
        Some(last_version) => {
            // Use the compare_versions function from platform module
            Ok(crate::platform::compare_versions(current_version, last_version))
        }
        None => {
            // First run, should scan
            Ok(true)
        }
    }
}

#[tauri::command]
pub fn get_bundled_keyboards(state: State<AppState>) -> Result<Vec<BundledKeyboard>, String> {
    let platform = state.get_platform();
    let bundled_path = match platform.get_bundled_keyboards_path() {
        Some(path) => path,
        None => return Ok(vec![]),
    };
    
    let mut bundled_keyboards = Vec::new();
    let installed_keyboards = state.get_keyboards();
    
    if bundled_path.exists() {
        match std::fs::read_dir(&bundled_path) {
            Ok(entries) => {
                for entry in entries.filter_map(Result::ok) {
                    let path = entry.path();
                    if path.extension().and_then(|s| s.to_str()) == Some("km2") {
                        let id = path.file_stem()
                            .and_then(|s| s.to_str())
                            .unwrap_or("unknown")
                            .to_string();
                        
                        // Try to load the keyboard to get proper name, icon, and check for updates
                        let (name, icon_data, bundled_hash) = match state.load_keyboard_file(&path) {
                            Ok(layout) => {
                                let metadata = layout.metadata();
                                let name = metadata.name().unwrap_or(id.clone());
                                let icon_data = metadata.icon().map(|data| data.to_vec());
                                let hash = state.calculate_file_hash(&path).unwrap_or_default();
                                (name, icon_data, hash)
                            }
                            Err(_) => (id.clone(), None, String::new())
                        };
                        
                        // Check if already installed and compare hashes
                        let status = if let Some(installed) = installed_keyboards.iter().find(|k| k.name == name) {
                            if bundled_hash.is_empty() {
                                "Installed"  // Can't compare, assume installed
                            } else if installed.hash == bundled_hash {
                                "Unchanged"  // Same hash, up to date
                            } else {
                                // Check if the installed file was modified after installation
                                // For now, just mark as "Updated" (in real implementation, 
                                // we'd check if user modified the file)
                                "Updated"  // Hash mismatch means bundled version is newer
                            }
                        } else {
                            "New"
                        }.to_string();
                        
                        bundled_keyboards.push(BundledKeyboard {
                            id: id.clone(),
                            name,
                            status,
                            icon_data,
                            bundled_path: path.to_string_lossy().to_string(),
                        });
                    }
                }
            }
            Err(_) => {}
        }
    }
    
    Ok(bundled_keyboards)
}

#[tauri::command]
pub fn import_bundled_keyboard(
    state: State<AppState>,
    bundled_path: String,
    keyboard_status: String,
    app_handle: tauri::AppHandle,
) -> Result<KeyboardInfo, String> {
    let keyboard_file = std::path::PathBuf::from(&bundled_path);
    if !keyboard_file.exists() {
        return Err(format!("Bundled keyboard file not found: {}", bundled_path));
    }
    
    // Check if this is an update (keyboard with same name already exists)
    if keyboard_status == "Updated" {
        // First, read the bundled keyboard to get its name
        match state.load_keyboard_file(&keyboard_file) {
            Ok(layout) => {
                let metadata = layout.metadata();
                let keyboard_id = keyboard_file.file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("unknown")
                    .to_string();
                let name = metadata.name().unwrap_or(keyboard_id);
                
                // Find existing keyboard with the same name
                if let Some(existing_keyboard) = state.get_keyboard_by_name(&name) {
                    // Remove the old keyboard
                    state.remove_keyboard(&existing_keyboard.id)
                        .map_err(|e| format!("Failed to remove old keyboard: {}", e))?;
                }
            }
            Err(e) => {
                return Err(format!("Failed to read bundled keyboard: {}", e));
            }
        }
    }
    
    // Import the new/updated keyboard
    let keyboard_info = state.import_keyboard(&keyboard_file)
        .map_err(|e| format!("Failed to import keyboard: {}", e))?;
    
    
    
    Ok(keyboard_info)
}

#[tauri::command]
pub fn mark_bundled_keyboards_scanned(state: State<AppState>) -> Result<(), String> {
    // Update the last scanned version to current version
    let mut config = state.get_platform()
        .load_config()
        .map_err(|e| e.to_string())?;
    
    config.general.last_scanned_version = Some(env!("CARGO_PKG_VERSION").to_string());
    
    state.get_platform()
        .save_config(&config)
        .map_err(|e| e.to_string())
}

// Settings commands
#[tauri::command]
pub fn get_setting(state: State<AppState>, key: String) -> Result<String, String> {
    Ok(state.get_platform()
        .get_setting(&key)
        .map_err(|e| e.to_string())?
        .unwrap_or_else(|| "".to_string()))
}

#[tauri::command]
pub fn set_setting(state: State<AppState>, key: String, value: String) -> Result<(), String> {
    state.get_platform()
        .set_setting(&key, &value)
        .map_err(|e| e.to_string())
}

// Update reminder commands
#[tauri::command]
pub fn get_update_remind_after(state: State<AppState>) -> Result<Option<String>, String> {
    let config = state.get_platform()
        .load_config()
        .map_err(|e| e.to_string())?;
    Ok(config.general.update_remind_after)
}

#[tauri::command]
pub fn set_update_remind_after(state: State<AppState>, value: Option<String>) -> Result<(), String> {
    let mut config = state.get_platform()
        .load_config()
        .map_err(|e| e.to_string())?;
    config.general.update_remind_after = value;
    state.get_platform()
        .save_config(&config)
        .map_err(|e| e.to_string())
}

/// Whether KeyMagic checks for updates by itself once a day
#[tauri::command]
pub fn get_auto_update_check(state: State<AppState>) -> Result<bool, String> {
    let config = state.get_platform()
        .load_config()
        .map_err(|e| e.to_string())?;
    Ok(config.general.check_for_updates)
}

#[tauri::command]
pub fn set_auto_update_check(state: State<AppState>, enabled: bool) -> Result<(), String> {
    let mut config = state.get_platform()
        .load_config()
        .map_err(|e| e.to_string())?;
    config.general.check_for_updates = enabled;
    state.get_platform()
        .save_config(&config)
        .map_err(|e| e.to_string())
}

/// Hotkeys that switch to the next or previous keyboard. Both are off
/// until the person sets them.
#[derive(Debug, Serialize)]
pub struct CycleHotkeys {
    pub next: Option<String>,
    pub next_display: Option<String>,
    pub previous: Option<String>,
    pub previous_display: Option<String>,
}

#[tauri::command]
pub fn get_cycle_hotkeys(state: State<AppState>) -> Result<CycleHotkeys, String> {
    let platform = state.get_platform();
    let config = platform.load_config().map_err(|e| e.to_string())?;
    let display = |h: &Option<String>| {
        h.as_deref()
            .filter(|h| !h.is_empty())
            .map(|h| platform.normalize_hotkey_for_display(h))
    };
    Ok(CycleHotkeys {
        next_display: display(&config.general.next_keyboard_hotkey),
        previous_display: display(&config.general.previous_keyboard_hotkey),
        next: config.general.next_keyboard_hotkey.filter(|h| !h.is_empty()),
        previous: config.general.previous_keyboard_hotkey.filter(|h| !h.is_empty()),
    })
}

/// Set the next ("next") or previous ("previous") keyboard hotkey; None or
/// "" turns it off.
#[tauri::command]
pub fn set_cycle_hotkey(
    app: AppHandle,
    state: State<AppState>,
    direction: String,
    hotkey: Option<String>,
) -> Result<(), String> {
    let hotkey = hotkey.filter(|h| !h.trim().is_empty());
    if let Some(ref h) = hotkey {
        validate_hotkey(app, h.clone())?;
    }
    let platform = state.get_platform();
    let mut config = platform.load_config().map_err(|e| e.to_string())?;
    match direction.as_str() {
        "next" => config.general.next_keyboard_hotkey = hotkey,
        "previous" => config.general.previous_keyboard_hotkey = hotkey,
        other => return Err(format!("Unknown direction: {other}")),
    }
    platform.save_config(&config).map_err(|e| e.to_string())?;
    platform.notify_settings_changed().map_err(|e| e.to_string())
}

/// Whether a notice shows which keyboard KeyMagic switched to
#[tauri::command]
pub fn get_show_switch_notice(state: State<AppState>) -> Result<bool, String> {
    let config = state.get_platform().load_config().map_err(|e| e.to_string())?;
    Ok(config.general.show_switch_notice)
}

#[tauri::command]
pub fn set_show_switch_notice(state: State<AppState>, enabled: bool) -> Result<(), String> {
    let platform = state.get_platform();
    let mut config = platform.load_config().map_err(|e| e.to_string())?;
    config.general.show_switch_notice = enabled;
    platform.save_config(&config).map_err(|e| e.to_string())?;
    platform.notify_settings_changed().map_err(|e| e.to_string())
}

/// macOS: asks the input method to show macOS's Accessibility request. It needs the access to
/// type with key presses; the request has to come from it, since the access is its own.
#[tauri::command]
pub fn request_accessibility(state: State<AppState>) -> Result<(), String> {
    let platform = state.get_platform();
    let mut config = platform.load_config().map_err(|e| e.to_string())?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    config.general.accessibility_requested = Some(now.to_string());
    platform.save_config(&config).map_err(|e| e.to_string())?;
    platform.notify_settings_changed().map_err(|e| e.to_string())
}

// Process management (Windows-specific, but we'll make it work cross-platform)
#[tauri::command]
pub fn run_command(command: String, args: Vec<String>) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new(command)
            .args(args)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    
    #[cfg(not(target_os = "windows"))]
    {
        let _ = command;
        let _ = args;
        Err("This command is only available on Windows".to_string())
    }
}

// Composition mode host management
#[tauri::command]
pub fn add_composition_mode_host(
    state: State<AppState>,
    host_name: String,
) -> Result<(), String> {
    let mut config = state.get_config();
    
    // Add host if not already in list
    if !config.composition_mode.enabled_hosts.contains(&host_name) {
        config.composition_mode.enabled_hosts.push(host_name);
        state.save_config(&config).map_err(|e| e.to_string())?;
    }
    
    Ok(())
}

#[tauri::command]
pub fn remove_composition_mode_host(
    state: State<AppState>,
    host_name: String,
) -> Result<(), String> {
    let mut config = state.get_config();
    
    // Remove host from list
    config.composition_mode.enabled_hosts.retain(|h| h != &host_name);
    state.save_config(&config).map_err(|e| e.to_string())?;
    
    Ok(())
}

// Direct mode host management
#[tauri::command]
pub fn get_direct_mode_hosts(state: State<AppState>) -> Result<Vec<String>, String> {
    let config = state.get_config();
    Ok(config.direct_mode.enabled_hosts.clone())
}

#[tauri::command]
pub fn add_direct_mode_host(
    state: State<AppState>,
    host_name: String,
) -> Result<(), String> {
    let mut config = state.get_config();
    
    // Add host if not already in list
    if !config.direct_mode.enabled_hosts.contains(&host_name) {
        config.direct_mode.enabled_hosts.push(host_name);
        state.save_config(&config).map_err(|e| e.to_string())?;
    }
    
    Ok(())
}

#[tauri::command]
pub fn remove_direct_mode_host(
    state: State<AppState>,
    host_name: String,
) -> Result<(), String> {
    let mut config = state.get_config();
    
    // Remove host from list
    config.direct_mode.enabled_hosts.retain(|h| h != &host_name);
    state.save_config(&config).map_err(|e| e.to_string())?;
    
    Ok(())
}

// Language profile commands (Windows-specific features)
#[tauri::command]
pub fn get_supported_languages(_state: State<AppState>) -> Result<Vec<(String, String)>, String> {
    #[cfg(target_os = "windows")]
    {
        Ok(crate::windows_languages::get_all_languages())
    }
    
    #[cfg(not(target_os = "windows"))]
    {
        // Fallback for non-Windows platforms
        Ok(vec![
            ("en-US".to_string(), "English (United States)".to_string()),
            ("my-MM".to_string(), "Myanmar".to_string()),
            ("th-TH".to_string(), "Thai".to_string()),
            ("km-KH".to_string(), "Khmer (Cambodia)".to_string()),
            ("lo-LA".to_string(), "Lao".to_string()),
            ("vi-VN".to_string(), "Vietnamese".to_string()),
            ("id-ID".to_string(), "Indonesian".to_string()),
            ("ms-MY".to_string(), "Malay".to_string()),
            ("fil-PH".to_string(), "Filipino".to_string()),
            ("zh-CN".to_string(), "Chinese (Simplified)".to_string()),
            ("zh-TW".to_string(), "Chinese (Traditional)".to_string()),
            ("ja-JP".to_string(), "Japanese".to_string()),
            ("ko-KR".to_string(), "Korean".to_string()),
        ])
    }
}

#[tauri::command]
#[allow(unused_variables)]
pub fn get_enabled_languages(state: State<AppState>) -> Result<Vec<String>, String> {
    #[cfg(target_os = "windows")]
    {
        state.get_platform()
            .get_enabled_languages()
            .map_err(|e| e.to_string())
    }
    
    #[cfg(not(target_os = "windows"))]
    Ok(vec!["en-US".to_string()])
}

#[tauri::command]
pub fn search_languages(_state: State<AppState>, query: String) -> Result<Vec<(String, String)>, String> {
    #[cfg(target_os = "windows")]
    {
        Ok(crate::windows_languages::search_languages(&query))
    }
    
    #[cfg(not(target_os = "windows"))]
    {
        // For non-Windows, just filter the default list
        let all_languages = get_supported_languages(_state)?;
        let query_lower = query.to_lowercase();
        Ok(all_languages.into_iter()
            .filter(|(code, name)| {
                code.to_lowercase().contains(&query_lower) || 
                name.to_lowercase().contains(&query_lower)
            })
            .collect())
    }
}

#[tauri::command]
#[allow(unused_variables)]
pub fn set_enabled_languages(
    state: State<AppState>,
    languages: Vec<String>,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // First update platform storage
        state.get_platform()
            .set_enabled_languages(&languages)
            .map_err(|e| e.to_string())?;
        
        // Try to update TSF language profiles directly first
        match crate::language_profiles::update_language_profiles(&languages) {
            Ok(_) => Ok(()),
            Err(e) => {
                // If it fails (likely due to permissions), return a special error
                Err(format!("ELEVATION_REQUIRED: {}", e))
            }
        }
    }
    
    #[cfg(not(target_os = "windows"))]
    Ok(())
}

#[tauri::command]
pub fn apply_language_changes_elevated(
    _state: State<AppState>,
    languages: Vec<String>,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::env;
        
        // Get the path to our own executable
        let exe_path = env::current_exe()
            .map_err(|e| format!("Failed to get executable path: {}", e))?;
        
        // Join languages with commas
        let languages_str = languages.join(",");
        
        // Launch elevated process with hidden window
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        
        let output = Command::new("powershell")
            .args(&[
                "-WindowStyle", "Hidden",
                "-Command",
                &format!(
                    "Start-Process '{}' -ArgumentList '--update-languages','{}' -Verb RunAs -Wait -WindowStyle Hidden",
                    exe_path.display(),
                    languages_str
                ),
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("Failed to launch elevated process: {}", e))?;
        
        if output.status.success() {
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if stderr.contains("canceled") {
                Err("ELEVATION_CANCELLED".to_string())
            } else {
                Err(format!("Failed to apply language changes: {}", stderr))
            }
        }
    }
    
    #[cfg(not(target_os = "windows"))]
    {
        let _ = languages;
        Err("This feature is only available on Windows".to_string())
    }
}

// Update checking - legacy alias for check_for_updates
#[tauri::command]
pub async fn check_for_update() -> Result<Option<UpdateInfo>, String> {
    check_for_updates().await
}

// KMS to KM2 converter commands
#[tauri::command]
pub fn convert_kms_to_km2(
    input_path: String,
    output_path: String,
) -> Result<(), String> {
    let input = std::path::PathBuf::from(&input_path);
    let output = std::path::PathBuf::from(&output_path);
    
    // Ensure input file exists
    if !input.exists() {
        return Err(format!("Input file not found: {}", input_path));
    }
    
    // Ensure it's a file, not a directory
    if input.is_dir() {
        return Err(format!("Input path is a directory, not a file: {}", input_path));
    }
    
    // Ensure input has .kms extension
    if input.extension().and_then(|s| s.to_str()) != Some("kms") {
        return Err("Input file must have .kms extension".to_string());
    }
    
    // Convert using kms2km2 crate
    kms2km2::convert_kms_to_km2(&input, &output)
        .map_err(|e| format!("Conversion failed: {}", e))
}

#[tauri::command]
pub fn validate_kms_file(
    file_path: String,
) -> Result<String, String> {
    use std::fs;
    
    let path = std::path::PathBuf::from(&file_path);
    
    // Debug: Log the path
    log::info!("Validating KMS file at path: {:?}", path);
    
    // Ensure file exists
    if !path.exists() {
        return Err(format!("File not found: {}", file_path));
    }
    
    // Get file metadata
    let metadata = match fs::metadata(&path) {
        Ok(m) => m,
        Err(e) => return Err(format!("Failed to get file metadata: {}", e))
    };
    
    // Log file type
    log::info!("File type - is_file: {}, is_dir: {}, is_symlink: {}", 
        metadata.is_file(), 
        metadata.is_dir(), 
        metadata.file_type().is_symlink()
    );
    
    // Ensure it's a file, not a directory
    if metadata.is_dir() {
        return Err(format!("Path is a directory, not a file: {}", file_path));
    }
    
    // Ensure it has .kms extension
    if path.extension().and_then(|s| s.to_str()) != Some("kms") {
        return Err("File must have .kms extension".to_string());
    }
    
    // Try to read the file content first to debug
    match fs::read_to_string(&path) {
        Ok(content) => {
            log::info!("Successfully read file, content length: {} bytes", content.len());
        }
        Err(e) => {
            return Err(format!("Failed to read file: {} (os error: {:?})", e, e.raw_os_error()));
        }
    }
    
    // Try to compile the KMS file to validate it
    match kms2km2::compile_kms_file(&path) {
        Ok(km2_file) => {
            // Extract metadata for validation result
            let metadata = km2_file.metadata();
            let name = metadata.name().unwrap_or("Unnamed Keyboard".to_string());
            let description = metadata.description().unwrap_or("No description".to_string());
            
            Ok(format!("Valid KMS file\nName: {}\nDescription: {}", name, description))
        }
        Err(e) => Err(format!("Invalid KMS file: {}", e))
    }
}

#[tauri::command]
pub fn convert_kms_file(
    input_path: String,
    output_path: String,
) -> Result<(), String> {
    // Use the existing convert_kms_to_km2 function
    convert_kms_to_km2(input_path, output_path)
}

#[derive(Debug, Serialize, Deserialize)]
pub struct BundledKeyboard {
    pub id: String,
    pub name: String,
    pub status: String, // "New", "Updated", "Installed", "Unchanged", "Modified"
    pub icon_data: Option<Vec<u8>>,
    pub bundled_path: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AppInfo {
    pub display_name: String,
    pub identifier: String, // exe name on Windows, bundle ID on macOS
    pub icon_base64: Option<String>,
    pub is_running: bool,
}

// Async and on a blocking thread: a plain command runs on the main thread,
// and listing apps (with their icons) froze every window while it ran.
#[tauri::command]
pub async fn get_running_apps() -> Result<Vec<AppInfo>, String> {
    tauri::async_runtime::spawn_blocking(crate::app_enumerator::get_running_apps)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

// ------------------------------------------------------------------
// Try it: a private engine instance that the configurator's test field
// types through, separate from the engine the input method uses.
// ------------------------------------------------------------------

#[derive(Default)]
pub struct TryoutState(pub std::sync::Mutex<Option<keymagic_core::KeyMagicEngine>>);

#[derive(Debug, Serialize)]
pub struct TryoutResult {
    /// Whether the engine handled the key. When false the field should
    /// behave as if KeyMagic were not there.
    pub processed: bool,
    /// Characters to delete before the caret
    pub delete_count: usize,
    /// Text to insert at the caret
    pub insert: String,
}

#[tauri::command]
pub fn tryout_start(
    state: State<AppState>,
    tryout: State<TryoutState>,
    keyboard_id: String,
) -> Result<(), String> {
    let keyboard = state
        .get_keyboards()
        .into_iter()
        .find(|k| k.id == keyboard_id)
        .ok_or_else(|| format!("Keyboard not found: {}", keyboard_id))?;
    let layout = state
        .load_keyboard_file(&keyboard.path)
        .map_err(|e| format!("Failed to load keyboard file: {}", e))?;
    let engine = keymagic_core::KeyMagicEngine::new(layout)
        .map_err(|e| format!("Failed to create engine: {}", e))?;
    *tryout.0.lock().map_err(|e| e.to_string())? = Some(engine);
    Ok(())
}

/// Start Try it with a .kms script compiled in memory, so a keyboard can be
/// tried while it is being written, without installing it.
#[tauri::command]
pub fn tryout_start_kms(tryout: State<TryoutState>, file_path: String) -> Result<(), String> {
    let layout = kms2km2::compile_kms_file(std::path::Path::new(&file_path))
        .map_err(|e| e.to_string())?;
    let engine = keymagic_core::KeyMagicEngine::new(layout)
        .map_err(|e| format!("Failed to create engine: {}", e))?;
    *tryout.0.lock().map_err(|e| e.to_string())? = Some(engine);
    Ok(())
}

#[tauri::command]
pub fn tryout_reset(tryout: State<TryoutState>) -> Result<(), String> {
    if let Some(engine) = tryout.0.lock().map_err(|e| e.to_string())?.as_mut() {
        engine.reset();
    }
    Ok(())
}

#[tauri::command]
pub fn tryout_stop(tryout: State<TryoutState>) -> Result<(), String> {
    *tryout.0.lock().map_err(|e| e.to_string())? = None;
    Ok(())
}

/// Feed one key press, identified by its physical DOM `code`, to the test
/// engine. The character is the US-layout one, as the input methods do for
/// keyboards based on US positions.
#[tauri::command]
pub fn tryout_key(
    tryout: State<TryoutState>,
    code: String,
    shift: bool,
    ctrl: bool,
    alt: bool,
    caps_lock: bool,
) -> Result<TryoutResult, String> {
    let not_processed = TryoutResult { processed: false, delete_count: 0, insert: String::new() };

    let (vk, character) = if let Some((vk, _, normal, shifted)) =
        KEY_MAPPINGS.iter().find(|(_, dom, _, _)| *dom == code)
    {
        let mut ch = if shift { *shifted } else { *normal };
        if caps_lock && ch.is_ascii_alphabetic() {
            ch = if shift { ch.to_ascii_lowercase() } else { ch.to_ascii_uppercase() };
        }
        (*vk, if ctrl { None } else { Some(ch) })
    } else {
        match code.as_str() {
            "Backspace" => (VirtualKey::Back, None),
            "Enter" | "NumpadEnter" => (VirtualKey::Return, None),
            "Tab" => (VirtualKey::Tab, None),
            "Escape" => (VirtualKey::Escape, None),
            "Delete" => (VirtualKey::Delete, None),
            _ => return Ok(not_processed),
        }
    };

    let mut guard = tryout.0.lock().map_err(|e| e.to_string())?;
    let engine = match guard.as_mut() {
        Some(engine) => engine,
        None => return Err("Try it is not started".to_string()),
    };

    let output = engine
        .process_key(KeyInput::new(vk as u16, ModifierState::new(shift, ctrl, alt, caps_lock), character))
        .map_err(|e| e.to_string())?;

    if !output.is_processed {
        return Ok(not_processed);
    }
    use keymagic_core::engine::ActionType;
    let (delete_count, insert) = match output.action {
        ActionType::None => (0, String::new()),
        ActionType::Insert(text) => (0, text),
        ActionType::BackspaceDelete(n) => (n, String::new()),
        ActionType::BackspaceDeleteAndInsert(n, text) => (n, text),
    };
    Ok(TryoutResult { processed: true, delete_count, insert })
}


// ------------------------------------------------------------------
// Create Keyboard: compile a .kms script and report what it contains
// ------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct KmsDiagnostic {
    pub message: String,
    /// 1-based line in the script, when the compiler knows it
    pub line: Option<usize>,
    /// A few lines around the problem: (line number, text)
    pub excerpt: Vec<(usize, String)>,
}

#[derive(Debug, Serialize)]
pub struct KmsOptions {
    pub track_caps: bool,
    pub smart_backspace: bool,
    pub eat_unused_keys: bool,
    pub us_layout_based: bool,
    pub ctrl_alt_as_altgr: bool,
}

#[derive(Debug, Serialize)]
pub struct KmsPreview {
    pub ok: bool,
    pub error: Option<KmsDiagnostic>,
    pub name: Option<String>,
    pub description: Option<String>,
    pub font: Option<String>,
    pub hotkey: Option<String>,
    pub icon_base64: Option<String>,
    pub options: Option<KmsOptions>,
    pub rules: usize,
    pub variables: usize,
    pub states: usize,
}

/// Compile a .kms file without writing anything and describe the result.
#[tauri::command]
pub fn compile_kms_preview(file_path: String) -> Result<KmsPreview, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use keymagic_core::types::km2::BinaryFormatElement;
    use keymagic_core::types::errors::KmsError;

    let path = PathBuf::from(&file_path);
    let source = std::fs::read_to_string(&path)
        .map_err(|e| format!("Couldn't read {}: {}", file_path, e))?;

    match kms2km2::compile_kms_file(&path) {
        Ok(km2) => {
            let metadata = km2.metadata();
            let opts = km2.header.layout_options;
            let mut states = std::collections::HashSet::new();
            for rule in &km2.rules {
                for element in rule.lhs.iter().chain(rule.rhs.iter()) {
                    if let BinaryFormatElement::Switch(id) = element {
                        states.insert(*id);
                    }
                }
            }
            Ok(KmsPreview {
                ok: true,
                error: None,
                name: metadata.name(),
                description: metadata.description(),
                font: metadata.font_family(),
                hotkey: metadata.hotkey(),
                icon_base64: metadata.icon().map(|data| STANDARD.encode(data)),
                options: Some(KmsOptions {
                    track_caps: opts.track_caps != 0,
                    smart_backspace: opts.auto_bksp != 0,
                    eat_unused_keys: opts.eat != 0,
                    us_layout_based: opts.pos_based != 0,
                    ctrl_alt_as_altgr: opts.right_alt != 0,
                }),
                rules: km2.rules.len(),
                variables: km2.strings.len(),
                states: states.len(),
            })
        }
        Err(error) => {
            // Some errors (a missing icon file, say) report line 0.
            let line = match &error {
                KmsError::Parse { line, .. } if *line > 0 => Some(*line),
                _ => None,
            };
            let message = match &error {
                KmsError::Parse { message, .. } => message.clone(),
                other => other.to_string(),
            };
            let excerpt = line
                .map(|line| {
                    let lines: Vec<&str> = source.lines().collect();
                    let first = line.saturating_sub(2).max(1);
                    let last = (line + 1).min(lines.len());
                    (first..=last)
                        .filter_map(|n| lines.get(n - 1).map(|text| (n, text.to_string())))
                        .collect()
                })
                .unwrap_or_default();
            Ok(KmsPreview {
                ok: false,
                error: Some(KmsDiagnostic { message, line, excerpt }),
                name: None,
                description: None,
                font: None,
                hotkey: None,
                icon_base64: None,
                options: None,
                rules: 0,
                variables: 0,
                states: 0,
            })
        }
    }
}

/// Last-modified time of a file in milliseconds, so the page can recompile
/// when the script is saved in another editor.
#[tauri::command]
pub fn file_modified_ms(file_path: String) -> Result<u64, String> {
    let modified = std::fs::metadata(&file_path)
        .and_then(|m| m.modified())
        .map_err(|e| e.to_string())?;
    Ok(modified
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0))
}

/// Compile a .kms file and install it. When `replace_id` names a keyboard
/// installed from this script before, that keyboard is updated in place.
#[tauri::command]
pub fn install_kms(
    state: State<AppState>,
    file_path: String,
    replace_id: Option<String>,
) -> Result<KeyboardInfo, String> {
    let input = PathBuf::from(&file_path);
    let stem = input
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("keyboard")
        .to_string();
    let temp_dir = std::env::temp_dir().join("keymagic-create");
    std::fs::create_dir_all(&temp_dir).map_err(|e| e.to_string())?;
    let compiled = temp_dir.join(format!("{}.km2", stem));
    kms2km2::convert_kms_to_km2(&input, &compiled).map_err(|e| e.to_string())?;

    let result = match replace_id.filter(|id| state.get_keyboard(id).is_some()) {
        Some(id) => state.replace_keyboard_file(&id, &compiled),
        None => state.import_keyboard(&compiled),
    }
    .map_err(|e| e.to_string());

    let _ = std::fs::remove_file(&compiled);
    result
}

const KMS_TEMPLATE: &str = r#"/*
@NAME = "My Keyboard"
@DESCRIPTION = "Describe what this keyboard types"
@FONTFAMILY = "Noto Sans Myanmar"
@US_LAYOUT_BASED = "TRUE"
@SMART_BACKSPACE = "TRUE"
*/

// Each rule maps what you type (left) to what appears (right).
"k" => "က"
"K" => "ခ"
"g" => "ဂ"

// Variables group characters. [*] matches any one of them and $1 refers
// back to what it matched.
$consonants = "ကခဂ"
$consonants[*] + "a" => $1 + "ာ"

// See the KMS format guide for states, virtual keys and more.
"#;

/// Write a starter .kms script to `file_path`.
#[tauri::command]
pub fn create_kms_template(file_path: String) -> Result<(), String> {
    std::fs::write(&file_path, KMS_TEMPLATE).map_err(|e| e.to_string())
}
