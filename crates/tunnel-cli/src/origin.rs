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
use tunnel_proto::head::HeaderPairs;

/// Headers that describe one hop and never cross the tunnel.
const HOP_BY_HOP: [&str; 4] = ["connection", "upgrade", "transfer-encoding", "keep-alive"];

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
        Self { port }
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub async fn send(&self, request: OriginRequest) -> Result<OriginResponse, OriginError> {
        let http_request = build_request(request)?;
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

fn build_request(request: OriginRequest) -> Result<Request<Full<Bytes>>, OriginError> {
    let bad =
        |what: &str, why: &dyn std::fmt::Display| OriginError::BadRequest(format!("{what}: {why}"));
    let method = Method::from_bytes(request.method.as_bytes()).map_err(|e| bad("method", &e))?;
    let target = match &request.query {
        Some(query) => format!("{}?{query}", request.path),
        None => request.path.clone(),
    };
    let uri: Uri = target.parse().map_err(|e| bad("target", &e))?;

    let mut builder = Request::builder().method(method).uri(uri);
    let mut host = None;
    for (name, value) in &request.headers {
        let lowered = name.to_ascii_lowercase();
        let overwritten = lowered == "content-length" || lowered == "x-forwarded-host";
        if HOP_BY_HOP.contains(&lowered.as_str()) || overwritten {
            continue;
        }
        if lowered == "host" {
            host = Some(value.clone());
        }
        let name = HeaderName::from_bytes(name.as_bytes()).map_err(|e| bad("header name", &e))?;
        let value = HeaderValue::from_str(value).map_err(|e| bad("header value", &e))?;
        builder = builder.header(name, value);
    }
    if let Some(host) = host {
        let value = HeaderValue::from_str(&host).map_err(|e| bad("host", &e))?;
        builder = builder.header("x-forwarded-host", value);
    }
    builder
        .body(Full::new(request.body))
        .map_err(|e| bad("request", &e))
}

/// Response headers as head pairs, without hop-by-hop headers. Fails when a
/// value is not UTF-8, which the caller reports as `bad_head`.
pub fn response_header_pairs(
    headers: &HeaderMap,
) -> Result<HeaderPairs, tunnel_proto::head::HeadError> {
    headers
        .iter()
        .filter(|(name, _)| !HOP_BY_HOP.contains(&name.as_str()))
        .map(|(name, value)| {
            tunnel_proto::head::header_pair(name.as_str().as_bytes(), value.as_bytes())
        })
        .collect()
}
