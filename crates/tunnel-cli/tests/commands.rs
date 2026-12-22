//! What the registry and key commands print, and that they never print a key.

mod support;

use rand::rngs::StdRng;
use rand::SeedableRng;
use support::fake_key_store::{FakeStore, OLD_CURRENT, OLD_PREVIOUS};
use support::fake_table::{number, strings, text, FakeTable};
use tunnel_cli::access::Email;
use tunnel_cli::commands;
use tunnel_cli::signing_keys::{Change, CURRENT, PREVIOUS};

const NOW: u64 = 1_800_000_000;
const FRIEND: &str = "friend@example.test";

fn friend() -> Email {
    Email::parse(FRIEND).unwrap()
}

fn shown(buffer: Vec<u8>) -> String {
    String::from_utf8(buffer).unwrap()
}

fn online(table: &FakeTable, name: &str, lease: u64) {
    table.seed(
        &format!("TUNNEL#{name}"),
        &[
            ("generation", text("secretish-generation")),
            ("state", text("ready")),
            ("leaseExpiresAt", number(lease)),
            ("visitors", strings(&[FRIEND])),
        ],
    );
}

#[tokio::test]
async fn names_ls_shows_name_state_and_lease() {
    let table = FakeTable::default();
    online(&table, "demo", NOW + 62);
    table.seed("TUNNEL#idle", &[("claimedAt", text("t"))]);
    let mut out = Vec::new();
    commands::names_ls(&table, NOW, &mut out).await.unwrap();
    let text = shown(out);
    assert_eq!(
        text.lines().collect::<Vec<_>>(),
        ["demo  online (lease 62 s)", "idle  offline"]
    );
    assert!(
        !text.contains("secretish-generation"),
        "generations are not shown"
    );
}

#[tokio::test]
async fn names_ls_with_nothing_claimed_says_so() {
    let mut out = Vec::new();
    commands::names_ls(&FakeTable::default(), NOW, &mut out)
        .await
        .unwrap();
    assert_eq!(shown(out), "no names claimed\n");
}

#[tokio::test]
async fn release_says_what_was_deleted_and_what_was_not() {
    let table = FakeTable::default();
    table.seed("TUNNEL#demo", &[("claimedAt", text("t"))]);
    let mut out = Vec::new();
    commands::names_release(&table, "demo", false, NOW, &mut out)
        .await
        .unwrap();
    let text = shown(out);
    assert!(text.contains("Released `demo`"), "{text}");
    assert!(text.contains("visitor list"), "{text}");
    assert!(text.contains("Allow-list"), "{text}");
}

#[tokio::test]
async fn a_forced_release_says_the_cli_stops() {
    let table = FakeTable::default();
    online(&table, "demo", NOW + 40);
    let mut out = Vec::new();
    commands::names_release(&table, "demo", true, NOW, &mut out)
        .await
        .unwrap();
    assert!(shown(out).contains("stops"));
}

#[tokio::test]
async fn releasing_an_online_name_fails_with_the_reason() {
    let table = FakeTable::default();
    online(&table, "demo", NOW + 40);
    let mut out = Vec::new();
    let error = commands::names_release(&table, "demo", false, NOW, &mut out)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("--force"), "{error}");
    assert!(shown(out).is_empty());
}

#[tokio::test]
async fn allow_rm_says_the_session_stays_valid_but_opens_nothing() {
    let table = FakeTable::default();
    table.seed("TUNNEL#demo", &[("visitors", strings(&[FRIEND]))]);
    let mut out = Vec::new();
    commands::allow_rm(&table, &friend(), &mut out)
        .await
        .unwrap();
    let text = shown(out);
    assert!(text.contains(FRIEND), "{text}");
    assert!(text.contains("1 Tunnel"), "{text}");
    assert!(
        text.contains("Session stays valid until it expires"),
        "{text}"
    );
    assert!(text.contains("opens nothing"), "{text}");
}

#[tokio::test]
async fn allow_add_and_ls() {
    let table = FakeTable::default();
    let mut out = Vec::new();
    commands::allow_add(&table, &friend(), NOW, &mut out)
        .await
        .unwrap();
    commands::allow_ls(&table, &mut out).await.unwrap();
    let text = shown(out);
    assert!(
        text.contains("Added friend@example.test to the Allow-list"),
        "{text}"
    );
    assert!(text.ends_with("friend@example.test\n"), "{text}");
}

