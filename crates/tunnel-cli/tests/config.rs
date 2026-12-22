//! `~/.config/tunnel/config.toml`: validation, stack outputs, file mode and precedence.

use std::os::unix::fs::PermissionsExt;

use tunnel_cli::config::{fill_by_prompting, Config, ConfigError};

pub const OUTPUTS: &str = r#"{
  "TunnelStack": {
    "TunnelDomain": "t.example.test",
    "HomeRegion": "example-region-1",
    "IotDataEndpoint": "a1b2c3d4e5f6g7-ats.iot.example-region-1.amazonaws.com",
    "RegistryTableName": "TunnelStack-Registry1A2B3C4D-XYZ",
    "SchemaVersion": "1",
    "SigningKeyStoreArn": "arn:aws:cloudfront::123456789012:key-value-store/11111111-2222-3333-4444-555555555555",
    "UserPoolId": "example-region-1_AbCdEf123",
    "CliAppClientId": "1example23456789abcdefghij",
    "CognitoLoginDomain": "tunnel-abc123.auth.example-region-1.amazoncognito.com",
    "IdentityPoolId": "example-region-1:11111111-2222-3333-4444-555555555555"
  }
}"#;

fn complete() -> Config {
    Config::from_outputs(OUTPUTS).unwrap()
}

#[test]
fn the_stack_outputs_fill_every_key_except_the_profile() {
    let config = complete();
    assert_eq!(config.domain.as_deref(), Some("t.example.test"));
    assert_eq!(config.region.as_deref(), Some("example-region-1"));
    assert_eq!(
        config.iot_endpoint.as_deref(),
        Some("a1b2c3d4e5f6g7-ats.iot.example-region-1.amazonaws.com")
    );
    assert_eq!(
        config.table.as_deref(),
        Some("TunnelStack-Registry1A2B3C4D-XYZ")
    );
    assert_eq!(
        config.client_id.as_deref(),
        Some("1example23456789abcdefghij")
    );
    assert_eq!(
        config.login_domain.as_deref(),
        Some("tunnel-abc123.auth.example-region-1.amazoncognito.com")
    );
    assert_eq!(
        config.user_pool_id.as_deref(),
        Some("example-region-1_AbCdEf123")
    );
    assert!(config
        .identity_pool_id
        .as_deref()
        .unwrap()
        .starts_with("example-region-1:"));
    assert!(config
        .signing_key_store_arn
        .as_deref()
        .unwrap()
        .contains("key-value-store/"));
    assert_eq!(config.profile, None);
    assert_eq!(config.missing(), Vec::<&str>::new());
    config.validate().unwrap();
}

#[test]
fn outputs_may_be_flat_or_one_of_several_stacks() {
    let flat: serde_json::Value =
        serde_json::from_str::<serde_json::Value>(OUTPUTS).unwrap()["TunnelStack"].clone();
    assert_eq!(Config::from_outputs(&flat.to_string()).unwrap(), complete());

    let several = format!(
        r#"{{"Other": {{"Unrelated": "x"}}, "TunnelStack": {}}}"#,
        flat
    );
    assert_eq!(Config::from_outputs(&several).unwrap(), complete());

    let two = format!(r#"{{"A": {flat}, "B": {flat}}}"#);
    assert!(matches!(
        Config::from_outputs(&two),
        Err(ConfigError::Outputs(_))
    ));
}

#[test]
fn outputs_that_are_not_a_tunnel_stack_are_refused() {
    for bad in [
        "",
        "not json",
        "[]",
        r#"{"S": {"Other": "x"}}"#,
        r#"{"S": {"TunnelDomain": 3}}"#,
    ] {
        assert!(
            matches!(Config::from_outputs(bad), Err(ConfigError::Outputs(_))),
            "{bad}"
        );
    }
}

#[test]
fn missing_outputs_are_named() {
    let partial = r#"{"S": {"TunnelDomain": "t.example.test", "HomeRegion": "example-region-1"}}"#;
    let config = Config::from_outputs(partial).unwrap();
    assert_eq!(
        config.missing(),
        [
            "login_domain",
            "client_id",
            "user_pool_id",
            "identity_pool_id",
            "iot_endpoint",
            "table",
            "signing_key_store_arn"
        ]
    );
}

#[test]
fn the_file_round_trips_with_mode_0600_in_a_private_directory() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join(".config/tunnel/config.toml");
    let mut config = complete();
    config.profile = Some("example-profile".to_owned());
    config.save(&path).unwrap();

    assert_eq!(Config::load(&path).unwrap(), config);
    let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&path), 0o600);
    assert_eq!(mode(path.parent().unwrap()), 0o700);
    let leftovers: Vec<_> = std::fs::read_dir(path.parent().unwrap()).unwrap().collect();
    assert_eq!(leftovers.len(), 1, "no temporary file is left behind");
}

