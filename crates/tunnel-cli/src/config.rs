//! `~/.config/tunnel/config.toml` (spec section 7): the stack outputs the CLI
//! needs, written by `tunnel init`. It holds no secrets. Flags and `TUNNEL_*`
//! environment variables override it key by key.

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use crate::credentials_store::write_private_atomic;
use crate::login::is_bare_host_name;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ConfigError {
    #[error(
        "`--{flag}` is not set: pass it, set {variable}, or run `tunnel init`",
        flag = flag_of(key),
        variable = variable_of(key)
    )]
    Missing { key: &'static str },
    #[error("`{key}` is not valid: {reason}")]
    Invalid {
        key: &'static str,
        reason: &'static str,
    },
    #[error("the stack outputs cannot be used: {0}")]
    Outputs(String),
    #[error("cannot use the config file: {0}")]
    File(String),
}

fn flag_of(key: &str) -> String {
    key.replace('_', "-")
}

fn variable_of(key: &str) -> String {
    format!("TUNNEL_{}", key.to_ascii_uppercase())
}

/// Every key is optional on its own; a command asks for the ones it needs
/// with [`Config::require`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// Take AWS credentials from this profile instead of `tunnel login`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_domain: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_pool_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_pool_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub iot_endpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub table: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signing_key_store_arn: Option<String>,
}

struct Field {
    key: &'static str,
    /// The stack output that carries the value; `None` for an optional key.
    output: Option<&'static str>,
    check: fn(&str) -> Result<(), &'static str>,
}

const FIELDS: [Field; 10] = [
    Field {
        key: "profile",
        output: None,
        check: check_profile,
    },
    Field {
        key: "region",
        output: Some("HomeRegion"),
        check: check_region,
    },
    Field {
        key: "domain",
        output: Some("TunnelDomain"),
        check: check_host,
    },
    Field {
        key: "login_domain",
        output: Some("CognitoLoginDomain"),
        check: check_host,
    },
    Field {
        key: "client_id",
        output: Some("CliAppClientId"),
        check: check_client_id,
    },
    Field {
        key: "user_pool_id",
        output: Some("UserPoolId"),
        check: check_user_pool_id,
    },
    Field {
        key: "identity_pool_id",
        output: Some("IdentityPoolId"),
        check: check_identity_pool_id,
    },
    Field {
        key: "iot_endpoint",
        output: Some("IotDataEndpoint"),
        check: check_host,
    },
    Field {
        key: "table",
        output: Some("RegistryTableName"),
        check: check_table,
    },
    Field {
        key: "signing_key_store_arn",
        output: Some("SigningKeyStoreArn"),
        check: check_key_store_arn,
    },
];

fn check_profile(value: &str) -> Result<(), &'static str> {
    let usable = !value.is_empty() && value.len() <= 128 && !value.chars().any(char::is_control);
    usable.then_some(()).ok_or("not a profile name")
}

fn is_region(value: &str) -> bool {
    let parts: Vec<&str> = value.split('-').collect();
    let Some((number, words)) = parts.split_last() else {
        return false;
    };
    words.len() >= 2
        && words
            .iter()
            .all(|word| !word.is_empty() && word.bytes().all(|b| b.is_ascii_lowercase()))
        && !number.is_empty()
        && number.bytes().all(|b| b.is_ascii_digit())
}

fn check_region(value: &str) -> Result<(), &'static str> {
    is_region(value)
        .then_some(())
        .ok_or("not a region name (lowercase words joined by hyphens, ending in a number)")
}

fn check_host(value: &str) -> Result<(), &'static str> {
    is_bare_host_name(value)
        .then_some(())
        .ok_or("not a bare host name (no scheme, path, port or user)")
}

fn is_alphanumeric(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn check_client_id(value: &str) -> Result<(), &'static str> {
    (is_alphanumeric(value) && value.len() <= 128)
        .then_some(())
        .ok_or("not an app client id (letters and digits)")
}

