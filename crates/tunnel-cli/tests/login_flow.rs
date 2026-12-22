//! `tunnel login` end to end against a fake provider and a loopback "browser",
//! with the keychain unavailable so the private file is used. Alone in its
//! test binary because it installs a global-interest tracing subscriber (see
//! `logging.rs`).

use std::io;
use std::sync::{Arc, Mutex};

use loopback_pkce::{HttpClient, HttpError, HttpResponse, Secret};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tracing_subscriber::fmt::MakeWriter;
use tunnel_cli::credentials::{
    CredentialSource, Issued, LoginCredentials, LoginProblem, PolicyAttacher, SourceError,
};
use tunnel_cli::credentials_store::{FallbackStore, FileStore, StoreError, TokenStore};
use tunnel_cli::login::{provider_config, run_login};

const SECRETS: [&str; 5] = [
    "ID-TOKEN-SECRET",
    "ACCESS-TOKEN-SECRET",
    "REFRESH-TOKEN-SECRET",
    "AUTH-CODE-SECRET",
    "AWS-SECRET-KEY",
];

#[derive(Clone, Default)]
struct CapturedLogs(Arc<Mutex<Vec<u8>>>);

impl io::Write for CapturedLogs {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for CapturedLogs {
    type Writer = CapturedLogs;
    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

struct NoKeychain;

impl TokenStore for NoKeychain {
    fn load(&self) -> Result<Option<Secret>, StoreError> {
        Err(StoreError::Unavailable("no session bus".into()))
    }
    fn save(&self, _: &Secret) -> Result<(), StoreError> {
        Err(StoreError::Unavailable("no session bus".into()))
    }
    fn forget(&self) -> Result<(), StoreError> {
        Err(StoreError::Unavailable("no session bus".into()))
    }
}

struct Provider;

impl HttpClient for Provider {
    async fn post_form(&self, _: &str, _: &[(&str, &str)]) -> Result<HttpResponse, HttpError> {
        Ok(HttpResponse {
            status: 200,
            body: format!(
                r#"{{"id_token":"{}","access_token":"{}","refresh_token":"{}","expires_in":3600}}"#,
                SECRETS[0], SECRETS[1], SECRETS[2]
            )
            .into_bytes(),
        })
    }
}

struct ExpiredLogin;

impl CredentialSource for ExpiredLogin {
    async fn issue(&self, _: &Secret) -> Result<Issued, SourceError> {
        Err(LoginProblem::Expired.into())
    }
}

async fn browser(url: String) {
    let query = url.split_once('?').unwrap().1;
    let params: std::collections::HashMap<String, String> =
        form_urlencoded::parse(query.as_bytes())
            .into_owned()
            .collect();
    let port = params["redirect_uri"]
        .strip_prefix("http://localhost:")
        .unwrap()
        .strip_suffix("/callback")
        .unwrap()
        .to_owned();
    let mut stream = TcpStream::connect(format!("127.0.0.1:{port}"))
        .await
        .unwrap();
    let request = format!(
        "GET /callback?code={}&state={} HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n",
        SECRETS[3], params["state"]
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut sink = String::new();
    stream.read_to_string(&mut sink).await.unwrap();
}

#[tokio::test]
async fn login_stores_only_the_refresh_token_in_a_private_file_and_leaks_nothing() {
    let logs = CapturedLogs::default();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(logs.clone())
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);
    tracing::callsite::rebuild_interest_cache();

    let directory = tempfile::tempdir().unwrap();
    let file = FileStore::new(directory.path().join("tunnel/credentials.json"));
    let credentials_path = file.path().to_owned();
    let store = FallbackStore::new(NoKeychain, file);

    let mut config = provider_config("login.example.test", "client-1").unwrap();
    config.callback_port = 0;
    let (url_tx, url_rx) = tokio::sync::oneshot::channel::<String>();
    let mut url_tx = Some(url_tx);
    let visiting = tokio::spawn(async move { browser(url_rx.await.unwrap()).await });

    run_login(&config, &Provider, &store, |url| {
        url_tx.take().unwrap().send(url.to_owned()).unwrap();
    })
    .await
    .unwrap();
    visiting.await.unwrap();

    let written: Vec<_> = walk(directory.path());
    assert_eq!(written, vec![credentials_path.clone()]);
    let on_disk = std::fs::read_to_string(&credentials_path).unwrap();
    assert!(on_disk.contains(SECRETS[2]));
    for other in [SECRETS[0], SECRETS[1], SECRETS[3], SECRETS[4]] {
        assert!(!on_disk.contains(other));
    }

    let output = String::from_utf8_lossy(&logs.0.lock().unwrap()).into_owned();
    assert!(
        output.contains("keychain unavailable"),
        "the fallback is announced: {output}"
    );
    for secret in SECRETS {
        assert!(!output.contains(secret), "{secret} reached the log");
    }
}

#[tokio::test]
async fn an_expired_login_surfaces_as_a_stop_signal_and_leaks_nothing() {
    let provider = LoginCredentials::new(FixedToken, ExpiredLogin, NoAttach);
    let mut stop = provider.problem();

    let error = aws_credential_types::provider::ProvideCredentials::provide_credentials(&provider)
        .await
        .unwrap_err();

    assert_eq!(*stop.borrow_and_update(), Some(LoginProblem::Expired));
    let text = format!("{error} {error:?}");
    for secret in SECRETS {
        assert!(!text.contains(secret));
    }
}

struct FixedToken;

impl TokenStore for FixedToken {
    fn load(&self) -> Result<Option<Secret>, StoreError> {
        Ok(Some(Secret::new(SECRETS[2].to_owned())))
    }
    fn save(&self, _: &Secret) -> Result<(), StoreError> {
        Ok(())
    }
    fn forget(&self) -> Result<(), StoreError> {
        Ok(())
    }
}

struct NoAttach;

impl PolicyAttacher for NoAttach {
    async fn attach(
        &self,
        _: &aws_credential_types::Credentials,
        _: &str,
    ) -> Result<(), SourceError> {
        unreachable!("no credentials were issued")
    }
}

fn walk(root: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(root).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files.extend(walk(&path));
        } else {
            files.push(path);
        }
    }
    files
}

/// The stack creates the IoT policy under the name the CLI attaches.
#[test]
fn the_iot_policy_name_matches_the_stack() {
    let stack = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../infra/lib/identity.ts"
    ))
    .unwrap();
    assert!(stack.contains(&format!(
        "CLI_IOT_POLICY_NAME = \"{}\"",
        tunnel_cli::credentials::IOT_POLICY_NAME
    )));
}

/// The Owner role allows MQTT connect only for client ids that end in
/// `-` plus this many characters (`GENERATION_LENGTH` in `infra/lib/identity.ts`).
#[test]
fn generations_match_the_length_the_owner_role_allows() {
    assert_eq!(tunnel_cli::supervisor::new_generation().len(), 32);
}
