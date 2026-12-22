use tokio::io::AsyncWriteExt;

use anyhow::{bail, Context};
use aws_config::{BehaviorVersion, Region};
use aws_credential_types::provider::SharedCredentialsProvider;
use clap::{Args, Parser, Subcommand};
use tokio::sync::watch;
use tracing_subscriber::EnvFilter;
use tunnel_cli::credentials::{
    CognitoSource, IdentityPool, IotPolicyAttacher, LoginCredentials, LoginProblem,
};
use tunnel_cli::credentials_store::{FallbackStore, FileStore, KeychainStore};
use tunnel_cli::login::{self, ReqwestHttp};
use tunnel_cli::mqtt::MqttConnector;
use tunnel_cli::names;
use tunnel_cli::origin::Origin;
use tunnel_cli::registry::DynamoRegistry;
use tunnel_cli::report::Reporter;
use tunnel_cli::shutdown;
use tunnel_cli::supervisor::{Exit, Supervisor};
use tunnel_cli::table::DynamoTable;
use tunnel_cli::timing::Timing;

#[derive(Parser)]
#[command(
    name = "tunnel",
    version,
    args_conflicts_with_subcommands = true,
    arg_required_else_help = true
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,

    #[command(flatten)]
    serve: Option<ServeArgs>,
}

#[derive(Subcommand)]
enum Command {
    /// Log in with Google through the Tunnel's Cognito user pool.
    Login(LoginArgs),
    /// Show the login state.
    Status,
}

#[derive(Args)]
struct LoginArgs {
    /// Cognito hosted UI domain, such as `<prefix>.auth.<region>.amazoncognito.com`.
    #[arg(long, env = "TUNNEL_LOGIN_DOMAIN")]
    login_domain: String,

    /// Client id of the CLI app client.
    #[arg(long, env = "TUNNEL_CLIENT_ID")]
    client_id: String,
}

/// Serve a local Origin as a named Tunnel.
#[derive(Args)]
struct ServeArgs {
    /// Port of the Origin on 127.0.0.1.
    port: u16,

    /// Name to serve; defaults to the current directory's name.
    #[arg(long, conflicts_with = "random")]
    name: Option<String>,

    /// Serve under a random name.
    #[arg(long)]
    random: bool,

    /// Trace every frame on stderr.
    #[arg(short, long)]
    verbose: bool,

    /// Tunnel domain, such as `t.<parent-domain>`.
    #[arg(long, env = "TUNNEL_DOMAIN")]
    domain: String,

    #[arg(long, env = "TUNNEL_REGION")]
    region: String,

    /// Take AWS credentials from this profile instead of `tunnel login`.
    #[arg(long, env = "TUNNEL_PROFILE")]
    profile: Option<String>,

    /// Cognito hosted UI domain, as for `tunnel login`.
    #[arg(long, env = "TUNNEL_LOGIN_DOMAIN")]
    login_domain: Option<String>,

    /// Client id of the CLI app client.
    #[arg(long, env = "TUNNEL_CLIENT_ID")]
    client_id: Option<String>,

    /// Cognito user pool id (stack output `UserPoolId`).
    #[arg(long, env = "TUNNEL_USER_POOL_ID")]
    user_pool_id: Option<String>,

    /// Cognito identity pool id (stack output `IdentityPoolId`).
    #[arg(long, env = "TUNNEL_IDENTITY_POOL_ID")]
    identity_pool_id: Option<String>,

    /// IoT Core data endpoint host name.
    #[arg(long, env = "TUNNEL_IOT_ENDPOINT")]
    iot_endpoint: String,

    /// Registry table name.
    #[arg(long, env = "TUNNEL_TABLE")]
    table: String,
}

fn chosen_name(args: &ServeArgs) -> anyhow::Result<String> {
    if let Some(flag) = &args.name {
        return Ok(names::from_flag(flag)?);
    }
    if args.random {
        return Ok(names::random(&mut rand::rng()));
    }
    let directory = std::env::current_dir().context("cannot read the current directory")?;
    let directory_name = directory
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    Ok(names::from_directory(directory_name)?)
}

fn init_tracing(verbose: bool) {
    let default = if verbose {
        "tunnel_cli=trace"
    } else {
        "tunnel_cli=warn"
    };
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(default));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .init();
}

fn token_store() -> anyhow::Result<FallbackStore<KeychainStore, FileStore>> {
    Ok(FallbackStore::new(KeychainStore, FileStore::in_home()?))
}

fn required<'a>(value: &'a Option<String>, flag: &str) -> anyhow::Result<&'a str> {
    value.as_deref().with_context(|| {
        format!("--{flag} is missing; log in with `tunnel login` after `tunnel init`")
    })
}

