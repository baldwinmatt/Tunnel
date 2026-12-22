//! The real binary: help, exit codes, and `tunnel init` writing the config.
//! Every run gets an empty HOME and no `TUNNEL_*` variables, and none of these
//! commands reads the login store or calls AWS.

use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::{Command, Output, Stdio};

const OUTPUTS: &str = r#"{"TunnelStack": {
  "TunnelDomain": "t.example.test",
  "HomeRegion": "example-region-1",
  "IotDataEndpoint": "a1b2c3d4e5f6g7-ats.iot.example-region-1.amazonaws.com",
  "RegistryTableName": "TunnelStack-Registry1A2B3C4D-XYZ",
  "SigningKeyStoreArn": "arn:aws:cloudfront::123456789012:key-value-store/11111111-2222-3333-4444-555555555555",
  "UserPoolId": "example-region-1_AbCdEf123",
  "CliAppClientId": "1example23456789abcdefghij",
  "CognitoLoginDomain": "tunnel-abc123.auth.example-region-1.amazoncognito.com",
  "IdentityPoolId": "example-region-1:11111111-2222-3333-4444-555555555555"
}}"#;

fn tunnel(home: &Path, arguments: &[&str], variables: &[(&str, &str)], stdin: &str) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_tunnel"));
    command
        .args(arguments)
        .env_clear()
        .env("HOME", home)
        .envs(variables.iter().copied())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(stdin.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn outputs_file(home: &Path) -> String {
    let path = home.join("outputs.json");
    std::fs::write(&path, OUTPUTS).unwrap();
    path.to_str().unwrap().to_owned()
}

fn config_text(home: &Path) -> String {
    std::fs::read_to_string(home.join(".config/tunnel/config.toml")).unwrap()
}

#[test]
fn help_lists_every_command_and_describes_it() {
    let home = tempfile::tempdir().unwrap();
    let output = tunnel(home.path(), &["--help"], &[], "");
    assert_eq!(output.status.code(), Some(0));
    let help = text(&output.stdout);
    for line in [
        "init",
        "login",
        "status",
        "names",
        "allow",
        "visitors",
        "revoke",
        "Write ~/.config/tunnel/config.toml from the stack outputs",
        "--takeover",
        "--name",
        "--random",
        "--verbose",
        "--signing-key-store-arn",
    ] {
        assert!(help.contains(line), "{line}\n{help}");
    }
    let revoke = text(&tunnel(home.path(), &["revoke", "--help"], &[], "").stdout);
    assert!(
        revoke.contains("--all") && revoke.contains("--rotate"),
        "{revoke}"
    );
    let release = text(&tunnel(home.path(), &["names", "release", "--help"], &[], "").stdout);
    assert!(release.contains("--force"), "{release}");
}

#[test]
fn usage_errors_exit_with_2() {
    let home = tempfile::tempdir().unwrap();
    for arguments in [
        &[][..],
        &["revoke"],
        &["revoke", "--all", "--rotate"],
        &["names", "release"],
        &["allow", "add"],
        &["3000", "--name", "a", "--random"],
        &["--nonsense"],
    ] {
        let output = tunnel(home.path(), arguments, &[], "");
        assert_eq!(output.status.code(), Some(2), "{arguments:?}");
    }
}

#[test]
fn a_command_without_its_settings_fails_and_points_at_init() {
    let home = tempfile::tempdir().unwrap();
    let output = tunnel(home.path(), &["names", "ls"], &[], "");
    assert_eq!(output.status.code(), Some(1));
    let message = text(&output.stderr);
    assert!(
        message.contains("--region") && message.contains("tunnel init"),
        "{message}"
    );
}

#[test]
fn init_writes_the_config_with_mode_0600_and_says_what_comes_next() {
    let home = tempfile::tempdir().unwrap();
    let outputs = outputs_file(home.path());
    let output = tunnel(home.path(), &["init", "--outputs", &outputs], &[], "");
    assert_eq!(output.status.code(), Some(0), "{}", text(&output.stderr));
    assert!(text(&output.stdout).contains("tunnel login"));
    let path = home.path().join(".config/tunnel/config.toml");
    assert_eq!(
        std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let written = config_text(home.path());
    assert!(written.contains("domain = \"t.example.test\""), "{written}");
    assert!(
        written.contains("table = \"TunnelStack-Registry1A2B3C4D-XYZ\""),
        "{written}"
    );
}

#[test]
fn init_rejects_a_bad_value_and_writes_nothing() {
    let home = tempfile::tempdir().unwrap();
    let outputs = outputs_file(home.path());
    let output = tunnel(
        home.path(),
        &[
            "init",
            "--outputs",
            &outputs,
            "--domain",
            "https://t.example.test/",
        ],
        &[],
        "",
    );
    assert_eq!(output.status.code(), Some(1));
    assert!(text(&output.stderr).contains("`domain` is not valid"));
    assert!(!home.path().join(".config/tunnel/config.toml").exists());
}

#[test]
fn flags_beat_the_environment_which_beats_the_stack_outputs() {
    let home = tempfile::tempdir().unwrap();
    let outputs = outputs_file(home.path());
    let from_environment = tunnel(
        home.path(),
        &["init", "--outputs", &outputs],
        &[
            ("TUNNEL_REGION", "env-region-2"),
            ("TUNNEL_TABLE", "EnvTable"),
        ],
        "",
    );
    assert_eq!(from_environment.status.code(), Some(0));
    let written = config_text(home.path());
    assert!(written.contains("region = \"env-region-2\""), "{written}");
    assert!(written.contains("table = \"EnvTable\""), "{written}");

    let from_flag = tunnel(
        home.path(),
        &["init", "--outputs", &outputs, "--region", "flag-region-3"],
        &[("TUNNEL_REGION", "env-region-2")],
        "",
    );
    assert_eq!(from_flag.status.code(), Some(0));
    assert!(config_text(home.path()).contains("region = \"flag-region-3\""));
}

#[test]
fn init_asks_for_missing_values_on_stdin() {
    let home = tempfile::tempdir().unwrap();
    let answers = [
        "example-region-1",
        "t.example.test",
        "tunnel-abc123.auth.example-region-1.amazoncognito.com",
        "1example23456789abcdefghij",
        "example-region-1_AbCdEf123",
        "example-region-1:11111111-2222-3333-4444-555555555555",
        "a1b2c3d4e5f6g7-ats.iot.example-region-1.amazonaws.com",
        "TunnelStack-Registry1A2B3C4D-XYZ",
        "arn:aws:cloudfront::123456789012:key-value-store/11111111-2222-3333-4444-555555555555",
    ]
    .join("\n");
    let output = tunnel(home.path(), &["init"], &[], &format!("{answers}\n"));
    assert_eq!(output.status.code(), Some(0), "{}", text(&output.stderr));
    assert!(text(&output.stderr).contains("region (stack output HomeRegion)"));
    assert!(config_text(home.path()).contains("region = \"example-region-1\""));

    let closed = tunnel(home.path(), &["init"], &[], "");
    assert_eq!(closed.status.code(), Some(1));
}

#[test]
fn the_written_config_is_what_other_commands_read_and_input_is_checked_before_aws() {
    let home = tempfile::tempdir().unwrap();
    let outputs = outputs_file(home.path());
    tunnel(home.path(), &["init", "--outputs", &outputs], &[], "");
    // The address is refused before any credentials are looked for.
    let output = tunnel(
        home.path(),
        &["visitors", "add", "not-an-email", "--name", "demo"],
        &[],
        "",
    );
    assert_eq!(output.status.code(), Some(1));
    assert!(
        text(&output.stderr).contains("email address"),
        "{}",
        text(&output.stderr)
    );
}
