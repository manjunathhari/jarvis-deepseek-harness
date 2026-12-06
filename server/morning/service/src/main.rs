//! jarvis-morning: the Morning Room's data service.
//!
//! Fetches weather, news feeds, the most-covered story and YouTube channel
//! status on timers, keeps them in memory (and the last good copy on its
//! volume), and answers the relay from memory in about a millisecond. Holds
//! the YouTube key; nothing it returns carries it.
//!
//! Environment:
//!   JARVIS_MORNING_TOKEN  bearer token the relay sends (required; empty = off)
//!   YOUTUBE_API_KEY       YouTube Data API v3 key (optional; without it the player is off)
//!   MORNING_PORT          default 8796
//!   MORNING_DATA          folder for budget, layouts and cache (default /data)
//!   MORNING_SOURCES       another sources.json (optional)
//!   MORNING_FIXTURES      tests: answer requests from files instead of the network

mod api;
mod app;
mod config;
mod net;
mod news;
mod parse;
mod store;
mod weather;
mod youtube;

use std::path::PathBuf;
use std::sync::Arc;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let token = std::env::var("JARVIS_MORNING_TOKEN").unwrap_or_default();
    if token.len() < 16 {
        println!("morning: off (JARVIS_MORNING_TOKEN is not set or too short)");
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
        }
    }
    let key = std::env::var("YOUTUBE_API_KEY").ok().map(|k| k.trim().to_string()).filter(|k| !k.is_empty());
    if key.as_deref().is_some_and(|k| !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')) {
        anyhow::bail!("YOUTUBE_API_KEY has unexpected characters");
    }
    let data_dir = PathBuf::from(std::env::var("MORNING_DATA").unwrap_or_else(|_| "/data".into()));
    let data_dir = std::fs::create_dir_all(&data_dir).is_ok().then_some(data_dir);
    let sources = config::Sources::load()?;
    let feeds = sources.feeds.len();
    let channels = sources.channels.len();
    let checked = sources.checked.clone();
    let app = Arc::new(app::App::new(sources, data_dir, key)?);
    app.start();
    let port: u16 = std::env::var("MORNING_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8796);
    let host = std::env::var("MORNING_HOST").unwrap_or_else(|_| "0.0.0.0".into());
    let listener = tokio::net::TcpListener::bind((host.as_str(), port)).await?;
    println!(
        "morning: ready on {host}:{port} ({feeds} feeds, {channels} channels, sources checked {checked}, youtube: {})",
        if app.youtube_key.is_some() { "on" } else { "off, no key" }
    );
    let api = api::Api { app, token: Arc::new(token) };
    axum::serve(listener, api::router(api)).with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await?;
    Ok(())
}
