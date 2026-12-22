//! `tunnel status`: online Tunnels and whether the stack answers.

mod support;

use support::fake_table::{number, text, FakeTable};
use tunnel_cli::status::{collect, EdgeCheck, Probe, ProbeResponse, Registry as RegistryCheck};
use tunnel_cli::table::{Item, Table, TableError, Write};

const NOW: u64 = 1_800_000_000;

struct FakeProbe(Result<ProbeResponse, String>);

impl Probe for FakeProbe {
    async fn head(&self, _url: &str) -> Result<ProbeResponse, String> {
        self.0.clone()
    }
}

fn answers(status: u16, location: Option<&str>) -> FakeProbe {
    FakeProbe(Ok(ProbeResponse {
        status,
        location: location.map(str::to_owned),
    }))
}

fn online(table: &FakeTable, name: &str, lease: u64) {
    table.seed(
        &format!("TUNNEL#{name}"),
        &[
            ("generation", text("g")),
            ("state", text("ready")),
            ("leaseExpiresAt", number(lease)),
        ],
    );
}

#[tokio::test]
async fn a_healthy_stack_lists_online_tunnels_and_a_login_redirect() {
    let table = FakeTable::default();
    online(&table, "demo", NOW + 60);
    online(&table, "stale", NOW - 1);
    let probe = answers(
        302,
        Some("https://auth.t.example.test/login?return_to=SECRET-QUERY"),
    );

    let report = collect(&table, &probe, "t.example.test", NOW).await;

    assert_eq!(report.edge, EdgeCheck::LoginRedirect);
    let RegistryCheck::Reachable {
        online,
        kill_switch,
    } = &report.registry
    else {
        panic!("{:?}", report.registry);
    };
    assert!(!kill_switch);
    assert_eq!(online.len(), 1);
    assert_eq!(online[0].name, "demo");

    let text = report.lines().join("\n");
    assert!(text.contains("demo"), "{text}");
    assert!(
        !text.contains("stale"),
        "only online Tunnels are listed: {text}"
    );
    assert!(text.contains("login redirect"), "{text}");
    assert!(
        !text.contains("SECRET-QUERY"),
        "the redirect's query never shows: {text}"
    );
}

#[tokio::test]
async fn the_not_active_page_counts_as_reachable() {
    let report = collect(
        &FakeTable::default(),
        &answers(404, None),
        "t.example.test",
        NOW,
    )
    .await;
    assert_eq!(report.edge, EdgeCheck::NotActivePage);
    assert!(report.lines().join("\n").contains("no Tunnel is online"));
}

#[tokio::test]
async fn other_answers_are_unexpected() {
    for (status, location) in [
        (200, None),
        (502, None),
        (403, None),
        (302, Some("https://elsewhere.example.test/")),
        (302, None),
    ] {
        let report = collect(
            &FakeTable::default(),
            &answers(status, location),
            "t.example.test",
            NOW,
        )
        .await;
        assert_eq!(
            report.edge,
            EdgeCheck::Unexpected(status),
            "{status} {location:?}"
        );
    }
}

#[tokio::test]
async fn an_unreachable_edge_says_why_without_a_url() {
    let probe = FakeProbe(Err("timed out".to_owned()));
    let report = collect(&FakeTable::default(), &probe, "t.example.test", NOW).await;
    assert_eq!(report.edge, EdgeCheck::Unreachable("timed out".to_owned()));
}

#[tokio::test]
async fn an_engaged_kill_switch_is_shown() {
    let table = FakeTable::default();
    table.seed("KILL", &[]);
    let report = collect(&table, &answers(404, None), "t.example.test", NOW).await;
    assert!(report.lines().join("\n").contains("kill switch: ENGAGED"));
}

struct Unreadable;

impl Table for Unreadable {
    async fn get(&self, _: &str) -> Result<Option<Item>, TableError> {
        Err(TableError::Unavailable("denied".to_owned()))
    }
    async fn scan_prefix(&self, _: &str) -> Result<Vec<Item>, TableError> {
        panic!("a failed read ends the registry check")
    }
    async fn write(&self, _: Write) -> Result<(), TableError> {
        unreachable!()
    }
    async fn transact(&self, _: Vec<Write>) -> Result<(), TableError> {
        unreachable!()
    }
}

#[tokio::test]
async fn an_unreadable_table_is_reported_and_the_edge_is_still_checked() {
    let report = collect(&Unreadable, &answers(404, None), "t.example.test", NOW).await;
    assert!(matches!(report.registry, RegistryCheck::Unreachable(_)));
    assert_eq!(report.edge, EdgeCheck::NotActivePage);
    assert!(report.lines().join("\n").contains("registry: unreachable"));
}
