//! `tunnel status`: online Tunnels and whether the stack answers (spec
//! section 7). Nothing here prints a token, a key or a URL.

use std::future::Future;
use std::time::Duration;

use crate::claims::{list_tunnels, Presence, TunnelSummary};
use crate::table::{Table, KILL_KEY};

const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone)]
pub struct ProbeResponse {
    pub status: u16,
    pub location: Option<String>,
}

pub trait Probe: Send + Sync {
    /// A HEAD that does not follow redirects and asks for `text/html`: the
    /// viewer-request Function redirects only navigations and answers anything
    /// else without a Session with 401. The error is a short description
    /// without the URL.
    fn head(&self, url: &str) -> impl Future<Output = Result<ProbeResponse, String>> + Send;
}

pub struct ReqwestProbe {
    client: reqwest::Client,
}

impl ReqwestProbe {
    pub fn new() -> Result<Self, reqwest::Error> {
        Ok(Self {
            client: reqwest::Client::builder()
                .timeout(PROBE_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
        })
    }
}

impl Probe for ReqwestProbe {
    async fn head(&self, url: &str) -> Result<ProbeResponse, String> {
        let response = self
            .client
            .head(url)
            .header(reqwest::header::ACCEPT, "text/html")
            .send()
            .await
            .map_err(|error| {
                if error.is_timeout() {
                    "timed out".to_owned()
                } else if error.is_connect() {
                    "could not connect".to_owned()
                } else {
                    "the request failed".to_owned()
                }
            })?;
        Ok(ProbeResponse {
            status: response.status().as_u16(),
            location: response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned),
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum EdgeCheck {
    /// A redirect to the login host: the Edge Function is answering.
    LoginRedirect,
    /// The generic 404 page.
    NotActivePage,
    Unexpected(u16),
    Unreachable(String),
}

#[derive(Debug)]
pub enum Registry {
    Reachable {
        online: Vec<TunnelSummary>,
        kill_switch: bool,
    },
    Unreachable(String),
}

#[derive(Debug)]
pub struct StatusReport {
    pub registry: Registry,
    pub edge: EdgeCheck,
}

/// The table read is `GetItem` of the kill flag, then a scan for presence; the
/// edge check is a HEAD of `https://<domain>/`.
pub async fn collect(
    table: &impl Table,
    probe: &impl Probe,
    domain: &str,
    now: u64,
) -> StatusReport {
    StatusReport {
        registry: check_registry(table, now).await,
        edge: check_edge(probe, domain).await,
    }
}

async fn check_registry(table: &impl Table, now: u64) -> Registry {
    let kill_switch = match table.get(KILL_KEY).await {
        Ok(flag) => flag.is_some(),
        Err(error) => return Registry::Unreachable(error.to_string()),
    };
    match list_tunnels(table, now).await {
        Ok(tunnels) => Registry::Reachable {
            online: tunnels
                .into_iter()
                .filter(|tunnel| matches!(tunnel.presence, Presence::Online { .. }))
                .collect(),
            kill_switch,
        },
        Err(error) => Registry::Unreachable(error.to_string()),
    }
}

async fn check_edge(probe: &impl Probe, domain: &str) -> EdgeCheck {
    let response = match probe.head(&format!("https://{domain}/")).await {
        Ok(response) => response,
        Err(reason) => return EdgeCheck::Unreachable(reason),
    };
    let login_host = format!("https://auth.{domain}/");
    match response.status {
        404 => EdgeCheck::NotActivePage,
        300..=399
            if response
                .location
                .as_deref()
                .is_some_and(|location| location.starts_with(&login_host)) =>
        {
            EdgeCheck::LoginRedirect
        }
        other => EdgeCheck::Unexpected(other),
    }
}

impl StatusReport {
    pub fn lines(&self) -> Vec<String> {
        let mut lines = Vec::new();
        match &self.registry {
            Registry::Unreachable(reason) => {
                lines.push(format!("registry: unreachable ({reason})"))
            }
            Registry::Reachable {
                online,
                kill_switch,
            } => {
                lines.push("registry: reachable".to_owned());
                lines.push(format!(
                    "kill switch: {}",
                    if *kill_switch { "ENGAGED" } else { "off" }
                ));
                if online.is_empty() {
                    lines.push("online Tunnels: none".to_owned());
                }
                for tunnel in online {
                    lines.push(format!("online: {} ({})", tunnel.name, tunnel.presence));
                }
            }
        }
        lines.push(match &self.edge {
            EdgeCheck::LoginRedirect => "edge: reachable (login redirect)".to_owned(),
            EdgeCheck::NotActivePage => {
                "edge: reachable (no Tunnel is online at this host)".to_owned()
            }
            EdgeCheck::Unexpected(status) => format!("edge: unexpected answer (HTTP {status})"),
            EdgeCheck::Unreachable(reason) => format!("edge: unreachable ({reason})"),
        });
        lines
    }
}
