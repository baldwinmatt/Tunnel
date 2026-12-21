use std::convert::Infallible;
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;
use tokio::sync::mpsc;

#[derive(Debug)]
pub struct Received {
    pub method: String,
    pub target: String,
    pub headers: Vec<(String, String)>,
    pub body: Bytes,
}

impl Received {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(candidate, _)| candidate.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

type Handler =
    Arc<dyn Fn(&Received) -> (u16, Vec<(&'static str, &'static str)>, Bytes) + Send + Sync>;

/// A real HTTP server on an ephemeral loopback port.
pub struct TestOrigin {
    pub port: u16,
    pub requests: mpsc::UnboundedReceiver<Received>,
}

impl TestOrigin {
    pub async fn start(
        handler: impl Fn(&Received) -> (u16, Vec<(&'static str, &'static str)>, Bytes)
            + Send
            + Sync
            + 'static,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (seen_tx, requests) = mpsc::unbounded_channel();
        let handler: Handler = Arc::new(handler);
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let handler = handler.clone();
                let seen_tx = seen_tx.clone();
                tokio::spawn(async move {
                    let service = service_fn(move |request: Request<Incoming>| {
                        let handler = handler.clone();
                        let seen_tx = seen_tx.clone();
                        async move {
                            let (parts, body) = request.into_parts();
                            let body = body
                                .collect()
                                .await
                                .map(|c| c.to_bytes())
                                .unwrap_or_default();
                            let received = Received {
                                method: parts.method.to_string(),
                                target: parts.uri.to_string(),
                                headers: parts
                                    .headers
                                    .iter()
                                    .map(|(n, v)| {
                                        (n.to_string(), v.to_str().unwrap_or("").to_owned())
                                    })
                                    .collect(),
                                body,
                            };
                            let (status, headers, body) = handler(&received);
                            let _ = seen_tx.send(received);
                            let mut response = Response::builder().status(status);
                            for (name, value) in headers {
                                response = response.header(name, value);
                            }
                            Ok::<_, Infallible>(response.body(Full::new(body)).unwrap())
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        Self { port, requests }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum HangingEvent {
    RequestHeadersSeen,
    ClientClosed,
}

/// Accepts connections, reads the request head and never answers. Reports
/// when the client closes the socket.
pub struct HangingOrigin {
    pub port: u16,
    pub events: mpsc::UnboundedReceiver<HangingEvent>,
}

impl HangingOrigin {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (events_tx, events) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let events_tx = events_tx.clone();
                tokio::spawn(async move {
                    let mut seen = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let mut announced = false;
                    loop {
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => break,
                            Ok(read) => seen.extend_from_slice(&chunk[..read]),
                        }
                        if !announced && seen.windows(4).any(|w| w == b"\r\n\r\n") {
                            announced = true;
                            let _ = events_tx.send(HangingEvent::RequestHeadersSeen);
                        }
                    }
                    let _ = events_tx.send(HangingEvent::ClientClosed);
                });
            }
        });
        Self { port, events }
    }
}
