//! AWS credentials for a logged-in CLI (spec section 3.4): the stored refresh
//! token becomes an ID token, which the Cognito identity pool exchanges for
//! temporary credentials. Everything but the refresh token lives in memory.

use std::future::Future;
use std::time::{Duration, SystemTime};

use aws_credential_types::provider::error::CredentialsError;
use aws_credential_types::provider::{self, ProvideCredentials};
use aws_credential_types::Credentials;
use loopback_pkce::{HttpClient, ProviderConfig, RefreshError, Secret};
use thiserror::Error;
use tokio::sync::{watch, Mutex};
use tokio::time::{timeout, Instant};
use tracing::{debug, warn};

use crate::credentials_store::TokenStore;

/// Credentials are renewed this long before they expire, so one handed to a
/// reconnect is good for the presign window and the first requests after it.
const RENEW_BEFORE_EXPIRY: Duration = Duration::from_secs(5 * 60);
/// Bounds the refresh, both Cognito calls and the policy attachment together,
/// so a stalled network cannot hold every caller behind one renewal.
const ISSUE_TIMEOUT: Duration = Duration::from_secs(20);
const CREDENTIALS_SOURCE: &str = "tunnel-login";

/// Name of the IoT policy the stack creates for the Owner's CLI
/// (`CLI_IOT_POLICY_NAME` in `infra/lib/identity.ts`).
pub const IOT_POLICY_NAME: &str = "TunnelCliPolicy";

/// Why no amount of retrying will produce credentials.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum LoginProblem {
    #[error("the login is missing or expired; run `tunnel login`")]
    Expired,
    #[error("this account is not allowed to use this Tunnel; run `tunnel login` with the Owner's Google account")]
    NotAllowed,
    #[error("AWS refused the request as misconfigured; check --user-pool-id and --identity-pool-id against the stack outputs and that the stack is deployed")]
    Misconfigured,
}

#[derive(Debug, Error)]
pub enum SourceError {
    #[error(transparent)]
    Terminal(#[from] LoginProblem),
    #[error("could not get AWS credentials: {0}")]
    Unavailable(String),
}

#[derive(Debug)]
pub struct Issued {
    pub credentials: Credentials,
    pub identity_id: String,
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

/// Attaches the IoT policy to the Cognito identity: IoT Core evaluates an IoT
/// policy on the identity as well as the role's IAM policy.
pub trait PolicyAttacher: Send + Sync {
    fn attach(
        &self,
        credentials: &Credentials,
        identity_id: &str,
    ) -> impl Future<Output = Result<(), SourceError>> + Send;
}

struct Cached {
    credentials: Credentials,
    renew_at: Instant,
}

#[derive(Default)]
struct State {
    cached: Option<Cached>,
    attached_identity: Option<String>,
}

pub struct LoginCredentials<S, C, A> {
    store: S,
    source: C,
    attacher: A,
    state: Mutex<State>,
    problem: watch::Sender<Option<LoginProblem>>,
}

impl<S: TokenStore, C: CredentialSource, A: PolicyAttacher> LoginCredentials<S, C, A> {
    pub fn new(store: S, source: C, attacher: A) -> Self {
        Self {
            store,
            source,
            attacher,
            state: Mutex::default(),
            problem: watch::channel(None).0,
        }
    }

    /// Becomes `Some` when no amount of retrying will produce credentials
    /// until the user acts. The value is kept for late subscribers.
    pub fn problem(&self) -> watch::Receiver<Option<LoginProblem>> {
        self.problem.subscribe()
    }

    async fn current(&self) -> Result<Credentials, SourceError> {
        let mut state = self.state.lock().await;
        if let Some(fresh) = state
            .cached
            .as_ref()
            .filter(|c| c.renew_at > Instant::now())
        {
            return Ok(fresh.credentials.clone());
        }
        let attached = state.attached_identity.clone();
        let issued = timeout(ISSUE_TIMEOUT, self.issue_new(attached.as_deref()))
            .await
            .unwrap_or_else(|_| Err(SourceError::Unavailable("timed out".to_owned())))
            .inspect_err(|error| {
                if let SourceError::Terminal(problem) = error {
                    self.problem.send_replace(Some(*problem));
                }
            })?;
        debug!(lifetime = ?issued.lifetime, "issued AWS credentials");
        state.attached_identity = Some(issued.identity_id);
        state.cached = Some(Cached {
            credentials: issued.credentials.clone(),
            renew_at: Instant::now() + issued.lifetime.saturating_sub(RENEW_BEFORE_EXPIRY),
        });
        Ok(issued.credentials)
    }

