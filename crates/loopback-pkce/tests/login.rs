use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use loopback_pkce::{
    login, refresh, HttpClient, HttpError, HttpResponse, LoginError, ProviderConfig, RefreshError,
    Secret,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const TOKEN_URL: &str = "https://idp.example.test/oauth2/token";

struct FakeHttp {
    reply: Mutex<Option<Result<HttpResponse, HttpError>>>,
    posted: Mutex<Vec<HashMap<String, String>>>,
}

impl FakeHttp {
    fn replying(status: u16, body: &str) -> Self {
        Self {
            reply: Mutex::new(Some(Ok(HttpResponse {
                status,
                body: body.as_bytes().to_vec(),
            }))),
            posted: Mutex::default(),
        }
    }

    fn failing(message: &str) -> Self {
        Self {
            reply: Mutex::new(Some(Err(HttpError(message.into())))),
            posted: Mutex::default(),
        }
    }

    fn only_post(&self) -> HashMap<String, String> {
        let posted = self.posted.lock().unwrap();
        assert_eq!(posted.len(), 1);
        posted[0].clone()
    }
}

impl HttpClient for FakeHttp {
    async fn post_form(&self, url: &str, form: &[(&str, &str)]) -> Result<HttpResponse, HttpError> {
        assert_eq!(url, TOKEN_URL);
        self.posted.lock().unwrap().push(
            form.iter()
                .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
                .collect(),
        );
        self.reply
            .lock()
            .unwrap()
            .take()
            .expect("one reply per test")
    }
}

fn config(port: u16) -> ProviderConfig {
    ProviderConfig {
        authorize_url: "https://idp.example.test/oauth2/authorize".into(),
        token_url: TOKEN_URL.into(),
        client_id: "client-1".into(),
        callback_port: port,
        redirect_host: "localhost".into(),
        extra_authorize_params: vec![("identity_provider".into(), "Google".into())],
        scopes: vec!["openid".into(), "email".into()],
        login_timeout: Duration::from_secs(30),
    }
}

const TOKEN_BODY: &str = r#"{"id_token":"ID.TOKEN.SECRET","access_token":"ACCESS-SECRET","refresh_token":"REFRESH-SECRET","expires_in":3600,"token_type":"Bearer"}"#;

fn query_of(url: &str) -> HashMap<String, String> {
    let (_, query) = url.split_once('?').unwrap();
    form_urlencoded::parse(query.as_bytes())
        .into_owned()
        .collect()
}

async fn browser_visits(port: &str, target: &str) {
    let mut stream = TcpStream::connect(format!("127.0.0.1:{port}"))
        .await
        .unwrap();
    stream
        .write_all(format!("GET {target} HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n").as_bytes())
        .await
        .unwrap();
    let mut sink = String::new();
    stream.read_to_string(&mut sink).await.unwrap();
}

/// Plays the browser: reads the authorization URL and calls back with `build`.
async fn run_login(
    http: &FakeHttp,
    callback: impl FnOnce(&str) -> String + Send + 'static,
) -> (Result<loopback_pkce::Tokens, LoginError>, String) {
    let (url_tx, url_rx) = tokio::sync::oneshot::channel::<String>();
    let browser = tokio::spawn(async move {
        let url = url_rx.await.unwrap();
        let params = query_of(&url);
        let port = params["redirect_uri"]
            .strip_prefix("http://localhost:")
            .unwrap()
            .strip_suffix("/callback")
            .unwrap();
        let target = callback(&url);
        browser_visits(port, &target).await;
        url
    });
    let mut url_tx = Some(url_tx);
    let result = login(&config(0), http, |url| {
        url_tx.take().unwrap().send(url.to_owned()).unwrap();
    })
    .await;
    (result, browser.await.unwrap())
}

#[tokio::test]
async fn login_sends_an_s256_challenge_and_exchanges_the_code_with_the_matching_verifier() {
    let http = FakeHttp::replying(200, TOKEN_BODY);

    let (result, url) = run_login(&http, |url| {
        let state = &query_of(url)["state"];
        format!("/callback?code=the-code&state={state}")
    })
    .await;

    let params = query_of(&url);
    assert_eq!(params["response_type"], "code");
    assert_eq!(params["client_id"], "client-1");
    assert_eq!(params["scope"], "openid email");
    assert_eq!(params["code_challenge_method"], "S256");
    assert!(params["redirect_uri"].starts_with("http://localhost:"));
    assert_eq!(params["identity_provider"], "Google");

    let tokens = result.unwrap();
    assert_eq!(tokens.id_token.expose(), "ID.TOKEN.SECRET");
    assert_eq!(tokens.refresh_token.unwrap().expose(), "REFRESH-SECRET");
    assert_eq!(tokens.expires_in, Duration::from_secs(3600));

    let posted = http.only_post();
    assert_eq!(posted["grant_type"], "authorization_code");
    assert_eq!(posted["code"], "the-code");
    assert_eq!(posted["redirect_uri"], params["redirect_uri"]);
    assert!(posted["code_verifier"].len() >= 43);
    let expected_challenge = {
        use base64::Engine;
        use sha2::Digest;
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(sha2::Sha256::digest(posted["code_verifier"].as_bytes()))
    };
    assert_eq!(params["code_challenge"], expected_challenge);
}

#[tokio::test]
async fn a_provider_error_callback_ends_the_login_without_calling_the_token_endpoint() {
    let http = FakeHttp::failing("must not be called");

    let (result, _) = run_login(&http, |url| {
        let state = &query_of(url)["state"];
        format!("/callback?error=access_denied&state={state}")
    })
    .await;

    assert!(matches!(result, Err(LoginError::Denied(code)) if code == "access_denied"));
    assert!(http.posted.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_busy_port_fails_before_the_browser_is_asked_to_open() {
    let taken = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = taken.local_addr().unwrap().port();
    let http = FakeHttp::failing("must not be called");
    let mut announced = false;

    let error = login(&config(port), &http, |_| announced = true)
        .await
        .unwrap_err();

    assert!(matches!(error, LoginError::PortBusy { port: busy } if busy == port));
    assert!(!announced);
}

#[tokio::test]
async fn a_rejected_code_is_reported_without_the_code() {
    let http = FakeHttp::replying(400, r#"{"error":"invalid_request"}"#);

    let (result, _) = run_login(&http, |url| {
        let state = &query_of(url)["state"];
        format!("/callback?code=SECRET-CODE&state={state}")
    })
    .await;

    let error = result.unwrap_err();
    assert!(matches!(error, LoginError::CodeRejected));
    assert!(!format!("{error} {error:?}").contains("SECRET-CODE"));
}

#[tokio::test]
async fn a_transport_failure_does_not_echo_the_request() {
    let http = FakeHttp::failing("connection refused");

    let (result, _) = run_login(&http, |url| {
        let state = &query_of(url)["state"];
        format!("/callback?code=SECRET-CODE&state={state}")
    })
    .await;

    let error = result.unwrap_err();
    assert!(error.to_string().contains("connection refused"));
    assert!(!format!("{error:?}").contains("SECRET-CODE"));
}

#[tokio::test]
async fn token_debug_output_hides_every_token() {
    let http = FakeHttp::replying(200, TOKEN_BODY);
    let (result, _) = run_login(&http, |url| {
        let state = &query_of(url)["state"];
        format!("/callback?code=c&state={state}")
    })
    .await;

    let printed = format!("{:?}", result.unwrap());
    for secret in ["ID.TOKEN.SECRET", "ACCESS-SECRET", "REFRESH-SECRET"] {
        assert!(!printed.contains(secret));
    }
}

#[tokio::test]
async fn refresh_returns_new_tokens_without_a_new_refresh_token() {
    let http = FakeHttp::replying(
        200,
        r#"{"id_token":"I2","access_token":"A2","expires_in":3600,"token_type":"Bearer"}"#,
    );

    let tokens = refresh(&config(0), &http, &Secret::new("R1".into()))
        .await
        .unwrap();

    assert_eq!(tokens.id_token.expose(), "I2");
    assert!(tokens.refresh_token.is_none());
    let posted = http.only_post();
    assert_eq!(posted["grant_type"], "refresh_token");
    assert_eq!(posted["refresh_token"], "R1");
    assert_eq!(posted["client_id"], "client-1");
}

#[tokio::test]
async fn invalid_grant_on_refresh_means_the_token_is_rejected() {
    let http = FakeHttp::replying(400, r#"{"error":"invalid_grant"}"#);
    let error = refresh(&config(0), &http, &Secret::new("R1".into()))
        .await
        .unwrap_err();
    assert!(matches!(error, RefreshError::Rejected));
}

#[tokio::test]
async fn server_errors_and_network_failures_on_refresh_are_not_rejections() {
    for http in [
        FakeHttp::replying(503, "busy"),
        FakeHttp::replying(400, r#"{"error":"server_error"}"#),
        FakeHttp::failing("timed out"),
    ] {
        let error = refresh(&config(0), &http, &Secret::new("R1".into()))
            .await
            .unwrap_err();
        assert!(matches!(error, RefreshError::Failed(_)), "{error:?}");
    }
}
