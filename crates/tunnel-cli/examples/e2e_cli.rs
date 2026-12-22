//! The real CLI library for the end-to-end test: `Supervisor`, `Connection`
//! and `MqttConnector::without_tls` against a local broker's websocket
//! listener, with an in-memory registry. Usage:
//! `e2e_cli <broker-websocket-port> <origin-port> <name> <speedup>`.
//!
//! Besides the CLI's own output lines, it prints `REGISTRY ready <generation>`
//! whenever it marks the Tunnel ready, which is how the test's bridge learns
//! the generation a DynamoDB read would give it. Ctrl-C shuts down cleanly;
//! when stdin closes, the parent is gone and the process exits at once so a
//! crashed test run leaves no CLI behind.

use aws_credential_types::provider::SharedCredentialsProvider;
use aws_credential_types::Credentials;
use tokio::io::AsyncWriteExt;
use tunnel_cli::mqtt::MqttConnector;
use tunnel_cli::origin::Origin;
use tunnel_cli::registry::{ClaimMode, PresenceError, Registry};
use tunnel_cli::report::Reporter;
use tunnel_cli::shutdown;
use tunnel_cli::supervisor::Supervisor;
use tunnel_cli::timing::Timing;

struct AnnouncingRegistry {
    reporter: Reporter,
}

impl Registry for AnnouncingRegistry {
    async fn claim(&self, _: &str, _: &str, _: ClaimMode<'_>) -> Result<(), PresenceError> {
        Ok(())
    }

    async fn renew(&self, _: &str, generation: &str) -> Result<(), PresenceError> {
        self.reporter.line(format!("REGISTRY ready {generation}"));
        Ok(())
    }

    async fn clear(&self, _: &str, generation: &str) -> Result<(), PresenceError> {
        self.reporter.line(format!("REGISTRY cleared {generation}"));
        Ok(())
    }
}

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let mut next = |what: &str| args.next().unwrap_or_else(|| panic!("missing {what}"));
    let websocket_port = next("broker websocket port");
    let origin_port: u16 = next("origin port")
        .parse()
        .expect("origin port is a number");
    let name = next("name");
    let speedup: u32 = next("speedup").parse().expect("speedup is a number");

    let credentials = Credentials::new("AKIDEXAMPLE", "secret-example-key", None, None, "e2e");
    let connector = MqttConnector::new(
        format!("127.0.0.1:{websocket_port}"),
        "example-region-1".to_owned(),
        SharedCredentialsProvider::new(credentials),
    )
    .without_tls();

    let (reporter, mut lines) = Reporter::channel();
    let printer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(line) = lines.recv().await {
            let _ = stdout.write_all(format!("{line}\n").as_bytes()).await;
            let _ = stdout.flush().await;
        }
    });

    tokio::spawn(async {
        let _ = tokio::io::copy(&mut tokio::io::stdin(), &mut tokio::io::sink()).await;
        eprintln!("e2e_cli: stdin closed, so the test runner is gone; exiting");
        std::process::exit(0);
    });

    let (trigger, shutdown) = shutdown::channel();
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        trigger.request();
    });

    let supervisor = Supervisor {
        name,
        takeover: false,
        connector,
        registry: AnnouncingRegistry {
            reporter: reporter.clone(),
        },
        origin: Origin::new(origin_port),
        reporter: reporter.clone(),
        timing: Timing::accelerated(speedup),
    };
    let exit = supervisor.run(shutdown).await;
    reporter.line(format!("exit: {exit:?}"));
    drop(reporter);
    let _ = printer.await;
    // The runtime would otherwise wait for the blocking stdin read to finish.
    std::process::exit(0);
}
