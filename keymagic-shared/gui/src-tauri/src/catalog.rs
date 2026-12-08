//! The online keyboard catalog: keyboards from the keymagic-keyboards
//! repository that people can install from the app.
//!
//! The catalog lists each keyboard's download link (pinned to a commit) and
//! its sha256. A keyboard is only installed if the downloaded file matches
//! that hash and loads as a valid KM2 file.
//!
//! Keyboards installed from the catalog are recorded in `catalog-installs.json`
//! in the data folder: which catalog keyboard each one came from and the hash
//! of the file installed. That tells a newer catalog version ("Update") apart
//! from a copy the person changed or got elsewhere ("Replace"), and still finds
//! the keyboard when an update renames it. It's a file of its own because the
//! input methods rewrite the main config and drop fields they don't know.

use crate::commands::AppState;
use crate::core::KeyboardInfo;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::PathBuf;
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
    /// "New", "Installed", "Update" (a newer catalog version of a keyboard
    /// installed from the catalog) or "Replace" (a different copy is installed).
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
    let body = crate::http_cache::get(&http_client()?, CATALOG_URL, "catalog")
        .await
        .map_err(|e| match e.downcast_ref::<reqwest::Error>() {
            Some(e) => format!("Couldn't reach the keyboard catalog: {e}"),
            None => format!("The keyboard catalog isn't available ({e})."),
        })?;
    let catalog: Catalog = serde_json::from_slice(&body)
        .map_err(|e| format!("The keyboard catalog couldn't be read: {e}"))?;
    if catalog.format > CATALOG_FORMAT {
        return Err("This keyboard catalog needs a newer version of KeyMagic.".into());
    }
    Ok(catalog)
}

/// Where an installed keyboard came from in the catalog.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct CatalogSource {
    catalog_id: String,
    /// The hash of the file that was installed.
    sha256: String,
}

/// Installed keyboard id -> where it came from.
type Sources = BTreeMap<String, CatalogSource>;

fn sources_path(state: &AppState) -> PathBuf {
    state.get_platform().get_data_dir().join("catalog-installs.json")
}

fn load_sources(state: &AppState) -> Sources {
    std::fs::read(sources_path(state))
        .ok()
        .and_then(|data| serde_json::from_slice(&data).ok())
        .unwrap_or_default()
}

fn save_sources(state: &AppState, sources: &Sources) {
    let path = sources_path(state);
    let result = path
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|_| std::fs::write(&path, serde_json::to_vec_pretty(sources).unwrap_or_default()));
    if let Err(e) = result {
        log::warn!("Couldn't save {}: {}", path.display(), e);
    }
}

/// Installed keyboard id -> the catalog keyboard it came from.
pub fn installed_catalog_ids(state: &AppState) -> BTreeMap<String, String> {
    load_sources(state).into_iter().map(|(id, source)| (id, source.catalog_id)).collect()
}

/// Link installed keyboards that are exactly a catalog file, so the daily
/// telemetry ping can name them. Errors (no internet) are ignored.
pub async fn refresh_links(state: &AppState) {
    if let Ok(catalog) = fetch_catalog().await {
        match_catalog(state, catalog.keyboards);
    }
}

/// Report a catalog install, or why one failed.
async fn track_install(state: &AppState, keyboard_id: &str, outcome: &str) {
    let mut props = serde_json::Map::new();
    props.insert("keyboard".into(), serde_json::json!(keyboard_id));
    props.insert("outcome".into(), serde_json::json!(outcome));
    crate::telemetry::track(state, "catalog_install", props).await;
}

/// An installed keyboard as the catalog sees it.
#[derive(Debug, Clone)]
struct Installed {
    id: String,
    name: String,
    /// The hash of the file as it is now.
    hash: String,
}

/// The installed keyboards, hashing each file again: the config's hash is
/// from when it was installed, and the file may have changed since.
fn installed_keyboards(state: &AppState) -> Vec<Installed> {
    state
        .get_keyboards()
        .into_iter()
        .map(|kb| Installed {
            hash: state.calculate_file_hash(&kb.path).unwrap_or(kb.hash),
            id: kb.id,
            name: kb.name,
        })
        .collect()
}