#[tokio::test]
async fn visitors_add_says_it_also_added_to_the_allow_list_and_claimed_the_name() {
    let table = FakeTable::default();
    let mut out = Vec::new();
    commands::visitors_add(&table, "demo", &friend(), NOW, true, &mut out)
        .await
        .unwrap();
    let text = shown(out);
    assert!(text.contains("Claimed `demo`"), "{text}");
    assert!(text.contains("visitors of `demo`"), "{text}");
    assert!(text.contains("Allow-list"), "{text}");
}

#[tokio::test]
async fn visitors_rm_says_new_requests_stop_now_and_open_streams_within_thirty_seconds() {
    let table = FakeTable::default();
    online(&table, "demo", NOW + 40);
    let mut out = Vec::new();
    commands::visitors_rm(&table, "demo", &friend(), &mut out)
        .await
        .unwrap();
    let text = shown(out);
    assert!(text.contains("30 s"), "{text}");
    assert!(text.contains("Allow-list is unchanged"), "{text}");
}

#[tokio::test]
async fn visitors_ls_lists_them() {
    let table = FakeTable::default();
    online(&table, "demo", NOW + 40);
    table.seed("TUNNEL#empty", &[("claimedAt", text("t"))]);
    let mut out = Vec::new();
    commands::visitors_ls(&table, "demo", &mut out)
        .await
        .unwrap();
    commands::visitors_ls(&table, "empty", &mut out)
        .await
        .unwrap();
    assert_eq!(shown(out), "friend@example.test\n(no visitors)\n");
}

#[tokio::test]
async fn revoke_all_says_everyone_is_logged_out_and_prints_no_key() {
    let store = FakeStore::seeded(OLD_CURRENT, OLD_PREVIOUS);
    let mut out = Vec::new();
    commands::revoke(
        &store,
        Change::RevokeAll,
        &mut StdRng::seed_from_u64(3),
        &mut out,
    )
    .await
    .unwrap();
    let text = shown(out);
    assert!(
        text.contains("Every Session and Grant is invalid"),
        "{text}"
    );
    assert!(text.contains("60 s"), "the Auth Lambda's key cache: {text}");
    for key in [
        OLD_CURRENT,
        OLD_PREVIOUS,
        &store.value(CURRENT),
        &store.value(PREVIOUS),
    ] {
        assert!(!text.contains(key), "a key was printed");
    }
}

#[tokio::test]
async fn rotate_says_nobody_is_logged_out_and_prints_no_key() {
    let store = FakeStore::seeded(OLD_CURRENT, OLD_PREVIOUS);
    let mut out = Vec::new();
    commands::revoke(
        &store,
        Change::Rotate,
        &mut StdRng::seed_from_u64(3),
        &mut out,
    )
    .await
    .unwrap();
    let text = shown(out);
    assert!(text.contains("nobody is logged out"), "{text}");
    for key in [OLD_CURRENT, &store.value(CURRENT), &store.value(PREVIOUS)] {
        assert!(!text.contains(key), "a key was printed");
    }
}

#[tokio::test]
async fn a_failed_revoke_prints_no_key_in_its_error_either() {
    let store = FakeStore::seeded(OLD_CURRENT, OLD_PREVIOUS);
    *store.conflicts.lock().unwrap() = 2;
    let mut out = Vec::new();
    let error = commands::revoke(
        &store,
        Change::Rotate,
        &mut StdRng::seed_from_u64(3),
        &mut out,
    )
    .await
    .unwrap_err();
    let everything = format!("{error:#} {error:?} {}", shown(out));
    assert!(!everything.contains(OLD_CURRENT) && !everything.contains(OLD_PREVIOUS));
}

#[tokio::test]
async fn visitors_add_with_the_default_name_says_which_and_that_name_overrides() {
    let table = FakeTable::default();
    let mut defaulted = Vec::new();
    commands::visitors_add(&table, "demo", &friend(), NOW, true, &mut defaulted)
        .await
        .unwrap();
    let text = shown(defaulted);
    assert!(text.contains("`demo`") && text.contains("--name"), "{text}");

    let mut named = Vec::new();
    commands::visitors_add(&table, "other", &friend(), NOW, false, &mut named)
        .await
        .unwrap();
    assert!(!shown(named).contains("--name"));
}
