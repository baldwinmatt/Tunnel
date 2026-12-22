//! Presence writes against a table that evaluates their conditions.

mod support;

use support::fake_table::{number, text, FakeTable};
use tunnel_cli::registry::{epoch_seconds, ClaimMode, DynamoRegistry, PresenceError, Registry};

const NAME: &str = "demo";
const KEY: &str = "TUNNEL#demo";

fn now() -> u64 {
    epoch_seconds(std::time::SystemTime::now())
}

fn registry_over(table: &FakeTable) -> DynamoRegistry<FakeTable> {
    DynamoRegistry::new(table.clone())
}

fn claimed_item(table: &FakeTable) {
    table.seed(KEY, &[("claimedAt", text("2026-01-01T00:00:00Z"))]);
}

fn held_by(table: &FakeTable, generation: &str, lease_expires_at: u64) {
    table.seed(
        KEY,
        &[
            ("claimedAt", text("2026-01-01T00:00:00Z")),
            ("generation", text(generation)),
            ("state", text("ready")),
            ("leaseExpiresAt", number(lease_expires_at)),
            ("protocolVersion", number(1)),
        ],
    );
}

#[tokio::test]
async fn a_claim_needs_the_tunnel_item_to_exist() {
    let table = FakeTable::default();
    let result = registry_over(&table)
        .claim(NAME, "g1", ClaimMode::Fresh)
        .await;
    assert_eq!(result, Err(PresenceError::Released));
    assert_eq!(table.item(KEY), None, "a claim never creates the item");
}

#[tokio::test]
async fn a_claim_on_an_unheld_name_writes_connecting_and_keeps_the_claim_time_and_visitors() {
    let table = FakeTable::default();
    table.seed(
        KEY,
        &[
            ("claimedAt", text("2026-01-01T00:00:00Z")),
            (
                "visitors",
                support::fake_table::strings(&["a@example.test"]),
            ),
        ],
    );
    registry_over(&table)
        .claim(NAME, "g1", ClaimMode::Fresh)
        .await
        .unwrap();
    assert_eq!(table.attribute(KEY, "generation"), Some(text("g1")));
    assert_eq!(table.attribute(KEY, "state"), Some(text("connecting")));
    assert_eq!(
        table.attribute(KEY, "claimedAt"),
        Some(text("2026-01-01T00:00:00Z"))
    );
    assert!(table.attribute(KEY, "visitors").is_some());
}

#[tokio::test]
async fn a_live_lease_refuses_a_fresh_claim_and_says_state_and_time_left() {
    let table = FakeTable::default();
    held_by(&table, "other", now() + 60);
    let result = registry_over(&table)
        .claim(NAME, "g1", ClaimMode::Fresh)
        .await;
    let Err(PresenceError::NameInUse {
        state,
        lease_remaining_secs,
    }) = result
    else {
        panic!("{result:?}");
    };
    assert_eq!(state, "ready");
    assert!(
        (55..=60).contains(&lease_remaining_secs),
        "{lease_remaining_secs}"
    );
    assert_eq!(table.attribute(KEY, "generation"), Some(text("other")));
}

#[tokio::test]
async fn an_expired_lease_does_not_refuse_a_fresh_claim() {
    let table = FakeTable::default();
    held_by(&table, "crashed", now() - 1);
    registry_over(&table)
        .claim(NAME, "g1", ClaimMode::Fresh)
        .await
        .unwrap();
    assert_eq!(table.attribute(KEY, "generation"), Some(text("g1")));
}

#[tokio::test]
async fn a_reconnect_continues_its_own_generation_but_not_anothers() {
    let table = FakeTable::default();
    held_by(&table, "g1", now() + 60);
    let registry = registry_over(&table);
    registry
        .claim(NAME, "g2", ClaimMode::Continue { previous: "g1" })
        .await
        .unwrap();
    let displaced = registry
        .claim(NAME, "g3", ClaimMode::Continue { previous: "g1" })
        .await;
    assert!(matches!(displaced, Err(PresenceError::NameInUse { .. })));
    assert_eq!(table.attribute(KEY, "generation"), Some(text("g2")));
}

#[tokio::test]
async fn a_takeover_overwrites_a_live_lease_with_a_fresh_generation() {
    let table = FakeTable::default();
    held_by(&table, "other", now() + 60);
    registry_over(&table)
        .claim(NAME, "g1", ClaimMode::Takeover)
        .await
        .unwrap();
    assert_eq!(table.attribute(KEY, "generation"), Some(text("g1")));
    assert_eq!(table.attribute(KEY, "state"), Some(text("connecting")));
}

#[tokio::test]
async fn a_takeover_does_not_bring_back_a_released_name() {
    let table = FakeTable::default();
    let result = registry_over(&table)
        .claim(NAME, "g1", ClaimMode::Takeover)
        .await;
    assert_eq!(result, Err(PresenceError::Released));
    assert_eq!(table.item(KEY), None);
}

#[tokio::test]
async fn the_displaced_cli_finds_out_on_its_next_heartbeat() {
    let table = FakeTable::default();
    held_by(&table, "g1", now() + 60);
    let registry = registry_over(&table);
    registry.renew(NAME, "g1").await.unwrap();
    registry
        .claim(NAME, "g2", ClaimMode::Takeover)
        .await
        .unwrap();
    assert_eq!(
        registry.renew(NAME, "g1").await,
        Err(PresenceError::Displaced)
    );
    assert_eq!(table.attribute(KEY, "generation"), Some(text("g2")));
}

#[tokio::test]
async fn a_heartbeat_after_the_lifecycle_rule_cleared_presence_is_cleared_not_displaced() {
    let table = FakeTable::default();
    held_by(&table, "g1", now() + 60);
    let registry = registry_over(&table);
    // What the lifecycle Lambda does when the connection drops.
    registry.clear(NAME, "g1").await.unwrap();
    assert_eq!(
        registry.renew(NAME, "g1").await,
        Err(PresenceError::Cleared)
    );
    assert_eq!(table.attribute(KEY, "generation"), None);
}

#[tokio::test]
async fn a_heartbeat_after_release_says_released() {
    let table = FakeTable::default();
    claimed_item(&table);
    let registry = registry_over(&table);
    let result = registry.renew(NAME, "g1").await;
    assert_eq!(
        result,
        Err(PresenceError::Cleared),
        "an item with no generation is cleared presence"
    );
    let table = FakeTable::default();
    assert_eq!(
        registry_over(&table).renew(NAME, "g1").await,
        Err(PresenceError::Released)
    );
}

#[tokio::test]
async fn clear_only_removes_presence_the_cli_still_holds() {
    let table = FakeTable::default();
    held_by(&table, "g2", now() + 60);
    let registry = registry_over(&table);
    assert_eq!(
        registry.clear(NAME, "g1").await,
        Err(PresenceError::Displaced)
    );
    assert_eq!(table.attribute(KEY, "generation"), Some(text("g2")));
    registry.clear(NAME, "g2").await.unwrap();
    let item = table.item(KEY).unwrap();
    for removed in ["generation", "state", "leaseExpiresAt", "protocolVersion"] {
        assert!(!item.contains_key(removed), "{removed}");
    }
    assert!(item.contains_key("claimedAt"));
}

#[tokio::test]
async fn an_unreachable_table_is_unavailable_not_a_lost_name() {
    let table = FakeTable::default();
    held_by(&table, "g1", now() + 60);
    table.fail_after(0);
    assert!(matches!(
        registry_over(&table).renew(NAME, "g1").await,
        Err(PresenceError::Unavailable(_))
    ));
}
