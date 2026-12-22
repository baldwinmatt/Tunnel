//! Allow-list and visitor lists against a table that evaluates conditions.

mod support;

use support::fake_table::{strings, text, FakeTable};
use tunnel_cli::access::{
    allow_add, allow_list, allow_remove, visitor_add, visitor_list, visitor_remove, AccessError,
    Email, EmailError,
};
use tunnel_cli::claims::NameClaim;
use tunnel_cli::table::{Action, TableError, Write};

const NOW: u64 = 1_800_000_000;
const FRIEND: &str = "friend@example.test";

fn email(text: &str) -> Email {
    Email::parse(text).unwrap()
}

fn tunnel(table: &FakeTable, name: &str, visitors: &[&str]) {
    let mut attributes = vec![("claimedAt", text("2026-01-01T00:00:00Z"))];
    if !visitors.is_empty() {
        attributes.push(("visitors", strings(visitors)));
    }
    table.seed(&format!("TUNNEL#{name}"), &attributes);
}

fn update(write: &Write) -> &str {
    match &write.action {
        Action::Update(expression) => expression,
        other => panic!("{other:?}"),
    }
}

#[test]
fn emails_are_trimmed_and_lowercased() {
    assert_eq!(email("  Friend@Example.TEST ").as_str(), FRIEND);
}

#[test]
fn emails_must_be_printable_ascii_with_one_at_and_a_sane_length() {
    let long_local = format!("{}@example.test", "a".repeat(65));
    let long_total = format!("a@{}.test", "b".repeat(250));
    let cases: [(&str, EmailError); 10] = [
        ("", EmailError::Malformed),
        ("friend", EmailError::Malformed),
        ("a@b@example.test", EmailError::Malformed),
        ("@example.test", EmailError::Malformed),
        ("friend@", EmailError::Malformed),
        ("fri end@example.test", EmailError::Characters),
        ("friénd@example.test", EmailError::Characters),
        ("fr\u{7}iend@example.test", EmailError::Characters),
        (&long_local, EmailError::TooLong),
        (&long_total, EmailError::TooLong),
    ];
    for (input, expected) in cases {
        assert_eq!(Email::parse(input), Err(expected), "{input:?}");
    }
}

#[test]
fn an_address_at_the_length_caps_is_accepted() {
    let longest = format!("{}@{}", "a".repeat(64), "b".repeat(189));
    assert_eq!(longest.len(), 254);
    assert!(Email::parse(&longest).is_ok());
}

#[tokio::test]
async fn allow_add_writes_the_entry_once_and_keeps_the_first_added_time() {
    let table = FakeTable::default();
    allow_add(&table, &email("Friend@example.test"), NOW)
        .await
        .unwrap();
    allow_add(&table, &email(FRIEND), NOW + 500).await.unwrap();
    assert_eq!(table.keys(), [format!("ALLOW#{FRIEND}")]);
    assert_eq!(
        table.attribute(&format!("ALLOW#{FRIEND}"), "addedAt"),
        Some(text("2027-01-15T08:00:00Z"))
    );
    let log = table.log();
    assert_eq!(
        update(&log[0]),
        "SET addedAt = if_not_exists(addedAt, :addedAt)"
    );
    assert_eq!(log[0].condition, None);
}

#[tokio::test]
async fn allow_ls_lists_only_allow_list_entries_sorted() {
    let table = FakeTable::default();
    allow_add(&table, &email("zed@example.test"), NOW)
        .await
        .unwrap();
    allow_add(&table, &email("amy@example.test"), NOW)
        .await
        .unwrap();
    tunnel(&table, "demo", &["amy@example.test"]);
    assert_eq!(
        allow_list(&table).await.unwrap(),
        ["amy@example.test", "zed@example.test"]
    );
}

