//! Every outbound request goes through here.
//!
//! - Only hosts on the allowlist; anything else is refused and logged.
//! - Names that resolve to private, loopback, link-local, tailnet (100.64/10) or
//!   other non-public addresses are refused at DNS time, redirects included.
//! - 8 s per request, one retry with backoff on network errors, 429 and 5xx.
//! - ETag / Last-Modified honoured: an unchanged feed costs no parsing.
//! - A daily call budget per host (and YouTube quota units), with a hard stop.
//! - One log line per fetch: time, host, path (never the query, where the
//!   YouTube key lives), status, bytes, quota units, milliseconds.
//!
//! For tests, MORNING_FIXTURES names a folder: requests are answered from files
//! there instead of the network (same allowlist, budget and log).

use std::collections::{BTreeSet, HashMap};
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use reqwest::header::{ETAG, IF_MODIFIED_SINCE, IF_NONE_MATCH, LAST_MODIFIED};

use morning_core::text::host_of;

use crate::store::{now_s, Budget};

pub const USER_AGENT: &str = "DanMorningRoom/0.1 (personal news dashboard; few requests)";
const TIMEOUT: Duration = Duration::from_secs(8);
/// GDELT's article search is slow and sometimes slow to connect; it runs on a timer, off any turn.
const SLOW_HOSTS: &[&str] = &["api.gdeltproject.org"];
const SLOW_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_BODY: usize = 4 * 1024 * 1024;

type Validators = (Option<String>, Option<String>);

pub enum Body {
    Fresh(Vec<u8>),
    /// The server said 304: nothing changed since the last fetch.
    NotModified,
}

/// A fetch that failed, described without the query string.
#[derive(Debug, Clone)]
pub struct FetchError(pub String);

impl std::fmt::Display for FetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

pub struct Fetcher {
    client: reqwest::Client,
    allow: Arc<BTreeSet<String>>,
    /// ETag and Last-Modified per URL.
    validators: Mutex<HashMap<String, Validators>>,
    budget: Arc<Budget>,
    fixtures: Option<PathBuf>,
    /// Lines written to the fetch log, kept for tests.
    pub log: Mutex<Vec<String>>,
}

/// Addresses the service must never reach: the box itself, Docker, the tailnet, LANs.
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            !(v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.is_multicast()
                || o[0] == 0
                || (o[0] == 100 && (o[1] & 0xC0) == 64)
                || (o[0] == 192 && o[1] == 0 && o[2] == 0)
                || (o[0] == 198 && (o[1] & 0xFE) == 18)
                || o[0] >= 240)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public(IpAddr::V4(v4));
            }
            let s = v6.segments();
            !(v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() || (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80 || s[0] == 0x2001 && s[1] == 0xdb8)
        }
    }
}

struct PublicOnly;