async fn run_login(args: LoginArgs) -> anyhow::Result<()> {
    init_tracing(false);
    let config = login::provider_config(&args.login_domain, &args.client_id)?;
    login::run_login(&config, &ReqwestHttp::new()?, &token_store()?, |url| {
        println!("Opening your browser to log in. If it does not open, visit:\n{url}");
        let _ = open::that(url);
    })
    .await?;
    println!("Logged in.");
    Ok(())
}

type LoginProblemWatch = watch::Receiver<Option<LoginProblem>>;

fn login_credentials(
    args: &ServeArgs,
) -> anyhow::Result<(SharedCredentialsProvider, LoginProblemWatch)> {
    let provider = login::provider_config(
        required(&args.login_domain, "login-domain")?,
        required(&args.client_id, "client-id")?,
    )?;
    let pool = IdentityPool {
        region: args.region.clone(),
        user_pool_id: required(&args.user_pool_id, "user-pool-id")?.to_owned(),
        identity_pool_id: required(&args.identity_pool_id, "identity-pool-id")?.to_owned(),
    };
    let source = CognitoSource::new(ReqwestHttp::new()?, provider, pool);
    let attacher = IotPolicyAttacher::new(args.region.clone());
    let credentials = LoginCredentials::new(token_store()?, source, attacher);
    let problem = credentials.problem();
    Ok((SharedCredentialsProvider::new(credentials), problem))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    match Cli::parse() {
        Cli {
            command: Some(Command::Login(args)),
            ..
        } => run_login(args).await,
        Cli {
            command: Some(Command::Status),
            ..
        } => {
            println!("{}", login::status_line(&token_store()?)?);
            Ok(())
        }
        Cli {
            serve: Some(args), ..
        } => serve(args).await,
        Cli { .. } => unreachable!("clap requires a subcommand or a port"),
    }
}

/// Resolves when the login credentials report a problem retrying cannot fix;
/// never, when credentials come from a profile.
async fn login_problem_arrived(problem: Option<LoginProblemWatch>) -> LoginProblem {
    let Some(mut problem) = problem else {
        return std::future::pending().await;
    };
    let found = problem.wait_for(Option::is_some).await.map(|found| *found);
    match found {
        Ok(found) => found.unwrap_or(LoginProblem::Expired),
        Err(_) => std::future::pending().await,
    }
}

async fn serve(args: ServeArgs) -> anyhow::Result<()> {
    init_tracing(args.verbose);
    let name = chosen_name(&args)?;

    let mut loader =
        aws_config::defaults(BehaviorVersion::latest()).region(Region::new(args.region.clone()));
    let login_problem = match &args.profile {
        Some(profile) => {
            loader = loader.profile_name(profile);
            None
        }
        None => {
            let (credentials, problem) = login_credentials(&args)?;
            loader = loader.credentials_provider(credentials);
            Some(problem)
        }
    };
    let sdk_config = loader.load().await;
    let credentials = sdk_config
        .credentials_provider()
        .context("no AWS credentials found")?;

    let (reporter, mut lines) = Reporter::channel();
    let printer = tokio::spawn(async move {
        // Tokio's stdout writes off the runtime threads, so a stalled
        // terminal cannot block a stream.
        let mut stdout = tokio::io::stdout();
        while let Some(line) = lines.recv().await {
            let _ = stdout.write_all(format!("{line}\n").as_bytes()).await;
            let _ = stdout.flush().await;
        }
    });
    reporter.banner(&format!("https://{name}.{}", args.domain), args.port);

    let (trigger, shutdown) = shutdown::channel();
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        trigger.request();
        // A second Ctrl-C leaves at once, whatever is still shutting down.
        let _ = tokio::signal::ctrl_c().await;
        std::process::exit(130);
    });

    let supervisor = Supervisor {
        name,
        takeover: false,
        connector: MqttConnector::new(args.iot_endpoint, args.region, credentials),
        registry: DynamoRegistry::new(DynamoTable::new(
            aws_sdk_dynamodb::Client::new(&sdk_config),
            args.table,
        )),
        origin: Origin::new(args.port),
        reporter,
        timing: Timing::default(),
    };
    let exit = tokio::select! {
        exit = supervisor.run(shutdown) => exit?,
        problem = login_problem_arrived(login_problem) => bail!("{problem}"),
    };
    let _ = printer.await;
    match exit {
        Exit::Shutdown => Ok(()),
        Exit::Displaced => bail!("another CLI took over this name; this Tunnel has stopped"),
        Exit::Released => bail!("this name was released; this Tunnel has stopped"),
    }
}
