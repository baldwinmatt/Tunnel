//! The Allow-list and the visitor lists (spec section 3.4). Emails are
//! lowercased before use as keys or set members, as the Auth Lambda and the
//! bridge do when they compare.

use std::collections::HashMap;
use std::fmt;

use aws_sdk_dynamodb::types::AttributeValue;
use thiserror::Error;

use crate::claims::{claim_name, NameClaim};
use crate::registry::{iso8601, text};
use crate::table::{
    allow_key, tunnel_key, Action, Item, Table, TableError, Write, ALLOW_PREFIX,
    MAX_TRANSACTION_ITEMS, TUNNEL_PREFIX,
};

const MAX_ADDRESS_LEN: usize = 254;
const MAX_LOCAL_PART_LEN: usize = 64;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum EmailError {
    #[error("an email address is printable ASCII without spaces")]
    Characters,
    #[error("an email address is at most {MAX_ADDRESS_LEN} characters, {MAX_LOCAL_PART_LEN} before the @")]
    TooLong,
    #[error("an email address is `name@domain`")]
    Malformed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Email(String);

impl Email {
    pub fn parse(input: &str) -> Result<Self, EmailError> {
        let email = input.trim().to_ascii_lowercase();
        if !email.bytes().all(|byte| byte.is_ascii_graphic()) {
            return Err(EmailError::Characters);
        }
        if email.len() > MAX_ADDRESS_LEN {
            return Err(EmailError::TooLong);
        }
        let mut parts = email.split('@');
        let (Some(local), Some(domain), None) = (parts.next(), parts.next(), parts.next()) else {
            return Err(EmailError::Malformed);
        };
        if local.is_empty() || domain.is_empty() {
            return Err(EmailError::Malformed);
        }
        if local.len() > MAX_LOCAL_PART_LEN {
            return Err(EmailError::TooLong);
        }
        Ok(Self(email))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for Email {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Debug, Error, PartialEq)]
pub enum AccessError {
    #[error("`{0}` is not claimed")]
    NotClaimed(String),
    #[error("the Tunnels changed while the change was being made; run the command again")]
    Changed,
    #[error(transparent)]
    Table(#[from] TableError),
}

fn email_set(email: &Email) -> HashMap<String, AttributeValue> {
    HashMap::from([(
        ":email".to_owned(),
        AttributeValue::Ss(vec![email.0.clone()]),
    )])
}

/// Keeps the first `addedAt`, so adding twice is a no-op.
fn allow_entry_write(email: &Email, now: u64) -> Write {
    Write {
        pk: allow_key(email.as_str()),
        action: Action::Update("SET addedAt = if_not_exists(addedAt, :addedAt)".to_owned()),
        condition: None,
        names: Vec::new(),
        values: HashMap::from([(":addedAt".to_owned(), text(&iso8601(now)))]),
    }
}

/// `attribute_exists(pk)`: an update creates a missing item, and a Tunnel
/// released since it was read must not come back without its claim time.
fn visitor_write(name: &str, email: &Email, expression: &str) -> Write {
    Write {
        pk: tunnel_key(name),
        action: Action::Update(expression.to_owned()),
        condition: Some("attribute_exists(pk)".to_owned()),
        names: Vec::new(),
        values: email_set(email),
    }
}

fn add_visitor_write(name: &str, email: &Email) -> Write {
    visitor_write(name, email, "ADD visitors :email")
}

fn remove_visitor_write(name: &str, email: &Email) -> Write {
    visitor_write(name, email, "DELETE visitors :email")
}

pub async fn allow_add(table: &impl Table, email: &Email, now: u64) -> Result<(), TableError> {
    table.write(allow_entry_write(email, now)).await
}

pub async fn allow_list(table: &impl Table) -> Result<Vec<String>, TableError> {
    let mut emails: Vec<String> = table
        .scan_prefix(ALLOW_PREFIX)
        .await?
        .iter()
        .filter_map(|item| match item.get("pk") {
            Some(AttributeValue::S(pk)) => pk.strip_prefix(ALLOW_PREFIX).map(str::to_owned),
            _ => None,
        })
        .collect();
    emails.sort();
    Ok(emails)
}

#[derive(Debug, PartialEq, Eq)]
pub struct AllowRemoved {
    pub tunnels_updated: usize,
}

fn name_of(item: &Item) -> Option<&str> {
    match item.get("pk") {
        Some(AttributeValue::S(pk)) => pk.strip_prefix(TUNNEL_PREFIX),
        _ => None,
    }
}

fn lists_email(item: &Item, email: &Email) -> bool {
    matches!(item.get("visitors"), Some(AttributeValue::Ss(visitors)) if visitors.contains(&email.0))
}

/// Removes the email from the Allow-list and from every Tunnel's visitor list.
/// Up to 99 Tunnels and the entry go in one transaction. More than that go
/// first in batches and the entry goes last, so the person is never left on
/// the Allow-list with a partly emptied set of Tunnels; a failure part-way is
/// finished by running the command again, which finds only what is left.
/// A Tunnel released between the scan and the write cancels the transaction,
/// and the scan is repeated once.
pub async fn allow_remove(table: &impl Table, email: &Email) -> Result<AllowRemoved, AccessError> {
    for _ in 0..2 {
        match remove_once(table, email).await {
            Err(AccessError::Table(TableError::ConditionFailed { .. })) => {}
            other => return other,
        }
    }
    Err(AccessError::Changed)
}

async fn remove_once(table: &impl Table, email: &Email) -> Result<AllowRemoved, AccessError> {
    let tunnels: Vec<Write> = table
        .scan_prefix(TUNNEL_PREFIX)
        .await?
        .iter()
        .filter(|item| lists_email(item, email))
        .filter_map(name_of)
        .map(|name| remove_visitor_write(name, email))
        .collect();
    let tunnels_updated = tunnels.len();
    let entry = Write {
        pk: allow_key(email.as_str()),
        action: Action::Delete,
        condition: None,
        names: Vec::new(),
        values: HashMap::new(),
    };

    if tunnels.len() < MAX_TRANSACTION_ITEMS {
        let mut everything = tunnels;
        everything.push(entry);
        table.transact(everything).await?;
        return Ok(AllowRemoved { tunnels_updated });
    }
    for batch in tunnels.chunks(MAX_TRANSACTION_ITEMS) {
        table.transact(batch.to_vec()).await?;
    }
    table.write(entry).await?;
    Ok(AllowRemoved { tunnels_updated })
}

/// Claims the name when it is not claimed yet, then adds the visitor and the
/// Allow-list entry in one transaction.
pub async fn visitor_add(
    table: &impl Table,
    name: &str,
    email: &Email,
    now: u64,
) -> Result<NameClaim, AccessError> {
    let claim = claim_name(table, name, now).await?;
    let written = table
        .transact(vec![
            allow_entry_write(email, now),
            add_visitor_write(name, email),
        ])
        .await;
    match written {
        Ok(()) => Ok(claim),
        Err(TableError::ConditionFailed { .. }) => Err(AccessError::NotClaimed(name.to_owned())),
        Err(error) => Err(error.into()),
    }
}

pub async fn visitor_remove(
    table: &impl Table,
    name: &str,
    email: &Email,
) -> Result<(), AccessError> {
    match table.write(remove_visitor_write(name, email)).await {
        Ok(()) => Ok(()),
        Err(TableError::ConditionFailed { .. }) => Err(AccessError::NotClaimed(name.to_owned())),
        Err(error) => Err(error.into()),
    }
}

pub async fn visitor_list(table: &impl Table, name: &str) -> Result<Vec<String>, AccessError> {
    let item = table
        .get(&tunnel_key(name))
        .await?
        .ok_or_else(|| AccessError::NotClaimed(name.to_owned()))?;
    let Some(AttributeValue::Ss(visitors)) = item.get("visitors") else {
        return Ok(Vec::new());
    };
    let mut visitors = visitors.clone();
    visitors.sort();
    Ok(visitors)
}