#[tokio::test]
async fn visitors_add_claims_the_name_and_adds_to_the_tunnel_and_the_allow_list_together() {
    let table = FakeTable::default();
    let claimed = visitor_add(&table, "demo", &email(FRIEND), NOW)
        .await
        .unwrap();
    assert_eq!(claimed, NameClaim::Created);
    assert_eq!(
        table.attribute("TUNNEL#demo", "visitors"),
        Some(strings(&[FRIEND]))
    );
    assert!(table.item(&format!("ALLOW#{FRIEND}")).is_some());

    let batches = table.batches();
    assert_eq!(batches.len(), 2, "the name claim, then one transaction");
    let transaction = &batches[1];
    assert_eq!(transaction.len(), 2);
    assert_eq!(transaction[0].pk, format!("ALLOW#{FRIEND}"));
    assert_eq!(
        update(&transaction[0]),
        "SET addedAt = if_not_exists(addedAt, :addedAt)"
    );
    assert_eq!(transaction[1].pk, "TUNNEL#demo");
    assert_eq!(update(&transaction[1]), "ADD visitors :email");
    assert_eq!(
        transaction[1].condition.as_deref(),
        Some("attribute_exists(pk)")
    );
}

#[tokio::test]
async fn adding_the_same_visitor_twice_changes_nothing() {
    let table = FakeTable::default();
    visitor_add(&table, "demo", &email(FRIEND), NOW)
        .await
        .unwrap();
    let before = (
        table.item("TUNNEL#demo"),
        table.item(&format!("ALLOW#{FRIEND}")),
    );
    let claimed = visitor_add(&table, "demo", &email("FRIEND@example.test"), NOW + 99)
        .await
        .unwrap();
    assert_eq!(claimed, NameClaim::AlreadyClaimed);
    assert_eq!(
        (
            table.item("TUNNEL#demo"),
            table.item(&format!("ALLOW#{FRIEND}"))
        ),
        before
    );
}

#[tokio::test]
async fn visitors_add_keeps_the_other_visitors_and_the_claim_time() {
    let table = FakeTable::default();
    tunnel(&table, "demo", &["amy@example.test"]);
    visitor_add(&table, "demo", &email(FRIEND), NOW)
        .await
        .unwrap();
    assert_eq!(
        table.attribute("TUNNEL#demo", "visitors"),
        Some(strings(&["amy@example.test", FRIEND]))
    );
    assert_eq!(
        table.attribute("TUNNEL#demo", "claimedAt"),
        Some(text("2026-01-01T00:00:00Z"))
    );
}

#[tokio::test]
async fn visitors_rm_leaves_the_allow_list_alone() {
    let table = FakeTable::default();
    visitor_add(&table, "demo", &email(FRIEND), NOW)
        .await
        .unwrap();
    visitor_remove(&table, "demo", &email(FRIEND))
        .await
        .unwrap();
    assert_eq!(table.attribute("TUNNEL#demo", "visitors"), None);
    assert!(table.item(&format!("ALLOW#{FRIEND}")).is_some());
    let log = table.log();
    let removal = log.last().unwrap();
    assert_eq!(update(removal), "DELETE visitors :email");
    assert_eq!(removal.condition.as_deref(), Some("attribute_exists(pk)"));
}

#[tokio::test]
async fn visitors_rm_and_ls_on_an_unclaimed_name_say_so_and_create_nothing() {
    let table = FakeTable::default();
    assert_eq!(
        visitor_remove(&table, "demo", &email(FRIEND))
            .await
            .unwrap_err(),
        AccessError::NotClaimed("demo".to_owned())
    );
    assert_eq!(
        visitor_list(&table, "demo").await.unwrap_err(),
        AccessError::NotClaimed("demo".to_owned())
    );
    assert!(table.keys().is_empty());
}

#[tokio::test]
async fn visitors_ls_lists_the_tunnels_visitors_sorted() {
    let table = FakeTable::default();
    tunnel(&table, "demo", &["zed@example.test", "amy@example.test"]);
    tunnel(&table, "idle", &[]);
    assert_eq!(
        visitor_list(&table, "demo").await.unwrap(),
        ["amy@example.test", "zed@example.test"]
    );
    assert!(visitor_list(&table, "idle").await.unwrap().is_empty());
}

