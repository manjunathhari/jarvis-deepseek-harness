//! Where the server is and the device token. Kept in the app's config folder
//! and never handed back to any web page.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct Settings {
    /// e.g. ws://jarvis-server:8790/v1 (the server's Tailscale name)
    pub server_url: String,
    pub device_token: String,
}

impl Settings {
    pub fn is_complete(&self) -> bool {
        !self.server_url.is_empty() && self.device_token.len() >= 24
    }
}

pub fn load(path: &PathBuf) -> Settings {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn save(path: &PathBuf, settings: &Settings) -> anyhow::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(path, serde_json::to_string_pretty(settings)?)?;
    Ok(())
}

/// Check what the user typed before it is stored.
pub fn validate(server_url: &str, device_token: &str) -> Result<Settings, String> {
    let server_url = server_url.trim().to_string();
    let device_token = device_token.trim();
    // Accept a pasted `name:token` entry from JARVIS_PC_TOKENS; tokens themselves hold no colon.
    let device_token = device_token.rsplit_once(':').map_or(device_token, |(_, token)| token).trim().to_string();
    if !(server_url.starts_with("ws://") || server_url.starts_with("wss://")) {
        return Err("The server address must start with ws:// or wss://".into());
    }
    if device_token.len() < 24 {
        return Err("The device token is too short.".into());
    }
    Ok(Settings { server_url, device_token })
}
