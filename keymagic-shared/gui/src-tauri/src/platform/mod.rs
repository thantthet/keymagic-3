use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::WindowsBackend as PlatformBackend;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub use linux::LinuxBackend as PlatformBackend;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::MacOSBackend as PlatformBackend;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    pub general: GeneralConfig,
    pub keyboards: KeyboardsConfig,
    #[serde(default)]
    pub composition_mode: CompositionModeConfig,
    #[serde(default)]
    pub direct_mode: DirectModeConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeneralConfig {
    pub start_with_system: bool,
    pub check_for_updates: bool,
    pub last_update_check: Option<String>,
    pub last_scanned_version: Option<String>,
    pub update_remind_after: Option<String>,
    /// Hotkey that switches to the next keyboard; None or "" means off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_keyboard_hotkey: Option<String>,
    /// Hotkey that switches to the previous keyboard; None or "" means off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_keyboard_hotkey: Option<String>,
    /// Show which keyboard KeyMagic switched to (the HUD or bubble).
    #[serde(default = "default_true")]
    pub show_switch_notice: bool,
    /// macOS, no longer used: the old "Type with key presses where needed" setting. Direct mode
    /// now always types with key presses. Kept so older configs still load the same.
    #[serde(default)]
    pub use_key_presses: bool,
    /// macOS: when the app last asked the input method to request Accessibility access (it
    /// shows macOS's request when this changes, never while the user types).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accessibility_requested: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyboardsConfig {
    pub active: Option<String>,
    pub last_used: Vec<String>,
    pub installed: Vec<InstalledKeyboard>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstalledKeyboard {
    pub id: String,
    pub name: String,
    pub filename: String,
    pub hotkey: Option<String>,
    // Missing in hand-written or older configs; an empty hash only makes the
    // bundled-keyboard check treat the file as changed.
    #[serde(default)]
    pub hash: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CompositionModeConfig {
    pub enabled_hosts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DirectModeConfig {
    pub enabled_hosts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlatformInfo {
    pub os: String,
    pub features: PlatformFeatures,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PlatformFeatures {
    pub language_profiles: bool,
    pub composition_mode: bool,
    pub global_hotkeys: bool,
    pub system_tray: bool,
}

pub trait Platform: Send + Sync {
    // Configuration storage
    fn load_config(&self) -> Result<Config>;
    fn save_config(&self, config: &Config) -> Result<()>;
    
    // Keyboard management
    fn get_keyboards_dir(&self) -> PathBuf;
    fn get_keyboard_files(&self) -> Result<Vec<PathBuf>>;
    
    // IME integration
    fn notify_ime_update(&self, keyboard_id: &str) -> Result<()>;
    fn is_ime_running(&self) -> bool;
    fn switch_keyboard(&self, keyboard_id: &str) -> Result<()>;
    
    // System integration
    fn get_config_dir(&self) -> PathBuf;
    fn get_data_dir(&self) -> PathBuf;
    
    // Platform info
    fn get_platform_info(&self) -> PlatformInfo;
    
    // Language profile management
    fn get_enabled_languages(&self) -> Result<Vec<String>> {
        Ok(vec!["en-US".to_string()]) // Default implementation
    }
    
    fn set_enabled_languages(&self, _languages: &[String]) -> Result<()> {
        Ok(()) // Default implementation - no-op
    }
    
    // Settings management
    fn get_setting(&self, _key: &str) -> Result<Option<String>> {
        // Default implementation - can be overridden by platforms
        Ok(None)
    }
    
    fn set_setting(&self, _key: &str, _value: &str) -> Result<()> {
        // Default implementation - can be overridden by platforms
        Ok(())
    }
    
    
    // Bundled keyboards
    fn get_bundled_keyboards_path(&self) -> Option<PathBuf> {
        None // Default: no bundled keyboards
    }
    
    // Hotkey display normalization
    /// Tell running input methods that settings changed. Windows signals its
    /// text service; macOS and Linux watch the config file instead.
    fn notify_settings_changed(&self) -> Result<()> {
        Ok(())
    }

        fn normalize_hotkey_for_display(&self, hotkey: &str) -> String {
        // Default implementation - can be overridden by platforms
        hotkey.to_string()
    }
}

pub fn create_platform() -> Result<Box<dyn Platform>> {
    #[cfg(target_os = "windows")]
    {
        Ok(Box::new(windows::WindowsBackend::new()?))
    }
    
    #[cfg(target_os = "linux")]
    {
        Ok(Box::new(linux::LinuxBackend::new()?))
    }
    
    #[cfg(target_os = "macos")]
    {
        Ok(Box::new(macos::MacOSBackend::new()?))
    }
    
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        Err(anyhow::anyhow!("Unsupported platform"))
    }
}

// Helper function to compare version strings
pub fn compare_versions(current: &str, last: &str) -> bool {
    // Simple version comparison - split by dots and compare numerically
    let current_parts: Vec<u32> = current.split('.')
        .filter_map(|s| s.parse().ok())
        .collect();
    let last_parts: Vec<u32> = last.split('.')
        .filter_map(|s| s.parse().ok())
        .collect();
    
    for i in 0..current_parts.len().max(last_parts.len()) {
        let current_part = current_parts.get(i).unwrap_or(&0);
        let last_part = last_parts.get(i).unwrap_or(&0);
        
        if current_part > last_part {
            return true;
        } else if current_part < last_part {
            return false;
        }
    }
    
    false // Versions are equal
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_version_comparison() {
        // Test basic version comparisons
        assert!(compare_versions("1.0.0", "0.9.9"));
        assert!(compare_versions("2.0.0", "1.9.9"));
        assert!(compare_versions("0.2.0", "0.1.9"));
        assert!(compare_versions("0.0.2", "0.0.1"));
        
        // Test equal versions
        assert!(!compare_versions("1.0.0", "1.0.0"));
        assert!(!compare_versions("0.0.1", "0.0.1"));
        
        // Test lower versions
        assert!(!compare_versions("0.9.9", "1.0.0"));
        assert!(!compare_versions("1.0.0", "2.0.0"));
        
        // Test versions with different number of parts
        assert!(!compare_versions("1.0.0", "1.0")); // Equal versions
        assert!(compare_versions("1.0.1", "1.0")); // 1.0.1 > 1.0
        assert!(!compare_versions("1.0", "1.0.0")); // Equal versions
        assert!(compare_versions("1.1", "1.0.0")); // 1.1 > 1.0.0
    }
}