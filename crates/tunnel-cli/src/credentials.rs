//! AWS credentials for a logged-in CLI (spec section 3.4): the stored refresh
//! token becomes an ID token, which the Cognito identity pool exchanges for
//! temporary credentials. Everything but the refresh token lives in memory.

use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use aws_credential_types::provider::error::CredentialsError;
use aws_credential_types::provider::{self, ProvideCredentials};
use aws_credential_types::Credentials;
use loopback_pkce::{HttpClient, ProviderConfig, RefreshError, Secret};
use thiserror::Error;
use tokio::sync::{Mutex, Notify};
use tokio::time::Instant;
use tracing::{debug, warn};

use crate::credentials_store::{StoreError, TokenStore};

/// Credentials are renewed this long before they expire, so one handed to a
/// reconnect is good for the presign window and the first requests after it.
const RENEW_BEFORE_EXPIRY: Duration = Duration::from_secs(5 * 60);
const CREDENTIALS_SOURCE: &str = "tunnel-login";

#[derive(Debug, Error)]
pub enum SourceError {
    /// The refresh token is dead; only `tunnel login` helps.
    #[error("the login has expired")]
    LoginExpired,
    /// Cognito accepted the login but granted no role: not the Owner's account.
    #[error("this account is not allowed to use this Tunnel")]
    NotAllowed,
    #[error("could not get AWS credentials: {0}")]
    Unavailable(String),
}

#[derive(Debug)]
pub struct Issued {
    pub credentials: Credentials,
    pub lifetime: Duration,
}

/// Turns a refresh token into AWS credentials. The seam that lets the renewal
/// logic be tested without Cognito.
pub trait CredentialSource: Send + Sync {
    fn issue(
        &self,
        refresh_token: &Secret,
    ) -> impl Future<Output = Result<Issued, SourceError>> + Send;
}

struct Cached {
    credentials: Credentials,
    renew_at: Instant,
}

pub struct LoginCredentials<S, C> {
    store: S,
    source: C,
    cached: Mutex<Option<Cached>>,
    login_required: Arc<Notify>,
}

impl<S: TokenStore, C: CredentialSource> LoginCredentials<S, C> {
    pub fn new(store: S, source: C) -> Self {
        Self {
            store,
            source,
            cached: Mutex::new(None),
            login_required: Arc::new(Notify::new()),
        }
    }

    /// Notified when no amount of retrying will produce credentials until the
    /// user runs `tunnel login`. A notification sent before anyone waits is
    /// kept.
    pub fn login_required(&self) -> Arc<Notify> {
        Arc::clone(&self.login_required)
    }

    async fn current(&self) -> Result<Credentials, SourceError> {
        let mut cached = self.cached.lock().await;
        if let Some(fresh) = cached.as_ref().filter(|c| c.renew_at > Instant::now()) {
            return Ok(fresh.credentials.clone());
        }
        let issued = self.issue_new().await.inspect_err(|error| {
            if matches!(error, SourceError::LoginExpired | SourceError::NotAllowed) {
                self.login_required.notify_one();
            }
        })?;
        debug!(lifetime = ?issued.lifetime, "issued AWS credentials");
        *cached = Some(Cached {
            credentials: issued.credentials.clone(),
            renew_at: Instant::now() + issued.lifetime.saturating_sub(RENEW_BEFORE_EXPIRY),
        });
        Ok(issued.credentials)
    }

    async fn issue_new(&self) -> Result<Issued, SourceError> {
        let stored = self
            .store
            .load()
            .map_err(|error: StoreError| SourceError::Unavailable(error.to_string()))?;
        let token = stored.ok_or(SourceError::LoginExpired)?;
        self.source.issue(&token).await
    }
}

impl<S: TokenStore + 'static, C: CredentialSource + 'static> ProvideCredentials
    for LoginCredentials<S, C>
{
    fn provide_credentials<'a>(&'a self) -> provider::future::ProvideCredentials<'a>
    where
        Self: 'a,
    {
        provider::future::ProvideCredentials::new(async move {
            self.current().await.map_err(|error| {
                warn!(%error, "no AWS credentials");
                match error {
                    SourceError::Unavailable(_) => CredentialsError::provider_error(error),
                    SourceError::LoginExpired | SourceError::NotAllowed => {
                        CredentialsError::not_loaded(error)
                    }
                }
            })
        })
    }
}

impl<S, C> std::fmt::Debug for LoginCredentials<S, C> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("LoginCredentials")
    }
}

