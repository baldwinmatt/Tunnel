//! AWS access for the commands that talk to the stack: temporary credentials
//! from `tunnel login`, or a named profile.

use anyhow::Context;
use aws_config::{BehaviorVersion, Region, SdkConfig};
use aws_credential_types::provider::SharedCredentialsProvider;
use tokio::sync::watch;
use tunnel_cli::config::Config;
use tunnel_cli::credentials::{
    Attachment, CognitoSource, IdentityPool, IotPolicyAttacher, LoginCredentials, LoginProblem,
};
use tunnel_cli::credentials_store::{FallbackStore, FileStore, KeychainStore};
use tunnel_cli::login::{self, ReqwestHttp};

pub type LoginProblemWatch = watch::Receiver<Option<LoginProblem>>;

pub fn token_store() -> anyhow::Result<FallbackStore<KeychainStore, FileStore>> {
    Ok(FallbackStore::new(KeychainStore, FileStore::in_home()?))
}

/// What the credentials are for: only serving connects to IoT, so only it
/// attaches the IoT policy.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Purpose {
    Serve,
    Admin,
}

impl Purpose {
    fn attachment(self, region: &str) -> Attachment {
        match self {
            Self::Serve => Attachment::Iot(IotPolicyAttacher::new(region.to_owned())),
            Self::Admin => Attachment::Skip,
        }
    }
}

pub struct Session {
    pub sdk_config: SdkConfig,
    /// `None` when credentials come from a profile.
    pub login_problem: Option<LoginProblemWatch>,
}

impl Session {
    pub async fn open(config: &Config, purpose: Purpose) -> anyhow::Result<Self> {
        let region = config.require("region")?;
        let mut loader =
            aws_config::defaults(BehaviorVersion::latest()).region(Region::new(region.to_owned()));
        let login_problem = match config.profile.as_deref() {
            Some(profile) => {
                loader = loader.profile_name(profile);
                None
            }
            None => {
                let (credentials, problem) = login_credentials(config, purpose)?;
                loader = loader.credentials_provider(credentials);
                Some(problem)
            }
        };
        Ok(Self {
            sdk_config: loader.load().await,
            login_problem,
        })
    }

    /// A failure while the login is missing, expired or refused is that
    /// problem, whatever the SDK made of the missing credentials.
    pub fn explain(&self, error: impl Into<anyhow::Error>) -> anyhow::Error {
        let problem = self
            .login_problem
            .as_ref()
            .and_then(|watch| *watch.borrow());
        match problem {
            Some(problem) => problem.into(),
            None => error.into(),
        }
    }
}

fn login_credentials(
    config: &Config,
    purpose: Purpose,
) -> anyhow::Result<(SharedCredentialsProvider, LoginProblemWatch)> {
    let provider = login::provider_config(
        config.require("login_domain")?,
        config.require("client_id")?,
    )?;
    let pool = IdentityPool {
        region: config.require("region")?.to_owned(),
        user_pool_id: config.require("user_pool_id")?.to_owned(),
        identity_pool_id: config.require("identity_pool_id")?.to_owned(),
    };
    let source = CognitoSource::new(ReqwestHttp::new()?, provider, pool);
    let attacher = purpose.attachment(config.require("region")?);
    let credentials = LoginCredentials::new(token_store()?, source, attacher);
    let problem = credentials.problem();
    Ok((SharedCredentialsProvider::new(credentials), problem))
}

pub fn table(session: &Session, config: &Config) -> anyhow::Result<tunnel_cli::table::DynamoTable> {
    Ok(tunnel_cli::table::DynamoTable::new(
        aws_sdk_dynamodb::Client::new(&session.sdk_config),
        config
            .require("table")
            .context("the registry table is needed")?
            .to_owned(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_serving_attaches_the_iot_policy() {
        assert!(matches!(
            Purpose::Serve.attachment("example-region-1"),
            Attachment::Iot(_)
        ));
        assert!(matches!(
            Purpose::Admin.attachment("example-region-1"),
            Attachment::Skip
        ));
    }
}