/// How a catalog keyboard relates to the installed ones:
/// - "Installed": the same file is installed.
/// - "Update": it was installed from the catalog, hasn't changed since, and
///   the catalog now has a different version.
/// - "Replace": a different copy is installed (by name, or one installed from
///   the catalog and changed since).
/// - "New": none of these.
fn match_installed(
    keyboard: &CatalogKeyboard,
    installed: &[Installed],
    sources: &Sources,
) -> (&'static str, Option<String>) {
    if let Some(same) = installed.iter().find(|k| k.hash.eq_ignore_ascii_case(&keyboard.sha256)) {
        return ("Installed", Some(same.id.clone()));
    }
    let linked = installed.iter().find_map(|k| {
        let source = sources.get(&k.id)?;
        (source.catalog_id == keyboard.id).then_some((k, source))
    });
    if let Some((k, source)) = linked {
        let unchanged = k.hash.eq_ignore_ascii_case(&source.sha256);
        return (if unchanged { "Update" } else { "Replace" }, Some(k.id.clone()));
    }
    if let Some(named) = installed.iter().find(|k| k.name == keyboard.name) {
        return ("Replace", Some(named.id.clone()));
    }
    ("New", None)
}

/// Match every catalog keyboard against the installed ones. Keyboards that
/// are exactly a catalog file get linked to it (those installed before this
/// was recorded, or bundled with the app), and records of removed keyboards
/// are dropped.
fn match_catalog(state: &AppState, catalog: Vec<CatalogKeyboard>) -> Vec<CatalogEntry> {
    let installed = installed_keyboards(state);
    let mut sources = load_sources(state);
    let before = sources.clone();
    sources.retain(|id, _| installed.iter().any(|k| &k.id == id));

    let entries: Vec<CatalogEntry> = catalog
        .into_iter()
        .map(|keyboard| {
            let (status, installed_id) = match_installed(&keyboard, &installed, &sources);
            CatalogEntry { keyboard, status, installed_id }
        })
        .collect();
    for entry in &entries {
        if let ("Installed", Some(id)) = (entry.status, &entry.installed_id) {
            sources.entry(id.clone()).or_insert_with(|| CatalogSource {
                catalog_id: entry.keyboard.id.clone(),
                sha256: entry.keyboard.sha256.to_lowercase(),
            });
        }
    }
    if sources != before {
        save_sources(state, &sources);
    }
    entries
}

#[tauri::command]
pub async fn get_keyboard_catalog(state: State<'_, AppState>) -> Result<CatalogView, String> {
    let catalog = fetch_catalog().await?;
    let keyboards = match_catalog(&state, catalog.keyboards);
    Ok(CatalogView { languages: catalog.languages, keyboards })
}

/// A newer catalog version of an installed keyboard.
#[derive(Debug, Serialize)]
pub struct KeyboardUpdate {
    /// The catalog keyboard, for install_catalog_keyboard.
    pub id: String,
    pub installed_id: String,
    /// The installed keyboard's name.
    pub name: String,
}

/// The installed keyboards that have a newer version in the catalog: those
/// installed from it and not changed since.
#[tauri::command]
pub async fn check_keyboard_updates(state: State<'_, AppState>) -> Result<Vec<KeyboardUpdate>, String> {
    let catalog = fetch_catalog().await?;
    let names: BTreeMap<String, String> =
        state.get_keyboards().into_iter().map(|kb| (kb.id, kb.name)).collect();
    Ok(match_catalog(&state, catalog.keyboards)
        .into_iter()
        .filter(|entry| entry.status == "Update")
        .filter_map(|entry| {
            let installed_id = entry.installed_id?;
            Some(KeyboardUpdate {
                id: entry.keyboard.id,
                name: names.get(&installed_id).cloned().unwrap_or(entry.keyboard.name),
                installed_id,
            })
        })
        .collect())
}

/// Download a catalog keyboard, check it, and install it. An update replaces
/// the installed keyboard's file and keeps its hotkey and settings.
#[tauri::command]
pub async fn install_catalog_keyboard(
    state: State<'_, AppState>,
    keyboard_id: String,
) -> Result<KeyboardInfo, String> {
    let (result, outcome) = install(&state, &keyboard_id).await;
    track_install(&state, &keyboard_id, outcome).await;
    result
}

/// Install a catalog keyboard. The outcome says what happened, for telemetry:
/// "new", "update", "replace" or "reinstall", or where it failed.
async fn install(state: &AppState, keyboard_id: &str) -> (Result<KeyboardInfo, String>, &'static str) {
    match install_steps(state, keyboard_id).await {
        Ok((info, outcome)) => (Ok(info), outcome),
        Err((e, stage)) => (Err(e), stage),
    }
}

