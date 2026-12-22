mod args;
mod serve;
mod session;

use std::io::Write;
use std::process::ExitCode;
use std::time::SystemTime;

use anyhow::Context;
use tunnel_cli::access::Email;
use tunnel_cli::commands;
use tunnel_cli::config::{fill_by_prompting, Config};
use tunnel_cli::credentials::LoginProblem;
use tunnel_cli::login::{self, LoginState, ReqwestHttp};
use tunnel_cli::registry::epoch_seconds;
use tunnel_cli::signing_keys::{Change, KvsKeyStore};
use tunnel_cli::status::{self, EdgeCheck, ReqwestProbe};

use args::{AllowCommand, Cli, Command, InitArgs, NamesCommand, RevokeArgs, VisitorsCommand};
use session::{table, token_store, Purpose, Session};

/// 2 is clap's own code for a usage error.
const EXIT_FAILURE: u8 = 1;
const EXIT_LOGIN_REQUIRED: u8 = 3;

#[tokio::main]
async fn main() -> ExitCode {
    let (cli, typed) = Cli::parse_with_flags();
    match run(cli, typed).await {
        Ok(code) => code,
        Err(error) => {
            eprintln!("tunnel: {error:#}");
            exit_code(&error)
        }
    }
}

fn exit_code(error: &anyhow::Error) -> ExitCode {
    let login_required = error
        .chain()
        .any(|cause| cause.downcast_ref::<LoginProblem>() == Some(&LoginProblem::Expired));
    ExitCode::from(if login_required {
        EXIT_LOGIN_REQUIRED
    } else {
        EXIT_FAILURE
    })
}

/// File first, then whatever flags and environment variables set.
fn settings(flags: Config) -> anyhow::Result<Config> {
    let config = Config::load(&Config::default_path()?)?.overridden_by(flags);
    config.validate()?;
    Ok(config)
}

fn now() -> u64 {
    epoch_seconds(SystemTime::now())
}

async fn run(cli: Cli, typed: Config) -> anyhow::Result<ExitCode> {
    let flags = cli.settings.into_config();
    let Some(command) = cli.command else {
        let serve = cli.serve.expect("clap requires a subcommand or a port");
        serve::run(serve, settings(flags)?).await?;
        return Ok(ExitCode::SUCCESS);
    };
    match command {
        Command::Init(args) => init(args, typed)?,
        Command::Login => login(&settings(flags)?).await?,
        Command::Status => return status(&settings(flags)?).await,
        Command::Names(command) => names(command, &settings(flags)?).await?,
        Command::Allow(command) => allow(command, &settings(flags)?).await?,
        Command::Visitors(command) => visitors(command, &settings(flags)?).await?,
        Command::Revoke(args) => revoke(args, &settings(flags)?).await?,
    }
    Ok(ExitCode::SUCCESS)
}

fn init(args: InitArgs, typed_flags: Config) -> anyhow::Result<()> {
    let path = Config::default_path()?;
    let existing = Config::load_strict(&path)?;
    let from_outputs = match &args.outputs {
        Some(file) => {
            let text = std::fs::read_to_string(file)
                .with_context(|| format!("cannot read {}", file.display()))?;
            Config::from_outputs(&text)?
        }
        None => Config::default(),
    };
    let mut config = existing
        .clone()
        .overridden_by(from_outputs)
        .overridden_by(typed_flags);
    fill_by_prompting(
        &mut config,
        &mut std::io::stdin().lock(),
        &mut std::io::stderr(),
    )?;
    config.validate()?;
    if path.exists() {
        eprintln!(
            "Replacing {}; keys not named here are kept.",
            path.display()
        );
    }
    config.save(&path)?;
    println!("Wrote {}.", path.display());
    println!("Next: run `tunnel login`, then `tunnel status`.");
    Ok(())
}

async fn login(config: &Config) -> anyhow::Result<()> {
    serve::init_tracing(false);
    let provider = login::provider_config(
        config.require("login_domain")?,
        config.require("client_id")?,
    )?;
    login::run_login(&provider, &ReqwestHttp::new()?, &token_store()?, |url| {
        println!("Opening your browser to log in. If it does not open, visit:\n{url}");
        let _ = open::that(url);
    })
    .await?;
    println!("Logged in.");
    Ok(())
}