#[test]
fn saving_again_replaces_the_file_and_keeps_the_mode() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("config.toml");
    std::fs::write(&path, "region = \"old\"\n").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    complete().save(&path).unwrap();
    assert_eq!(
        std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(Config::load(&path).unwrap(), complete());
}

#[test]
fn the_file_holds_the_config_keys_and_nothing_else() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("config.toml");
    complete().save(&path).unwrap();
    let text = std::fs::read_to_string(&path).unwrap();
    let keys: Vec<&str> = text
        .lines()
        .filter_map(|line| line.split_once(" = ").map(|(key, _)| key))
        .collect();
    assert_eq!(
        keys,
        [
            "region",
            "domain",
            "login_domain",
            "client_id",
            "user_pool_id",
            "identity_pool_id",
            "iot_endpoint",
            "table",
            "signing_key_store_arn"
        ]
    );
    assert!(!text.contains("token") && !text.contains("secret"));
}

#[test]
fn a_missing_file_is_an_empty_config_and_a_broken_one_is_an_error() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("config.toml");
    assert_eq!(Config::load(&path).unwrap(), Config::default());
    assert_eq!(Config::load_strict(&path).unwrap(), Config::default());
    std::fs::write(&path, "region = [").unwrap();
    assert!(matches!(Config::load(&path), Err(ConfigError::File(_))));
}

#[test]
fn unknown_keys_do_not_block_a_command_but_are_refused_before_init_rewrites_the_file() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("config.toml");
    std::fs::write(&path, "regoin = \"x\"\nregion = \"example-region-1\"\n").unwrap();
    assert_eq!(
        Config::load(&path).unwrap().region.as_deref(),
        Some("example-region-1")
    );
    assert!(matches!(
        Config::load_strict(&path),
        Err(ConfigError::File(_))
    ));
}

#[test]
fn a_stale_file_value_does_not_block_what_a_flag_overrides() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("config.toml");
    std::fs::write(&path, "login_domain = \"https://stale.example.test/\"\n").unwrap();
    let file = Config::load(&path).unwrap();
    assert!(
        file.validate().is_err(),
        "the stale value is still invalid on its own"
    );
    let flags = Config {
        login_domain: Some("tunnel-abc123.auth.example-region-1.amazoncognito.com".to_owned()),
        ..Config::default()
    };
    file.overridden_by(flags).validate().unwrap();
}

