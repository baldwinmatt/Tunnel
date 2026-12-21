//! Presence in the registry table (spec section 3.5, `docs/registry-schema.md`).
//! This step writes only the claim and the heartbeat; every write after the
//! claim is conditioned on the generation this CLI holds.

use std::collections::HashMap;
use std::future::Future;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aws_sdk_dynamodb::error::SdkError;
use aws_sdk_dynamodb::operation::update_item::UpdateItemError;
use aws_sdk_dynamodb::types::{AttributeValue, ReturnValuesOnConditionCheckFailure};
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
}

/// DynamoDB expressions for the two presence writes, kept apart from the SDK
/// calls so the conditions can be read and tested.
pub struct PresenceExpressions {
    pub update: &'static str,
    pub condition: String,
}

pub fn claim_expressions(has_previous: bool) -> PresenceExpressions {
    let mut condition = "attribute_not_exists(generation) OR leaseExpiresAt < :now".to_owned();
    if has_previous {
        condition.push_str(" OR generation = :previous");
    }
    PresenceExpressions {
        update: "SET claimedAt = if_not_exists(claimedAt, :claimedAt), generation = :generation, \
                 #state = :connecting, leaseExpiresAt = :lease, protocolVersion = :protocol",
        condition,
    }
}

pub fn renew_expressions() -> PresenceExpressions {
    PresenceExpressions {
        update: "SET #state = :ready, leaseExpiresAt = :lease, protocolVersion = :protocol",
        condition: "generation = :generation".to_owned(),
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

    async fn write(
        &self,
        name: &str,
        expressions: PresenceExpressions,
        values: HashMap<String, AttributeValue>,
    ) -> Result<(), UpdateItemError> {
        self.client
            .update_item()
            .table_name(&self.table)
            .key("pk", AttributeValue::S(format!("TUNNEL#{name}")))
            .update_expression(expressions.update)
            .condition_expression(expressions.condition)
            .expression_attribute_names("#state", "state")
            .set_expression_attribute_values(Some(values))
            .return_values_on_condition_check_failure(ReturnValuesOnConditionCheckFailure::AllOld)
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
        let mut values = common_values(now);
        values.insert(":generation".into(), text(generation));
        values.insert(":claimedAt".into(), text(&iso8601(now)));
        values.insert(":connecting".into(), text("connecting"));
        if let Some(previous) = previous {
            values.insert(":previous".into(), text(previous));
        }
        match self
            .write(name, claim_expressions(previous.is_some()), values)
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
        let mut values = common_values(now);
        values.insert(":generation".into(), text(generation));
        values.insert(":ready".into(), text("ready"));
        match self.write(name, renew_expressions(), values).await {
            Ok(()) => Ok(()),
            Err(UpdateItemError::ConditionalCheckFailedException(failed)) => {
                // With ALL_OLD, a missing item means the name was released.
                Err(if failed.item().is_none_or(HashMap::is_empty) {
                    PresenceError::Released
                } else {
                    PresenceError::Displaced
                })
            }
            Err(other) => Err(PresenceError::Unavailable(other.to_string())),
        }
    }
}

fn common_values(now: u64) -> HashMap<String, AttributeValue> {
    HashMap::from([
        (":now".to_owned(), number(now)),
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

/// `YYYY-MM-DDTHH:MM:SSZ` for epoch seconds (proleptic Gregorian, UTC).
pub fn iso8601(epoch_seconds: u64) -> String {
    let days = epoch_seconds / 86_400;
    let seconds_of_day = epoch_seconds % 86_400;
    let (year, month, day) = civil_from_days(days as i64);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        seconds_of_day / 3600,
        seconds_of_day % 3600 / 60,
        seconds_of_day % 60
    )
}

/// Howard Hinnant's days-to-civil conversion.
fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let shifted = days_since_epoch + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_index + 2) / 5 + 1) as u32;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    } as u32;
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heartbeat_is_conditioned_on_the_held_generation() {
        let renew = renew_expressions();
        assert_eq!(renew.condition, "generation = :generation");
        assert!(renew.update.contains("leaseExpiresAt = :lease"));
    }

    #[test]
    fn claim_needs_no_live_lease_unless_it_continues_the_previous_generation() {
        let first = claim_expressions(false);
        assert_eq!(
            first.condition,
            "attribute_not_exists(generation) OR leaseExpiresAt < :now"
        );
        let reconnect = claim_expressions(true);
        assert!(reconnect.condition.ends_with("OR generation = :previous"));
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
