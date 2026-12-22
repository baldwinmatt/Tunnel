//! `tunnel login` and `tunnel status`: loopback PKCE against the CLI-only
//! Cognito app client (spec section 3.4), and what is shown about it.

use std::time::Duration;

use loopback_pkce::{HttpClient, HttpError, HttpResponse, LoginError, ProviderConfig};
use thiserror::Error;

use crate::credentials_store::{StoreError, TokenStore};

/// The one callback port registered on the CLI app client. The CDK stack
/// registers `http://localhost:<this>/callback`; the two must change together.
pub const CALLBACK_PORT: u16 = 53682;

const LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const SCOPES: [&str; 3] = ["openid", "email", "profile"];

#[derive(Debug, Error)]
pub enum LoginCommandError {
    /// Cognito's Pre Token Generation trigger refuses anyone but the Owner,
    /// which surfaces as a provider error at the callback or at the token
    /// endpoint. Nothing more is said, so the refusal reveals no detail.
    #[error("this account is not allowed to use this Tunnel")]
    NotAllowed,
    #[error(transparent)]
    Login(LoginError),
    #[error("--login-domain must be a bare host name such as `<prefix>.auth.<region>.amazoncognito.com`")]
    BadLoginDomain,
    #[error("the provider returned no refresh token")]
    NoRefreshToken,
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// The Cognito hosted UI of the CLI app client.
pub fn provider_config(
    login_domain: &str,
    client_id: &str,
) -> Result<ProviderConfig, LoginCommandError> {
    if !is_bare_host_name(login_domain) {
        return Err(LoginCommandError::BadLoginDomain);
    }
    Ok(ProviderConfig {
        authorize_url: format!("https://{login_domain}/oauth2/authorize"),
        token_url: format!("https://{login_domain}/oauth2/token"),
        client_id: client_id.to_owned(),
        callback_port: CALLBACK_PORT,
        // Cognito accepts plain `http` callbacks only for `localhost`.
        redirect_host: "localhost".to_owned(),
        extra_authorize_params: vec![("identity_provider".to_owned(), "Google".to_owned())],
        scopes: SCOPES.map(str::to_owned).to_vec(),
        login_timeout: LOGIN_TIMEOUT,
    })
}

/// Labels of letters, digits and inner hyphens, joined by dots: no scheme,
/// path, port or userinfo, which would redirect the login elsewhere.
pub(crate) fn is_bare_host_name(host: &str) -> bool {
    host.len() <= 253
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

/// Logs in and stores the refresh token. `announce` receives the URL to open.
pub async fn run_login(
    config: &ProviderConfig,
    http: &impl HttpClient,
    store: &impl TokenStore,
    announce: impl FnOnce(&str),
) -> Result<(), LoginCommandError> {
    let tokens =
        loopback_pkce::login(config, http, announce)
            .await
            .map_err(|error| match error {
                LoginError::Denied(_) | LoginError::CodeRejected => LoginCommandError::NotAllowed,
                other => LoginCommandError::Login(other),
            })?;
    let refresh_token = tokens
        .refresh_token
        .ok_or(LoginCommandError::NoRefreshToken)?;
    store.save(&refresh_token)?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginState {
    LoggedIn,
    LoggedOut,
}

/// Reads the store only: nothing here touches the network, so it cannot say
/// whether the stored login is still accepted.
pub fn login_state(store: &impl TokenStore) -> Result<LoginState, StoreError> {
    Ok(match store.load()? {
        Some(_) => LoginState::LoggedIn,
        None => LoginState::LoggedOut,
    })
}

/// One line for `tunnel status`.
pub fn status_line(state: LoginState) -> &'static str {
    match state {
        LoginState::LoggedIn => {
            "logged in (a refresh token is stored; it is checked when a Tunnel connects)"
        }
        LoginState::LoggedOut => "not logged in: run `tunnel login`",
    }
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

        fn forget(&self) -> Result<(), StoreError> {
            *self.0.lock().unwrap() = None;
            Ok(())
        }
    }

    #[test]
    fn the_hosted_ui_endpoints_and_fixed_callback_come_from_the_login_domain() {
        let config = provider_config("login.example.test", "client-1").unwrap();
        assert_eq!(
            config.authorize_url,
            "https://login.example.test/oauth2/authorize"
        );
        assert_eq!(config.token_url, "https://login.example.test/oauth2/token");
        assert_eq!(config.callback_port, CALLBACK_PORT);
        assert_eq!(config.redirect_host, "localhost");
        assert_eq!(
            config.extra_authorize_params,
            vec![("identity_provider".to_owned(), "Google".to_owned())]
        );
        assert!(config.scopes.contains(&"email".to_owned()));
    }

    #[test]
    fn a_login_domain_that_is_not_a_bare_host_name_is_refused() {
        for bad in [
            "https://login.example.test",
            "login.example.test/path",
            "login.example.test:8443",
            "user@login.example.test",
            "login.example.test.",
            "",
            "-bad.example.test",
            "evil.example/.test",
        ] {
            assert!(
                matches!(
                    provider_config(bad, "c"),
                    Err(LoginCommandError::BadLoginDomain)
                ),
                "{bad}"
            );
        }
    }

    #[test]
    fn status_reports_whether_a_login_is_stored() {
        let store = MemoryStore::default();
        assert_eq!(login_state(&store).unwrap(), LoginState::LoggedOut);
        assert!(status_line(LoginState::LoggedOut).starts_with("not logged in"));
        store.save(&Secret::new("R".into())).unwrap();
        assert_eq!(login_state(&store).unwrap(), LoginState::LoggedIn);
        assert!(status_line(LoginState::LoggedIn).starts_with("logged in"));
    }

    #[test]
    fn status_never_shows_the_token() {
        let store = MemoryStore::default();
        store.save(&Secret::new("SECRET-TOKEN".into())).unwrap();
        let state = login_state(&store).unwrap();
        assert!(!status_line(state).contains("SECRET-TOKEN"));
    }
}