#[tokio::test]
async fn allow_rm_is_one_transaction_over_the_entry_and_every_tunnel_listing_the_email() {
    let table = FakeTable::default();
    allow_add(&table, &email(FRIEND), NOW).await.unwrap();
    allow_add(&table, &email("other@example.test"), NOW)
        .await
        .unwrap();
    tunnel(&table, "one", &[FRIEND, "other@example.test"]);
    tunnel(&table, "two", &[FRIEND]);
    tunnel(&table, "three", &["other@example.test"]);
    tunnel(&table, "four", &[]);
    let before = table.batches().len();

    let removed = allow_remove(&table, &email("Friend@example.test"))
        .await
        .unwrap();

    assert_eq!(removed.tunnels_updated, 2);
    assert_eq!(table.item(&format!("ALLOW#{FRIEND}")), None);
    assert!(table.item("ALLOW#other@example.test").is_some());
    assert_eq!(
        table.attribute("TUNNEL#one", "visitors"),
        Some(strings(&["other@example.test"]))
    );
    assert_eq!(table.attribute("TUNNEL#two", "visitors"), None);
    assert_eq!(
        table.attribute("TUNNEL#three", "visitors"),
        Some(strings(&["other@example.test"]))
    );

    let batches = table.batches();
    assert_eq!(batches.len() - before, 1, "one TransactWriteItems");
    let transaction = batches.last().unwrap();
    let keys: Vec<&str> = transaction.iter().map(|write| write.pk.as_str()).collect();
    assert_eq!(
        keys,
        ["TUNNEL#one", "TUNNEL#two", &format!("ALLOW#{FRIEND}")]
    );
    assert_eq!(update(&transaction[0]), "DELETE visitors :email");
    assert_eq!(
        transaction[0].condition.as_deref(),
        Some("attribute_exists(pk)")
    );
    assert_eq!(transaction[2].action, Action::Delete);
    assert_eq!(transaction[2].condition, None);
}

#[tokio::test]
async fn allow_rm_of_an_email_nobody_lists_still_removes_the_entry() {
    let table = FakeTable::default();
    allow_add(&table, &email(FRIEND), NOW).await.unwrap();
    let removed = allow_remove(&table, &email(FRIEND)).await.unwrap();
    assert_eq!(removed.tunnels_updated, 0);
    assert!(table.keys().is_empty());
    allow_remove(&table, &email(FRIEND)).await.unwrap();
}

fn many_tunnels(table: &FakeTable, count: usize) {
    for index in 0..count {
        tunnel(
            table,
            &format!("t{index:03}"),
            &[FRIEND, "other@example.test"],
        );
    }
}

#[tokio::test]
async fn ninety_nine_tunnels_still_fit_in_one_transaction_with_the_entry() {
    let table = FakeTable::default();
    allow_add(&table, &email(FRIEND), NOW).await.unwrap();
    many_tunnels(&table, 99);
    let before = table.batches().len();
    allow_remove(&table, &email(FRIEND)).await.unwrap();
    let batches = table.batches();
    assert_eq!(batches.len() - before, 1);
    assert_eq!(batches.last().unwrap().len(), 100);
}

#[tokio::test]
async fn above_ninety_nine_tunnels_update_the_tunnels_first_and_the_entry_last() {
    let table = FakeTable::default();
    allow_add(&table, &email(FRIEND), NOW).await.unwrap();
    many_tunnels(&table, 150);
    let before = table.batches().len();

    let removed = allow_remove(&table, &email(FRIEND)).await.unwrap();

    assert_eq!(removed.tunnels_updated, 150);
    let batches: Vec<_> = table.batches().split_off(before);
    let sizes: Vec<usize> = batches.iter().map(Vec::len).collect();
    assert_eq!(sizes, [100, 50, 1], "tunnel batches, then the entry alone");
    assert!(batches[0]
        .iter()
        .chain(&batches[1])
        .all(|write| write.pk.starts_with("TUNNEL#")));
    assert_eq!(batches[2][0].pk, format!("ALLOW#{FRIEND}"));
    assert_eq!(table.item(&format!("ALLOW#{FRIEND}")), None);
    for index in 0..150 {
        assert_eq!(
            table.attribute(&format!("TUNNEL#t{index:03}"), "visitors"),
            Some(strings(&["other@example.test"]))
        );
    }
}

