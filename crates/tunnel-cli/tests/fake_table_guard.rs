//! The fake table refuses what DynamoDB would: a reserved word used as an
//! attribute name without an alias.

mod support;

use support::fake_table::{text, FakeTable};
use tunnel_cli::table::{Action, Table, Write};

fn write(update: &str, aliased: bool) -> Write {
    Write {
        pk: "TUNNEL#demo".to_owned(),
        action: Action::Update(update.to_owned()),
        condition: None,
        names: if aliased {
            vec![("#state", "state")]
        } else {
            Vec::new()
        },
        values: [(":v".to_owned(), text("ready"))].into(),
    }
}

#[tokio::test]
async fn an_aliased_reserved_word_is_accepted() {
    FakeTable::default()
        .write(write("SET #state = :v", true))
        .await
        .unwrap();
}

#[tokio::test]
#[should_panic(expected = "reserved word")]
async fn an_unaliased_reserved_word_is_refused() {
    let _ = FakeTable::default()
        .write(write("SET state = :v", false))
        .await;
}