/// Where the user pool and identity pool live; from the stack outputs.
#[derive(Debug, Clone)]
pub struct IdentityPool {
    pub region: String,
    pub user_pool_id: String,
    pub identity_pool_id: String,
}

impl IdentityPool {
    /// The key Cognito expects in the `logins` map for a user pool ID token.
    fn login_provider(&self) -> String {
        format!(
            "cognito-idp.{}.amazonaws.com/{}",
            self.region, self.user_pool_id
        )
    }
}

pub struct CognitoSource<H> {
    http: H,
    provider: ProviderConfig,
    pool: IdentityPool,
    client: aws_sdk_cognitoidentity::Client,
}

impl<H: HttpClient> CognitoSource<H> {
    pub fn new(http: H, provider: ProviderConfig, pool: IdentityPool) -> Self {
        // GetId and GetCredentialsForIdentity are unauthenticated calls: the
        // ID token in the logins map is the proof, so no credentials are set.
        let config = aws_sdk_cognitoidentity::Config::builder()
            .behavior_version(aws_sdk_cognitoidentity::config::BehaviorVersion::latest())
            .region(aws_sdk_cognitoidentity::config::Region::new(
                pool.region.clone(),
            ))
            .build();
        Self {
            http,
            provider,
            pool,
            client: aws_sdk_cognitoidentity::Client::from_conf(config),
        }
    }
}

impl<H: HttpClient> CredentialSource for CognitoSource<H> {
    async fn issue(&self, refresh_token: &Secret) -> Result<Issued, SourceError> {
        let tokens = loopback_pkce::refresh(&self.provider, &self.http, refresh_token)
            .await
            .map_err(|error| match error {
                RefreshError::Rejected => SourceError::LoginExpired,
                RefreshError::Failed(message) => SourceError::Unavailable(message),
            })?;
        let login_provider = self.pool.login_provider();
        let id_token = tokens.id_token.expose();

        let identity = self
            .client
            .get_id()
            .identity_pool_id(&self.pool.identity_pool_id)
            .logins(&login_provider, id_token)
            .send()
            .await
            .map_err(|error| cognito_failure(&error))?;
        let identity_id = identity
            .identity_id()
            .ok_or_else(|| SourceError::Unavailable("Cognito returned no identity".to_owned()))?;

        let granted = self
            .client
            .get_credentials_for_identity()
            .identity_id(identity_id)
            .logins(&login_provider, id_token)
            .send()
            .await
            .map_err(|error| cognito_failure(&error))?;
        let raw = granted.credentials().ok_or_else(|| {
            SourceError::Unavailable("Cognito returned no credentials".to_owned())
        })?;
        let (Some(key), Some(secret), Some(session), Some(expiration)) = (
            raw.access_key_id(),
            raw.secret_key(),
            raw.session_token(),
            raw.expiration(),
        ) else {
            return Err(SourceError::Unavailable(
                "Cognito returned incomplete credentials".to_owned(),
            ));
        };
        let expires_at = SystemTime::try_from(*expiration)
            .map_err(|_| SourceError::Unavailable("Cognito returned a bad expiry".to_owned()))?;
        Ok(Issued {
            credentials: Credentials::new(
                key,
                secret,
                Some(session.to_owned()),
                Some(expires_at),
                CREDENTIALS_SOURCE,
            ),
            lifetime: expires_at
                .duration_since(SystemTime::now())
                .unwrap_or_default(),
        })
    }
}