#[test]
fn bad_values_are_rejected_by_key() {
    let cases: [(&str, &str); 24] = [
        ("region", "Example-Region-1"),
        ("region", "example region 1"),
        ("region", ""),
        ("domain", "https://t.example.test"),
        ("domain", "t.example.test/"),
        ("domain", "t.example.test:443"),
        ("login_domain", "evil.example/.test"),
        ("iot_endpoint", "a@b.example.test"),
        ("client_id", ""),
        ("client_id", "has space"),
        ("client_id", "a/b"),
        ("user_pool_id", "nounderscore"),
        ("user_pool_id", "example-region-1_"),
        ("user_pool_id", "example-region-1_a b"),
        ("identity_pool_id", "example-region-1_uuid"),
        ("identity_pool_id", "example-region-1:not-a-uuid"),
        ("table", "ab"),
        ("table", "has space"),
        ("table", "a/b/c"),
        ("signing_key_store_arn", "not-an-arn"),
        (
            "signing_key_store_arn",
            "arn:aws:cloudfront::123456789012:distribution/E123",
        ),
        (
            "signing_key_store_arn",
            "arn:aws:cloudfront::12345:key-value-store/abc",
        ),
        ("profile", ""),
        ("profile", "line\nbreak"),
    ];
    for (key, value) in cases {
        let mut config = Config::default();
        assert!(config.set(key, value.to_owned()), "{key} is a config key");
        let error = config.validate().unwrap_err();
        assert!(
            matches!(&error, ConfigError::Invalid { key: found, .. } if *found == key),
            "{key}={value:?}: {error:?}"
        );
    }
}

#[test]
fn flags_and_environment_override_the_file() {
    let file = complete();
    let flags = Config {
        region: Some("other-region-2".to_owned()),
        table: Some("OtherTable".to_owned()),
        ..Config::default()
    };
    let merged = file.clone().overridden_by(flags);
    assert_eq!(merged.region.as_deref(), Some("other-region-2"));
    assert_eq!(merged.table.as_deref(), Some("OtherTable"));
    assert_eq!(merged.domain, file.domain);
    assert_eq!(merged.client_id, file.client_id);
}

#[test]
fn a_missing_setting_names_the_flag_the_variable_and_init() {
    let config = Config::default();
    let error = config.require("signing_key_store_arn").unwrap_err();
    let message = error.to_string();
    assert!(message.contains("--signing-key-store-arn"), "{message}");
    assert!(
        message.contains("TUNNEL_SIGNING_KEY_STORE_ARN"),
        "{message}"
    );
    assert!(message.contains("tunnel init"), "{message}");
    assert_eq!(
        complete().require("table").unwrap(),
        "TunnelStack-Registry1A2B3C4D-XYZ"
    );
}

#[test]
fn init_asks_only_for_what_is_still_missing() {
    let mut config = Config::from_outputs(r#"{"S": {"TunnelDomain": "t.example.test", "HomeRegion": "example-region-1", "RegistryTableName": "Table1"}}"#).unwrap();
    let answers = "tunnel-abc123.auth.example-region-1.amazoncognito.com\n1example23456789abcdefghij\nexample-region-1_AbCdEf123\nexample-region-1:11111111-2222-3333-4444-555555555555\na1b2c3d4e5f6g7-ats.iot.example-region-1.amazonaws.com\narn:aws:cloudfront::123456789012:key-value-store/11111111-2222-3333-4444-555555555555\n";
    let mut prompts = Vec::new();
    fill_by_prompting(&mut config, &mut answers.as_bytes(), &mut prompts).unwrap();
    assert_eq!(config.missing(), Vec::<&str>::new());
    let shown = String::from_utf8(prompts).unwrap();
    assert!(
        shown.contains("login_domain (stack output CognitoLoginDomain)"),
        "{shown}"
    );
    assert!(!shown.contains("table"), "{shown}");
    assert!(!shown.contains("profile"), "an optional key is never asked");
}

#[test]
fn init_stops_at_an_empty_answer_or_a_closed_input() {
    let mut config = Config::default();
    let error = fill_by_prompting(&mut config, &mut "\n".as_bytes(), &mut Vec::new()).unwrap_err();
    assert!(
        matches!(error, ConfigError::Missing { key: "region", .. }),
        "{error:?}"
    );
    let mut config = Config::default();
    let error = fill_by_prompting(&mut config, &mut "".as_bytes(), &mut Vec::new()).unwrap_err();
    assert!(
        matches!(error, ConfigError::Missing { key: "region", .. }),
        "{error:?}"
    );
}