    async fn issue_new(&self, attached_identity: Option<&str>) -> Result<Issued, SourceError> {
        let stored = self.store.load().map_err(|error| {
            // A stored login that cannot be read is as good as none.
            warn!(%error, "cannot read the stored login");
            LoginProblem::Expired
        })?;
        let token = stored.ok_or(LoginProblem::Expired)?;
        let issued = self.source.issue(&token).await?;
        if attached_identity != Some(issued.identity_id.as_str()) {
            self.attacher
                .attach(&issued.credentials, &issued.identity_id)
                .await?;
        }
        Ok(issued)
    }
}

impl<S: TokenStore + 'static, C: CredentialSource + 'static, A: PolicyAttacher + 'static>
    ProvideCredentials for LoginCredentials<S, C, A>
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
                    SourceError::Terminal(_) => CredentialsError::not_loaded(error),
                }
            })
        })
    }
}

impl<S, C, A> std::fmt::Debug for LoginCredentials<S, C, A> {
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
                RefreshError::Rejected => SourceError::Terminal(LoginProblem::Expired),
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
            .map_err(|error| classify_aws_failure(&error))?;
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
            .map_err(|error| classify_aws_failure(&error))?;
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
            identity_id: identity_id.to_owned(),
            lifetime: expires_at
                .duration_since(SystemTime::now())
                .unwrap_or_default(),
        })
    }
}

/// Attaches [`IOT_POLICY_NAME`] with the credentials the identity pool just
/// issued.
pub struct IotPolicyAttacher {
    region: String,
}

impl IotPolicyAttacher {
    pub fn new(region: String) -> Self {
        Self { region }
    }
}

impl PolicyAttacher for IotPolicyAttacher {
    async fn attach(
        &self,
        credentials: &Credentials,
        identity_id: &str,
    ) -> Result<(), SourceError> {
        use aws_sdk_iot::error::ProvideErrorMetadata;
        let config = aws_sdk_iot::Config::builder()
            .behavior_version(aws_sdk_iot::config::BehaviorVersion::latest())
            .region(aws_sdk_iot::config::Region::new(self.region.clone()))
            .credentials_provider(credentials.clone())
            .build();
        let result = aws_sdk_iot::Client::from_conf(config)
            .attach_policy()
            .policy_name(IOT_POLICY_NAME)
            .target(identity_id)
            .send()
            .await;
        match result {
            Ok(_) => Ok(()),
            Err(error) if error.code() == Some("ResourceAlreadyExistsException") => Ok(()),
            Err(error) => Err(classify_aws_failure(&error)),
        }
    }
}

/// Only serving needs the IoT policy. Admin commands skip it, so IoT being
/// throttled or denied cannot block `tunnel revoke --all`.
pub enum Attachment {
    Iot(IotPolicyAttacher),
    Skip,
}

impl PolicyAttacher for Attachment {
    async fn attach(
        &self,
        credentials: &Credentials,
        identity_id: &str,
    ) -> Result<(), SourceError> {
        match self {
            Self::Iot(attacher) => attacher.attach(credentials, identity_id).await,
            Self::Skip => Ok(()),
        }
    }
}

/// Only the error code is reported; the request, which carries the ID token or
/// credentials, never is.
fn classify_aws_failure<E>(error: &aws_sdk_cognitoidentity::error::SdkError<E>) -> SourceError
where
    E: aws_sdk_cognitoidentity::error::ProvideErrorMetadata,
{
    use aws_sdk_cognitoidentity::error::ProvideErrorMetadata;
    classify(error.code())
}

