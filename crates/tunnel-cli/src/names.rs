//! Tunnel names (spec section 3.5): lowercase `a-z0-9-`, 3 to 32 characters,
//! no leading or trailing hyphen, no `xn--` prefix, and not reserved.

use rand::Rng;
use thiserror::Error;

const MIN_LEN: usize = 3;
const MAX_LEN: usize = 32;

/// Held here until the registry package ships `reserved-names.json`, the one
/// constant the CLI and CDK are meant to share.
const RESERVED: [&str; 9] = [
    "auth", "www", "api", "admin", "mail", "static", "tunnel", "login", "logout",
];

const ADJECTIVES: [&str; 12] = [
    "amber", "brisk", "calm", "dusty", "eager", "fuzzy", "gentle", "hazy", "jolly", "keen",
    "lucky", "mellow",
];
const NOUNS: [&str; 12] = [
    "badger", "comet", "dingo", "falcon", "gecko", "heron", "ibis", "koala", "lynx", "marmot",
    "otter", "puffin",
];

#[derive(Debug, Error, PartialEq, Eq)]
pub enum NameError {
    #[error("a name is {MIN_LEN} to {MAX_LEN} characters of a-z, 0-9 and hyphens, with no leading or trailing hyphen")]
    Malformed,
    #[error("`{0}` is reserved")]
    Reserved(String),
    #[error("nothing usable is left of `{0}` as a name; pass --name")]
    Unusable(String),
}

pub fn validate(name: &str) -> Result<(), NameError> {
    let well_formed = (MIN_LEN..=MAX_LEN).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !name.starts_with('-')
        && !name.ends_with('-')
        && !name.starts_with("xn--");
    if !well_formed {
        return Err(NameError::Malformed);
    }
    if RESERVED.contains(&name) {
        return Err(NameError::Reserved(name.to_owned()));
    }
    Ok(())
}

pub fn from_flag(input: &str) -> Result<String, NameError> {
    let name = input.trim().to_ascii_lowercase();
    validate(&name)?;
    Ok(name)
}

pub fn from_directory(directory: &str) -> Result<String, NameError> {
    let mut name = String::new();
    for character in directory.to_ascii_lowercase().chars() {
        let usable = character.is_ascii_lowercase() || character.is_ascii_digit();
        if usable {
            name.push(character);
        } else if !name.ends_with('-') {
            name.push('-');
        }
    }
    let mut name = name.trim_matches('-').to_owned();
    name.truncate(MAX_LEN);
    let name = name.trim_end_matches('-').to_owned();
    validate(&name).map_err(|_| NameError::Unusable(directory.to_owned()))?;
    Ok(name)
}

pub fn random(rng: &mut impl Rng) -> String {
    let adjective = ADJECTIVES[rng.random_range(0..ADJECTIVES.len())];
    let noun = NOUNS[rng.random_range(0..NOUNS.len())];
    let suffix: u16 = rng.random();
    format!("{adjective}-{noun}-{suffix:04x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules_follow_the_spec() {
        assert_eq!(validate("my-app-2"), Ok(()));
        assert_eq!(validate("ab"), Err(NameError::Malformed));
        assert_eq!(validate(&"a".repeat(33)), Err(NameError::Malformed));
        assert_eq!(validate("-abc"), Err(NameError::Malformed));
        assert_eq!(validate("abc-"), Err(NameError::Malformed));
        assert_eq!(validate("Abc"), Err(NameError::Malformed));
        assert_eq!(validate("xn--abc"), Err(NameError::Malformed));
        assert_eq!(validate("auth"), Err(NameError::Reserved("auth".into())));
    }

    #[test]
    fn reserved_names_match_the_shared_list() {
        let shared: Vec<String> =
            serde_json::from_str(include_str!("../../../spec/reserved-names.json"))
                .expect("spec/reserved-names.json is a JSON array of strings");
        let mut shared: Vec<&str> = shared.iter().map(String::as_str).collect();
        let mut local = RESERVED.to_vec();
        shared.sort_unstable();
        local.sort_unstable();
        assert_eq!(local, shared);
    }

    #[test]
    fn flag_input_is_lowercased() {
        assert_eq!(from_flag(" Demo ").as_deref(), Ok("demo"));
    }

    #[test]
    fn directory_names_are_reduced_to_the_rules() {
        assert_eq!(
            from_directory("My Project_v2!").as_deref(),
            Ok("my-project-v2")
        );
        assert_eq!(from_directory("__app__").as_deref(), Ok("app"));
        assert_eq!(
            from_directory(&"x".repeat(40)).as_deref(),
            Ok("xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")
        );
        assert_eq!(from_directory("é"), Err(NameError::Unusable("é".into())));
        assert_eq!(
            from_directory("api"),
            Err(NameError::Unusable("api".into()))
        );
    }

    #[test]
    fn random_names_pass_the_rules() {
        let mut rng = rand::rng();
        for _ in 0..200 {
            let name = random(&mut rng);
            assert_eq!(validate(&name), Ok(()), "{name}");
        }
    }
}
