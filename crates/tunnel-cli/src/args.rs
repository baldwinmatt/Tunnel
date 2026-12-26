//! The command line (spec section 7).

use std::path::PathBuf;

use clap::parser::ValueSource;
use clap::{ArgMatches, Args, CommandFactory, FromArgMatches, Parser, Subcommand};
use tunnel_cli::config::Config;

#[derive(Parser)]
#[command(
    name = "tunnel",
    version,
    about = "Serve a local port as a named, authenticated Tunnel.",
    args_conflicts_with_subcommands = true,
    arg_required_else_help = true
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Option<Command>,

    #[command(flatten)]
    pub serve: Option<ServeArgs>,

    #[command(flatten)]
    pub settings: Settings,
}

impl Cli {
    /// Parses the process arguments and exits on a usage error. Also returns
    /// the settings typed on the command line itself, apart from those that
    /// came from `TUNNEL_*` variables: `tunnel init` persists only the former.
    pub fn parse_with_flags() -> (Cli, Config) {
        let matches = Cli::command().get_matches();
        let flags = typed_settings(&matches);
        let cli = Cli::from_arg_matches(&matches).unwrap_or_else(|error| error.exit());
        (cli, flags)
    }
}

fn typed_settings(matches: &ArgMatches) -> Config {
    let mut typed = Config::default();
    let subcommand = matches.subcommand().map(|(_, matches)| matches);
    for key in Config::keys() {
        for matches in std::iter::once(matches).chain(subcommand) {
            if !matches.try_contains_id(key).unwrap_or(false)
                || matches.value_source(key) != Some(ValueSource::CommandLine)
            {
                continue;
            }
            if let Some(value) = matches.get_one::<String>(key) {
                typed.set(key, value.clone());
            }
        }
    }
    typed
}

#[derive(Subcommand)]
pub enum Command {
    /// Write ~/.config/tunnel/config.toml from the stack outputs.
    Init(InitArgs),
    /// Log in with Google through the Tunnel's Cognito user pool.
    Login,
    /// Show the login state, online Tunnels and whether the stack answers.
    Status,
    /// List and release claimed names.
    #[command(subcommand)]
    Names(NamesCommand),
    /// Manage the Allow-list: who may log in as a Visitor.
    #[command(subcommand)]
    Allow(AllowCommand),
    /// Manage the Visitors of one Tunnel.
    #[command(subcommand)]
    Visitors(VisitorsCommand),
    /// Rotate the signing keys, or log everyone out.
    Revoke(RevokeArgs),
}

#[derive(Args)]
pub struct InitArgs {
    /// The file written by `cdk deploy --outputs-file`. Without it, `init`
    /// asks for each value.
    #[arg(long, value_name = "FILE")]
    pub outputs: Option<PathBuf>,
}

#[derive(Subcommand)]
pub enum NamesCommand {
    /// List claimed names with their state and lease.
    Ls,
    /// Delete a name and its visitor list.
    Release {
        name: String,
        /// Release a name that is online, which stops the CLI serving it.
        #[arg(long)]
        force: bool,
    },
}

#[derive(Subcommand)]
pub enum AllowCommand {
    /// Let this person log in as a Visitor.
    Add { email: String },
    /// Remove this person from the Allow-list and from every Tunnel's visitors.
    Rm { email: String },
    /// List the Allow-list.
    Ls,
}

#[derive(Subcommand)]
pub enum VisitorsCommand {
    /// Let this person into a Tunnel; also adds them to the Allow-list.
    Add {
        email: String,
        #[command(flatten)]
        tunnel: TunnelName,
    },
    /// Remove this person from a Tunnel's visitors.
    Rm {
        email: String,
        #[command(flatten)]
        tunnel: TunnelName,
    },
    /// List a Tunnel's visitors.
    Ls {
        #[command(flatten)]
        tunnel: TunnelName,
    },
}

#[derive(Args)]
pub struct TunnelName {
    /// The Tunnel; defaults to the current directory's name.
    #[arg(long = "name")]
    pub name: Option<String>,
}

#[derive(Args)]
#[command(group(clap::ArgGroup::new("change").required(true).args(["all", "rotate"])))]
pub struct RevokeArgs {
    /// Replace both signing keys: every Session and Grant becomes invalid.
    #[arg(long)]
    pub all: bool,
    /// Routine rotation: new Sessions use a new key and nobody is logged out.
    #[arg(long)]
    pub rotate: bool,
}

/// Serve a local Origin as a named Tunnel.
#[derive(Args)]
pub struct ServeArgs {
    /// Port of the Origin on 127.0.0.1.
    pub port: u16,

    /// Name to serve; defaults to the current directory's name.
    #[arg(long, conflicts_with = "random")]
    pub name: Option<String>,

    /// Serve under a random name.
    #[arg(long)]
    pub random: bool,

    /// Take the name over from a CLI that holds it now, which then exits.
    #[arg(long)]
    pub takeover: bool,