impl reqwest::dns::Resolve for PublicOnly {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0)).await?.filter(|a| is_public(a.ip())).collect();
            if addrs.is_empty() {
                return Err(format!("{host} has no public address").into());
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// The path of a URL without its query or fragment, for logs.
pub fn log_path(url: &str) -> String {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let path = rest.find('/').map(|i| &rest[i..]).unwrap_or("/");
    path.split(['?', '#']).next().unwrap_or("/").chars().take(160).collect()
}

impl Fetcher {
    pub fn new(allow: BTreeSet<String>, budget: Arc<Budget>) -> anyhow::Result<Fetcher> {
        let allow = Arc::new(allow);
        let redirect_allow = allow.clone();
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(TIMEOUT)
            .connect_timeout(Duration::from_secs(10))
            .dns_resolver(Arc::new(PublicOnly))
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                let ok = attempt.url().scheme() == "https" && attempt.url().host_str().is_some_and(|h| redirect_allow.contains(&h.to_ascii_lowercase()));
                if attempt.previous().len() > 3 {
                    attempt.error("too many redirects")
                } else if ok {
                    attempt.follow()
                } else {
                    attempt.error("redirect to a host that is not on the allowlist")
                }
            }))
            .build()?;
        let fixtures = std::env::var("MORNING_FIXTURES").ok().filter(|p| !p.is_empty()).map(PathBuf::from);
        Ok(Fetcher { client, allow, validators: Mutex::new(HashMap::new()), budget, fixtures, log: Mutex::new(Vec::new()) })
    }

    pub fn allowed(&self, url: &str) -> bool {
        url.starts_with("https://") && host_of(url).is_some_and(|h| self.allow.contains(&h))
    }

    fn write_log(&self, host: &str, url: &str, status: &str, bytes: usize, units: u32, ms: u128) {
        let line = serde_json::json!({
            "t": now_s(), "host": host, "path": log_path(url), "status": status, "bytes": bytes, "units": units, "ms": ms as u64,
        })
        .to_string();
        println!("fetch {line}");
        let mut log = self.log.lock().unwrap();
        if log.len() > 2000 {
            log.drain(..1000);
        }
        log.push(line);
    }

    /// GET a URL. `units` is the YouTube quota it costs (0 for anything else).
    pub async fn get(&self, url: &str, units: u32) -> Result<Body, FetchError> {
        let host = host_of(url).unwrap_or_default();
        if !self.allowed(url) {
            self.write_log(&host, url, "refused:not-allowlisted", 0, 0, 0);
            return Err(FetchError(format!("{host} is not on the allowlist")));
        }
        if let Err(why) = self.budget.spend(&host, units) {
            self.write_log(&host, url, "refused:budget", 0, 0, 0);
            return Err(FetchError(why));
        }
        let started = Instant::now();
        if let Some(dir) = &self.fixtures {
            return self.answer_from_fixture(dir, &host, url, units, started);
        }
        let mut attempt = 0;
        loop {
            attempt += 1;
            let mut req = self.client.get(url);
            if SLOW_HOSTS.contains(&host.as_str()) {
                req = req.timeout(SLOW_TIMEOUT);
            }
            if let Some((etag, modified)) = self.validators.lock().unwrap().get(url).cloned() {
                if let Some(e) = etag {
                    req = req.header(IF_NONE_MATCH, e);
                }
                if let Some(m) = modified {
                    req = req.header(IF_MODIFIED_SINCE, m);
                }
            }
            let result = req.send().await;
            let retry = match &result {
                Err(e) => !e.is_builder(),
                Ok(r) => r.status().as_u16() == 429 || r.status().is_server_error(),
            };
            if retry && attempt == 1 {
                let status = match &result {
                    Ok(r) => r.status().as_u16().to_string(),
                    Err(_) => "error".into(),
                };
                self.write_log(&host, url, &format!("{status}:retrying"), 0, 0, started.elapsed().as_millis());
                tokio::time::sleep(Duration::from_millis(1500)).await;
                continue;
            }
            return match result {
                Err(e) => {
                    let e = e.without_url();
                    let why = if e.is_timeout() { "timed out".to_string() } else { e.to_string() };
                    self.write_log(&host, url, "error", 0, units, started.elapsed().as_millis());
                    Err(FetchError(format!("{host}: {why}")))
                }
                Ok(resp) => {
                    let status = resp.status();
                    if status.as_u16() == 304 {
                        self.write_log(&host, url, "304", 0, units, started.elapsed().as_millis());
                        return Ok(Body::NotModified);
                    }
                    if !status.is_success() {
                        self.write_log(&host, url, &status.as_u16().to_string(), 0, units, started.elapsed().as_millis());
                        return Err(FetchError(format!("{host} answered {}", status.as_u16())));
                    }
                    let etag = resp.headers().get(ETAG).and_then(|v| v.to_str().ok()).map(str::to_string);
                    let modified = resp.headers().get(LAST_MODIFIED).and_then(|v| v.to_str().ok()).map(str::to_string);
                    let bytes = match resp.bytes().await {
                        Ok(b) if b.len() <= MAX_BODY => b.to_vec(),
                        Ok(_) => return Err(FetchError(format!("{host}: answer too large"))),
                        Err(e) => return Err(FetchError(format!("{host}: {}", e.without_url()))),
                    };
                    if units == 0 && (etag.is_some() || modified.is_some()) {
                        self.validators.lock().unwrap().insert(url.to_string(), (etag, modified));
                    }
                    self.write_log(&host, url, &status.as_u16().to_string(), bytes.len(), units, started.elapsed().as_millis());
                    Ok(Body::Fresh(bytes))
                }
            };
        }
    }

    /// Like `get`, but a 304 is an error (for answers that are never cached by validators).
    pub async fn get_fresh(&self, url: &str, units: u32) -> Result<Vec<u8>, FetchError> {
        match self.get(url, units).await? {
            Body::Fresh(b) => Ok(b),
            Body::NotModified => Err(FetchError("unexpected 304".into())),
        }
    }

    fn answer_from_fixture(&self, dir: &std::path::Path, host: &str, url: &str, units: u32, started: Instant) -> Result<Body, FetchError> {
        // fixtures/index.json maps URL prefixes (query ignored unless listed) to files.
        let index: HashMap<String, String> = std::fs::read_to_string(dir.join("index.json"))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        let found = index.iter().filter(|(prefix, _)| url.starts_with(prefix.as_str())).max_by_key(|(prefix, _)| prefix.len()).map(|(_, f)| f.clone());
        match found.and_then(|f| std::fs::read(dir.join(f)).ok()) {
            Some(bytes) => {
                self.write_log(host, url, "200", bytes.len(), units, started.elapsed().as_millis());
                Ok(Body::Fresh(bytes))
            }
            None => {
                self.write_log(host, url, "error", 0, units, started.elapsed().as_millis());
                Err(FetchError(format!("{host}: no answer")))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_addresses_are_refused() {
        for ip in ["127.0.0.1", "10.0.0.5", "172.17.0.2", "192.168.1.1", "100.101.102.103", "169.254.169.254", "0.0.0.0", "::1", "fd7a:115c:a1e0::1", "fe80::1", "::ffff:10.0.0.1"] {
            assert!(!is_public(ip.parse().unwrap()), "{ip} should be refused");
        }
        for ip in ["151.101.0.81", "8.8.8.8", "2a04:4e42::81"] {
            assert!(is_public(ip.parse().unwrap()), "{ip} should be allowed");
        }
    }

    #[test]
    fn logs_never_carry_the_query() {
        assert_eq!(log_path("https://www.googleapis.com/youtube/v3/videos?part=status&id=x&key=SECRET"), "/youtube/v3/videos");
        assert_eq!(log_path("https://feeds.bbci.co.uk"), "/");
    }

    #[tokio::test]
    async fn hosts_off_the_allowlist_are_refused_and_logged() {
        let budget = Arc::new(Budget::in_memory(10, 100, 5));
        let f = Fetcher::new(["feeds.bbci.co.uk".to_string()].into_iter().collect(), budget).unwrap();
        let err = f.get("https://evil.example/steal?key=1", 0).await.err().unwrap();
        assert!(err.0.contains("allowlist"));
        assert!(f.log.lock().unwrap().last().unwrap().contains("refused:not-allowlisted"));
        assert!(!f.log.lock().unwrap().last().unwrap().contains("key=1"));
        assert!(f.get("http://feeds.bbci.co.uk/news", 0).await.is_err(), "plain http is refused");
    }
}
