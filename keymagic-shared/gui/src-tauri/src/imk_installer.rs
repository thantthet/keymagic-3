use std::path::{Path, PathBuf};
use std::process::Command;
use std::fs;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[derive(Debug, Serialize, Deserialize)]
pub struct InstallResult {
    pub success: bool,
    pub message: String,
    pub requires_logout: bool,
    pub already_enabled: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct IMKInfo {
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub needs_update: bool,
    pub enabled_in_system: bool,
}

/// Get the path to the IMK bundle in the user's Input Methods directory
fn get_user_imk_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".to_string());
    PathBuf::from(home)
        .join("Library")
        .join("Input Methods")
        .join("KeyMagic3-Server.app")
}

/// Get the path to the embedded IMK bundle in the app's resources
fn get_embedded_imk_path(app: &AppHandle) -> Result<PathBuf, String> {
    let resource_path = app
        .path()
        .resolve("KeyMagic3-Server.app", tauri::path::BaseDirectory::Resource)
        .map_err(|e| format!("Failed to resolve IMK bundle resource: {}", e))?;
    
    Ok(resource_path)
}

/// Read version from IMK bundle's Info.plist
fn read_bundle_version(bundle_path: &Path) -> Option<String> {
    let plist_path = bundle_path.join("Contents").join("Info.plist");
    
    // Use PlistBuddy to read version
    let output = Command::new("/usr/libexec/PlistBuddy")
        .args(&[
            "-c",
            "Print :CFBundleShortVersionString",
            plist_path.to_str()?,
        ])
        .output()
        .ok()?;
    
    if output.status.success() {
        String::from_utf8(output.stdout)
            .ok()
            .map(|s| s.trim().to_string())
    } else {
        None
    }
}

/// Check if IMK bundle is installed and get its info
#[tauri::command]
pub fn check_imk_status(app: AppHandle) -> Result<IMKInfo, String> {
    let user_imk_path = get_user_imk_path();
    
    if !user_imk_path.exists() {
        return Ok(IMKInfo {
            installed: false,
            path: None,
            version: None,
            needs_update: false,
            enabled_in_system: false,
        });
    }
    
    let installed_version = read_bundle_version(&user_imk_path);
    
    // Check if embedded bundle exists and if update is needed
    let needs_update = if let Ok(embedded_imk_path) = get_embedded_imk_path(&app) {
        if embedded_imk_path.exists() {
            if let Some(embedded_version) = read_bundle_version(&embedded_imk_path) {
                match &installed_version {
                    Some(installed) => compare_versions(installed, &embedded_version) < 0,
                    None => true, // If we can't read installed version, assume update is needed
                }
            } else {
                false // Can't read embedded version, assume no update needed
            }
        } else {
            false // No embedded bundle, so no update available
        }
    } else {
        false // Can't resolve embedded path, assume no update
    };
    
    let enabled_in_system = is_keymagic_enabled();
    
    Ok(IMKInfo {
        installed: true,
        path: Some(user_imk_path.to_string_lossy().to_string()),
        version: installed_version,
        needs_update,
        enabled_in_system,
    })
}

/// Compare semantic versions (returns -1 if v1 < v2, 0 if equal, 1 if v1 > v2)
fn compare_versions(v1: &str, v2: &str) -> i32 {
    let v1_parts: Vec<u32> = v1
        .split('.')
        .filter_map(|s| s.parse().ok())
        .collect();
    let v2_parts: Vec<u32> = v2
        .split('.')
        .filter_map(|s| s.parse().ok())
        .collect();
    
    for i in 0..std::cmp::max(v1_parts.len(), v2_parts.len()) {
        let p1 = v1_parts.get(i).unwrap_or(&0);
        let p2 = v2_parts.get(i).unwrap_or(&0);
        
        if p1 < p2 {
            return -1;
        } else if p1 > p2 {
            return 1;
        }
    }
    
    0
}

/// Check if KeyMagic is enabled in system input sources
fn is_keymagic_enabled() -> bool {
    // Check com.apple.inputsources (where custom input methods are tracked)
    if let Ok(output) = Command::new("defaults")
        .args(&["read", "com.apple.inputsources"])
        .output()
    {
        if output.status.success() {
            let content = String::from_utf8_lossy(&output.stdout);
            // Check for KeyMagic3 bundle identifier
            return content.contains("org.keymagic.inputmethod.KeyMagic3");
        }
    }
    
    false
}

/// Whether the input method has Accessibility access, which it needs to type with key
/// presses. The input method records it in input-method-status.plist next to the config;
/// false until it has.
#[tauri::command]
pub fn input_method_has_accessibility() -> bool {
    let Some(home) = dirs::home_dir() else { return false };
    let path = home.join("Library/Preferences/net.keymagic/input-method-status.plist");
    plist::Value::from_file(path)
        .ok()
        .and_then(|value| value.into_dictionary())
        .and_then(|dict| dict.get("accessibility").and_then(|v| v.as_boolean()))
        .unwrap_or(false)
}

extern "C" {
    #[link_name = "getuid"]
    fn libc_getuid() -> u32;
}