async fn status(config: &Config) -> anyhow::Result<ExitCode> {
    let state = login::login_state(&token_store()?)?;
    match config.profile.as_deref() {
        Some(profile) => {
            println!("login: not used; AWS credentials come from the profile `{profile}`");
        }
        None => println!("login: {}", login::status_line(state)),
    }
    if config.profile.is_none() && state == LoginState::LoggedOut {
        return Ok(ExitCode::from(EXIT_LOGIN_REQUIRED));
    }
    let session = Session::open(config, Purpose::Admin).await?;
    let table = table(&session, config)?;
    let report = status::collect(
        &table,
        &ReqwestProbe::new()?,
        config.require("domain")?,
        now(),
    )
    .await;
    for line in report.lines() {
        println!("{line}");
    }
    if matches!(report.registry, status::Registry::Unreachable(_)) {
        let login_problem = session
            .login_problem
            .as_ref()
            .and_then(|watch| *watch.borrow());
        if let Some(problem) = login_problem {
            eprintln!("tunnel: {problem}");
            return Ok(exit_code(&problem.into()));
        }
        return Ok(ExitCode::from(EXIT_FAILURE));
    }
    let healthy = matches!(
        report.edge,
        EdgeCheck::LoginRedirect | EdgeCheck::NotActivePage
    );
    Ok(ExitCode::from(if healthy { 0 } else { EXIT_FAILURE }))
}

async fn names(command: NamesCommand, config: &Config) -> anyhow::Result<()> {
    let release = match &command {
        NamesCommand::Ls => None,
        NamesCommand::Release { name, .. } => Some(tunnel_cli::names::from_flag(name)?),
    };
    let session = Session::open(config, Purpose::Admin).await?;
    let table = table(&session, config)?;
    let mut out = std::io::stdout();
    match (command, release) {
        (NamesCommand::Release { force, .. }, Some(name)) => {
            commands::names_release(&table, &name, force, now(), &mut out).await
        }
        _ => commands::names_ls(&table, now(), &mut out).await,
    }
    .map_err(|error| session.explain(error))
}

async fn allow(command: AllowCommand, config: &Config) -> anyhow::Result<()> {
    let email = match &command {
        AllowCommand::Add { email } | AllowCommand::Rm { email } => Some(Email::parse(email)?),
        AllowCommand::Ls => None,
    };
    let session = Session::open(config, Purpose::Admin).await?;
    let table = table(&session, config)?;
    let mut out = std::io::stdout();
    match (command, email) {
        (AllowCommand::Add { .. }, Some(email)) => {
            commands::allow_add(&table, &email, now(), &mut out).await
        }
        (AllowCommand::Rm { .. }, Some(email)) => {
            commands::allow_rm(&table, &email, &mut out).await
        }
        _ => commands::allow_ls(&table, &mut out).await,
    }
    .map_err(|error| session.explain(error))
}

async fn visitors(command: VisitorsCommand, config: &Config) -> anyhow::Result<()> {
    let (tunnel, email) = match &command {
        VisitorsCommand::Add { email, tunnel } | VisitorsCommand::Rm { email, tunnel } => {
            (tunnel, Some(Email::parse(email)?))
        }
        VisitorsCommand::Ls { tunnel } => (tunnel, None),
    };
    let name = serve::name_from_flag_or_directory(tunnel.name.as_deref())?;
    let name_is_default = tunnel.name.is_none();
    let session = Session::open(config, Purpose::Admin).await?;
    let table = table(&session, config)?;
    let mut out = std::io::stdout();
    match (command, email) {
        (VisitorsCommand::Add { .. }, Some(email)) => {
            commands::visitors_add(&table, &name, &email, now(), name_is_default, &mut out).await
        }
        (VisitorsCommand::Rm { .. }, Some(email)) => {
            commands::visitors_rm(&table, &name, &email, &mut out).await
        }
        _ => commands::visitors_ls(&table, &name, &mut out).await,
    }
    .map_err(|error| session.explain(error))
}

async fn revoke(args: RevokeArgs, config: &Config) -> anyhow::Result<()> {
    let session = Session::open(config, Purpose::Admin).await?;
    let store = KvsKeyStore::new(
        aws_sdk_cloudfrontkeyvaluestore::Client::new(&session.sdk_config),
        config.require("signing_key_store_arn")?.to_owned(),
    );
    let change = if args.all {
        Change::RevokeAll
    } else {
        Change::Rotate
    };
    let mut out = std::io::stdout();
    commands::revoke(&store, change, &mut rand::rng(), &mut out)
        .await
        .map_err(|error| session.explain(error))?;
    out.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_missing_or_expired_login_is_exit_code_3() {
        let login = anyhow::Error::from(LoginProblem::Expired).context("could not list names");
        assert_eq!(
            format!("{:?}", exit_code(&login)),
            format!("{:?}", ExitCode::from(3))
        );
        for other in [
            anyhow::Error::from(LoginProblem::NotAllowed),
            anyhow::Error::from(LoginProblem::Misconfigured),
            anyhow::anyhow!("the registry is unreachable"),
        ] {
            assert_eq!(
                format!("{:?}", exit_code(&other)),
                format!("{:?}", ExitCode::from(1))
            );
        }
    }
}
