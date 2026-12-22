//! Names in the registry (spec section 3.5): claiming, listing and releasing
//! the Tunnel items.

use std::collections::HashMap;
use std::fmt;

use aws_sdk_dynamodb::types::AttributeValue;
use rand::Rng;
use thiserror::Error;

use crate::names;
use crate::registry::{iso8601, lease_remaining_secs, number, text};
use crate::table::{tunnel_key, Action, Item, Table, TableError, Write, TUNNEL_PREFIX};

#[derive(Debug, PartialEq, Eq)]
pub enum NameClaim {
    Created,
    /// The Owner already holds the name; the item is left untouched.
    AlreadyClaimed,
}

/// Creates `TUNNEL#<name>`, or leaves an existing one alone: with one Owner, a
/// taken name is the Owner's own.
pub async fn claim_name(table: &impl Table, name: &str, now: u64) -> Result<NameClaim, TableError> {
    let write = Write {
        pk: tunnel_key(name),
        action: Action::Put(HashMap::from([(
            "claimedAt".to_owned(),
            text(&iso8601(now)),
        )])),
        condition: Some("attribute_not_exists(pk)".to_owned()),
        names: Vec::new(),
        values: HashMap::new(),
    };
    match table.write(write).await {
        Ok(()) => Ok(NameClaim::Created),
        Err(TableError::ConditionFailed { .. }) => Ok(NameClaim::AlreadyClaimed),
        Err(error) => Err(error),
    }
}

const RANDOM_CLAIM_ATTEMPTS: usize = 10;

#[derive(Debug, Error, PartialEq)]
pub enum ClaimRandomError {
    #[error("every random name tried was taken; run the command again")]
    Exhausted,
    #[error(transparent)]
    Table(#[from] TableError),
}

/// Claims a random name, drawing again when the name is taken.
pub async fn claim_random(
    table: &impl Table,
    rng: &mut impl Rng,
    now: u64,
) -> Result<String, ClaimRandomError> {
    for _ in 0..RANDOM_CLAIM_ATTEMPTS {
        let name = names::random(rng);
        if claim_name(table, &name, now).await? == NameClaim::Created {
            return Ok(name);
        }
    }
    Err(ClaimRandomError::Exhausted)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Presence {
    Offline,
    Connecting { lease_remaining_secs: u64 },
    Online { lease_remaining_secs: u64 },
}

impl fmt::Display for Presence {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Offline => f.write_str("offline"),
            Self::Connecting {
                lease_remaining_secs,
            } => write!(f, "connecting (lease {lease_remaining_secs} s)"),
            Self::Online {
                lease_remaining_secs,
            } => write!(f, "online (lease {lease_remaining_secs} s)"),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct TunnelSummary {
    pub name: String,
    pub presence: Presence,
}

/// The bridge's view: a Tunnel is online only with a live lease and state
/// `ready`; `connecting` is shown but is offline to Visitors.
fn presence(item: &Item, now: u64) -> Presence {
    let lease_remaining_secs = lease_remaining_secs(item, now);
    if !item.contains_key("generation") || lease_remaining_secs == 0 {
        return Presence::Offline;
    }
    match item.get("state") {
        Some(AttributeValue::S(state)) if state == "ready" => Presence::Online {
            lease_remaining_secs,
        },
        Some(AttributeValue::S(state)) if state == "connecting" => Presence::Connecting {
            lease_remaining_secs,
        },
        _ => Presence::Offline,
    }
}

pub async fn list_tunnels(table: &impl Table, now: u64) -> Result<Vec<TunnelSummary>, TableError> {
    let mut tunnels: Vec<TunnelSummary> = table
        .scan_prefix(TUNNEL_PREFIX)
        .await?
        .iter()
        .filter_map(|item| {
            let Some(AttributeValue::S(pk)) = item.get("pk") else {
                return None;
            };
            Some(TunnelSummary {
                name: pk.strip_prefix(TUNNEL_PREFIX)?.to_owned(),
                presence: presence(item, now),
            })
        })
        .collect();
    tunnels.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(tunnels)
}

#[derive(Debug, Error, PartialEq)]
pub enum ReleaseError {
    #[error("`{0}` is not claimed")]
    NotClaimed(String),
    #[error(
        "the name is online (state {state}, lease expires in {lease_remaining_secs} s); \
         wait for the lease, or release with --force to disconnect that CLI"
    )]
    Online {
        state: String,
        lease_remaining_secs: u64,
    },
    #[error("`{0}` changed while it was being released; run the command again")]
    Changed(String),
    #[error(transparent)]
    Table(#[from] TableError),
}

/// Deletes the whole Tunnel item, visitor list included, so a name claimed
/// again starts as Owner only. Allow-list entries are untouched. Plain release
/// refuses a live lease. `force` deletes conditioned on the generation it just
/// read, which also ends that CLI, and reads and tries once more if the
/// generation changed in between.
pub async fn release(
    table: &impl Table,
    name: &str,
    force: bool,
    now: u64,
) -> Result<(), ReleaseError> {
    if !force {
        return release_unheld(table, name, now).await;
    }
    for _ in 0..2 {
        let item = table
            .get(&tunnel_key(name))
            .await?
            .ok_or_else(|| ReleaseError::NotClaimed(name.to_owned()))?;
        let Some(AttributeValue::S(generation)) = item.get("generation") else {
            return release_unheld(table, name, now).await;
        };
        let delete = Write {
            pk: tunnel_key(name),
            action: Action::Delete,
            condition: Some("generation = :generation".to_owned()),
            names: Vec::new(),
            values: HashMap::from([(":generation".to_owned(), text(generation))]),
        };
        match table.write(delete).await {
            Ok(()) => return Ok(()),
            Err(TableError::ConditionFailed { .. }) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Err(ReleaseError::Changed(name.to_owned()))
}

async fn release_unheld(table: &impl Table, name: &str, now: u64) -> Result<(), ReleaseError> {
    let delete = Write {
        pk: tunnel_key(name),
        action: Action::Delete,
        condition: Some(
            "attribute_exists(pk) AND (attribute_not_exists(generation) \
             OR leaseExpiresAt < :now)"
                .to_owned(),
        ),
        names: Vec::new(),
        values: HashMap::from([(":now".to_owned(), number(now))]),
    };
    match table.write(delete).await {
        Ok(()) => Ok(()),
        Err(TableError::ConditionFailed { existing }) if existing.is_empty() => {
            Err(ReleaseError::NotClaimed(name.to_owned()))
        }
        Err(TableError::ConditionFailed { existing }) => Err(ReleaseError::Online {
            state: match existing.get("state") {
                Some(AttributeValue::S(state)) => state.clone(),
                _ => "unknown".to_owned(),
            },
            lease_remaining_secs: lease_remaining_secs(&existing, now),
        }),
        Err(error) => Err(error.into()),
    }
}
