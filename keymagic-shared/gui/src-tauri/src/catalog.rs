//! The online keyboard catalog: keyboards from the keymagic-keyboards
//! repository that people can install from the app.
//!
//! The catalog lists each keyboard's download link (pinned to a commit) and
//! its sha256. A keyboard is only installed if the downloaded file matches
//! that hash and loads as a valid KM2 file.

use crate::commands::AppState;
use crate::core::KeyboardInfo;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::time::Duration;
use tauri::State;

const CATALOG_URL: &str =
    "https://raw.githubusercontent.com/thantthet/keymagic-keyboards/master/catalog.json";
/// Catalog format this version of the app understands.
const CATALOG_FORMAT: u32 = 1;
/// Keyboards are a few KB; refuse anything absurdly large.
const MAX_KEYBOARD_BYTES: u64 = 2 * 1024 * 1024;
/// Downloads must come from the repository's raw file host.
const ALLOWED_HOST: &str = "raw.githubusercontent.com";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogLanguage {
    pub en: String,
    #[serde(default)]
    pub my: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogKeyboard {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub font: String,
    #[serde(default)]
    pub languages: Vec<String>,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub official: bool,
    pub url: String,
    pub size: u64,
    pub sha256: String,
    /// A data: URL with the keyboard's icon.
    #[serde(default)]
    pub icon: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Catalog {
    format: u32,
    #[serde(default)]
    languages: BTreeMap<String, CatalogLanguage>,
    keyboards: Vec<CatalogKeyboard>,
}

#[derive(Debug, Serialize)]
pub struct CatalogEntry {
    #[serde(flatten)]
    pub keyboard: CatalogKeyboard,
    /// "New", "Installed" or "Update".
    pub status: &'static str,
    /// The installed keyboard this entry matches, if any.
    pub installed_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct CatalogView {
    pub languages: BTreeMap<String, CatalogLanguage>,
    pub keyboards: Vec<CatalogEntry>,
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(format!(
            "KeyMagic/{} ({}/{})",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH
        ))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())
}

async fn fetch_catalog() -> Result<Catalog, String> {
    let response = http_client()?
        .get(CATALOG_URL)
        .send()
        .await
        .map_err(|e| format!("Couldn't reach the keyboard catalog: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("The keyboard catalog isn't available ({}).", response.status()));
    }
    let catalog: Catalog = response
        .json()
        .await
        .map_err(|e| format!("The keyboard catalog couldn't be read: {e}"))?;
    if catalog.format > CATALOG_FORMAT {
        return Err("This keyboard catalog needs a newer version of KeyMagic.".into());
    }
    Ok(catalog)
}

/// How a catalog keyboard relates to the installed ones: the same file is
/// installed, an older or different copy with the same name is installed,
/// or it's new.
fn match_installed(keyboard: &CatalogKeyboard, installed: &[KeyboardInfo]) -> (&'static str, Option<String>) {
    if let Some(same) = installed.iter().find(|k| k.hash.eq_ignore_ascii_case(&keyboard.sha256)) {
        return ("Installed", Some(same.id.clone()));
    }
    if let Some(named) = installed.iter().find(|k| k.name == keyboard.name) {
        return ("Update", Some(named.id.clone()));
    }
    ("New", None)
}

#[tauri::command]
pub async fn get_keyboard_catalog(state: State<'_, AppState>) -> Result<CatalogView, String> {
    let catalog = fetch_catalog().await?;
    let installed = state.get_keyboards();
    let keyboards = catalog
        .keyboards
        .into_iter()
        .map(|keyboard| {
            let (status, installed_id) = match_installed(&keyboard, &installed);
            CatalogEntry { keyboard, status, installed_id }
        })
        .collect();
    Ok(CatalogView { languages: catalog.languages, keyboards })
}

/// Download a catalog keyboard, check it, and install it. An update replaces
/// the installed keyboard's file and keeps its hotkey and settings.
#[tauri::command]
pub async fn install_catalog_keyboard(
    state: State<'_, AppState>,
    keyboard_id: String,
) -> Result<KeyboardInfo, String> {
    // Look the keyboard up again rather than trusting a URL from the page.
    let catalog = fetch_catalog().await?;
    let keyboard = catalog
        .keyboards
        .into_iter()
        .find(|k| k.id == keyboard_id)
        .ok_or_else(|| "That keyboard is no longer in the catalog.".to_string())?;

    let url = reqwest::Url::parse(&keyboard.url).map_err(|e| e.to_string())?;
    if url.scheme() != "https" || url.host_str() != Some(ALLOWED_HOST) {
        return Err("The catalog lists an unexpected download address.".into());
    }
    if keyboard.size > MAX_KEYBOARD_BYTES {
        return Err("This keyboard file is too large.".into());
    }

    let response = http_client()?
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Couldn't download {}: {e}", keyboard.name))?;
    if !response.status().is_success() {
        return Err(format!("Couldn't download {} ({}).", keyboard.name, response.status()));
    }
    let data = response.bytes().await.map_err(|e| e.to_string())?;
    if data.len() as u64 != keyboard.size {
        return Err(format!("{} didn't download completely. Try again.", keyboard.name));
    }
    let hash = format!("{:x}", Sha256::digest(&data));
    if !hash.eq_ignore_ascii_case(&keyboard.sha256) {
        return Err(format!("{} didn't match the catalog's checksum, so it wasn't installed.", keyboard.name));
    }

    // Save it under the catalog's file name, so the installed copy is named
    // after the keyboard, then install it from there.
    let file_name = url_file_name(&keyboard.url).unwrap_or_else(|| format!("{}.km2", keyboard.id));
    let temp_dir = std::env::temp_dir().join(format!("keymagic-catalog-{}", std::process::id()));
    std::fs::create_dir_all(&temp_dir).map_err(|e| e.to_string())?;
    let temp_file = temp_dir.join(&file_name);
    std::fs::write(&temp_file, &data).map_err(|e| e.to_string())?;

    // Both paths load the file first, so a malformed keyboard is refused.
    let installed = state.get_keyboards();
    let result = match match_installed(&keyboard, &installed) {
        ("Update", Some(id)) => state.replace_keyboard_file(&id, &temp_file),
        (_, Some(id)) => state
            .get_keyboard(&id)
            .ok_or_else(|| anyhow::anyhow!("Keyboard not found")),
        _ => state.import_keyboard(&temp_file),
    }
    .map_err(|e| format!("{} couldn't be installed: {e}", keyboard.name));

    let _ = std::fs::remove_dir_all(&temp_dir);
    result
}

/// The decoded last path segment of a download URL, if it names a .km2 file.
fn url_file_name(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let segment = parsed.path_segments()?.next_back()?;
    let decoded = percent_decode(segment);
    let safe = !decoded.is_empty()
        && !decoded.contains(['/', '\\'])
        && !decoded.starts_with('.')
        && decoded.to_ascii_lowercase().ends_with(".km2");
    safe.then_some(decoded)
}

fn percent_decode(input: &str) -> String {
    fn hex(byte: u8) -> Option<u8> {
        (byte as char).to_digit(16).map(|d| d as u8)
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(high << 4 | low);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keyboard(name: &str, sha: &str) -> CatalogKeyboard {
        CatalogKeyboard {
            id: name.to_lowercase(),
            name: name.into(),
            description: String::new(),
            font: String::new(),
            languages: vec![],
            author: String::new(),
            official: false,
            url: String::new(),
            size: 1,
            sha256: sha.into(),
            icon: None,
        }
    }

    fn installed(id: &str, name: &str, hash: &str) -> KeyboardInfo {
        serde_json::from_value(serde_json::json!({
            "id": id, "name": name, "filename": format!("{id}.km2"), "path": format!("/tmp/{id}.km2"),
            "hotkey": null, "hash": hash, "is_active": false, "enabled": true, "icon_data": null
        }))
        .unwrap()
    }

    #[test]
    fn matches_by_hash_then_name() {
        let have = vec![installed("a", "Alpha", "aaa"), installed("b", "Beta", "bbb")];
        assert_eq!(match_installed(&keyboard("Alpha", "AAA"), &have), ("Installed", Some("a".into())));
        assert_eq!(match_installed(&keyboard("Beta", "ccc"), &have), ("Update", Some("b".into())));
        assert_eq!(match_installed(&keyboard("Gamma", "ddd"), &have), ("New", None));
    }

    #[test]
    fn file_name_from_url() {
        assert_eq!(
            url_file_name("https://raw.githubusercontent.com/o/r/abc/Ours/Shan%20Standard%202025.km2").as_deref(),
            Some("Shan Standard 2025.km2")
        );
        assert_eq!(url_file_name("https://raw.githubusercontent.com/o/r/abc/x/..%2F..%2Fevil.km2"), None);
        assert_eq!(url_file_name("https://raw.githubusercontent.com/o/r/abc/readme.md"), None);
    }
}
