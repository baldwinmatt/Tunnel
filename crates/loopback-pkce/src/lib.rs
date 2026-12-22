//! Loopback PKCE login (RFC 7636 with S256 over a fixed loopback
//! callback) for any OAuth provider with an authorization and a token
//! endpoint. Endpoints, client id, port and scopes come in; tokens go out.
//! The HTTP client is supplied by the caller.

mod callback;
mod http;
mod pkce;
mod secret;
mod tokens;

use std::time::Duration;

pub use callback::CALLBACK_PATH;
pub use http::{HttpClient, HttpError, HttpResponse};
pub use secret::Secret;
pub use tokens::{RefreshError, Tokens};

use callback::CallbackServer;

#[derive(Debug, Clone)]
pub struct ProviderConfig {
    pub authorize_url: String,
    pub token_url: String,
    pub client_id: String,
    /// The one callback port registered with the provider. 0 picks a free
    /// port, which only a test can register.
    pub callback_port: u16,
    /// Host name in the registered redirect URI, such as `localhost`. The
    /// listener answers on both loopback addresses whatever this is.
    pub redirect_host: String,
    /// Extra authorization query parameters, such as a provider hint.
    pub extra_authorize_params: Vec<(String, String)>,
    pub scopes: Vec<String>,
    /// How long to wait for the Visitor to finish in the browser.
    pub login_timeout: Duration,
}

#[derive(Debug, thiserror::Error)]
pub enum LoginError {
    #[error("port {port} is busy; stop whatever is using it and run login again")]
    PortBusy { port: u16 },
    #[error("cannot listen on 127.0.0.1:{port}: {source}")]
    Bind { port: u16, source: std::io::Error },
    #[error("no login arrived in time; run login again")]
    TimedOut,
    #[error("the provider refused the login ({0})")]
    Denied(String),
    #[error("could not reach the provider: {0}")]
    Http(#[from] HttpError),
    #[error("the provider refused to issue tokens for this login")]
    CodeRejected,
    #[error("the provider's token response was not understood")]
    BadTokenResponse,
}

/// Runs the whole login. `announce` receives the authorization URL once the
/// callback port is bound, so the caller can open a browser and print it.
pub async fn login(
    config: &ProviderConfig,
    http: &impl HttpClient,
    announce: impl FnOnce(&str),
) -> Result<Tokens, LoginError> {
    let server = CallbackServer::bind(config.callback_port).await?;
    let redirect_uri = format!(
        "http://{}:{}{CALLBACK_PATH}",
        config.redirect_host,
        server.port()
    );

    let mut rng = rand::rng();
    let verifier = pkce::generate_verifier(&mut rng);
    let state = pkce::generate_state(&mut rng);
    announce(&authorization_url(config, &redirect_uri, &verifier, &state));

    let code = server.wait_for_code(&state, config.login_timeout).await?;
    tokens::exchange_code(config, http, &code, &verifier, &redirect_uri).await
}

/// Trades a refresh token for fresh tokens. The response carries no new
/// refresh token, so `Tokens::refresh_token` is `None`.
pub async fn refresh(
    config: &ProviderConfig,
    http: &impl HttpClient,
    refresh_token: &Secret,
) -> Result<Tokens, RefreshError> {
    tokens::refresh(config, http, refresh_token).await
}

fn authorization_url(
    config: &ProviderConfig,
    redirect_uri: &str,
    verifier: &str,
    state: &str,
) -> String {
    let mut query = form_urlencoded::Serializer::new(String::new());
    query
        .append_pair("response_type", "code")
        .append_pair("client_id", &config.client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("scope", &config.scopes.join(" "))
        .append_pair("state", state)
        .append_pair("code_challenge", &pkce::challenge(verifier))
        .append_pair("code_challenge_method", "S256")
        .extend_pairs(&config.extra_authorize_params);
    format!("{}?{}", config.authorize_url, query.finish())
}