fn check_user_pool_id(value: &str) -> Result<(), &'static str> {
    let valid = value
        .split_once('_')
        .is_some_and(|(region, suffix)| is_region(region) && is_alphanumeric(suffix));
    valid
        .then_some(())
        .ok_or("not a user pool id such as `<region>_<letters and digits>`")
}

fn is_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn check_identity_pool_id(value: &str) -> Result<(), &'static str> {
    let valid = value
        .split_once(':')
        .is_some_and(|(region, id)| is_region(region) && is_uuid(id));
    valid
        .then_some(())
        .ok_or("not an identity pool id such as `<region>:<uuid>`")
}

fn check_table(value: &str) -> Result<(), &'static str> {
    let valid = (3..=255).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
    valid
        .then_some(())
        .ok_or("not a table name (3 to 255 of letters, digits, `_`, `.` and `-`)")
}

fn check_key_store_arn(value: &str) -> Result<(), &'static str> {
    let parts: Vec<&str> = value.splitn(6, ':').collect();
    let valid = matches!(
        parts.as_slice(),
        ["arn", partition, "cloudfront", "", account, resource]
            if !partition.is_empty()
                && account.len() == 12
                && account.bytes().all(|b| b.is_ascii_digit())
                && resource
                    .strip_prefix("key-value-store/")
                    .is_some_and(|id| !id.is_empty()
                        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
    );
    valid
        .then_some(())
        .ok_or("not a CloudFront key-value-store ARN")
}

impl Config {
    fn values(&self) -> [&Option<String>; 10] {
        [
            &self.profile,
            &self.region,
            &self.domain,
            &self.login_domain,
            &self.client_id,
            &self.user_pool_id,
            &self.identity_pool_id,
            &self.iot_endpoint,
            &self.table,
            &self.signing_key_store_arn,
        ]
    }

    fn values_mut(&mut self) -> [&mut Option<String>; 10] {
        [
            &mut self.profile,
            &mut self.region,
            &mut self.domain,
            &mut self.login_domain,
            &mut self.client_id,
            &mut self.user_pool_id,
            &mut self.identity_pool_id,
            &mut self.iot_endpoint,
            &mut self.table,
            &mut self.signing_key_store_arn,
        ]
    }

