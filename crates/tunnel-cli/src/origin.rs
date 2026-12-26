//! Origin client: plain HTTP/1.1 to `127.0.0.1:<port>`, retrying `::1` when
//! the connection is refused. One connection per request, so aborting a
//! request is closing its socket. The client never decompresses.

use std::io;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};

use bytes::Bytes;
use http::header::{HeaderName, HeaderValue};
use http::{HeaderMap, Method, Request, Uri};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use thiserror::Error;
use tokio::net::TcpStream;
use tokio::task::JoinHandle;
use tunnel_proto::head::{header_pair, HeadError, HeaderPairs, RequestHead};

/// Headers that describe one hop or one proxy relationship and never cross
/// the tunnel, in either direction. Headers named by `Connection` go too.
const NOT_FORWARDED: [&str; 9] = [
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authorization",
    "proxy-authenticate",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];
const ALLOWED_METHODS: [&str; 7] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

#[derive(Debug, Error)]
pub enum OriginError {
    #[error("origin refused the connection on 127.0.0.1 and ::1: {0}")]
    Unreachable(io::Error),
    #[error("origin connection failed: {0}")]
    Io(#[from] io::Error),
    #[error("origin protocol error: {0}")]
    Http(#[from] hyper::Error),
    #[error("request cannot be sent to the origin: {0}")]
    BadRequest(String),
}

#[derive(Clone, Debug)]
pub struct Origin {
    port: u16,
    rewrite_host: bool,
}

pub struct OriginRequest {
    pub method: String,
    pub path: String,
    pub query: Option<String>,
    pub headers: HeaderPairs,
    pub body: Bytes,
}

/// Closes the origin socket when dropped, which is how a request is aborted.
struct ConnectionDriver(JoinHandle<()>);

impl Drop for ConnectionDriver {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub struct OriginResponse {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Incoming,
    _driver: ConnectionDriver,
}

impl Origin {
    pub fn new(port: u16) -> Self {
        Self {
            port,
            rewrite_host: false,
        }
    }

    /// Presents each request as addressed to `localhost:<port>`, for Origins
    /// that only answer to a loopback name. An `Origin` header naming the
    /// Tunnel is rewritten to match; a foreign one is left for the Origin to
    /// judge. `X-Forwarded-Host` keeps the public host.
    pub fn rewriting_host(self) -> Self {
        Self {
            rewrite_host: true,
            ..self
        }
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub async fn send(&self, request: OriginRequest) -> Result<OriginResponse, OriginError> {
        let local_host = self
            .rewrite_host
            .then(|| format!("localhost:{}", self.port));
        let http_request = build_request(request, local_host.as_deref())?;
        let stream = self.connect().await?;
        let (mut sender, connection) =
            hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
        let driver = ConnectionDriver(tokio::spawn(async move {
            let _ = connection.await;
        }));
        let response = sender.send_request(http_request).await?;
        let (parts, body) = response.into_parts();
        Ok(OriginResponse {
            status: parts.status.as_u16(),
            headers: parts.headers,
            body,
            _driver: driver,
        })
    }

    async fn connect(&self) -> Result<TcpStream, OriginError> {
        let v4 = SocketAddr::from((Ipv4Addr::LOCALHOST, self.port));
        match TcpStream::connect(v4).await {
            Ok(stream) => Ok(stream),
            Err(refused) if refused.kind() == io::ErrorKind::ConnectionRefused => {
                let v6 = SocketAddr::from((Ipv6Addr::LOCALHOST, self.port));
                TcpStream::connect(v6)
                    .await
                    .map_err(|_| OriginError::Unreachable(refused))
            }
            Err(other) => Err(other.into()),
        }
    }
}

fn named_by_connection<'a>(headers: impl Iterator<Item = (&'a str, &'a str)>) -> Vec<String> {
    headers
        .filter(|(name, _)| name.eq_ignore_ascii_case("connection"))
        .flat_map(|(_, value)| value.split(','))
        .map(|token| token.trim().to_ascii_lowercase())
        .filter(|token| !token.is_empty())
        .collect()
}

fn is_forwarded(name: &str, named: &[String]) -> bool {
    let lowered = name.to_ascii_lowercase();
    !NOT_FORWARDED.contains(&lowered.as_str()) && !named.contains(&lowered)
}

/// Whether the Origin may be sent this request. A path must start with
/// exactly one `/`, which rules out absolute-form targets, `*` and `//host`
/// forms, and the method must be one the Origin is meant to see.
pub fn check_request(head: &RequestHead) -> Result<(), String> {
    if !ALLOWED_METHODS.contains(&head.method.as_str()) {
        return Err(format!("method {} is not allowed", head.method));
    }
    let after_slash = head
        .path
        .strip_prefix('/')
        .ok_or("path does not start with /")?;
    if after_slash.starts_with('/') {
        return Err("path starts with //".to_owned());
    }
    let starts_with_scheme = after_slash
        .split_once("://")
        .is_some_and(|(scheme, _)| !scheme.contains('/'));
    if starts_with_scheme {
        return Err("path looks like an absolute URL".to_owned());
    }
    let hosts = head
        .headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("host"))
        .count();
    if hosts > 1 {
        return Err("more than one Host header".to_owned());
    }
    Ok(())
}

/// The Visitor identity the bridge put in the head, the one source of
/// `X-Tunnel-User` toward the Origin.
pub fn visitor_of(head: &RequestHead) -> Option<&str> {
    head.headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("x-tunnel-user"))
        .map(|(_, value)| value.as_str())
}

fn build_request(
    request: OriginRequest,
    local_host: Option<&str>,
) -> Result<Request<Full<Bytes>>, OriginError> {
    let bad =
        |what: &str, why: &dyn std::fmt::Display| OriginError::BadRequest(format!("{what}: {why}"));
    let head = RequestHead {
        method: request.method,
        path: request.path,
        query: request.query,
        headers: request.headers,
    };
    check_request(&head).map_err(OriginError::BadRequest)?;
    let method = Method::from_bytes(head.method.as_bytes()).map_err(|e| bad("method", &e))?;
    let target = match &head.query {
        Some(query) => format!("{}?{query}", head.path),
        None => head.path.clone(),
    };
    let uri: Uri = target.parse().map_err(|e| bad("target", &e))?;

    let named = named_by_connection(
        head.headers
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str())),
    );
    let mut builder = Request::builder().method(method).uri(uri);
    let host = head
        .headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("host"))
        .map(|(_, value)| value.as_str());
    let tunnel_origin = host.map(|host| format!("https://{host}"));
    let local_origin = local_host.map(|host| format!("http://{host}"));
    for (name, value) in &head.headers {
        let lowered = name.to_ascii_lowercase();
        let replaced = lowered == "content-length"
            || lowered == "x-tunnel-user"
            || lowered.starts_with("x-forwarded-");
        if replaced || !is_forwarded(name, &named) {
            continue;
        }
        let value = match (lowered.as_str(), local_host, &local_origin) {
            ("host", Some(local_host), _) => local_host,
            ("origin", _, Some(local_origin)) if tunnel_origin.as_ref() == Some(value) => {
                local_origin
            }
            _ => value,
        };
        let name = HeaderName::from_bytes(name.as_bytes()).map_err(|e| bad("header name", &e))?;
        let value = HeaderValue::from_str(value).map_err(|e| bad("header value", &e))?;
        builder = builder.header(name, value);
    }
    if let Some(visitor) = visitor_of(&head) {
        let value = HeaderValue::from_str(visitor).map_err(|e| bad("x-tunnel-user", &e))?;
        builder = builder.header("x-tunnel-user", value);
    }
    if let Some(host) = host {
        let value = HeaderValue::from_str(host).map_err(|e| bad("host", &e))?;
        builder = builder.header("x-forwarded-host", value);
    }
    builder = builder.header("x-forwarded-proto", "https");
    builder
        .body(Full::new(request.body))
        .map_err(|e| bad("request", &e))
}

/// Response headers as head pairs, without hop-by-hop ones. Fails when a
/// value is not UTF-8, which the caller reports as `bad_head`.
pub fn response_header_pairs(headers: &HeaderMap) -> Result<HeaderPairs, HeadError> {
    let connection_values: Vec<&str> = headers
        .get_all("connection")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .collect();
    let named = named_by_connection(connection_values.iter().map(|value| ("connection", *value)));
    headers
        .iter()
        .filter(|(name, _)| is_forwarded(name.as_str(), &named))
        .map(|(name, value)| header_pair(name.as_str().as_bytes(), value.as_bytes()))
        .collect()
}
