//! Presence in the registry table (spec section 3.5, `docs/registry-schema.md`).
//! This step writes only the claim and the heartbeat; every write after the
//! claim is conditioned on the generation this CLI holds.

use std::collections::HashMap;
use std::future::Future;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aws_sdk_dynamodb::error::SdkError;
use aws_sdk_dynamodb::operation::update_item::UpdateItemError;
use aws_sdk_dynamodb::types::{AttributeValue, ReturnValuesOnConditionCheckFailure};
use aws_smithy_types::date_time::Format;
use aws_smithy_types::DateTime;
use thiserror::Error;

pub const PROTOCOL_VERSION: u32 = 1;
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
pub const LEASE: Duration = Duration::from_secs(90);

#[derive(Debug, Error, PartialEq, Eq)]
pub enum PresenceError {
    #[error("the name is already online elsewhere")]
    NameInUse,
    #[error("another CLI took over this name")]
    Displaced,
    #[error("the name was released")]
    Released,
    #[error("registry unavailable: {0}")]
    Unavailable(String),
}

pub trait Registry: Send + Sync {
    /// Claims the name, writing `generation` with state `connecting`. Succeeds
    /// when nothing holds a live lease, or when the stored generation is
    /// `previous`, the one this CLI held before reconnecting.
    fn claim(
        &self,
        name: &str,
        generation: &str,
        previous: Option<&str>,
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

/// One conditional presence write. DynamoDB rejects a request whose names or
/// values are not all used by the expressions, so each write carries exactly
/// what it references.
pub struct PresenceWrite {
    pub update: &'static str,
    pub condition: String,
    pub names: Vec<(&'static str, &'static str)>,
    pub values: HashMap<String, AttributeValue>,
}

pub fn claim_write(now: u64, generation: &str, previous: Option<&str>) -> PresenceWrite {
    let mut condition = "attribute_not_exists(generation) OR leaseExpiresAt < :now".to_owned();
    let mut values = lease_values(now);
    values.insert(":now".into(), number(now));
    values.insert(":generation".into(), text(generation));
    values.insert(":claimedAt".into(), text(&iso8601(now)));
    values.insert(":connecting".into(), text("connecting"));
    if let Some(previous) = previous {
        condition.push_str(" OR generation = :previous");
        values.insert(":previous".into(), text(previous));
    }
    PresenceWrite {
        update: "SET claimedAt = if_not_exists(claimedAt, :claimedAt), generation = :generation, \
                 #state = :connecting, leaseExpiresAt = :lease, protocolVersion = :protocol",
        condition,
        names: vec![("#state", "state")],
        values,
    }
}

pub fn renew_write(now: u64, generation: &str) -> PresenceWrite {
    let mut values = lease_values(now);
    values.insert(":generation".into(), text(generation));
    values.insert(":ready".into(), text("ready"));
    PresenceWrite {
        update: "SET #state = :ready, leaseExpiresAt = :lease, protocolVersion = :protocol",
        condition: "generation = :generation".to_owned(),
        names: vec![("#state", "state")],
        values,
    }
}

pub fn clear_write(generation: &str) -> PresenceWrite {
    PresenceWrite {
        update: "REMOVE generation, #state, leaseExpiresAt, protocolVersion",
        condition: "generation = :generation".to_owned(),
        names: vec![("#state", "state")],
        values: HashMap::from([(":generation".to_owned(), text(generation))]),
    }
}

pub struct DynamoRegistry {
    client: aws_sdk_dynamodb::Client,
    table: String,
}

impl DynamoRegistry {
    pub fn new(client: aws_sdk_dynamodb::Client, table: String) -> Self {
        Self { client, table }
    }

    async fn write(&self, name: &str, write: PresenceWrite) -> Result<(), UpdateItemError> {
        let mut request = self
            .client
            .update_item()
            .table_name(&self.table)
            .key("pk", AttributeValue::S(format!("TUNNEL#{name}")))
            .update_expression(write.update)
            .condition_expression(write.condition)
            .set_expression_attribute_values(Some(write.values))
            .return_values_on_condition_check_failure(ReturnValuesOnConditionCheckFailure::AllOld);
        for (placeholder, attribute) in write.names {
            request = request.expression_attribute_names(placeholder, attribute);
        }
        request
            .send()
            .await
            .map(|_| ())
            .map_err(|error| match error {
                SdkError::ServiceError(service) => service.into_err(),
                other => UpdateItemError::unhandled(other),
            })
    }
}

impl Registry for DynamoRegistry {
    async fn claim(
        &self,
        name: &str,
        generation: &str,
        previous: Option<&str>,
    ) -> Result<(), PresenceError> {
        let now = epoch_seconds(SystemTime::now());
        match self
            .write(name, claim_write(now, generation, previous))
            .await
        {
            Ok(()) => Ok(()),
            Err(UpdateItemError::ConditionalCheckFailedException(_)) => {
                Err(PresenceError::NameInUse)
            }
            Err(other) => Err(PresenceError::Unavailable(other.to_string())),
        }
    }

    async fn renew(&self, name: &str, generation: &str) -> Result<(), PresenceError> {
        let now = epoch_seconds(SystemTime::now());
        let written = self.write(name, renew_write(now, generation)).await;
        held_generation_result(written)
    }

    async fn clear(&self, name: &str, generation: &str) -> Result<(), PresenceError> {
        let written = self.write(name, clear_write(generation)).await;
        held_generation_result(written)
    }
}

/// Maps a write conditioned on the held generation. With ALL_OLD, a missing
/// item means the name was released.
fn held_generation_result(written: Result<(), UpdateItemError>) -> Result<(), PresenceError> {
    match written {
        Ok(()) => Ok(()),
        Err(UpdateItemError::ConditionalCheckFailedException(failed)) => {
            Err(if failed.item().is_none_or(HashMap::is_empty) {
                PresenceError::Released
            } else {
                PresenceError::Displaced
            })
        }
        Err(other) => Err(PresenceError::Unavailable(other.to_string())),
    }
}

fn lease_values(now: u64) -> HashMap<String, AttributeValue> {
    HashMap::from([
        (":lease".to_owned(), number(now + LEASE.as_secs())),
        (":protocol".to_owned(), number(u64::from(PROTOCOL_VERSION))),
    ])
}

fn text(value: &str) -> AttributeValue {
    AttributeValue::S(value.to_owned())
}

fn number(value: u64) -> AttributeValue {
    AttributeValue::N(value.to_string())
}

fn epoch_seconds(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn iso8601(epoch_seconds: u64) -> String {
    let seconds = i64::try_from(epoch_seconds).unwrap_or(i64::MAX);
    DateTime::from_secs(seconds)
        .fmt(Format::DateTime)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heartbeat_is_conditioned_on_the_held_generation() {
        let renew = renew_write(1000, "g1");
        assert_eq!(renew.condition, "generation = :generation");
        assert!(renew.update.contains("leaseExpiresAt = :lease"));
    }

    #[test]
    fn clear_removes_the_presence_attributes_only_while_the_generation_is_held() {
        let clear = clear_write("g1");
        assert_eq!(clear.condition, "generation = :generation");
        assert_eq!(
            clear.update,
            "REMOVE generation, #state, leaseExpiresAt, protocolVersion"
        );
    }

    #[test]
    fn claim_needs_no_live_lease_unless_it_continues_the_previous_generation() {
        let first = claim_write(1000, "g2", None);
        assert_eq!(
            first.condition,
            "attribute_not_exists(generation) OR leaseExpiresAt < :now"
        );
        let reconnect = claim_write(1000, "g2", Some("g1"));
        assert!(reconnect.condition.ends_with("OR generation = :previous"));
    }

    fn placeholders(text: &str, prefix: char) -> std::collections::BTreeSet<String> {
        text.split(|c: char| !(c.is_alphanumeric() || c == prefix))
            .filter(|word| word.starts_with(prefix) && word.len() > 1)
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn every_write_uses_exactly_the_names_and_values_it_carries() {
        let writes = [
            claim_write(1000, "g2", None),
            claim_write(1000, "g2", Some("g1")),
            renew_write(1000, "g2"),
            clear_write("g2"),
        ];
        for write in writes {
            let expression = format!("{} {}", write.update, write.condition);
            let used_values = placeholders(&expression, ':');
            let carried_values: std::collections::BTreeSet<String> =
                write.values.keys().cloned().collect();
            assert_eq!(used_values, carried_values, "{expression}");
            let used_names = placeholders(&expression, '#');
            let carried_names: std::collections::BTreeSet<String> = write
                .names
                .iter()
                .map(|(name, _)| (*name).to_owned())
                .collect();
            assert_eq!(used_names, carried_names, "{expression}");
        }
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