/// An app that has turned on Secure Keyboard Entry (secure event input), usually for a
/// password field. While any app has it on, macOS greys out every input method that isn't
/// Apple's, KeyMagic included, in all apps.
#[derive(Debug, Serialize)]
pub struct SecureInputHolder {
    pub pid: i32,
    pub name: String,
}

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IORegistryGetRootEntry(main_port: u32) -> u32;
    fn IORegistryEntryCreateCFProperty(entry: u32, key: cocoa::base::id, allocator: *const std::ffi::c_void, options: u32) -> cocoa::base::id;
    fn IOObjectRelease(object: u32) -> i32;
}

/// The app holding secure input, if any. The window server records it for each console user
/// in the I/O Registry (IOConsoleUsers, kCGSSessionSecureInputPID; `ioreg -l` shows it).
/// That record names the app that blocks input methods: the same key read from
/// CGSessionCopyCurrentDictionary named a different, wrong app in testing.
/// The login window holds it while the screen is locked; that's not worth reporting.
#[tauri::command]
pub fn secure_input_holder() -> Option<SecureInputHolder> {
    use cocoa::base::{id, nil};
    use cocoa::foundation::{NSAutoreleasePool, NSString};
    use objc::{class, msg_send, sel, sel_impl};

    unsafe {
        let pool = NSAutoreleasePool::new(nil);
        let result = (|| {
            // A CFArray of CFDictionary, toll-free bridged to NSArray of NSDictionary
            let root = IORegistryGetRootEntry(0);
            if root == 0 {
                return None;
            }
            let users_key = NSString::alloc(nil).init_str("IOConsoleUsers").autorelease();
            let users: id = IORegistryEntryCreateCFProperty(root, users_key, std::ptr::null(), 0);
            IOObjectRelease(root);
            if users == nil {
                return None;
            }
            let uid_key = NSString::alloc(nil).init_str("kCGSSessionUserIDKey").autorelease();
            let pid_key = NSString::alloc(nil).init_str("kCGSSessionSecureInputPID").autorelease();
            let my_uid = libc_getuid();
            let count: usize = msg_send![users, count];
            let mut pid: i32 = 0;
            for i in 0..count {
                let user: id = msg_send![users, objectAtIndex: i];
                let uid: id = msg_send![user, objectForKey: uid_key];
                if uid == nil {
                    continue;
                }
                let uid: u32 = msg_send![uid, unsignedIntValue];
                if uid != my_uid {
                    continue;
                }
                let number: id = msg_send![user, objectForKey: pid_key];
                if number != nil {
                    pid = msg_send![number, intValue];
                }
                break;
            }
            let _: () = msg_send![users, release];
            if pid <= 0 || pid == std::process::id() as i32 {
                return None;
            }

            let app: id = msg_send![class!(NSRunningApplication), runningApplicationWithProcessIdentifier: pid];
            let mut name = String::new();
            let mut bundle = String::new();
            if app != nil {
                let localized: id = msg_send![app, localizedName];
                if localized != nil {
                    name = std::ffi::CStr::from_ptr(localized.UTF8String()).to_string_lossy().into_owned();
                }
                let identifier: id = msg_send![app, bundleIdentifier];
                if identifier != nil {
                    bundle = std::ffi::CStr::from_ptr(identifier.UTF8String()).to_string_lossy().into_owned();
                }
            }
            if bundle == "com.apple.loginwindow" || name == "loginwindow" {
                return None;
            }
            if name.is_empty() {
                // Not an app (a command-line tool, or a process that has quit)
                name = format!("Process {}", pid);
            }
            Some(SecureInputHolder { pid, name })
        })();
        pool.drain();
        result
    }
}

