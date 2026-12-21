//! The loopback listener that receives the provider's redirect. It binds
//! 127.0.0.1 only, answers anything other than a callback with 404, rejects a
//! callback whose `state` is wrong without ending the wait, and is consumed by
//! the first valid callback, which closes the port.

use std::net::{Ipv4Addr, SocketAddr};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;

use crate::secret::Secret;
use crate::LoginError;

pub const CALLBACK_PATH: &str = "/callback";

const MAX_REQUEST_HEAD_BYTES: usize = 8 * 1024;
/// A browser sends its request at once; a peer that does not is not one.
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(5);

pub struct CallbackServer {
    listener: TcpListener,
    request_timeout: Duration,
}

enum Outcome {
    Unrelated,
    WrongState,
    Finished(Result<Secret, LoginError>),
}

impl CallbackServer {
    /// Port 0 picks a free port, for tests; the CLI passes its fixed port.
    pub async fn bind(port: u16) -> Result<Self, LoginError> {
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        let listener = TcpListener::bind(address)
            .await
            .map_err(|source| match source.kind() {
                std::io::ErrorKind::AddrInUse => LoginError::PortBusy { port },
                _ => LoginError::Bind { port, source },
            })?;
        Ok(Self {
            listener,
            request_timeout: REQUEST_READ_TIMEOUT,
        })
    }

    pub fn port(&self) -> u16 {
        self.listener
            .local_addr()
            .map(|address| address.port())
            .unwrap_or_default()
    }

    /// Waits for the one callback carrying `expected_state`. A provider error
    /// with the right state ends the wait as [`LoginError::Denied`].
    pub async fn wait_for_code(
        self,
        expected_state: &str,
        wait: Duration,
    ) -> Result<Secret, LoginError> {
        timeout(wait, self.serve(expected_state))
            .await
            .map_err(|_| LoginError::TimedOut)?
    }

    async fn serve(self, expected_state: &str) -> Result<Secret, LoginError> {
        loop {
            let Ok((mut stream, _)) = self.listener.accept().await else {
                continue;
            };
            let Some(target) = read_request_target(&mut stream, self.request_timeout).await else {
                continue;
            };
            let outcome = classify(&target, expected_state);
            let (status, body) = match &outcome {
                Outcome::Unrelated => ("404 Not Found", "Not found."),
                Outcome::WrongState => ("400 Bad Request", "This login attempt is not valid."),
                Outcome::Finished(Ok(_)) => (
                    "200 OK",
                    "Login complete. You can close this tab and return to the terminal.",
                ),
                Outcome::Finished(Err(_)) => (
                    "400 Bad Request",
                    "Login was not completed. Return to the terminal.",
                ),
            };
            respond(&mut stream, status, body).await;
            if let Outcome::Finished(result) = outcome {
                return result;
            }
        }
    }
}

/// The request target of a GET, or `None` for anything else, including a
/// request that is slow, oversized or not HTTP.
async fn read_request_target(stream: &mut TcpStream, limit: Duration) -> Option<String> {
    let mut head = Vec::new();
    let mut chunk = [0u8; 1024];
    let read_head = async {
        while !head.windows(4).any(|window| window == b"\r\n\r\n") {
            if head.len() > MAX_REQUEST_HEAD_BYTES {
                return false;
            }
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return false,
                Ok(read) => head.extend_from_slice(&chunk[..read]),
            }
        }
        true
    };
    if !timeout(limit, read_head).await.ok()? {
        return None;
    }
    let text = String::from_utf8_lossy(&head);
    let mut request_line = text.lines().next()?.split_whitespace();
    match (request_line.next()?, request_line.next()?) {
        ("GET", target) => Some(target.to_owned()),
        _ => None,
    }
}

fn classify(target: &str, expected_state: &str) -> Outcome {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != CALLBACK_PATH {
        return Outcome::Unrelated;
    }
    let mut state = None;
    let mut code = None;
    let mut error = None;
    for (key, value) in form_urlencoded::parse(query.as_bytes()) {
        match key.as_ref() {
            "state" => state = Some(value.into_owned()),
            "code" => code = Some(value.into_owned()),
            "error" => error = Some(value.into_owned()),
            _ => {}
        }
    }
    if state.as_deref() != Some(expected_state) {
        return Outcome::WrongState;
    }
    match (code, error) {
        (_, Some(error)) => Outcome::Finished(Err(LoginError::Denied(provider_error_code(&error)))),
        (Some(code), None) => Outcome::Finished(Ok(Secret::new(code))),
        (None, None) => Outcome::WrongState,
    }
}

