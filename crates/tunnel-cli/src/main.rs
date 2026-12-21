use tokio::io::AsyncWriteExt;

use anyhow::{bail, Context};
use aws_config::{BehaviorVersion, Region};
use clap::Parser;
use tracing_subscriber::EnvFilter;
use tunnel_cli::mqtt::MqttConnector;
use tunnel_cli::names;
use tunnel_cli::origin::Origin;
use tunnel_cli::registry::DynamoRegistry;
use tunnel_cli::report::Reporter;
use tunnel_cli::shutdown;
use tunnel_cli::supervisor::{Exit, Supervisor};

/// Serve a local Origin as a named Tunnel.
#[derive(Parser)]
#[command(name = "tunnel", version)]
struct Args {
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

    /// AWS profile to take credentials from.
    #[arg(long, env = "TUNNEL_PROFILE")]
    profile: Option<String>,

    /// IoT Core data endpoint host name.
    #[arg(long, env = "TUNNEL_IOT_ENDPOINT")]
    iot_endpoint: String,

    /// Registry table name.
    #[arg(long, env = "TUNNEL_TABLE")]
    table: String,
}

fn chosen_name(args: &Args) -> anyhow::Result<String> {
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

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    init_tracing(args.verbose);
    let name = chosen_name(&args)?;

    let mut loader =
        aws_config::defaults(BehaviorVersion::latest()).region(Region::new(args.region.clone()));
    if let Some(profile) = &args.profile {
        loader = loader.profile_name(profile);
    }
    let sdk_config = loader.load().await;
    let credentials = sdk_config
        .credentials_provider()
        .context("no AWS credentials found for the selected profile")?;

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
        connector: MqttConnector::new(args.iot_endpoint, args.region, credentials),
        registry: DynamoRegistry::new(aws_sdk_dynamodb::Client::new(&sdk_config), args.table),
        origin: Origin::new(args.port),
        reporter,
    };
    let exit = supervisor.run(shutdown).await?;
    let _ = printer.await;
    match exit {
        Exit::Shutdown => Ok(()),
        Exit::Displaced => bail!("another CLI took over this name; this Tunnel has stopped"),
        Exit::Released => bail!("this name was released; this Tunnel has stopped"),
    }
}