/// Open System Settings at Privacy & Security > Accessibility
#[tauri::command]
pub fn open_accessibility_settings() -> Result<(), String> {
    Command::new("open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        .output()
        .map_err(|e| format!("Failed to open System Settings: {}", e))?;
    Ok(())
}

/// Open System Settings to Input Sources panel
#[tauri::command]
pub fn open_input_sources_settings() -> Result<(), String> {
    // Try modern System Settings first (macOS 13+)
    let result = Command::new("open")
        .args(&[
            "x-apple.systempreferences:com.apple.Keyboard-Settings.extension?Text%20Input"
        ])
        .output();
    
    if result.is_err() || !result.unwrap().status.success() {
        // Fall back to older System Preferences
        Command::new("open")
            .args(&[
                "/System/Library/PreferencePanes/Keyboard.prefPane",
            ])
            .output()
            .map_err(|e| format!("Failed to open System Preferences: {}", e))?;
    }
    
    Ok(())
}

fn input_method_running() -> bool {
    Command::new("pgrep")
        .args(["-f", "Input Methods/KeyMagic3-Server.app"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Starts the input method in the background if it isn't running. macOS only starts it when
/// something first uses KeyMagic, so right after an install it may not be running, and only a
/// running input method sees a request in the config.
async fn start_input_method() {
    if input_method_running() {
        return;
    }
    let _ = Command::new("open")
        .args(["-g", "-j"])
        .arg(get_user_imk_path())
        .output();
    for _ in 0..30 {
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        if input_method_running() {
            break;
        }
    }
    // Let it load the config and start watching it
    tokio::time::sleep(tokio::time::Duration::from_millis(700)).await;
}

/// Asks the input method to show macOS's Accessibility request. It types with key presses, so
/// it needs the access, and the request has to come from it: the access is its own. It shows
/// the request when this value changes, never while the user types, and only if not allowed.
#[tauri::command]
pub async fn request_accessibility(app: AppHandle) -> Result<(), String> {
    start_input_method().await;
    let state = app.state::<crate::commands::AppState>();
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

/// Install or update the IMK bundle
#[tauri::command]
pub async fn install_imk_bundle(app: AppHandle) -> Result<InstallResult, String> {
    let user_imk_path = get_user_imk_path();
    let embedded_imk_path = get_embedded_imk_path(&app)?;
    
    // Check if embedded bundle exists
    if !embedded_imk_path.exists() {
        // For development: if the installed version exists, just report success
        if user_imk_path.exists() {
            return Ok(InstallResult {
                success: true,
                message: "KeyMagic input method is already installed. No embedded bundle found for update.".to_string(),
                requires_logout: false,
                already_enabled: is_keymagic_enabled(),
            });
        } else {
            return Err("No embedded IMK bundle found in the application. Please ensure the app is properly built with the IMK bundle.".to_string());
        }
    }
    
    // Create Input Methods directory if it doesn't exist
    let input_methods_dir = user_imk_path.parent().unwrap();
    if !input_methods_dir.exists() {
        fs::create_dir_all(input_methods_dir)
            .map_err(|e| format!("Failed to create Input Methods directory: {}", e))?;
    }
    
    // Check if we need to remove old version
    if user_imk_path.exists() {
        // First, try to quit the running input method
        let _ = Command::new("osascript")
            .args(&[
                "-e",
                "tell application \"KeyMagic3-Server\" to quit"
            ])
            .output();
        
        // Give it a moment to quit
        tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;
        
        // Remove old bundle
        fs::remove_dir_all(&user_imk_path)
            .map_err(|e| format!("Failed to remove old IMK bundle: {}", e))?;
    }
    
    // Copy new bundle using ditto (preserves all attributes and structure)
    let output = Command::new("ditto")
        .args(&[
            embedded_imk_path.to_str().unwrap(),
            user_imk_path.to_str().unwrap(),
        ])
        .output()
        .map_err(|e| format!("Failed to copy IMK bundle: {}", e))?;
    
    if !output.status.success() {
        return Ok(InstallResult {
            success: false,
            message: format!(
                "Failed to copy IMK bundle: {}",
                String::from_utf8_lossy(&output.stderr)
            ),
            requires_logout: false,
            already_enabled: false,
        });
    }
    
    // Set proper permissions
    let _ = Command::new("chmod")
        .args(&["-R", "755", user_imk_path.to_str().unwrap()])
        .output();
    
    // Check if KeyMagic is already enabled in system
    let already_enabled = is_keymagic_enabled();
    
    // Start the new input method, so it records whether it has Accessibility access (it types
    // with key presses). The app explains and asks only when the user clicks Allow.
    start_input_method().await;

    // Plain text: the windows that show it escape it.
    let message = if already_enabled {
        "The KeyMagic input method is updated and ready to use.".to_string()
    } else {
        "Next, add KeyMagic to your input sources: under Text Input, click Edit…, click +, search for KeyMagic, then click Add.".to_string()
    };
    
    Ok(InstallResult {
        success: true,
        message,
        requires_logout: false,
        already_enabled,
    })
}


/// Uninstall the IMK bundle
#[tauri::command]
pub async fn uninstall_imk_bundle() -> Result<InstallResult, String> {
    let user_imk_path = get_user_imk_path();
    
    if !user_imk_path.exists() {
        return Ok(InstallResult {
            success: true,
            message: "KeyMagic input method is not installed.".to_string(),
            requires_logout: false,
            already_enabled: false,
        });
    }
    
    // First, try to quit the running input method
    let _ = Command::new("osascript")
        .args(&[
            "-e",
            "tell application \"KeyMagic3-Server\" to quit"
        ])
        .output();
    
    // Give it a moment to quit
    tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;
    
    // Remove the bundle
    fs::remove_dir_all(&user_imk_path)
        .map_err(|e| format!("Failed to remove IMK bundle: {}", e))?;
    
    Ok(InstallResult {
        success: true,
        message: "KeyMagic input method uninstalled successfully. You may need to log out and log back in for changes to take full effect.".to_string(),
        requires_logout: true,
        already_enabled: false,
    })
}
#[cfg(test)]
mod secure_input_tests {
    /// Manual check: run with another process holding secure input, e.g. a helper that calls
    /// EnableSecureEventInput(). `cargo test -p keymagic-gui secure_input -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn reports_the_holder() {
        println!("holder: {:?}", super::secure_input_holder());
    }
}
