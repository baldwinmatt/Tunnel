//! `tunnel login` and `tunnel status`: loopback PKCE against the CLI-only
//! Cognito app client (spec section 3.4), and what is shown about it.

use std::time::Duration;

use loopback_pkce::{HttpClient, HttpError, HttpResponse, LoginError, ProviderConfig};
use thiserror::Error;

use crate::credentials_store::{StoreError, TokenStore};

/// The one callback port registered on the CLI app client. The CDK stack
/// registers `http://127.0.0.1:<this>/callback`; the two must change together.
pub const CALLBACK_PORT: u16 = 53682;

const LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const SCOPES: [&str; 3] = ["openid", "email", "profile"];

#[derive(Debug, Error)]
pub enum LoginCommandError {
    #[error(transparent)]
    Login(#[from] LoginError),
    #[error("the provider returned no refresh token")]
    NoRefreshToken,
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// The Cognito hosted UI of the CLI app client.
pub fn provider_config(login_domain: &str, client_id: &str) -> ProviderConfig {
    ProviderConfig {
        authorize_url: format!("https://{login_domain}/oauth2/authorize"),
        token_url: format!("https://{login_domain}/oauth2/token"),
        client_id: client_id.to_owned(),
        callback_port: CALLBACK_PORT,
        scopes: SCOPES.map(str::to_owned).to_vec(),
        login_timeout: LOGIN_TIMEOUT,
    }
}

/// Logs in and stores the refresh token. `announce` receives the URL to open.
pub async fn run_login(
    config: &ProviderConfig,
    http: &impl HttpClient,
    store: &impl TokenStore,
    announce: impl FnOnce(&str),
) -> Result<(), LoginCommandError> {
    let tokens = loopback_pkce::login(config, http, announce).await?;
    let refresh_token = tokens
        .refresh_token
        .ok_or(LoginCommandError::NoRefreshToken)?;
    store.save(&refresh_token)?;
    Ok(())
}

/// One line for `tunnel status`. Reads the store only: nothing here touches
/// the network, so it cannot say whether the stored login is still accepted.
pub fn status_line(store: &impl TokenStore) -> Result<&'static str, StoreError> {
    Ok(match store.load()? {
        Some(_) => "logged in (a refresh token is stored; it is checked when a Tunnel connects)",
        None => "not logged in: run `tunnel login`",
    })
}

pub struct ReqwestHttp {
    client: reqwest::Client,
}

impl ReqwestHttp {
    pub fn new() -> Result<Self, reqwest::Error> {
        Ok(Self {
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(20))
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
        })
    }
}

impl HttpClient for ReqwestHttp {
    async fn post_form(&self, url: &str, form: &[(&str, &str)]) -> Result<HttpResponse, HttpError> {
        let response = self
            .client
            .post(url)
            .form(form)
            .send()
            .await
            .map_err(|error| HttpError(describe(&error)))?;
        let status = response.status().as_u16();
        let body = response
            .bytes()
            .await
            .map_err(|error| HttpError(describe(&error)))?;
        Ok(HttpResponse {
            status,
            body: body.to_vec(),
        })
    }
}

/// Without the URL, which reqwest includes by default; the form body is never
/// part of its errors.
fn describe(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "the request timed out".to_owned()
    } else if error.is_connect() {
        "could not connect".to_owned()
    } else {
        "the request failed".to_owned()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use loopback_pkce::Secret;

    use super::*;

    #[derive(Default)]
    struct MemoryStore(Mutex<Option<String>>);

    impl TokenStore for MemoryStore {
        fn load(&self) -> Result<Option<Secret>, StoreError> {
            Ok(self.0.lock().unwrap().clone().map(Secret::new))
        }

        fn save(&self, token: &Secret) -> Result<(), StoreError> {
            *self.0.lock().unwrap() = Some(token.expose().to_owned());
            Ok(())
        }
    }

    #[test]
    fn the_hosted_ui_endpoints_and_fixed_callback_come_from_the_login_domain() {
        let config = provider_config("login.example.test", "client-1");
        assert_eq!(
            config.authorize_url,
            "https://login.example.test/oauth2/authorize"
        );
        assert_eq!(config.token_url, "https://login.example.test/oauth2/token");
        assert_eq!(config.callback_port, CALLBACK_PORT);
        assert!(config.scopes.contains(&"email".to_owned()));
    }

    #[test]
    fn status_reports_whether_a_login_is_stored() {
        let store = MemoryStore::default();
        assert!(status_line(&store).unwrap().starts_with("not logged in"));
        store.save(&Secret::new("R".into())).unwrap();
        assert!(status_line(&store).unwrap().starts_with("logged in"));
    }

    #[test]
    fn status_never_shows_the_token() {
        let store = MemoryStore::default();
        store.save(&Secret::new("SECRET-TOKEN".into())).unwrap();
        assert!(!status_line(&store).unwrap().contains("SECRET-TOKEN"));
    }
}
