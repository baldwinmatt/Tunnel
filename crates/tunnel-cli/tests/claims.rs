//! Claiming, listing and releasing names against a table that evaluates conditions.

mod support;

use support::fake_table::{number, strings, text, FakeTable};
use tunnel_cli::claims::{claim_name, list_tunnels, release, NameClaim, Presence, ReleaseError};
use tunnel_cli::table::{Action, Table, TableError, Write};

const NOW: u64 = 1_800_000_000;

fn online(table: &FakeTable, name: &str, generation: &str, lease_expires_at: u64, state: &str) {
    table.seed(
        &format!("TUNNEL#{name}"),
        &[
            ("claimedAt", text("2026-01-01T00:00:00Z")),
            ("visitors", strings(&["friend@example.test"])),
            ("generation", text(generation)),
            ("state", text(state)),
            ("leaseExpiresAt", number(lease_expires_at)),
            ("protocolVersion", number(1)),
        ],
    );
}

fn idle(table: &FakeTable, name: &str) {
    table.seed(
        &format!("TUNNEL#{name}"),
        &[
            ("claimedAt", text("2026-01-01T00:00:00Z")),
            ("visitors", strings(&["friend@example.test"])),
        ],
    );
}

#[tokio::test]
async fn claiming_creates_the_item_with_the_claim_time_by_a_conditional_put() {
    let table = FakeTable::default();
    assert_eq!(
        claim_name(&table, "demo", NOW).await.unwrap(),
        NameClaim::Created
    );
    assert_eq!(
        table.attribute("TUNNEL#demo", "claimedAt"),
        Some(text("2027-01-15T08:00:00Z"))
    );
    let log = table.log();
    let [put] = log.as_slice() else {
        panic!("{log:?}")
    };
    assert_eq!(put.condition.as_deref(), Some("attribute_not_exists(pk)"));
    assert!(matches!(put.action, Action::Put(_)));
}

#[tokio::test]
async fn a_name_the_owner_already_holds_is_just_served_and_left_untouched() {
    let table = FakeTable::default();
    online(&table, "demo", "g1", NOW + 60, "ready");
    let before = table.item("TUNNEL#demo");
    assert_eq!(
        claim_name(&table, "demo", NOW).await.unwrap(),
        NameClaim::AlreadyClaimed
    );
    assert_eq!(table.item("TUNNEL#demo"), before);
}

#[tokio::test]
async fn an_unreachable_table_is_an_error_not_a_claim() {
    let table = FakeTable::default();
    table.fail_after(0);
    assert!(matches!(
        claim_name(&table, "demo", NOW).await,
        Err(TableError::Unavailable(_))
    ));
}

#[tokio::test]
async fn names_list_with_state_and_lease_sorted_by_name_and_ignoring_other_items() {
    let table = FakeTable::default();
    online(&table, "bravo", "g1", NOW + 62, "ready");
    online(&table, "alpha", "g2", NOW + 10, "connecting");
    online(&table, "stale", "g3", NOW - 1, "ready");
    idle(&table, "charlie");
    table.seed("ALLOW#friend@example.test", &[("addedAt", text("x"))]);
    table.seed("KILL", &[]);

    let listed = list_tunnels(&table, NOW).await.unwrap();
    let summary: Vec<(&str, Presence)> = listed
        .iter()
        .map(|tunnel| (tunnel.name.as_str(), tunnel.presence))
        .collect();
    assert_eq!(
        summary,
        [
            (
                "alpha",
                Presence::Connecting {
                    lease_remaining_secs: 10
                }
            ),
            (
                "bravo",
                Presence::Online {
                    lease_remaining_secs: 62
                }
            ),
            ("charlie", Presence::Offline),
            ("stale", Presence::Offline),
        ]
    );
}

#[tokio::test]
async fn plain_release_deletes_the_whole_item_including_the_visitor_list() {
    let table = FakeTable::default();
    idle(&table, "demo");
    release(&table, "demo", false, NOW).await.unwrap();
    assert_eq!(table.item("TUNNEL#demo"), None);
    let log = table.log();
    let [delete] = log.as_slice() else {
        panic!("{log:?}")
    };
    assert_eq!(delete.action, Action::Delete);
    assert_eq!(
        delete.condition.as_deref(),
        Some(
            "attribute_exists(pk) AND (attribute_not_exists(generation) \
             OR leaseExpiresAt < :now)"
        )
    );
}