async fn install_steps(
    state: &AppState,
    keyboard_id: &str,
) -> Result<(KeyboardInfo, &'static str), (String, &'static str)> {
    // Look the keyboard up again rather than trusting a URL from the page.
    let catalog = fetch_catalog().await.map_err(|e| (e, "failed_catalog"))?;
    let keyboard = catalog
        .keyboards
        .into_iter()
        .find(|k| k.id == keyboard_id)
        .ok_or_else(|| ("That keyboard is no longer in the catalog.".to_string(), "failed_missing"))?;

    let url = reqwest::Url::parse(&keyboard.url).map_err(|e| (e.to_string(), "failed_url"))?;
    if url.scheme() != "https" || url.host_str() != Some(ALLOWED_HOST) {
        return Err(("The catalog lists an unexpected download address.".into(), "failed_url"));
    }
    if keyboard.size > MAX_KEYBOARD_BYTES {
        return Err(("This keyboard file is too large.".into(), "failed_size"));
    }

    let download = |e: String| (e, "failed_download");
    let response = http_client()
        .map_err(download)?
        .get(url)
        .send()
        .await
        .map_err(|e| download(format!("Couldn't download {}: {e}", keyboard.name)))?;
    if !response.status().is_success() {
        return Err(download(format!("Couldn't download {} ({}).", keyboard.name, response.status())));
    }
    let data = response.bytes().await.map_err(|e| download(e.to_string()))?;
    if data.len() as u64 != keyboard.size {
        return Err(download(format!("{} didn't download completely. Try again.", keyboard.name)));
    }
    let hash = format!("{:x}", Sha256::digest(&data));
    if !hash.eq_ignore_ascii_case(&keyboard.sha256) {
        return Err((
            format!("{} didn't match the catalog's checksum, so it wasn't installed.", keyboard.name),
            "failed_checksum",
        ));
    }

    // Save it under the catalog's file name, so the installed copy is named
    // after the keyboard, then install it from there.
    let save_error = |e: std::io::Error| (e.to_string(), "failed_save");
    let file_name = url_file_name(&keyboard.url).unwrap_or_else(|| format!("{}.km2", keyboard.id));
    let temp_dir = std::env::temp_dir().join(format!("keymagic-catalog-{}", std::process::id()));
    std::fs::create_dir_all(&temp_dir).map_err(save_error)?;
    let temp_file = temp_dir.join(&file_name);
    std::fs::write(&temp_file, &data).map_err(save_error)?;

    // Both paths load the file first, so a malformed keyboard is refused.
    let installed = installed_keyboards(state);
    let mut sources = load_sources(state);
    let (status, matched) = match_installed(&keyboard, &installed, &sources);
    let (result, outcome) = match (status, matched) {
        ("Update", Some(id)) => (state.replace_keyboard_file(&id, &temp_file), "update"),
        ("Replace", Some(id)) => (state.replace_keyboard_file(&id, &temp_file), "replace"),
        (_, Some(id)) => (
            state.get_keyboard(&id).ok_or_else(|| anyhow::anyhow!("Keyboard not found")),
            "reinstall",
        ),
        _ => (state.import_keyboard(&temp_file), "new"),
    };
    let _ = std::fs::remove_dir_all(&temp_dir);
    let info = result.map_err(|e| (format!("{} couldn't be installed: {e}", keyboard.name), "failed_load"))?;

    sources.insert(info.id.clone(), CatalogSource { catalog_id: keyboard.id.clone(), sha256: hash });
    save_sources(state, &sources);
    Ok((info, outcome))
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

    fn installed(id: &str, name: &str, hash: &str) -> Installed {
        Installed { id: id.into(), name: name.into(), hash: hash.into() }
    }

    fn source(catalog_id: &str, sha: &str) -> CatalogSource {
        CatalogSource { catalog_id: catalog_id.into(), sha256: sha.into() }
    }

    #[test]
    fn matches_by_hash_then_name() {
        let have = vec![installed("a", "Alpha", "aaa"), installed("b", "Beta", "bbb")];
        let none = Sources::new();
        assert_eq!(match_installed(&keyboard("Alpha", "AAA"), &have, &none), ("Installed", Some("a".into())));
        assert_eq!(match_installed(&keyboard("Beta", "ccc"), &have, &none), ("Replace", Some("b".into())));
        assert_eq!(match_installed(&keyboard("Gamma", "ddd"), &have, &none), ("New", None));
    }

    #[test]
    fn catalog_installs_get_updates() {
        // Installed from the catalog as "beta"; the catalog has a newer file
        // and has renamed it.
        let have = vec![installed("Beta_kb", "Beta", "old")];
        let sources = Sources::from([("Beta_kb".to_string(), source("beta", "old"))]);
        let mut renamed = keyboard("Beta Two", "new");
        renamed.id = "beta".into();
        assert_eq!(match_installed(&renamed, &have, &sources), ("Update", Some("Beta_kb".into())));

        // Changed since it was installed: offer to replace, not update.
        let changed = vec![installed("Beta_kb", "Beta", "edited")];
        assert_eq!(match_installed(&renamed, &changed, &sources), ("Replace", Some("Beta_kb".into())));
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

