use anyhow::{anyhow, Context, Result};
use keymagic_core::{KeyMagicEngine, Km2File, km2::Km2Loader};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::platform::{InstalledKeyboard, Platform};

mod base64_serde {
    use serde::{Deserialize, Deserializer, Serializer};
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    
    pub fn serialize<S>(bytes: &Option<Vec<u8>>, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match bytes {
            Some(b) => serializer.serialize_str(&STANDARD.encode(b)),
            None => serializer.serialize_none(),
        }
    }
    
    pub fn deserialize<'de, D>(deserializer: D) -> Result<Option<Vec<u8>>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let s: Option<String> = Option::deserialize(deserializer)?;
        match s {
            Some(base64_str) => {
                STANDARD.decode(&base64_str)
                    .map(Some)
                    .map_err(serde::de::Error::custom)
            }
            None => Ok(None),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyboardInfo {
    pub id: String,
    pub name: String,
    pub filename: String,
    pub path: PathBuf,
    pub hotkey: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_hotkey: Option<String>,
    pub hash: String,
    pub is_active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", with = "base64_serde")]
    pub icon_data: Option<Vec<u8>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_hotkey: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_display_hotkey: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

pub struct KeyboardManager {
    platform: Box<dyn Platform>,
    keyboards: Arc<Mutex<HashMap<String, KeyboardInfo>>>,
    active_keyboard: Arc<Mutex<Option<String>>>,
    engine: Arc<Mutex<Option<KeyMagicEngine>>>,
}

impl KeyboardManager {
    pub fn new(platform: Box<dyn Platform>) -> Self {
        Self {
            platform,
            keyboards: Arc::new(Mutex::new(HashMap::new())),
            active_keyboard: Arc::new(Mutex::new(None)),
            engine: Arc::new(Mutex::new(None)),
        }
    }
    
    pub fn get_platform(&self) -> &dyn Platform {
        &*self.platform
    }
    
    pub fn get_platform_info(&self) -> crate::platform::PlatformInfo {
        self.platform.get_platform_info()
    }
    
    pub fn get_config(&self) -> crate::platform::Config {
        self.platform.load_config().unwrap_or_else(|_| {
            crate::platform::Config {
                general: crate::platform::GeneralConfig {
                    start_with_system: false,
                    check_for_updates: true,
                    last_update_check: None,
                    last_scanned_version: None,
                    update_remind_after: None,
                    next_keyboard_hotkey: None,
                    previous_keyboard_hotkey: None,
                    show_switch_notice: true,
                    use_key_presses: false,
                    accessibility_requested: None,
                },
                keyboards: crate::platform::KeyboardsConfig {
                    active: None,
                    last_used: vec![],
                    installed: vec![],
                },
                composition_mode: Default::default(),
                direct_mode: Default::default(),
            }
        })
    }
    
    pub fn save_config(&self, config: &crate::platform::Config) -> Result<()> {
        self.platform.save_config(config)
    }
    
    pub fn initialize(&self) -> Result<()> {
        // Load config
        let config = self.platform.load_config()?;
        
        // Load keyboards from config
        let mut keyboards = self.keyboards.lock().unwrap();
        for installed in &config.keyboards.installed {
            let path = self.platform.get_keyboards_dir().join(&installed.filename);
            if path.exists() {
                // Load the keyboard file to get metadata
                let (description, icon_data, default_hotkey) = if let Ok(layout) = self.load_keyboard_file(&path) {
                    let metadata = layout.metadata();
                    (
                        metadata.description().map(|s| s.to_string()),
                        metadata.icon().map(|data| data.to_vec()),
                        metadata.hotkey()
                    )
                } else {
                    (None, None, None)
                };
                
                // Normalize hotkeys for display
                let display_hotkey = installed.hotkey.as_ref()
                    .map(|h| self.platform.normalize_hotkey_for_display(h));
                let default_display_hotkey = default_hotkey.as_ref()
                    .map(|h| self.platform.normalize_hotkey_for_display(h));
                
                keyboards.insert(
                    installed.id.clone(),
                    KeyboardInfo {
                        id: installed.id.clone(),
                        name: installed.name.clone(),
                        filename: installed.filename.clone(),
                        path,
                        hotkey: installed.hotkey.clone(),
                        default_hotkey,
                        hash: installed.hash.clone(),
                        is_active: false,
                        description,
                        icon_data,
                        display_hotkey,
                        default_display_hotkey,
                        enabled: installed.enabled,
                    },
                );
            }
        }
        
        // Set active keyboard (only if it's enabled)
        if let Some(active_id) = config.keyboards.active {
            let is_enabled = keyboards.get(&active_id).map_or(false, |kb| kb.enabled);
            drop(keyboards); // Release lock before calling set_active_keyboard
            if is_enabled {
                self.set_active_keyboard(&active_id)?;
            } else {
                // Active keyboard is disabled, try to find next enabled one
                self.activate_next_enabled_keyboard()?;
            }
        }

        Ok(())
    }
    
    pub fn scan_keyboards(&self) -> Result<Vec<KeyboardInfo>> {
        let keyboard_files = self.platform.get_keyboard_files()?;
        let mut found_keyboards = Vec::new();
        
        for path in keyboard_files {
            if let Ok(layout) = self.load_keyboard_file(&path) {
                let filename = path.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("unknown.km2")
                    .to_string();
                
                let id = path.file_stem()
                    .and_then(|n| n.to_str())
                    .unwrap_or("unknown")
                    .to_string();
                
                let metadata = layout.metadata();
                let name = metadata.name().unwrap_or(id.clone());
                let description = metadata.description().map(|s| s.to_string());
                let icon_data = metadata.icon().map(|data| data.to_vec());
                let default_hotkey = metadata.hotkey();
                let hash = self.calculate_file_hash(&path)?;
                
                // Normalize default hotkey for display
                let default_display_hotkey = default_hotkey.as_ref()
                    .map(|h| self.platform.normalize_hotkey_for_display(h));
                
                found_keyboards.push(KeyboardInfo {
                    id,
                    name,
                    filename,
                    path: path.clone(),
                    hotkey: None,  // User customization, initially None
                    default_hotkey,
                    hash,
                    is_active: false,
                    description,
                    icon_data,
                    display_hotkey: None,  // No custom hotkey initially
                    default_display_hotkey,
                    enabled: true,
                });
            }
        }
        
        Ok(found_keyboards)
    }
    
    pub fn add_keyboard(&self, keyboard_info: KeyboardInfo) -> Result<()> {
        let mut keyboards = self.keyboards.lock().unwrap();
        keyboards.insert(keyboard_info.id.clone(), keyboard_info.clone());
        drop(keyboards);
        
        // Update config
        self.save_keyboards_to_config()?;
        
        Ok(())
    }
    
    pub fn remove_keyboard(&self, keyboard_id: &str) -> Result<()> {
        let mut keyboards = self.keyboards.lock().unwrap();
        keyboards.remove(keyboard_id);
        drop(keyboards);
        
        // If this was the active keyboard, clear it
        let mut active = self.active_keyboard.lock().unwrap();
        if active.as_ref() == Some(&keyboard_id.to_string()) {
            *active = None;
            *self.engine.lock().unwrap() = None;
        }
        drop(active);
        
        // Update config
        self.save_keyboards_to_config()?;
        
        Ok(())
    }
    
    pub fn set_active_keyboard(&self, keyboard_id: &str) -> Result<()> {
        let keyboards = self.keyboards.lock().unwrap();

        if let Some(keyboard_info) = keyboards.get(keyboard_id) {
            if !keyboard_info.enabled {
                return Err(anyhow!("Cannot activate disabled keyboard: {}", keyboard_id));
            }
            let layout = self.load_keyboard_file(&keyboard_info.path)?;
            
            // Update engine
            let mut engine_lock = self.engine.lock().unwrap();
            *engine_lock = Some(KeyMagicEngine::new(layout)?);
            drop(engine_lock);
            
            // Update active keyboard
            let mut active = self.active_keyboard.lock().unwrap();
            *active = Some(keyboard_id.to_string());
            drop(active);
            
            // Update is_active flag
            drop(keyboards);
            self.update_active_flags(keyboard_id)?;
            
            // Notify platform
            self.platform.switch_keyboard(keyboard_id)?;
            
            // Update config
            self.save_keyboards_to_config()?;
            
            Ok(())
        } else {
            Err(anyhow::anyhow!("Keyboard not found: {}", keyboard_id))
        }
    }
    
    pub fn get_active_keyboard(&self) -> Option<String> {
        self.active_keyboard.lock().unwrap().clone()
    }
    
    pub fn get_keyboards(&self) -> Vec<KeyboardInfo> {
        self.keyboards.lock().unwrap().values().cloned().collect()
    }
    
    pub fn get_keyboard(&self, keyboard_id: &str) -> Option<KeyboardInfo> {
        self.keyboards.lock().unwrap().get(keyboard_id).cloned()
    }
    
    pub fn get_keyboard_by_name(&self, name: &str) -> Option<KeyboardInfo> {
        self.keyboards.lock().unwrap()
            .values()
            .find(|kb| kb.name == name)
            .cloned()
    }
    
    pub fn get_engine(&self) -> Arc<Mutex<Option<KeyMagicEngine>>> {
        self.engine.clone()
    }
    
    pub fn update_hotkey(&self, keyboard_id: &str, hotkey: Option<String>) -> Result<()> {
        let mut keyboards = self.keyboards.lock().unwrap();
        if let Some(keyboard) = keyboards.get_mut(keyboard_id) {
            // Update hotkey and its normalized display version
            keyboard.hotkey = hotkey.clone();
            keyboard.display_hotkey = hotkey.as_ref()
                .map(|h| self.platform.normalize_hotkey_for_display(h));
        }
        drop(keyboards);
        
        self.save_keyboards_to_config()?;
        Ok(())
    }
    
    /// Replace an installed keyboard's file with a newly compiled one, keeping
    /// its id, hotkey, enabled state and whether it is in use.
    pub fn replace_keyboard_file(&self, keyboard_id: &str, new_file: &Path) -> Result<KeyboardInfo> {
        let layout = self.load_keyboard_file(new_file)?;
        let dest = self
            .get_keyboard(keyboard_id)
            .ok_or_else(|| anyhow!("Keyboard not found: {}", keyboard_id))?
            .path;
        fs::copy(new_file, &dest)?;
        let hash = self.calculate_file_hash(&dest)?;

        let metadata = layout.metadata();
        let default_hotkey = metadata.hotkey();
        let mut keyboards = self.keyboards.lock().unwrap();
        let keyboard = keyboards
            .get_mut(keyboard_id)
            .ok_or_else(|| anyhow!("Keyboard not found: {}", keyboard_id))?;
        if let Some(name) = metadata.name() {
            keyboard.name = name;
        }
        keyboard.description = metadata.description();
        keyboard.icon_data = metadata.icon().map(|data| data.to_vec());
        keyboard.default_display_hotkey = default_hotkey
            .as_ref()
            .map(|h| self.platform.normalize_hotkey_for_display(h));
        keyboard.default_hotkey = default_hotkey;
        keyboard.hash = hash;
        let updated = keyboard.clone();
        drop(keyboards);

        self.save_keyboards_to_config()?;

        if self.get_active_keyboard().as_deref() == Some(keyboard_id) {
            *self.engine.lock().unwrap() = Some(KeyMagicEngine::new(layout)?);
        }
        let _ = self.platform.notify_ime_update(keyboard_id);
        Ok(updated)
    }

    pub fn import_keyboard(&self, file_path: &Path) -> Result<KeyboardInfo> {
        // Load the keyboard to validate it
        let layout = self.load_keyboard_file(file_path)?;
        
        // Generate keyboard info
        let original_filename = file_path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("unknown.km2")
            .to_string();
        
        let original_id = file_path.file_stem()
            .and_then(|n| n.to_str())
            .unwrap_or("unknown")
            .to_string();
        
        let metadata = layout.metadata();
        let name = metadata.name().unwrap_or(original_id.clone());
        let description = metadata.description().map(|s| s.to_string());
        let icon_data = metadata.icon().map(|data| data.to_vec());
        let default_hotkey = metadata.hotkey();
        let hash = self.calculate_file_hash(file_path)?;
        
        // Generate unique ID and filename if a file with same name exists
        let keyboards_dir = self.platform.get_keyboards_dir();
        let mut final_id = original_id.clone();
        let mut final_filename = original_filename.clone();
        let mut dest_path = keyboards_dir.join(&final_filename);
        
        if dest_path.exists() && dest_path != file_path {
            // Generate a unique ID using timestamp and random component
            use std::time::{SystemTime, UNIX_EPOCH};
            let timestamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            
            // Simple random number (not cryptographically secure, but sufficient for this use case)
            let random_part = std::process::id() ^ (timestamp as u32);
            
            final_id = format!("{}_{:x}_{}", original_id, random_part, timestamp % 1000);
            final_filename = format!("{}_{:x}_{}.km2", 
                original_id, random_part, timestamp % 1000);
            dest_path = keyboards_dir.join(&final_filename);
            
            // In the unlikely event this still exists, add a counter
            let mut counter = 1;
            while dest_path.exists() && counter < 100 {
                final_id = format!("{}_{}_{:x}_{}", original_id, counter, random_part, timestamp % 1000);
                final_filename = format!("{}_{}_{:x}_{}.km2", 
                    original_id, counter, random_part, timestamp % 1000);
                dest_path = keyboards_dir.join(&final_filename);
                counter += 1;
            }
            
            if dest_path.exists() {
                return Err(anyhow!("Unable to generate unique keyboard filename"));
            }
        }
        
        // Copy to keyboards directory
        if dest_path != file_path {
            fs::create_dir_all(dest_path.parent().unwrap())?;
            fs::copy(file_path, &dest_path)?;
        }
        
        // Normalize default hotkey for display
        let default_display_hotkey = default_hotkey.as_ref()
            .map(|h| self.platform.normalize_hotkey_for_display(h));
        
        let keyboard_info = KeyboardInfo {
            id: final_id.clone(),
            name,
            filename: final_filename,
            path: dest_path,
            hotkey: None,  // User customization, initially None
            default_hotkey,
            hash,
            is_active: false,
            description,
            icon_data,
            display_hotkey: None,  // No custom hotkey initially
            default_display_hotkey,
            enabled: true,
        };
        
        // Add to manager
        self.add_keyboard(keyboard_info.clone())?;
        
        Ok(keyboard_info)
    }
    
    pub fn load_keyboard_file(&self, path: &Path) -> Result<Km2File> {
        let data = fs::read(path)
            .context("Failed to read keyboard file")?;
        
        Km2Loader::load(&data)
            .context("Failed to parse keyboard file")
    }
    
    pub fn calculate_file_hash(&self, path: &Path) -> Result<String> {
        use std::io::Read;
        use sha2::{Sha256, Digest};
        
        let mut file = fs::File::open(path)?;
        let mut hasher = Sha256::new();
        let mut buffer = [0; 8192];
        
        loop {
            let bytes_read = file.read(&mut buffer)?;
            if bytes_read == 0 {
                break;
            }
            hasher.update(&buffer[..bytes_read]);
        }
        
        Ok(format!("{:x}", hasher.finalize()))
    }
    
    fn update_active_flags(&self, active_id: &str) -> Result<()> {
        let mut keyboards = self.keyboards.lock().unwrap();
        for (id, keyboard) in keyboards.iter_mut() {
            keyboard.is_active = id == active_id;
        }
        Ok(())
    }
    
    pub fn set_keyboard_enabled(&self, keyboard_id: &str, enabled: bool) -> Result<()> {
        {
            let mut keyboards = self.keyboards.lock().unwrap();
            if let Some(keyboard) = keyboards.get_mut(keyboard_id) {
                keyboard.enabled = enabled;
            } else {
                return Err(anyhow!("Keyboard not found: {}", keyboard_id));
            }
        }

        // If disabling the currently active keyboard, switch to next enabled one
        if !enabled {
            let active = self.active_keyboard.lock().unwrap().clone();
            if active.as_deref() == Some(keyboard_id) {
                self.activate_next_enabled_keyboard()?;
            }
        }

        self.save_keyboards_to_config()?;
        Ok(())
    }

    fn activate_next_enabled_keyboard(&self) -> Result<()> {
        let keyboards = self.keyboards.lock().unwrap();
        let next = keyboards.values().find(|kb| kb.enabled).map(|kb| kb.id.clone());
        drop(keyboards);

        if let Some(next_id) = next {
            self.set_active_keyboard(&next_id)?;
        } else {
            // No enabled keyboards, clear active
            *self.active_keyboard.lock().unwrap() = None;
            *self.engine.lock().unwrap() = None;
            self.save_keyboards_to_config()?;
        }
        Ok(())
    }

    fn save_keyboards_to_config(&self) -> Result<()> {
        let mut config = self.platform.load_config()?;
        
        // Update active keyboard
        config.keyboards.active = self.active_keyboard.lock().unwrap().clone();
        
        // Update installed keyboards
        let keyboards = self.keyboards.lock().unwrap();
        config.keyboards.installed = keyboards
            .values()
            .map(|kb| InstalledKeyboard {
                id: kb.id.clone(),
                name: kb.name.clone(),
                filename: kb.filename.clone(),
                hotkey: kb.hotkey.clone(),
                hash: kb.hash.clone(),
                enabled: kb.enabled,
            })
            .collect();
        // Keep a stable order, by name like the keyboard list, so input
        // method menus and next/previous switching follow it.
        config.keyboards.installed.sort_by_key(|kb| (kb.name.to_lowercase(), kb.id.clone()));
        
        self.platform.save_config(&config)?;
        Ok(())
    }
}