#[tokio::test]
async fn a_failure_between_batches_leaves_the_entry_and_a_rerun_finishes() {
    let table = FakeTable::default();
    allow_add(&table, &email(FRIEND), NOW).await.unwrap();
    many_tunnels(&table, 150);
    table.fail_after(1);

    let failed = allow_remove(&table, &email(FRIEND)).await.unwrap_err();

    assert!(matches!(
        failed,
        AccessError::Table(TableError::Unavailable(_))
    ));
    assert!(
        table.item(&format!("ALLOW#{FRIEND}")).is_some(),
        "the entry goes last, so the person is not half-removed"
    );
    let still_listing = (0..150)
        .filter(|index| {
            table
                .attribute(&format!("TUNNEL#t{index:03}"), "visitors")
                .is_some_and(|set| format!("{set:?}").contains(FRIEND))
        })
        .count();
    assert_eq!(still_listing, 50);

    table.recover();
    let removed = allow_remove(&table, &email(FRIEND)).await.unwrap();
    assert_eq!(removed.tunnels_updated, 50, "only what is left");
    assert_eq!(table.item(&format!("ALLOW#{FRIEND}")), None);
}

#[tokio::test]
async fn a_failed_small_transaction_changes_nothing() {
    let table = FakeTable::default();
    allow_add(&table, &email(FRIEND), NOW).await.unwrap();
    tunnel(&table, "one", &[FRIEND]);
    table.fail_after(0);
    assert!(allow_remove(&table, &email(FRIEND)).await.is_err());
    table.recover();
    assert!(table.item(&format!("ALLOW#{FRIEND}")).is_some());
    assert_eq!(
        table.attribute("TUNNEL#one", "visitors"),
        Some(strings(&[FRIEND]))
    );
}

#[tokio::test]
async fn a_tunnel_released_during_allow_rm_is_not_recreated_and_the_command_retries() {
    // The scan finds `two`; it is released before the transaction. The
    // attribute_exists(pk) condition cancels the transaction instead of
    // recreating the item, and the retry scans again.
    let table = FakeTable::default();
    allow_add(&table, &email(FRIEND), NOW).await.unwrap();
    tunnel(&table, "one", &[FRIEND]);
    tunnel(&table, "two", &[FRIEND]);
    let racing = Releasing {
        inner: table.clone(),
        release_on_scan: std::sync::Mutex::new(Some("TUNNEL#two")),
    };
    let removed = allow_remove(&racing, &email(FRIEND)).await.unwrap();
    assert_eq!(removed.tunnels_updated, 1);
    assert_eq!(table.item("TUNNEL#two"), None);
    assert_eq!(table.item(&format!("ALLOW#{FRIEND}")), None);
}

struct Releasing {
    inner: FakeTable,
    release_on_scan: std::sync::Mutex<Option<&'static str>>,
}

impl tunnel_cli::table::Table for Releasing {
    async fn get(&self, pk: &str) -> Result<Option<tunnel_cli::table::Item>, TableError> {
        self.inner.get(pk).await
    }

    async fn scan_prefix(&self, prefix: &str) -> Result<Vec<tunnel_cli::table::Item>, TableError> {
        let scanned = self.inner.scan_prefix(prefix).await?;
        let released = self.release_on_scan.lock().unwrap().take();
        if let Some(pk) = released {
            self.inner
                .write(Write {
                    pk: pk.to_owned(),
                    action: Action::Delete,
                    condition: None,
                    names: Vec::new(),
                    values: Default::default(),
                })
                .await?;
        }
        Ok(scanned)
    }

    async fn write(&self, write: Write) -> Result<(), TableError> {
        self.inner.write(write).await
    }

    async fn transact(&self, writes: Vec<Write>) -> Result<(), TableError> {
        self.inner.transact(writes).await
    }
}
