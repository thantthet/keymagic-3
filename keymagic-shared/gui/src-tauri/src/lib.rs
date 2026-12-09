mod commands;
mod core;
mod hotkey;
mod platform;
mod updater;
mod auto_update;
mod catalog;
mod http_cache;
mod telemetry;
mod legacy_keymagic;
mod app_enumerator;

#[cfg(target_os = "macos")]
mod imk_installer;

#[cfg(target_os = "linux")]
mod ibus_config;

#[cfg(target_os = "windows")]
mod keyboard_icon;

#[cfg(target_os = "windows")]
mod language_profiles;

#[cfg(target_os = "windows")]
mod windows_languages;

#[cfg(target_os = "windows")]
mod windows_event;

use commands::AppState;
use core::KeyboardManager;
use hotkey::HotkeyManager;
use platform::create_platform;
use std::sync::Arc;
use tauri::{AppHandle, Manager, WebviewWindowBuilder};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let background = std::env::args().any(|arg| arg == auto_update::CHECK_FLAG);

    #[allow(unused_mut)]
    let mut app = tauri::Builder::default()
        // Registered first, so a second launch hands over its arguments and exits
        // before doing anything else.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if args.iter().any(|arg| arg == auto_update::CHECK_FLAG) {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    auto_update::check_if_due(&app).await;
                    telemetry::send_daily_if_due(&app).await;
                });
            } else {
                show_main_window(app);
            }
        }))
        .setup(move |app| {
            // Setup logging
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Debug)
                        .build(),
                )?;
            }
            
            // Initialize platform
            let platform = create_platform()
                .expect("Failed to create platform backend");
            
            // Create keyboard manager
            let keyboard_manager = Arc::new(KeyboardManager::new(platform));
            keyboard_manager.initialize()
                .expect("Failed to initialize keyboard manager");
            
            // Create hotkey manager
            let hotkey_manager = Arc::new(HotkeyManager::new());
            
            // Store in app state
            app.manage(keyboard_manager.clone() as AppState);
            app.manage(hotkey_manager.clone());
            app.manage(commands::TryoutState::default());
            
            // Setup plugins
            app.handle().plugin(tauri_plugin_opener::init())?;
            app.handle().plugin(tauri_plugin_dialog::init())?;
            app.handle().plugin(tauri_plugin_autostart::init(
                tauri_plugin_autostart::MacosLauncher::LaunchAgent,
                None,
            ))?;
            
            // Check and disable autostart if it was previously enabled
            {
                use tauri_plugin_autostart::ManagerExt;
                let autolaunch_manager = app.handle().autolaunch();
                
                // Check if autostart is currently enabled
                match autolaunch_manager.is_enabled() {
                    Ok(true) => {
                        // Autostart is enabled, disable it
                        log::info!("Autostart was previously enabled, disabling it now");
                        if let Err(e) = autolaunch_manager.disable() {
                            log::error!("Failed to disable autostart: {}", e);
                        } else {
                            log::info!("Successfully disabled autostart");
                        }
                    }
                    Ok(false) => {
                        log::info!("Autostart is already disabled");
                    }
                    Err(e) => {
                        log::warn!("Failed to check autostart status: {}", e);
                    }
                }
                
                // Also update the config to reflect this change
                if let Ok(mut config) = keyboard_manager.get_platform().load_config() {
                    if config.general.start_with_system {
                        config.general.start_with_system = false;
                        let _ = keyboard_manager.get_platform().save_config(&config);
                    }
                }
            }
            
            // In background mode there's no main window: check, show the update window
            // if there is one, then quit.
            if !background {
                create_main_window(app.handle())?;
            }
            auto_update::start(app.handle(), background);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_platform_info,
            commands::window_backdrop,
            commands::get_keyboards,
            commands::get_active_keyboard,
            commands::set_active_keyboard,
            commands::get_keyboard_layout,
            commands::scan_keyboards,
            commands::import_keyboard,
            commands::remove_keyboard,
            commands::update_hotkey,
            commands::set_keyboard_enabled,
            commands::validate_hotkey,
            commands::check_for_updates,
            commands::restart_app,
            commands::quit_app,
            commands::open_keyboards_folder,
            commands::get_composition_mode_hosts,
            commands::set_composition_mode_hosts,
            commands::get_app_version,
            commands::should_scan_bundled_keyboards,
            commands::get_bundled_keyboards,
            commands::import_bundled_keyboard,
            commands::mark_bundled_keyboards_scanned,
            commands::get_setting,
            commands::set_setting,
            commands::get_update_remind_after,
            commands::set_update_remind_after,
            commands::run_command,
            commands::add_composition_mode_host,
            commands::remove_composition_mode_host,
            commands::get_direct_mode_hosts,
            commands::add_direct_mode_host,
            commands::remove_direct_mode_host,
            commands::get_supported_languages,
            commands::get_enabled_languages,
            commands::search_languages,
            commands::set_enabled_languages,
            commands::apply_language_changes_elevated,
            commands::check_for_update,
            commands::get_auto_update_check,
            commands::set_auto_update_check,
            commands::convert_kms_to_km2,
            commands::validate_kms_file,
            commands::convert_kms_file,
            commands::get_running_apps,
            commands::lookup_apps,
            catalog::get_keyboard_catalog,
            catalog::install_catalog_keyboard,
            catalog::check_keyboard_updates,
            telemetry::get_telemetry,
            telemetry::set_telemetry_enabled,
            telemetry::telemetry_notice_shown,
            commands::compile_kms_preview,
            commands::file_modified_ms,
            commands::install_kms,
            commands::create_kms_template,
            commands::tryout_start,
            commands::tryout_start_kms,
            commands::tryout_key,
            commands::tryout_reset,
            commands::tryout_stop,
            commands::get_keyboards_folder,
            commands::open_linux_keyboard_settings,
            commands::restart_ibus,
            #[cfg(target_os = "macos")]
            imk_installer::check_imk_status,
            #[cfg(target_os = "macos")]
            imk_installer::install_imk_bundle,
            #[cfg(target_os = "macos")]
            imk_installer::uninstall_imk_bundle,
            #[cfg(target_os = "macos")]
            imk_installer::open_input_sources_settings,
            #[cfg(target_os = "macos")]
            imk_installer::input_method_has_accessibility,
            #[cfg(target_os = "macos")]
            imk_installer::open_accessibility_settings,
            #[cfg(target_os = "macos")]
            imk_installer::secure_input_holder,
            commands::get_cycle_hotkeys,
            commands::set_cycle_hotkey,
            commands::get_show_switch_notice,
            commands::set_show_switch_notice,
            #[cfg(target_os = "macos")]
            imk_installer::request_accessibility,
            legacy_keymagic::find_legacy_keymagic,
            legacy_keymagic::remove_legacy_keymagic,
            #[cfg(target_os = "linux")]
            ibus_config::get_ibus_config,
            #[cfg(target_os = "linux")]
            ibus_config::check_ibus_installed,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    // Must be set before the event loop starts: setup runs only once the app has
    // finished launching, by which time it has already taken a place in the Dock.
    #[cfg(target_os = "macos")]
    if background {
        app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    }

    app.run(|_, _| {});
}

