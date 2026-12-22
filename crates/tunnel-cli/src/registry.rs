//! Presence in the registry table (spec section 3.5, `docs/registry-schema.md`).
//! Every write after the claim is conditioned on the generation this CLI holds.
//! The Tunnel item itself is created by `claims::claim_name`, so a claim never
//! brings back a name that was released.

use std::collections::HashMap;
use std::future::Future;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aws_sdk_dynamodb::types::AttributeValue;
use aws_smithy_types::date_time::Format;
use aws_smithy_types::DateTime;
use thiserror::Error;

use crate::table::{tunnel_key, Action, Item, Table, TableError, Write};

pub const PROTOCOL_VERSION: u32 = 1;
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
pub const LEASE: Duration = Duration::from_secs(90);

#[derive(Debug, Error, PartialEq, Eq)]
pub enum PresenceError {
    #[error(
        "the name is online elsewhere (state {state}, lease expires in {lease_remaining_secs} s)"
    )]
    NameInUse {
        state: String,
        lease_remaining_secs: u64,
    },
    #[error("another CLI took over this name")]
    Displaced,
    /// The item exists but its presence was removed, which is what the
    /// lifecycle Lambda does when this CLI's connection drops.
    #[error("the lifecycle rule cleared this presence")]
    Cleared,
    #[error("the name was released")]
    Released,
    #[error("registry unavailable: {0}")]
    Unavailable(String),
}

/// How a claim relates to whoever holds the name now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaimMode<'a> {
    /// Succeeds only when nothing holds a live lease.
    Fresh,
    /// Succeeds when nothing holds a live lease, or when the stored
    /// generation is `previous`, the one this CLI held before reconnecting.
    Continue { previous: &'a str },
    /// Overwrites presence whatever holds it (`--takeover`).
    Takeover,
}

pub trait Registry: Send + Sync {
    /// Claims the name, writing `generation` with state `connecting`. Fails
    /// with `Released` when the Tunnel item does not exist.
    fn claim(
        &self,
        name: &str,
        generation: &str,
        mode: ClaimMode<'_>,
    ) -> impl Future<Output = Result<(), PresenceError>> + Send;

    /// Writes state `ready` and a fresh lease, conditioned on `generation`.
    /// The first call after the subscription is the `ready` write; later ones
    /// are heartbeats.
    fn renew(
        &self,
        name: &str,
        generation: &str,
    ) -> impl Future<Output = Result<(), PresenceError>> + Send;

    /// Removes presence, conditioned on `generation`, so a restart within the
    /// lease does not have to wait for it to expire. A lost condition is an
    /// error the caller may ignore: someone else holds the name now.
    fn clear(
        &self,
        name: &str,
        generation: &str,
    ) -> impl Future<Output = Result<(), PresenceError>> + Send;
}

pub fn claim_write(name: &str, now: u64, generation: &str, mode: ClaimMode<'_>) -> Write {
    let mut values = lease_values(now);
    values.insert(":generation".into(), text(generation));
    values.insert(":connecting".into(), text("connecting"));
    let condition = match mode {
        ClaimMode::Takeover => "attribute_exists(pk)".to_owned(),
        ClaimMode::Fresh | ClaimMode::Continue { .. } => {
            values.insert(":now".into(), number(now));
            let mut condition = "attribute_exists(pk) AND (attribute_not_exists(generation) OR leaseExpiresAt < :now".to_owned();
            if let ClaimMode::Continue { previous } = mode {
                condition.push_str(" OR generation = :previous");
                values.insert(":previous".into(), text(previous));
            }
            condition.push(')');
            condition
        }
    };
    Write {
        pk: tunnel_key(name),
        action: Action::Update(
            "SET generation = :generation, #state = :connecting, leaseExpiresAt = :lease, \
             protocolVersion = :protocol"
                .to_owned(),
        ),
        condition: Some(condition),
        names: vec![("#state", "state")],
        values,
    }
}

pub fn renew_write(name: &str, now: u64, generation: &str) -> Write {
    let mut values = lease_values(now);
    values.insert(":generation".into(), text(generation));
    values.insert(":ready".into(), text("ready"));
    Write {
        pk: tunnel_key(name),
        action: Action::Update(
            "SET #state = :ready, leaseExpiresAt = :lease, protocolVersion = :protocol".to_owned(),
        ),
        condition: Some("generation = :generation".to_owned()),
        names: vec![("#state", "state")],
        values,
    }
}

pub fn clear_write(name: &str, generation: &str) -> Write {
    Write {
        pk: tunnel_key(name),
        action: Action::Update(
            "REMOVE generation, #state, leaseExpiresAt, protocolVersion".to_owned(),
        ),
        condition: Some("generation = :generation".to_owned()),
        names: vec![("#state", "state")],
        values: HashMap::from([(":generation".to_owned(), text(generation))]),
    }
}

pub struct DynamoRegistry<T> {
    table: T,
}

impl<T: Table> DynamoRegistry<T> {
    pub fn new(table: T) -> Self {
        Self { table }
    }
}

impl<T: Table> Registry for DynamoRegistry<T> {
    async fn claim(
        &self,
        name: &str,
        generation: &str,
        mode: ClaimMode<'_>,
    ) -> Result<(), PresenceError> {
        let now = epoch_seconds(SystemTime::now());
        let written = self
            .table
            .write(claim_write(name, now, generation, mode))
            .await;
        match written {
            Ok(()) => Ok(()),
            Err(TableError::ConditionFailed { existing }) if existing.is_empty() => {
                Err(PresenceError::Released)
            }
            Err(TableError::ConditionFailed { existing }) => Err(name_in_use(&existing, now)),
            Err(TableError::Unavailable(reason)) => Err(PresenceError::Unavailable(reason)),
        }
    }