#[tokio::test]
async fn plain_release_needs_no_live_lease() {
    let table = FakeTable::default();
    online(&table, "expired", "g1", NOW - 5, "ready");
    release(&table, "expired", false, NOW).await.unwrap();
    assert_eq!(table.item("TUNNEL#expired"), None);
}

#[tokio::test]
async fn plain_release_of_an_online_name_is_refused_and_says_where_and_how() {
    let table = FakeTable::default();
    online(&table, "demo", "g1", NOW + 40, "ready");
    let error = release(&table, "demo", false, NOW).await.unwrap_err();
    assert_eq!(
        error,
        ReleaseError::Online {
            state: "ready".to_owned(),
            lease_remaining_secs: 40
        }
    );
    assert!(error.to_string().contains("--force"), "{error}");
    assert!(table.item("TUNNEL#demo").is_some());
}

#[tokio::test]
async fn releasing_a_name_that_is_not_claimed_says_so_and_creates_nothing() {
    let table = FakeTable::default();
    assert_eq!(
        release(&table, "demo", false, NOW).await.unwrap_err(),
        ReleaseError::NotClaimed("demo".to_owned())
    );
    assert_eq!(
        release(&table, "demo", true, NOW).await.unwrap_err(),
        ReleaseError::NotClaimed("demo".to_owned())
    );
    assert!(table.keys().is_empty());
}

#[tokio::test]
async fn forced_release_deletes_conditioned_on_the_generation_just_read() {
    let table = FakeTable::default();
    online(&table, "demo", "g1", NOW + 40, "ready");
    release(&table, "demo", true, NOW).await.unwrap();
    assert_eq!(table.item("TUNNEL#demo"), None);
    let log = table.log();
    let [delete] = log.as_slice() else {
        panic!("{log:?}")
    };
    assert_eq!(
        delete.condition.as_deref(),
        Some("generation = :generation")
    );
    assert_eq!(delete.values.get(":generation"), Some(&text("g1")));
}

/// A table whose item is replaced by another CLI's presence between the read
/// and the delete, once.
struct RacingTable {
    inner: FakeTable,
    racing_generations: std::sync::Mutex<Vec<&'static str>>,
}

impl Table for RacingTable {
    async fn get(&self, pk: &str) -> Result<Option<tunnel_cli::table::Item>, TableError> {
        let item = self.inner.get(pk).await?;
        if let Some(generation) = self.racing_generations.lock().unwrap().pop() {
            online(&self.inner, "demo", generation, NOW + 80, "ready");
        }
        Ok(item)
    }

    async fn scan_prefix(&self, prefix: &str) -> Result<Vec<tunnel_cli::table::Item>, TableError> {
        self.inner.scan_prefix(prefix).await
    }

    async fn write(&self, write: Write) -> Result<(), TableError> {
        self.inner.write(write).await
    }

    async fn transact(&self, writes: Vec<Write>) -> Result<(), TableError> {
        self.inner.transact(writes).await
    }
}

#[tokio::test]
async fn forced_release_retries_once_when_the_generation_changed_after_the_read() {
    let inner = FakeTable::default();
    online(&inner, "demo", "g1", NOW + 40, "ready");
    let table = RacingTable {
        inner: inner.clone(),
        racing_generations: std::sync::Mutex::new(vec!["g2"]),
    };
    release(&table, "demo", true, NOW).await.unwrap();
    assert_eq!(inner.item("TUNNEL#demo"), None);
    let generations: Vec<_> = inner
        .log()
        .iter()
        .map(|write| write.values.get(":generation").cloned())
        .collect();
    assert_eq!(generations, [Some(text("g1")), Some(text("g2"))]);
}

#[tokio::test]
async fn forced_release_gives_up_after_one_retry() {
    let inner = FakeTable::default();
    online(&inner, "demo", "g1", NOW + 40, "ready");
    let table = RacingTable {
        inner: inner.clone(),
        racing_generations: std::sync::Mutex::new(vec!["g3", "g2"]),
    };
    assert_eq!(
        release(&table, "demo", true, NOW).await.unwrap_err(),
        ReleaseError::Changed("demo".to_owned())
    );
    assert!(inner.item("TUNNEL#demo").is_some());
}

#[tokio::test]
async fn forced_release_of_an_idle_name_needs_no_generation() {
    let table = FakeTable::default();
    idle(&table, "demo");
    release(&table, "demo", true, NOW).await.unwrap();
    assert_eq!(table.item("TUNNEL#demo"), None);
}
