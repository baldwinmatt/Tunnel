//! The name rules of spec section 3.5, as a table, and random claims.

mod support;

use rand::rngs::StdRng;
use rand::SeedableRng;
use support::fake_table::{text, FakeTable};
use tunnel_cli::claims::{claim_random, ClaimRandomError};
use tunnel_cli::names::{self, NameError};
use tunnel_cli::table::Table;

#[test]
fn flag_names_follow_the_rules() {
    let long = "a".repeat(32);
    let too_long = "a".repeat(33);
    let valid = [
        "abc",
        "my-app-2",
        "a-b",
        "123",
        "a--b",
        long.as_str(),
        "Demo",
        "  demo  ",
        "DEMO-APP",
    ];
    for input in valid {
        assert!(names::from_flag(input).is_ok(), "{input:?}");
    }
    let malformed = [
        "",
        "ab",
        too_long.as_str(),
        "-abc",
        "abc-",
        "my.app",
        "my_app",
        "my app",
        "my/app",
        "ünï",
        "日本語",
        "xn--abc",
        "XN--abc",
        "a\nb",
    ];
    for input in malformed {
        assert_eq!(
            names::from_flag(input),
            Err(NameError::Malformed),
            "{input:?}"
        );
    }
    for reserved in [
        "auth", "www", "api", "admin", "mail", "static", "tunnel", "login", "logout", "AUTH",
    ] {
        assert!(
            matches!(names::from_flag(reserved), Err(NameError::Reserved(_))),
            "{reserved}"
        );
    }
}

#[test]
fn directory_names_are_sanitised_and_unusable_ones_fail_clearly() {
    let cases = [
        ("My Project", "my-project"),
        ("my.project", "my-project"),
        ("my_project", "my-project"),
        ("Project_v2.0", "project-v2-0"),
        ("---app---", "app"),
        ("app", "app"),
        ("a b", "a-b"),
        ("xn--bcher-kva", "xn-bcher-kva"),
    ];
    for (directory, expected) in cases {
        assert_eq!(
            names::from_directory(directory).as_deref(),
            Ok(expected),
            "{directory}"
        );
    }
    for unusable in ["", "é", "日本語", "..", "a", "ab", "_-_", "admin", "Login"] {
        assert!(
            matches!(names::from_directory(unusable), Err(NameError::Unusable(_))),
            "{unusable:?}"
        );
    }
    assert!(names::from_directory("é")
        .unwrap_err()
        .to_string()
        .contains("--name"));
}

#[test]
fn random_names_are_adjective_noun_and_four_hex_characters() {
    let mut rng = StdRng::seed_from_u64(1);
    for _ in 0..100 {
        let name = names::random(&mut rng);
        let parts: Vec<&str> = name.split('-').collect();
        assert_eq!(parts.len(), 3, "{name}");
        assert!(parts[0].bytes().all(|b| b.is_ascii_lowercase()));
        assert!(parts[1].bytes().all(|b| b.is_ascii_lowercase()));
        assert_eq!(parts[2].len(), 4, "{name}");
        assert!(
            parts[2]
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
            "{name}"
        );
        assert_eq!(names::validate(&name), Ok(()));
    }
}

#[tokio::test]
async fn a_random_claim_retries_on_collision() {
    let mut preview = StdRng::seed_from_u64(9);
    let first = names::random(&mut preview);
    let second = names::random(&mut preview);
    let third = names::random(&mut preview);
    let table = FakeTable::default();
    for taken in [&first, &second] {
        table.seed(&format!("TUNNEL#{taken}"), &[("claimedAt", text("t"))]);
    }

    let claimed = claim_random(&table, &mut StdRng::seed_from_u64(9), 1_800_000_000)
        .await
        .unwrap();

    assert_eq!(claimed, third);
    assert!(table
        .get(&format!("TUNNEL#{third}"))
        .await
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn a_random_claim_gives_up_after_bounded_attempts() {
    let table = FakeTable::default();
    let mut preview = StdRng::seed_from_u64(9);
    for _ in 0..20 {
        let taken = names::random(&mut preview);
        table.seed(&format!("TUNNEL#{taken}"), &[("claimedAt", text("t"))]);
    }
    let error = claim_random(&table, &mut StdRng::seed_from_u64(9), 1_800_000_000)
        .await
        .unwrap_err();
    assert!(matches!(error, ClaimRandomError::Exhausted), "{error:?}");
}
