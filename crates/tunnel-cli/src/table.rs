//! The registry table as the CLI sees it (`docs/registry-schema.md`): a few
//! conditional writes and reads, behind a trait so the rules built on top
//! can run against an in-memory table that evaluates the conditions.

use std::collections::HashMap;
use std::future::Future;

use aws_sdk_dynamodb::operation::delete_item::DeleteItemError;
use aws_sdk_dynamodb::operation::put_item::PutItemError;
use aws_sdk_dynamodb::operation::transact_write_items::TransactWriteItemsError;
use aws_sdk_dynamodb::operation::update_item::UpdateItemError;
use aws_sdk_dynamodb::types::{
    AttributeValue, Delete, Put, ReturnValuesOnConditionCheckFailure, TransactWriteItem, Update,
};
use thiserror::Error;

pub type Item = HashMap<String, AttributeValue>;

/// DynamoDB refuses a transaction of more than this many items.
pub const MAX_TRANSACTION_ITEMS: usize = 100;

pub const TUNNEL_PREFIX: &str = "TUNNEL#";
pub const ALLOW_PREFIX: &str = "ALLOW#";
pub const KILL_KEY: &str = "KILL";

pub fn tunnel_key(name: &str) -> String {
    format!("{TUNNEL_PREFIX}{name}")
}

pub fn allow_key(email: &str) -> String {
    format!("{ALLOW_PREFIX}{email}")
}

#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    /// An update expression; creates the item when it does not exist.
    Update(String),
    /// The attributes besides the key.
    Put(Item),
    Delete,
}

/// One conditional write. DynamoDB rejects a request whose names or values
/// are not all used by the expressions, so each write carries exactly what it
/// references; `condition` counts as an expression for that purpose.
#[derive(Debug, Clone, PartialEq)]
pub struct Write {
    pub pk: String,
    pub action: Action,
    pub condition: Option<String>,
    pub names: Vec<(&'static str, &'static str)>,
    pub values: HashMap<String, AttributeValue>,
}

#[derive(Debug, Error, PartialEq)]
pub enum TableError {
    /// The condition did not hold. `existing` is the item as it was, empty
    /// when there was none; for a transaction, the first item that failed.
    #[error("a condition did not hold")]
    ConditionFailed { existing: Item },
    #[error("registry unavailable: {0}")]
    Unavailable(String),
}

pub trait Table: Send + Sync {
    /// A strongly consistent read.
    fn get(&self, pk: &str) -> impl Future<Output = Result<Option<Item>, TableError>> + Send;

    /// Every item whose key starts with `prefix`. The table is small, so this
    /// is a full strongly consistent scan.
    fn scan_prefix(
        &self,
        prefix: &str,
    ) -> impl Future<Output = Result<Vec<Item>, TableError>> + Send;

    fn write(&self, write: Write) -> impl Future<Output = Result<(), TableError>> + Send;

    /// All or nothing, at most [`MAX_TRANSACTION_ITEMS`] writes on distinct items.
    fn transact(&self, writes: Vec<Write>) -> impl Future<Output = Result<(), TableError>> + Send;
}

pub struct DynamoTable {
    client: aws_sdk_dynamodb::Client,
    table: String,
}

impl DynamoTable {
    pub fn new(client: aws_sdk_dynamodb::Client, table: String) -> Self {
        Self { client, table }
    }

    fn transact_item(&self, write: Write) -> Result<TransactWriteItem, TableError> {
        let built =
            |error: aws_sdk_dynamodb::error::BuildError| TableError::Unavailable(error.to_string());
        let key = HashMap::from([("pk".to_owned(), AttributeValue::S(write.pk))]);
        let names = (!write.names.is_empty()).then(|| owned_names(&write.names));
        let values = (!write.values.is_empty()).then_some(write.values);
        let item = match write.action {
            Action::Update(expression) => TransactWriteItem::builder().update(
                Update::builder()
                    .table_name(&self.table)
                    .set_key(Some(key))
                    .update_expression(expression)
                    .set_condition_expression(write.condition)
                    .set_expression_attribute_names(names)
                    .set_expression_attribute_values(values)
                    .return_values_on_condition_check_failure(
                        ReturnValuesOnConditionCheckFailure::AllOld,
                    )
                    .build()
                    .map_err(built)?,
            ),
            Action::Put(attributes) => {
                let mut item = attributes;
                item.extend(key);
                TransactWriteItem::builder().put(
                    Put::builder()
                        .table_name(&self.table)
                        .set_item(Some(item))
                        .set_condition_expression(write.condition)
                        .set_expression_attribute_names(names)
                        .set_expression_attribute_values(values)
                        .return_values_on_condition_check_failure(
                            ReturnValuesOnConditionCheckFailure::AllOld,
                        )
                        .build()
                        .map_err(built)?,
                )
            }
            Action::Delete => TransactWriteItem::builder().delete(
                Delete::builder()
                    .table_name(&self.table)
                    .set_key(Some(key))
                    .set_condition_expression(write.condition)
                    .set_expression_attribute_names(names)
                    .set_expression_attribute_values(values)
                    .return_values_on_condition_check_failure(
                        ReturnValuesOnConditionCheckFailure::AllOld,
                    )
                    .build()
                    .map_err(built)?,
            ),
        };
        Ok(item.build())
    }
}