    pub fn keys() -> impl Iterator<Item = &'static str> {
        FIELDS.iter().map(|field| field.key)
    }

    /// Sets a key by its config name; false when there is no such key.
    pub fn set(&mut self, key: &str, value: String) -> bool {
        let Some(index) = FIELDS.iter().position(|field| field.key == key) else {
            return false;
        };
        *self.values_mut()[index] = Some(value);
        true
    }

    /// `self` with every key `overrides` sets taken from it.
    pub fn overridden_by(mut self, overrides: Config) -> Config {
        for (mine, theirs) in self.values_mut().into_iter().zip(overrides.values()) {
            if theirs.is_some() {
                mine.clone_from(theirs);
            }
        }
        self
    }

    /// The value of a key a command cannot run without.
    pub fn require(&self, key: &'static str) -> Result<&str, ConfigError> {
        let index = FIELDS
            .iter()
            .position(|field| field.key == key)
            .expect("require is called with a config key");
        self.values()[index]
            .as_deref()
            .ok_or(ConfigError::Missing { key })
    }

    /// The keys `tunnel init` fills that are not set yet.
    pub fn missing(&self) -> Vec<&'static str> {
        FIELDS
            .iter()
            .zip(self.values())
            .filter(|(field, value)| field.output.is_some() && value.is_none())
            .map(|(field, _)| field.key)
            .collect()
    }

    pub fn validate(&self) -> Result<(), ConfigError> {
        for (field, value) in FIELDS.iter().zip(self.values()) {
            if let Some(value) = value {
                (field.check)(value).map_err(|reason| ConfigError::Invalid {
                    key: field.key,
                    reason,
                })?;
            }
        }
        Ok(())
    }

    /// `~/.config/tunnel/config.toml`.
    pub fn default_path() -> Result<PathBuf, ConfigError> {
        let home = std::env::var_os("HOME")
            .ok_or_else(|| ConfigError::File("HOME is not set".to_owned()))?;
        Ok(Path::new(&home).join(".config/tunnel/config.toml"))
    }

    /// An absent file is an empty config. Keys this version does not know are
    /// ignored, and values are not validated here: a flag or variable may
    /// override a stale one, so the merged result is what gets validated.
    pub fn load(path: &Path) -> Result<Config, ConfigError> {
        let Some(text) = read_if_present(path)? else {
            return Ok(Config::default());
        };
        let mut table: toml::Table =
            toml::from_str(&text).map_err(|error| file_error(path, &error))?;
        table.retain(|key, _| FIELDS.iter().any(|field| field.key == key));
        table.try_into().map_err(|error| file_error(path, &error))
    }

    /// Like [`Config::load`] but refuses unknown keys, for `tunnel init`, which
    /// rewrites the file and would drop them.
    pub fn load_strict(path: &Path) -> Result<Config, ConfigError> {
        let Some(text) = read_if_present(path)? else {
            return Ok(Config::default());
        };
        toml::from_str(&text).map_err(|error| file_error(path, &error))
    }

    pub fn save(&self, path: &Path) -> Result<(), ConfigError> {
        let text = toml::to_string(self).map_err(|error| ConfigError::File(error.to_string()))?;
        write_private_atomic(path, text.as_bytes())
            .map_err(|error| ConfigError::File(error.to_string()))
    }

    /// Reads `cdk deploy --outputs-file` JSON: `{"<stack>": {"<output>": ...}}`,
    /// or the bare map of outputs. With several stacks, the one with a
    /// `TunnelDomain` output is ours.
    pub fn from_outputs(json: &str) -> Result<Config, ConfigError> {
        let bad = |reason: &str| ConfigError::Outputs(reason.to_owned());
        let root: Value = serde_json::from_str(json).map_err(|_| bad("not JSON"))?;
        let Value::Object(root) = root else {
            return Err(bad("expected a JSON object"));
        };
        let ours = |outputs: &Value| outputs.get("TunnelDomain").is_some();
        let outputs = if root.contains_key("TunnelDomain") {
            Value::Object(root)
        } else {
            let mut stacks = root.into_iter().map(|(_, stack)| stack).filter(ours);
            match (stacks.next(), stacks.next()) {
                (Some(stack), None) => stack,
                (None, _) => return Err(bad("no stack has a TunnelDomain output")),
                (Some(_), Some(_)) => return Err(bad("several stacks have a TunnelDomain output")),
            }
        };
        let mut config = Config::default();
        for field in &FIELDS {
            let Some(output) = field.output else { continue };
            match outputs.get(output) {
                None => {}
                Some(Value::String(value)) => {
                    config.set(field.key, value.clone());
                }
                Some(_) => return Err(bad(&format!("{output} is not a string"))),
            }
        }
        Ok(config)
    }
}

fn read_if_present(path: &Path) -> Result<Option<String>, ConfigError> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(ConfigError::File(error.to_string())),
    }
}

fn file_error(path: &Path, error: &dyn std::fmt::Display) -> ConfigError {
    ConfigError::File(format!("{}: {error}", path.display()))
}

/// Asks for each key `config` still lacks, one line each, so values can be
/// pasted from the stack outputs. An empty answer or a closed input stops.
pub fn fill_by_prompting(
    config: &mut Config,
    input: &mut impl BufRead,
    prompts: &mut impl Write,
) -> Result<(), ConfigError> {
    for key in config.missing() {
        let field = FIELDS
            .iter()
            .find(|field| field.key == key)
            .expect("missing() returns config keys");
        let output = field.output.unwrap_or_default();
        write!(prompts, "{key} (stack output {output}): ")
            .and_then(|()| prompts.flush())
            .map_err(|error| ConfigError::File(error.to_string()))?;
        let mut answer = String::new();
        input
            .read_line(&mut answer)
            .map_err(|error| ConfigError::File(error.to_string()))?;
        let answer = answer.trim();
        if answer.is_empty() {
            return Err(ConfigError::Missing { key });
        }
        (field.check)(answer).map_err(|reason| ConfigError::Invalid { key, reason })?;
        config.set(key, answer.to_owned());
    }
    Ok(())
}