/// Creates the main window from its entry in tauri.conf.json, where it is set not to
/// open by itself so a background update check can run without it.
fn create_main_window(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .expect("tauri.conf.json has no main window");
    // The bundle starts without a Dock icon (LSUIElement) so a background check shows
    // none; the main window brings it back, along with the menu bar.
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Regular)?;
    let window = WebviewWindowBuilder::from_config(app, &config)?.build()?;
    #[cfg(target_os = "windows")]
    commands::apply_window_backdrop(&window);
    let _ = window.set_focus();
    Ok(window)
}

/// Brings the main window forward, opening it if the configurator was started for a
/// background update check.
fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    if let Err(e) = create_main_window(app) {
        log::error!("Couldn't open the main window: {}", e);
    }
}

/// Update language profiles when running with elevated privileges
#[cfg(target_os = "windows")]
pub fn update_languages_elevated(languages_str: &str) -> anyhow::Result<()> {
    use anyhow::anyhow;
    
    // Parse comma-separated language codes
    let languages: Vec<String> = languages_str
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    
    if languages.is_empty() {
        return Err(anyhow!("No languages provided"));
    }
    
    // Update the language profiles
    crate::language_profiles::update_language_profiles(&languages)
        .map_err(|e| anyhow!("Failed to update language profiles: {}", e))
}

#[cfg(not(target_os = "windows"))]
pub fn update_languages_elevated(_languages_str: &str) -> anyhow::Result<()> {
    Ok(())
}

