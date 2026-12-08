//! Conditional downloads for the small JSON files the app checks often (the
//! keyboard catalog and the update manifest).
//!
//! The last response is kept in the cache folder with its ETag and
//! Last-Modified. The next request sends them back, and a "304 Not Modified"
//! reuses the kept copy instead of downloading the file again.

use anyhow::{anyhow, Result};
use reqwest::header::{ETAG, IF_MODIFIED_SINCE, IF_NONE_MATCH, LAST_MODIFIED};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Default, Serialize, Deserialize)]
struct Validators {
    url: String,
    etag: Option<String>,
    last_modified: Option<String>,
}

fn cache_dir() -> Option<PathBuf> {
    Some(dirs::cache_dir()?.join("KeyMagic").join("http"))
}

/// The kept copy of `url` under `name`, if it's for the same URL and complete.
fn load(name: &str, url: &str) -> Option<(Validators, Vec<u8>)> {
    let dir = cache_dir()?;
    let validators: Validators =
        serde_json::from_slice(&std::fs::read(dir.join(format!("{name}.meta.json"))).ok()?).ok()?;
    if validators.url != url {
        return None;
    }
    let body = std::fs::read(dir.join(format!("{name}.body"))).ok()?;
    Some((validators, body))
}

fn save(name: &str, validators: &Validators, body: &[u8]) {
    let Some(dir) = cache_dir() else { return };
    let result = std::fs::create_dir_all(&dir)
        .and_then(|_| std::fs::write(dir.join(format!("{name}.body")), body))
        .and_then(|_| {
            std::fs::write(
                dir.join(format!("{name}.meta.json")),
                serde_json::to_vec(validators).unwrap_or_default(),
            )
        });
    if let Err(e) = result {
        log::warn!("Couldn't keep a copy of {}: {}", validators.url, e);
    }
}

/// GET `url`, reusing the copy kept under `name` when the server says it
/// hasn't changed. Fails on an unsuccessful status, like a plain request.
pub async fn get(client: &reqwest::Client, url: &str, name: &str) -> Result<Vec<u8>> {
    let cached = load(name, url);
    let mut request = client.get(url);
    if let Some((validators, _)) = &cached {
        if let Some(etag) = &validators.etag {
            request = request.header(IF_NONE_MATCH, etag);
        }
        if let Some(last_modified) = &validators.last_modified {
            request = request.header(IF_MODIFIED_SINCE, last_modified);
        }
    }
    let response = request.send().await?;

    if response.status() == StatusCode::NOT_MODIFIED {
        if let Some((_, body)) = cached {
            log::debug!("{url} hasn't changed; using the kept copy");
            return Ok(body);
        }
        // A 304 we didn't ask for: ask again for the whole file.
        let response = client.get(url).send().await?;
        return finish(response, url, name).await;
    }
    finish(response, url, name).await
}

async fn finish(response: reqwest::Response, url: &str, name: &str) -> Result<Vec<u8>> {
    let status = response.status();
    if !status.is_success() {
        return Err(anyhow!("{status}"));
    }
    let header = |name| {
        response
            .headers()
            .get(name)
            .and_then(|v: &reqwest::header::HeaderValue| v.to_str().ok())
            .map(str::to_string)
    };
    let validators = Validators {
        url: url.to_string(),
        etag: header(ETAG),
        last_modified: header(LAST_MODIFIED),
    };
    let body = response.bytes().await?.to_vec();
    if validators.etag.is_some() || validators.last_modified.is_some() {
        save(name, &validators, &body);
    }
    Ok(body)
}