    /// Send the Origin `Host: localhost:<port>` and a matching `Origin`.
    #[arg(long)]
    pub rewrite_host: bool,

    /// Trace every frame on stderr.
    #[arg(short, long)]
    pub verbose: bool,
}

/// Each setting comes from a flag, then a `TUNNEL_*` variable, then the file
/// `tunnel init` wrote.
#[derive(Args, Clone, Default)]
pub struct Settings {
    /// Tunnel domain, such as `t.<parent-domain>` (stack output `TunnelDomain`).
    #[arg(long, env = "TUNNEL_DOMAIN", global = true)]
    pub domain: Option<String>,

    /// Home region of the stack (stack output `HomeRegion`).
    #[arg(long, env = "TUNNEL_REGION", global = true)]
    pub region: Option<String>,

    /// Take AWS credentials from this profile instead of `tunnel login`.
    #[arg(long, env = "TUNNEL_PROFILE", global = true)]
    pub profile: Option<String>,

    /// Cognito hosted UI domain (stack output `CognitoLoginDomain`).
    #[arg(long, env = "TUNNEL_LOGIN_DOMAIN", global = true)]
    pub login_domain: Option<String>,

    /// Client id of the CLI app client (stack output `CliAppClientId`).
    #[arg(long, env = "TUNNEL_CLIENT_ID", global = true)]
    pub client_id: Option<String>,

    /// Cognito user pool id (stack output `UserPoolId`).
    #[arg(long, env = "TUNNEL_USER_POOL_ID", global = true)]
    pub user_pool_id: Option<String>,

    /// Cognito identity pool id (stack output `IdentityPoolId`).
    #[arg(long, env = "TUNNEL_IDENTITY_POOL_ID", global = true)]
    pub identity_pool_id: Option<String>,

    /// IoT Core data endpoint host name (stack output `IotDataEndpoint`).
    #[arg(long, env = "TUNNEL_IOT_ENDPOINT", global = true)]
    pub iot_endpoint: Option<String>,

    /// Registry table name (stack output `RegistryTableName`).
    #[arg(long, env = "TUNNEL_TABLE", global = true)]
    pub table: Option<String>,

    /// ARN of the signing key store (stack output `SigningKeyStoreArn`).
    #[arg(long, env = "TUNNEL_SIGNING_KEY_STORE_ARN", global = true)]
    pub signing_key_store_arn: Option<String>,
}

impl Settings {
    pub fn into_config(self) -> Config {
        Config {
            profile: self.profile,
            region: self.region,
            domain: self.domain,
            login_domain: self.login_domain,
            client_id: self.client_id,
            user_pool_id: self.user_pool_id,
            identity_pool_id: self.identity_pool_id,
            iot_endpoint: self.iot_endpoint,
            table: self.table,
            signing_key_store_arn: self.signing_key_store_arn,
        }
    }
}

#[cfg(test)]
mod tests {
    use clap::error::ErrorKind;

    use super::*;

    fn parse(arguments: &[&str]) -> Result<Cli, clap::Error> {
        Cli::try_parse_from(std::iter::once("tunnel").chain(arguments.iter().copied()))
    }

    fn usage_error(arguments: &[&str]) -> ErrorKind {
        parse(arguments).err().expect("a usage error").kind()
    }

    #[test]
    fn only_settings_typed_on_the_command_line_are_reported_as_typed() {
        let matches = Cli::command()
            .try_get_matches_from(["tunnel", "init", "--region", "example-region-1"])
            .unwrap();
        let typed = typed_settings(&matches);
        assert_eq!(typed.region.as_deref(), Some("example-region-1"));
        assert_eq!(typed.table, None);
        assert_eq!(typed.profile, None);
    }

    #[test]
    fn a_port_serves_with_the_default_name() {
        let cli = parse(&["3000"]).unwrap();
        let serve = cli.serve.unwrap();
        assert_eq!(serve.port, 3000);
        assert!(serve.name.is_none() && !serve.random && !serve.takeover && !serve.verbose);
        assert!(cli.command.is_none());
    }

    #[test]
    fn serve_flags() {
        let cli = parse(&["8080", "--name", "demo", "--takeover", "-v"]).unwrap();
        let serve = cli.serve.unwrap();
        assert_eq!(serve.name.as_deref(), Some("demo"));
        assert!(serve.takeover && serve.verbose);
        assert!(!serve.rewrite_host);
        let rewriting = parse(&["8080", "--rewrite-host"]).unwrap();
        assert!(rewriting.serve.unwrap().rewrite_host);
        assert!(parse(&["8080", "--random"]).unwrap().serve.unwrap().random);
        assert_eq!(
            usage_error(&["8080", "--name", "a", "--random"]),
            ErrorKind::ArgumentConflict
        );
        assert_eq!(usage_error(&["70000"]), ErrorKind::ValueValidation);
    }