    async fn renew(&self, name: &str, generation: &str) -> Result<(), PresenceError> {
        let now = epoch_seconds(SystemTime::now());
        held_generation_result(self.table.write(renew_write(name, now, generation)).await)
    }

    async fn clear(&self, name: &str, generation: &str) -> Result<(), PresenceError> {
        held_generation_result(self.table.write(clear_write(name, generation)).await)
    }
}

/// The stored presence state, or `unknown` when there is none.
pub fn state_of(item: &Item) -> String {
    match item.get("state") {
        Some(AttributeValue::S(state)) => state.clone(),
        _ => "unknown".to_owned(),
    }
}

fn name_in_use(existing: &Item, now: u64) -> PresenceError {
    PresenceError::NameInUse {
        state: state_of(existing),
        lease_remaining_secs: lease_remaining_secs(existing, now),
    }
}

/// Seconds until the stored lease ends; zero when it has ended or is absent.
pub fn lease_remaining_secs(item: &Item, now: u64) -> u64 {
    match item.get("leaseExpiresAt") {
        Some(AttributeValue::N(expires)) => expires
            .parse::<u64>()
            .map_or(0, |expires| expires.saturating_sub(now)),
        _ => 0,
    }
}

/// Maps a write conditioned on the held generation. The item as it was tells
/// the causes apart: no item means the name was released, an item without a
/// generation means the lifecycle rule cleared this presence, any other
/// generation means another CLI holds the name.
fn held_generation_result(written: Result<(), TableError>) -> Result<(), PresenceError> {
    match written {
        Ok(()) => Ok(()),
        Err(TableError::ConditionFailed { existing }) if existing.is_empty() => {
            Err(PresenceError::Released)
        }
        Err(TableError::ConditionFailed { existing }) if !existing.contains_key("generation") => {
            Err(PresenceError::Cleared)
        }
        Err(TableError::ConditionFailed { .. }) => Err(PresenceError::Displaced),
        Err(TableError::Unavailable(reason)) => Err(PresenceError::Unavailable(reason)),
    }
}

fn lease_values(now: u64) -> HashMap<String, AttributeValue> {
    HashMap::from([
        (":lease".to_owned(), number(now + LEASE.as_secs())),
        (":protocol".to_owned(), number(u64::from(PROTOCOL_VERSION))),
    ])
}

pub fn text(value: &str) -> AttributeValue {
    AttributeValue::S(value.to_owned())
}

pub fn number(value: u64) -> AttributeValue {
    AttributeValue::N(value.to_string())
}

pub fn epoch_seconds(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

pub fn iso8601(epoch_seconds: u64) -> String {
    let seconds = i64::try_from(epoch_seconds).unwrap_or(i64::MAX);
    DateTime::from_secs(seconds)
        .fmt(Format::DateTime)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn update(write: &Write) -> &str {
        match &write.action {
            Action::Update(expression) => expression,
            other => panic!("not an update: {other:?}"),
        }
    }

    #[test]
    fn claim_expressions() {
        let fresh = claim_write("demo", 1000, "g2", ClaimMode::Fresh);
        assert_eq!(
            update(&fresh),
            "SET generation = :generation, #state = :connecting, leaseExpiresAt = :lease, \
             protocolVersion = :protocol"
        );
        assert_eq!(
            fresh.condition.as_deref(),
            Some(
                "attribute_exists(pk) AND (attribute_not_exists(generation) \
                 OR leaseExpiresAt < :now)"
            )
        );
        let reconnect = claim_write("demo", 1000, "g2", ClaimMode::Continue { previous: "g1" });
        assert_eq!(
            reconnect.condition.as_deref(),
            Some(
                "attribute_exists(pk) AND (attribute_not_exists(generation) \
                 OR leaseExpiresAt < :now OR generation = :previous)"
            )
        );
        let takeover = claim_write("demo", 1000, "g2", ClaimMode::Takeover);
        assert_eq!(takeover.condition.as_deref(), Some("attribute_exists(pk)"));
        assert_eq!(takeover.pk, "TUNNEL#demo");
    }

    #[test]
    fn heartbeat_is_conditioned_on_the_held_generation() {
        let renew = renew_write("demo", 1000, "g1");
        assert_eq!(renew.condition.as_deref(), Some("generation = :generation"));
        assert_eq!(
            update(&renew),
            "SET #state = :ready, leaseExpiresAt = :lease, protocolVersion = :protocol"
        );
    }

    #[test]
    fn clear_removes_the_presence_attributes_only_while_the_generation_is_held() {
        let clear = clear_write("demo", "g1");
        assert_eq!(clear.condition.as_deref(), Some("generation = :generation"));
        assert_eq!(
            update(&clear),
            "REMOVE generation, #state, leaseExpiresAt, protocolVersion"
        );
    }

    #[test]
    fn lease_is_three_heartbeats() {
        assert_eq!(LEASE, HEARTBEAT_INTERVAL * 3);
    }

    #[test]
    fn iso8601_formats_epoch_seconds() {
        assert_eq!(iso8601(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso8601(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(iso8601(1_798_156_800), "2026-12-25T00:00:00Z");
    }
}