/// The error text comes from whoever hit the port, and is printed to the
/// terminal, so only a plain OAuth error code is passed on.
fn provider_error_code(raw: &str) -> String {
    let plain = raw.len() <= 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    if plain {
        raw.to_owned()
    } else {
        "unrecognised_error".to_owned()
    }
}

async fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    const WAIT: Duration = Duration::from_secs(30);

    async fn get(port: u16, target: &str) -> String {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        let request = format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        response
    }

    #[tokio::test]
    async fn binds_the_ipv4_loopback_only() {
        let server = CallbackServer::bind(0).await.unwrap();
        let address = server.listener.local_addr().unwrap();
        assert_eq!(address.ip(), std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
    }

    #[tokio::test]
    async fn a_busy_port_is_reported_by_number() {
        let first = CallbackServer::bind(0).await.unwrap();
        let error = CallbackServer::bind(first.port()).await.err().unwrap();
        assert!(matches!(error, LoginError::PortBusy { port } if port == first.port()));
        assert!(error.to_string().contains(&first.port().to_string()));
    }

    #[tokio::test]
    async fn a_valid_callback_yields_the_code_and_closes_the_port() {
        let server = CallbackServer::bind(0).await.unwrap();
        let port = server.port();
        let waiting = tokio::spawn(server.wait_for_code("st", WAIT));

        let response = get(port, "/callback?code=abc%2B1&state=st").await;
        assert!(response.starts_with("HTTP/1.1 200"));

        let code = waiting.await.unwrap().unwrap();
        assert_eq!(code.expose(), "abc+1");
        assert!(TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn other_paths_are_ignored_and_the_wait_continues() {
        let server = CallbackServer::bind(0).await.unwrap();
        let port = server.port();
        let waiting = tokio::spawn(server.wait_for_code("st", WAIT));

        assert!(get(port, "/favicon.ico").await.starts_with("HTTP/1.1 404"));
        assert!(get(port, "/callback/extra?code=x&state=st")
            .await
            .starts_with("HTTP/1.1 404"));
        get(port, "/callback?code=real&state=st").await;

        assert_eq!(waiting.await.unwrap().unwrap().expose(), "real");
    }

    #[tokio::test]
    async fn a_wrong_state_is_refused_and_does_not_end_the_wait() {
        let server = CallbackServer::bind(0).await.unwrap();
        let port = server.port();
        let waiting = tokio::spawn(server.wait_for_code("st", WAIT));

        assert!(get(port, "/callback?code=forged&state=other")
            .await
            .starts_with("HTTP/1.1 400"));
        assert!(get(port, "/callback?code=forged")
            .await
            .starts_with("HTTP/1.1 400"));
        get(port, "/callback?code=real&state=st").await;

        assert_eq!(waiting.await.unwrap().unwrap().expose(), "real");
    }

    #[tokio::test]
    async fn a_provider_error_with_the_right_state_ends_the_wait() {
        let server = CallbackServer::bind(0).await.unwrap();
        let port = server.port();
        let waiting = tokio::spawn(server.wait_for_code("st", WAIT));

        get(port, "/callback?error=access_denied&state=st").await;

        let error = waiting.await.unwrap().unwrap_err();
        assert!(matches!(&error, LoginError::Denied(code) if code == "access_denied"));
    }

    #[tokio::test]
    async fn a_provider_error_code_is_not_echoed_unless_it_is_plain() {
        let server = CallbackServer::bind(0).await.unwrap();
        let port = server.port();
        let waiting = tokio::spawn(server.wait_for_code("st", WAIT));

        get(port, "/callback?error=%1B%5B2Jgotcha&state=st").await;

        let error = waiting.await.unwrap().unwrap_err();
        assert!(matches!(&error, LoginError::Denied(code) if code == "unrecognised_error"));
    }

    #[tokio::test(start_paused = true)]
    async fn gives_up_when_nobody_calls_back() {
        let server = CallbackServer::bind(0).await.unwrap();
        let error = server
            .wait_for_code("st", Duration::from_secs(300))
            .await
            .unwrap_err();
        assert!(matches!(error, LoginError::TimedOut));
    }

    #[tokio::test]
    async fn a_silent_connection_does_not_block_the_real_callback() {
        let mut server = CallbackServer::bind(0).await.unwrap();
        server.request_timeout = Duration::from_millis(50);
        let port = server.port();
        let waiting = tokio::spawn(server.wait_for_code("st", WAIT));
        let _silent = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();

        get(port, "/callback?code=real&state=st").await;

        assert_eq!(waiting.await.unwrap().unwrap().expose(), "real");
    }
}