    #[test]
    fn no_arguments_show_the_help_as_a_usage_error() {
        assert_eq!(
            usage_error(&[]),
            ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand
        );
    }

    #[test]
    fn settings_follow_the_port_or_the_subcommand() {
        let after = parse(&[
            "names",
            "ls",
            "--table",
            "T1",
            "--region",
            "example-region-1",
        ])
        .unwrap();
        assert_eq!(after.settings.table.as_deref(), Some("T1"));
        let serve = parse(&["3000", "--table", "T1"]).unwrap();
        assert_eq!(serve.settings.table.as_deref(), Some("T1"));
    }

    #[test]
    fn init_login_and_status() {
        assert!(matches!(
            parse(&["init"]).unwrap().command,
            Some(Command::Init(InitArgs { outputs: None }))
        ));
        let init = parse(&["init", "--outputs", "out.json"]).unwrap();
        let Some(Command::Init(args)) = init.command else {
            panic!()
        };
        assert_eq!(args.outputs, Some(PathBuf::from("out.json")));
        assert!(matches!(
            parse(&["login"]).unwrap().command,
            Some(Command::Login)
        ));
        assert!(matches!(
            parse(&["status"]).unwrap().command,
            Some(Command::Status)
        ));
    }

    #[test]
    fn names_ls_and_release() {
        assert!(matches!(
            parse(&["names", "ls"]).unwrap().command,
            Some(Command::Names(NamesCommand::Ls))
        ));
        let Some(Command::Names(NamesCommand::Release { name, force })) =
            parse(&["names", "release", "demo", "--force"])
                .unwrap()
                .command
        else {
            panic!()
        };
        assert_eq!((name.as_str(), force), ("demo", true));
        assert_eq!(
            usage_error(&["names", "release"]),
            ErrorKind::MissingRequiredArgument
        );
        assert_eq!(
            usage_error(&["names"]),
            ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand
        );
    }

    #[test]
    fn allow_add_rm_ls() {
        let Some(Command::Allow(AllowCommand::Add { email })) =
            parse(&["allow", "add", "a@example.test"]).unwrap().command
        else {
            panic!()
        };
        assert_eq!(email, "a@example.test");
        assert!(matches!(
            parse(&["allow", "rm", "a@example.test"]).unwrap().command,
            Some(Command::Allow(AllowCommand::Rm { .. }))
        ));
        assert!(matches!(
            parse(&["allow", "ls"]).unwrap().command,
            Some(Command::Allow(AllowCommand::Ls))
        ));
        assert_eq!(
            usage_error(&["allow", "add"]),
            ErrorKind::MissingRequiredArgument
        );
        assert_eq!(
            usage_error(&["allow", "ls", "a@example.test"]),
            ErrorKind::UnknownArgument
        );
    }

    #[test]
    fn visitors_add_rm_ls_with_an_optional_name() {
        let Some(Command::Visitors(VisitorsCommand::Add { email, tunnel })) =
            parse(&["visitors", "add", "a@example.test", "--name", "demo"])
                .unwrap()
                .command
        else {
            panic!()
        };
        assert_eq!(
            (email.as_str(), tunnel.name.as_deref()),
            ("a@example.test", Some("demo"))
        );
        let Some(Command::Visitors(VisitorsCommand::Rm { tunnel, .. })) =
            parse(&["visitors", "rm", "a@example.test"])
                .unwrap()
                .command
        else {
            panic!()
        };
        assert_eq!(tunnel.name, None);
        let Some(Command::Visitors(VisitorsCommand::Ls { tunnel })) =
            parse(&["visitors", "ls", "--name", "demo"])
                .unwrap()
                .command
        else {
            panic!()
        };
        assert_eq!(tunnel.name.as_deref(), Some("demo"));
        assert_eq!(
            usage_error(&["visitors", "add"]),
            ErrorKind::MissingRequiredArgument
        );
    }

    #[test]
    fn revoke_needs_exactly_one_of_all_and_rotate() {
        let Some(Command::Revoke(all)) = parse(&["revoke", "--all"]).unwrap().command else {
            panic!()
        };
        assert!(all.all && !all.rotate);
        let Some(Command::Revoke(rotate)) = parse(&["revoke", "--rotate"]).unwrap().command else {
            panic!()
        };
        assert!(rotate.rotate && !rotate.all);
        assert_eq!(usage_error(&["revoke"]), ErrorKind::MissingRequiredArgument);
        assert_eq!(
            usage_error(&["revoke", "--all", "--rotate"]),
            ErrorKind::ArgumentConflict
        );
    }

    #[test]
    fn unknown_commands_and_flags_are_usage_errors() {
        assert_eq!(usage_error(&["--nonsense"]), ErrorKind::UnknownArgument);
        assert_eq!(
            usage_error(&["names", "frobnicate"]),
            ErrorKind::InvalidSubcommand
        );
    }
}
