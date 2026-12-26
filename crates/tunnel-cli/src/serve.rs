//! `tunnel <port>`: claim the name, connect and serve until Ctrl-C.

use std::time::SystemTime;

use anyhow::{bail, Context};
use tokio::io::AsyncWriteExt;
use tracing_subscriber::EnvFilter;
use tunnel_cli::claims::{self, NameClaim};
use tunnel_cli::config::Config;
use tunnel_cli::credentials::LoginProblem;
use tunnel_cli::mqtt::MqttConnector;
use tunnel_cli::names;
use tunnel_cli::origin::Origin;
use tunnel_cli::registry::{epoch_seconds, DynamoRegistry};
use tunnel_cli::report::Reporter;
use tunnel_cli::shutdown;
use tunnel_cli::supervisor::{Exit, Supervisor};
use tunnel_cli::timing::Timing;

use crate::args::ServeArgs;
use crate::session::{table, LoginProblemWatch, Purpose, Session};

pub fn init_tracing(verbose: bool) {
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

/// The name from `--name`, or sanitised from the current directory.
pub fn name_from_flag_or_directory(flag: Option<&str>) -> anyhow::Result<String> {
    if let Some(flag) = flag {
        return Ok(names::from_flag(flag)?);
    }
    let directory = std::env::current_dir().context("cannot read the current directory")?;
    let directory_name = directory
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    Ok(names::from_directory(directory_name)?)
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

pub async fn run(args: ServeArgs, config: Config) -> anyhow::Result<()> {
    init_tracing(args.verbose);
    let domain = config.require("domain")?.to_owned();
    let region = config.require("region")?.to_owned();
    let iot_endpoint = config.require("iot_endpoint")?.to_owned();
    let session = Session::open(&config, Purpose::Serve).await?;
    let credentials = session
        .sdk_config
        .credentials_provider()
        .context("no AWS credentials found")?;

    let table = table(&session, &config)?;
    let now = epoch_seconds(SystemTime::now());
    let (name, claimed) = claim(&args, &table, now)
        .await
        .map_err(|error| session.explain(error))?;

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
    if claimed == NameClaim::Created {
        reporter.line(format!("Claimed the name `{name}`."));
    }
    reporter.banner(&format!("https://{name}.{domain}"), args.port);

    let (trigger, shutdown) = shutdown::channel();
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        trigger.request();
        // A second Ctrl-C leaves at once, whatever is still shutting down.
        let _ = tokio::signal::ctrl_c().await;
        std::process::exit(130);
    });

    let mut origin = Origin::new(args.port);
    if args.rewrite_host {
        origin = origin.rewriting_host();
    }
    let supervisor = Supervisor {
        name,
        takeover: args.takeover,
        connector: MqttConnector::new(iot_endpoint, region, credentials),
        registry: DynamoRegistry::new(table),
        origin,
        reporter,
        timing: Timing::default(),
    };
    let exit = tokio::select! {
        exit = supervisor.run(shutdown) => exit?,
        problem = login_problem_arrived(session.login_problem.clone()) => return Err(problem.into()),
    };
    let _ = printer.await;
    match exit {
        Exit::Shutdown => Ok(()),
        Exit::Displaced => bail!("another CLI took over this name; this Tunnel has stopped"),
        Exit::Released => bail!("this name was released; this Tunnel has stopped"),
    }
}

async fn claim(
    args: &ServeArgs,
    table: &tunnel_cli::table::DynamoTable,
    now: u64,
) -> anyhow::Result<(String, NameClaim)> {
    if args.random {
        let name = claims::claim_random(table, &mut rand::rng(), now).await?;
        return Ok((name, NameClaim::Created));
    }
    let name = name_from_flag_or_directory(args.name.as_deref())?;
    let claimed = claims::claim_name(table, &name, now).await?;
    Ok((name, claimed))
}
