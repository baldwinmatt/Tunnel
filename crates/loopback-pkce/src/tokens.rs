use std::time::Duration;

use serde::Deserialize;
use thiserror::Error;

use crate::http::{HttpClient, HttpError, HttpResponse};
use crate::secret::Secret;
use crate::{LoginError, ProviderConfig};

#[derive(Debug)]
pub struct Tokens {
    pub id_token: Secret,
    pub access_token: Secret,
    pub refresh_token: Option<Secret>,
    pub expires_in: Duration,
}

#[derive(Debug, Error)]
pub enum RefreshError {
    /// The refresh token is expired or revoked; only a new login helps.
    #[error("the refresh token was rejected")]
    Rejected,
    #[error("could not refresh the login: {0}")]
    Failed(String),
}

#[derive(Deserialize)]
struct TokenResponse {
    id_token: String,
    access_token: String,
    refresh_token: Option<String>,
    expires_in: u64,
}

#[derive(Deserialize)]
struct ErrorResponse {
    error: String,
}

impl From<TokenResponse> for Tokens {
    fn from(response: TokenResponse) -> Self {
        Self {
            id_token: Secret::new(response.id_token),
            access_token: Secret::new(response.access_token),
            refresh_token: response.refresh_token.map(Secret::new),
            expires_in: Duration::from_secs(response.expires_in),
        }
    }
}

pub async fn exchange_code(
    config: &ProviderConfig,
    http: &impl HttpClient,
    code: &Secret,
    verifier: &str,
    redirect_uri: &str,
) -> Result<Tokens, LoginError> {
    let response = http
        .post_form(
            &config.token_url,
            &[
                ("grant_type", "authorization_code"),
                ("client_id", &config.client_id),
                ("code", code.expose()),
                ("redirect_uri", redirect_uri),
                ("code_verifier", verifier),
            ],
        )
        .await?;
    if is_oauth_error(&response) {
        return Err(LoginError::CodeRejected);
    }
    parse_tokens(&response).ok_or(LoginError::BadTokenResponse)
}

pub async fn refresh(
    config: &ProviderConfig,
    http: &impl HttpClient,
    refresh_token: &Secret,
) -> Result<Tokens, RefreshError> {
    let response = http
        .post_form(
            &config.token_url,
            &[
                ("grant_type", "refresh_token"),
                ("client_id", &config.client_id),
                ("refresh_token", refresh_token.expose()),
            ],
        )
        .await
        .map_err(|HttpError(message)| RefreshError::Failed(message))?;
    if is_invalid_grant(&response) {
        return Err(RefreshError::Rejected);
    }
    parse_tokens(&response).ok_or_else(|| {
        RefreshError::Failed(format!(
            "the provider answered {} without usable tokens",
            response.status
        ))
    })
}

/// Any OAuth error body on a 400: an invalid code, or a trigger that refused
/// to issue tokens.
fn is_oauth_error(response: &HttpResponse) -> bool {
    response.status == 400 && serde_json::from_slice::<ErrorResponse>(&response.body).is_ok()
}

fn is_invalid_grant(response: &HttpResponse) -> bool {
    response.status == 400
        && serde_json::from_slice::<ErrorResponse>(&response.body)
            .is_ok_and(|body| body.error == "invalid_grant")
}

fn parse_tokens(response: &HttpResponse) -> Option<Tokens> {
    if response.status != 200 {
        return None;
    }
    serde_json::from_slice::<TokenResponse>(&response.body)
        .ok()
        .map(Tokens::from)
}