fn owned_names(names: &[(&'static str, &'static str)]) -> HashMap<String, String> {
    names
        .iter()
        .map(|(placeholder, attribute)| ((*placeholder).to_owned(), (*attribute).to_owned()))
        .collect()
}

impl Table for DynamoTable {
    async fn get(&self, pk: &str) -> Result<Option<Item>, TableError> {
        let output = self
            .client
            .get_item()
            .table_name(&self.table)
            .key("pk", AttributeValue::S(pk.to_owned()))
            .consistent_read(true)
            .send()
            .await
            .map_err(|error| TableError::Unavailable(error.into_service_error().to_string()))?;
        Ok(output.item)
    }

    async fn scan_prefix(&self, prefix: &str) -> Result<Vec<Item>, TableError> {
        let mut items = Vec::new();
        let mut pages = self
            .client
            .scan()
            .table_name(&self.table)
            .consistent_read(true)
            .filter_expression("begins_with(pk, :prefix)")
            .expression_attribute_values(":prefix", AttributeValue::S(prefix.to_owned()))
            .into_paginator()
            .send();
        while let Some(page) = pages.next().await {
            let page = page
                .map_err(|error| TableError::Unavailable(error.into_service_error().to_string()))?;
            items.extend(page.items.unwrap_or_default());
        }
        Ok(items)
    }

    async fn write(&self, write: Write) -> Result<(), TableError> {
        let key = AttributeValue::S(write.pk);
        let names = owned_names(&write.names);
        let values = (!write.values.is_empty()).then_some(write.values);
        match write.action {
            Action::Update(expression) => self
                .client
                .update_item()
                .table_name(&self.table)
                .key("pk", key)
                .update_expression(expression)
                .set_condition_expression(write.condition)
                .set_expression_attribute_names((!names.is_empty()).then_some(names))
                .set_expression_attribute_values(values)
                .return_values_on_condition_check_failure(
                    ReturnValuesOnConditionCheckFailure::AllOld,
                )
                .send()
                .await
                .map(|_| ())
                .map_err(|error| match error.into_service_error() {
                    UpdateItemError::ConditionalCheckFailedException(failed) => {
                        TableError::ConditionFailed {
                            existing: failed.item.unwrap_or_default(),
                        }
                    }
                    other => TableError::Unavailable(other.to_string()),
                }),
            Action::Put(attributes) => {
                let mut item = attributes;
                item.insert("pk".to_owned(), key);
                self.client
                    .put_item()
                    .table_name(&self.table)
                    .set_item(Some(item))
                    .set_condition_expression(write.condition)
                    .set_expression_attribute_names((!names.is_empty()).then_some(names))
                    .set_expression_attribute_values(values)
                    .return_values_on_condition_check_failure(
                        ReturnValuesOnConditionCheckFailure::AllOld,
                    )
                    .send()
                    .await
                    .map(|_| ())
                    .map_err(|error| match error.into_service_error() {
                        PutItemError::ConditionalCheckFailedException(failed) => {
                            TableError::ConditionFailed {
                                existing: failed.item.unwrap_or_default(),
                            }
                        }
                        other => TableError::Unavailable(other.to_string()),
                    })
            }
            Action::Delete => self
                .client
                .delete_item()
                .table_name(&self.table)
                .key("pk", key)
                .set_condition_expression(write.condition)
                .set_expression_attribute_names((!names.is_empty()).then_some(names))
                .set_expression_attribute_values(values)
                .return_values_on_condition_check_failure(
                    ReturnValuesOnConditionCheckFailure::AllOld,
                )
                .send()
                .await
                .map(|_| ())
                .map_err(|error| match error.into_service_error() {
                    DeleteItemError::ConditionalCheckFailedException(failed) => {
                        TableError::ConditionFailed {
                            existing: failed.item.unwrap_or_default(),
                        }
                    }
                    other => TableError::Unavailable(other.to_string()),
                }),
        }
    }

    async fn transact(&self, writes: Vec<Write>) -> Result<(), TableError> {
        let items = writes
            .into_iter()
            .map(|write| self.transact_item(write))
            .collect::<Result<Vec<_>, _>>()?;
        self.client
            .transact_write_items()
            .set_transact_items(Some(items))
            .send()
            .await
            .map(|_| ())
            .map_err(|error| match error.into_service_error() {
                TransactWriteItemsError::TransactionCanceledException(canceled) => {
                    cancellation(&canceled)
                }
                other => TableError::Unavailable(other.to_string()),
            })
    }
}

/// A transaction cancelled by a failed condition is a lost condition; any
/// other reason (a conflicting transaction, throttling) is worth retrying.
fn cancellation(
    canceled: &aws_sdk_dynamodb::types::error::TransactionCanceledException,
) -> TableError {
    let failed = canceled
        .cancellation_reasons()
        .iter()
        .find(|reason| reason.code() == Some("ConditionalCheckFailed"));
    match failed {
        Some(reason) => TableError::ConditionFailed {
            existing: reason.item().cloned().unwrap_or_default(),
        },
        None => TableError::Unavailable(canceled.to_string()),
    }
}