/// Only the error code and message from Cognito are reported; the request,
/// which carries the ID token, never is.
fn cognito_failure<E, R>(error: &aws_sdk_cognitoidentity::error::SdkError<E, R>) -> SourceError
where
    E: aws_sdk_cognitoidentity::error::ProvideErrorMetadata,
{
    use aws_sdk_cognitoidentity::error::ProvideErrorMetadata;
    let code = error.code().unwrap_or("unknown");
    match code {
        "NotAuthorizedException" | "ResourceNotFoundException" => SourceError::NotAllowed,
        _ => SourceError::Unavailable(format!("Cognito answered {code}")),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex as StdMutex;

    use super::*;

    struct FixedStore(Option<&'static str>);

    impl TokenStore for FixedStore {
        fn load(&self) -> Result<Option<Secret>, StoreError> {
            Ok(self.0.map(|token| Secret::new(token.to_owned())))
        }

        fn save(&self, _: &Secret) -> Result<(), StoreError> {
            unreachable!("renewal never writes the store")
        }
    }

    struct ScriptedSource {
        replies: StdMutex<Vec<Result<Issued, SourceError>>>,
        calls: AtomicUsize,
    }

    impl ScriptedSource {
        fn new(replies: Vec<Result<Issued, SourceError>>) -> Arc<Self> {
            Arc::new(Self {
                replies: StdMutex::new(replies),
                calls: AtomicUsize::new(0),
            })
        }
    }

    impl CredentialSource for Arc<ScriptedSource> {
        async fn issue(&self, _: &Secret) -> Result<Issued, SourceError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.replies.lock().unwrap().remove(0)
        }
    }

    fn issued(key: &str, lifetime: Duration) -> Result<Issued, SourceError> {
        Ok(Issued {
            credentials: Credentials::new(key, "secret", Some("session".into()), None, "test"),
            lifetime,
        })
    }

    const HOUR: Duration = Duration::from_secs(3600);

    #[tokio::test(start_paused = true)]
    async fn reuses_credentials_until_shortly_before_they_expire() {
        let source = ScriptedSource::new(vec![issued("AK1", HOUR), issued("AK2", HOUR)]);
        let provider = LoginCredentials::new(FixedStore(Some("R")), Arc::clone(&source));

        assert_eq!(provider.current().await.unwrap().access_key_id(), "AK1");
        tokio::time::advance(HOUR - RENEW_BEFORE_EXPIRY - Duration::from_secs(1)).await;
        assert_eq!(provider.current().await.unwrap().access_key_id(), "AK1");
        assert_eq!(source.calls.load(Ordering::SeqCst), 1);

        tokio::time::advance(Duration::from_secs(2)).await;
        assert_eq!(provider.current().await.unwrap().access_key_id(), "AK2");
        assert_eq!(source.calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn credentials_that_are_already_short_lived_are_renewed_on_every_use() {
        let source = ScriptedSource::new(vec![
            issued("AK1", Duration::from_secs(60)),
            issued("AK2", Duration::from_secs(60)),
        ]);
        let provider = LoginCredentials::new(FixedStore(Some("R")), Arc::clone(&source));

        provider.current().await.unwrap();
        provider.current().await.unwrap();

        assert_eq!(source.calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_rejected_refresh_token_signals_login_required_and_fails() {
        let source = ScriptedSource::new(vec![Err(SourceError::LoginExpired)]);
        let provider = LoginCredentials::new(FixedStore(Some("R")), Arc::clone(&source));
        let signal = provider.login_required();

        let error = provider.current().await.unwrap_err();

        assert!(matches!(error, SourceError::LoginExpired));
        tokio::time::timeout(Duration::from_secs(1), signal.notified())
            .await
            .expect("the stop signal is kept until someone waits");
    }

    #[tokio::test(start_paused = true)]
    async fn no_stored_token_means_login_required_without_calling_the_source() {
        let source = ScriptedSource::new(vec![]);
        let provider = LoginCredentials::new(FixedStore(None), Arc::clone(&source));
        let signal = provider.login_required();

        assert!(matches!(
            provider.current().await,
            Err(SourceError::LoginExpired)
        ));
        assert_eq!(source.calls.load(Ordering::SeqCst), 0);
        tokio::time::timeout(Duration::from_secs(1), signal.notified())
            .await
            .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_network_failure_is_retryable_and_does_not_stop_the_run() {
        let source = ScriptedSource::new(vec![
            Err(SourceError::Unavailable("timed out".into())),
            issued("AK1", HOUR),
        ]);
        let provider = LoginCredentials::new(FixedStore(Some("R")), Arc::clone(&source));
        let signal = provider.login_required();

        assert!(provider.current().await.is_err());
        assert!(
            tokio::time::timeout(Duration::from_secs(1), signal.notified())
                .await
                .is_err()
        );
        assert_eq!(provider.current().await.unwrap().access_key_id(), "AK1");
    }

    #[tokio::test(start_paused = true)]
    async fn the_aws_provider_interface_serves_the_same_credentials() {
        let source = ScriptedSource::new(vec![issued("AK1", HOUR)]);
        let provider = LoginCredentials::new(FixedStore(Some("R")), Arc::clone(&source));

        let credentials = provider.provide_credentials().await.unwrap();

        assert_eq!(credentials.access_key_id(), "AK1");
    }

    #[test]
    fn the_logins_map_key_names_the_user_pool() {
        let pool = IdentityPool {
            region: "example-region-1".into(),
            user_pool_id: "example-region-1_AbCdEf".into(),
            identity_pool_id: "example-region-1:id".into(),
        };
        assert_eq!(
            pool.login_provider(),
            "cognito-idp.example-region-1.amazonaws.com/example-region-1_AbCdEf"
        );
    }
}