/// Terminal only for answers that repeating cannot change. Clock skew and
/// expiry, 408, 429, throttling, 5xx and network faults are retried: the next
/// attempt starts again from the refresh token.
fn classify(code: Option<&str>) -> SourceError {
    let described = code.unwrap_or("unknown");
    match code {
        Some("NotAuthorizedException" | "UnauthorizedException") => LoginProblem::NotAllowed.into(),
        Some(
            "ResourceNotFoundException"
            | "InvalidParameterException"
            | "InvalidIdentityPoolConfigurationException",
        ) => LoginProblem::Misconfigured.into(),
        _ => SourceError::Unavailable(format!("AWS answered {described}")),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex as StdMutex};

    use super::*;
    use crate::credentials_store::StoreError;

    enum FakeStore {
        Token(&'static str),
        Empty,
        Corrupt,
    }

    impl TokenStore for FakeStore {
        fn load(&self) -> Result<Option<Secret>, StoreError> {
            match self {
                Self::Token(token) => Ok(Some(Secret::new((*token).to_owned()))),
                Self::Empty => Ok(None),
                Self::Corrupt => Err(StoreError::Failed("not valid".into())),
            }
        }

        fn save(&self, _: &Secret) -> Result<(), StoreError> {
            unreachable!("renewal never writes the store")
        }

        fn forget(&self) -> Result<(), StoreError> {
            unreachable!("renewal never clears the store")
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

    struct HangingSource;

    impl CredentialSource for HangingSource {
        async fn issue(&self, _: &Secret) -> Result<Issued, SourceError> {
            std::future::pending().await
        }
    }

    #[derive(Default)]
    struct FakeAttacher {
        attached: StdMutex<Vec<String>>,
        failure: StdMutex<Option<SourceError>>,
    }

    impl PolicyAttacher for Arc<FakeAttacher> {
        async fn attach(&self, _: &Credentials, identity_id: &str) -> Result<(), SourceError> {
            if let Some(error) = self.failure.lock().unwrap().take() {
                return Err(error);
            }
            self.attached.lock().unwrap().push(identity_id.to_owned());
            Ok(())
        }
    }

    fn issued(key: &str, lifetime: Duration) -> Result<Issued, SourceError> {
        Ok(Issued {
            credentials: Credentials::new(key, "secret", Some("session".into()), None, "test"),
            identity_id: "example-region-1:identity".into(),
            lifetime,
        })
    }

    const HOUR: Duration = Duration::from_secs(3600);

    fn provider(
        store: FakeStore,
        source: &Arc<ScriptedSource>,
    ) -> (
        LoginCredentials<FakeStore, Arc<ScriptedSource>, Arc<FakeAttacher>>,
        Arc<FakeAttacher>,
    ) {
        let attacher = Arc::new(FakeAttacher::default());
        (
            LoginCredentials::new(store, Arc::clone(source), Arc::clone(&attacher)),
            attacher,
        )
    }

    #[tokio::test(start_paused = true)]
    async fn reuses_credentials_until_shortly_before_they_expire() {
        let source = ScriptedSource::new(vec![issued("AK1", HOUR), issued("AK2", HOUR)]);
        let (provider, _) = provider(FakeStore::Token("R"), &source);

        assert_eq!(provider.current().await.unwrap().access_key_id(), "AK1");
        tokio::time::advance(HOUR - RENEW_BEFORE_EXPIRY - Duration::from_secs(1)).await;
        assert_eq!(provider.current().await.unwrap().access_key_id(), "AK1");
        assert_eq!(source.calls.load(Ordering::SeqCst), 1);

        tokio::time::advance(Duration::from_secs(2)).await;
        assert_eq!(provider.current().await.unwrap().access_key_id(), "AK2");
        assert_eq!(source.calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn short_lived_credentials_are_renewed_on_every_use() {
        let source = ScriptedSource::new(vec![
            issued("AK1", Duration::from_secs(60)),
            issued("AK2", Duration::from_secs(60)),
        ]);
        let (provider, _) = provider(FakeStore::Token("R"), &source);

        provider.current().await.unwrap();
        provider.current().await.unwrap();

        assert_eq!(source.calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_skipped_attachment_still_yields_credentials() {
        let source = ScriptedSource::new(vec![issued("AK1", HOUR)]);
        let credentials =
            LoginCredentials::new(FakeStore::Token("R"), Arc::clone(&source), Attachment::Skip);
        assert!(credentials.provide_credentials().await.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn the_iot_policy_is_attached_once_per_identity() {
        let source = ScriptedSource::new(vec![issued("AK1", HOUR), issued("AK2", HOUR)]);
        let (provider, attacher) = provider(FakeStore::Token("R"), &source);

        provider.current().await.unwrap();
        tokio::time::advance(HOUR).await;
        provider.current().await.unwrap();

        assert_eq!(
            *attacher.attached.lock().unwrap(),
            vec!["example-region-1:identity".to_owned()]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_attachment_yields_no_credentials_and_is_retried() {
        let source = ScriptedSource::new(vec![issued("AK1", HOUR), issued("AK2", HOUR)]);
        let (provider, attacher) = provider(FakeStore::Token("R"), &source);
        *attacher.failure.lock().unwrap() = Some(SourceError::Unavailable("throttled".into()));

        let error = provider.current().await.unwrap_err();

        assert!(!format!("{error} {error:?}").contains("secret"));
        assert_eq!(provider.current().await.unwrap().access_key_id(), "AK2");
        assert_eq!(attacher.attached.lock().unwrap().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_rejected_refresh_token_publishes_the_problem_and_fails() {
        let source = ScriptedSource::new(vec![Err(LoginProblem::Expired.into())]);
        let (provider, _) = provider(FakeStore::Token("R"), &source);
        let mut problem = provider.problem();

        let error = provider.current().await.unwrap_err();

        assert!(matches!(
            error,
            SourceError::Terminal(LoginProblem::Expired)
        ));
        assert_eq!(*problem.borrow_and_update(), Some(LoginProblem::Expired));
    }

    #[tokio::test(start_paused = true)]
    async fn a_missing_or_unreadable_stored_login_means_run_login_without_calling_the_source() {
        for store in [FakeStore::Empty, FakeStore::Corrupt] {
            let source = ScriptedSource::new(vec![]);
            let (provider, _) = provider(store, &source);

            assert!(matches!(
                provider.current().await,
                Err(SourceError::Terminal(LoginProblem::Expired))
            ));
            assert_eq!(source.calls.load(Ordering::SeqCst), 0);
            assert_eq!(*provider.problem().borrow(), Some(LoginProblem::Expired));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn not_allowed_and_misconfigured_are_reported_as_themselves() {
        for problem in [LoginProblem::NotAllowed, LoginProblem::Misconfigured] {
            let source = ScriptedSource::new(vec![Err(problem.into())]);
            let (provider, _) = provider(FakeStore::Token("R"), &source);
            let _ = provider.current().await;
            assert_eq!(*provider.problem().borrow(), Some(problem));
        }
        assert!(LoginProblem::NotAllowed.to_string().contains("not allowed"));
        assert!(!LoginProblem::NotAllowed.to_string().contains("expired"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_network_failure_is_retryable_and_does_not_stop_the_run() {
        let source = ScriptedSource::new(vec![
            Err(SourceError::Unavailable("timed out".into())),
            issued("AK1", HOUR),
        ]);
        let (provider, _) = provider(FakeStore::Token("R"), &source);

        assert!(provider.current().await.is_err());
        assert_eq!(*provider.problem().borrow(), None);
        assert_eq!(provider.current().await.unwrap().access_key_id(), "AK1");
    }

    #[tokio::test(start_paused = true)]
    async fn a_stalled_source_gives_up_instead_of_blocking_every_caller() {
        let provider = LoginCredentials::new(
            FakeStore::Token("R"),
            HangingSource,
            Arc::new(FakeAttacher::default()),
        );

        let error = provider.current().await.unwrap_err();

        assert!(matches!(error, SourceError::Unavailable(_)));
        assert_eq!(*provider.problem().borrow(), None);
    }

    #[tokio::test(start_paused = true)]
    async fn the_aws_provider_interface_serves_the_same_credentials() {
        let source = ScriptedSource::new(vec![issued("AK1", HOUR)]);
        let (provider, _) = provider(FakeStore::Token("R"), &source);

        let credentials = provider.provide_credentials().await.unwrap();

        assert_eq!(credentials.access_key_id(), "AK1");
    }

    #[test]
    fn only_answers_that_repeating_cannot_change_are_terminal() {
        let terminal = |code: &str| match classify(Some(code)) {
            SourceError::Terminal(problem) => Some(problem),
            SourceError::Unavailable(_) => None,
        };
        assert_eq!(
            terminal("NotAuthorizedException"),
            Some(LoginProblem::NotAllowed)
        );
        for code in [
            "InvalidParameterException",
            "InvalidIdentityPoolConfigurationException",
            "ResourceNotFoundException",
        ] {
            assert_eq!(terminal(code), Some(LoginProblem::Misconfigured), "{code}");
        }
        for code in [
            "InvalidSignatureException",
            "SignatureDoesNotMatch",
            "RequestExpired",
            "ExpiredTokenException",
            "RequestTimeout",
            "TooManyRequestsException",
            "ThrottlingException",
            "InternalErrorException",
            "ServiceUnavailableException",
            "SomethingNew",
        ] {
            assert_eq!(terminal(code), None, "{code}");
        }
        assert!(matches!(classify(None), SourceError::Unavailable(_)));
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
