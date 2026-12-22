//! What the SDK-backed table and key store put on the wire, and how they read
//! the service's refusals, against canned HTTP responses.

use aws_credential_types::provider::SharedCredentialsProvider;
use aws_credential_types::Credentials;
use aws_sdk_dynamodb::config::Region;
use aws_smithy_http_client::test_util::{ReplayEvent, StaticReplayClient};
use aws_smithy_types::body::SdkBody;
use loopback_pkce::Secret;
use serde_json::{json, Value};
use tunnel_cli::registry::{DynamoRegistry, PresenceError, Registry};
use tunnel_cli::signing_keys::{KeyPut, KeyStore, KeyStoreError, KvsKeyStore};
use tunnel_cli::table::{Action, DynamoTable, Table, TableError, Write};

fn replay(responses: Vec<(u16, Value)>) -> StaticReplayClient {
    StaticReplayClient::new(
        responses
            .into_iter()
            .map(|(status, body)| {
                ReplayEvent::new(
                    http::Request::builder().body(SdkBody::empty()).unwrap(),
                    http::Response::builder()
                        .status(status)
                        .header("content-type", "application/x-amz-json-1.0")
                        .body(SdkBody::from(body.to_string()))
                        .unwrap(),
                )
            })
            .collect(),
    )
}

fn table_over(client: &StaticReplayClient) -> DynamoTable {
    let config = aws_sdk_dynamodb::Config::builder()
        .behavior_version(aws_sdk_dynamodb::config::BehaviorVersion::latest())
        .region(Region::new("example-region-1"))
        .credentials_provider(SharedCredentialsProvider::new(Credentials::for_tests()))
        .http_client(client.clone())
        .build();
    DynamoTable::new(
        aws_sdk_dynamodb::Client::from_conf(config),
        "registry".to_owned(),
    )
}

fn body_of(client: &StaticReplayClient, index: usize) -> Value {
    let request = client.actual_requests().nth(index).unwrap();
    serde_json::from_slice(request.body().bytes().unwrap()).unwrap()
}

fn update_write() -> Write {
    Write {
        pk: "TUNNEL#demo".to_owned(),
        action: Action::Update("SET #state = :ready".to_owned()),
        condition: Some("generation = :generation".to_owned()),
        names: vec![("#state", "state")],
        values: [
            (
                ":ready".to_owned(),
                aws_sdk_dynamodb::types::AttributeValue::S("ready".into()),
            ),
            (
                ":generation".to_owned(),
                aws_sdk_dynamodb::types::AttributeValue::S("g1".into()),
            ),
        ]
        .into(),
    }
}

#[tokio::test]
async fn an_update_sends_the_expressions_exactly_and_asks_for_the_old_item_on_failure() {
    let client = replay(vec![(200, json!({}))]);
    table_over(&client).write(update_write()).await.unwrap();
    let body = body_of(&client, 0);
    assert_eq!(body["TableName"], "registry");
    assert_eq!(body["Key"], json!({"pk": {"S": "TUNNEL#demo"}}));
    assert_eq!(body["UpdateExpression"], "SET #state = :ready");
    assert_eq!(body["ConditionExpression"], "generation = :generation");
    assert_eq!(body["ExpressionAttributeNames"], json!({"#state": "state"}));
    assert_eq!(
        body["ExpressionAttributeValues"],
        json!({":ready": {"S": "ready"}, ":generation": {"S": "g1"}})
    );
    assert_eq!(body["ReturnValuesOnConditionCheckFailure"], "ALL_OLD");
}

#[tokio::test]
async fn a_failed_condition_hands_back_the_item_as_it_was() {
    let client = replay(vec![(
        400,
        json!({
            "__type": "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException",
            "message": "The conditional request failed",
            "Item": {"pk": {"S": "TUNNEL#demo"}, "generation": {"S": "other"}}
        }),
    )]);
    let error = table_over(&client).write(update_write()).await.unwrap_err();
    let TableError::ConditionFailed { existing } = error else {
        panic!("{error:?}");
    };
    assert_eq!(
        existing.get("generation"),
        Some(&aws_sdk_dynamodb::types::AttributeValue::S("other".into()))
    );
}

#[tokio::test]
async fn presence_over_the_sdk_table_tells_a_cleared_item_from_a_released_one() {
    let failed = |item: Value| {
        (
            400,
            json!({
                "__type": "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException",
                "message": "x",
                "Item": item
            }),
        )
    };
    let client = replay(vec![
        failed(json!({"pk": {"S": "TUNNEL#demo"}, "claimedAt": {"S": "t"}})),
        (
            400,
            json!({
                "__type": "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException",
                "message": "x"
            }),
        ),
        failed(json!({"pk": {"S": "TUNNEL#demo"}, "generation": {"S": "other"}})),
    ]);
    let registry = DynamoRegistry::new(table_over(&client));
    assert_eq!(
        registry.renew("demo", "g1").await,
        Err(PresenceError::Cleared)
    );
    assert_eq!(
        registry.renew("demo", "g1").await,
        Err(PresenceError::Released)
    );
    assert_eq!(
        registry.renew("demo", "g1").await,
        Err(PresenceError::Displaced)
    );
}

#[tokio::test]
async fn a_put_and_a_delete_send_their_conditions() {
    let client = replay(vec![(200, json!({})), (200, json!({}))]);
    let table = table_over(&client);
    table
        .write(Write {
            pk: "TUNNEL#demo".to_owned(),
            action: Action::Put(
                [(
                    "claimedAt".to_owned(),
                    aws_sdk_dynamodb::types::AttributeValue::S("t".into()),
                )]
                .into(),
            ),
            condition: Some("attribute_not_exists(pk)".to_owned()),
            names: Vec::new(),
            values: Default::default(),
        })
        .await
        .unwrap();
    table
        .write(Write {
            pk: "TUNNEL#demo".to_owned(),
            action: Action::Delete,
            condition: Some("attribute_exists(pk)".to_owned()),
            names: Vec::new(),
            values: Default::default(),
        })
        .await
        .unwrap();
    let put = body_of(&client, 0);
    assert_eq!(
        put["Item"],
        json!({"pk": {"S": "TUNNEL#demo"}, "claimedAt": {"S": "t"}})
    );
    assert_eq!(put["ConditionExpression"], "attribute_not_exists(pk)");
    assert!(put.get("ExpressionAttributeNames").is_none());
    assert!(put.get("ExpressionAttributeValues").is_none());
    let delete = body_of(&client, 1);
    assert_eq!(delete["Key"], json!({"pk": {"S": "TUNNEL#demo"}}));
    assert_eq!(delete["ConditionExpression"], "attribute_exists(pk)");
}

#[tokio::test]
async fn a_transaction_sends_every_member_and_reads_a_failed_condition_from_the_cancellation() {
    let client = replay(vec![
        (200, json!({})),
        (
            400,
            json!({
                "__type": "com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
                "message": "Transaction cancelled",
                "CancellationReasons": [
                    {"Code": "None"},
                    {"Code": "ConditionalCheckFailed", "Item": {"pk": {"S": "TUNNEL#demo"}}}
                ]
            }),
        ),
        (
            400,
            json!({
                "__type": "com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
                "message": "Transaction cancelled",
                "CancellationReasons": [{"Code": "TransactionConflict"}, {"Code": "None"}]
            }),
        ),
    ]);
    let table = table_over(&client);
    let writes = || {
        vec![
            update_write(),
            Write {
                pk: "ALLOW#friend@example.test".to_owned(),
                action: Action::Delete,
                condition: None,
                names: Vec::new(),
                values: Default::default(),
            },
        ]
    };
    table.transact(writes()).await.unwrap();
    let body = body_of(&client, 0);
    let items = body["TransactItems"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(
        items[0]["Update"]["UpdateExpression"],
        "SET #state = :ready"
    );
    assert_eq!(
        items[0]["Update"]["ConditionExpression"],
        "generation = :generation"
    );
    assert_eq!(
        items[0]["Update"]["ReturnValuesOnConditionCheckFailure"],
        "ALL_OLD"
    );
    assert_eq!(
        items[1]["Delete"]["Key"],
        json!({"pk": {"S": "ALLOW#friend@example.test"}})
    );
    assert!(items[1]["Delete"].get("ConditionExpression").is_none());

    assert!(matches!(
        table.transact(writes()).await,
        Err(TableError::ConditionFailed { existing }) if existing.contains_key("pk")
    ));
    assert!(matches!(
        table.transact(writes()).await,
        Err(TableError::Unavailable(_))
    ));
}

#[tokio::test]
async fn a_scan_filters_by_key_prefix_reads_consistently_and_follows_pages() {
    let client = replay(vec![
        (
            200,
            json!({
                "Items": [{"pk": {"S": "TUNNEL#a"}}],
                "LastEvaluatedKey": {"pk": {"S": "TUNNEL#a"}}
            }),
        ),
        (200, json!({"Items": [{"pk": {"S": "TUNNEL#b"}}]})),
    ]);
    let items = table_over(&client).scan_prefix("TUNNEL#").await.unwrap();
    assert_eq!(items.len(), 2);
    let first = body_of(&client, 0);
    assert_eq!(first["FilterExpression"], "begins_with(pk, :prefix)");
    assert_eq!(
        first["ExpressionAttributeValues"],
        json!({":prefix": {"S": "TUNNEL#"}})
    );
    assert_eq!(first["ConsistentRead"], true);
    assert_eq!(
        body_of(&client, 1)["ExclusiveStartKey"],
        json!({"pk": {"S": "TUNNEL#a"}})
    );
}

#[tokio::test]
async fn a_get_is_strongly_consistent() {
    let client = replay(vec![
        (200, json!({"Item": {"pk": {"S": "TUNNEL#a"}}})),
        (200, json!({})),
    ]);
    let table = table_over(&client);
    assert!(table.get("TUNNEL#a").await.unwrap().is_some());
    assert!(table.get("TUNNEL#b").await.unwrap().is_none());
    assert_eq!(body_of(&client, 0)["ConsistentRead"], true);
}

const STORE_ARN: &str =
    "arn:aws:cloudfront::123456789012:key-value-store/11111111-2222-3333-4444-555555555555";

fn key_store_over(client: &StaticReplayClient) -> KvsKeyStore {
    let config = aws_sdk_cloudfrontkeyvaluestore::Config::builder()
        .behavior_version(aws_sdk_cloudfrontkeyvaluestore::config::BehaviorVersion::latest())
        .region(aws_sdk_cloudfrontkeyvaluestore::config::Region::new(
            "example-region-1",
        ))
        .credentials_provider(SharedCredentialsProvider::new(Credentials::for_tests()))
        .http_client(client.clone())
        .build();
    KvsKeyStore::new(
        aws_sdk_cloudfrontkeyvaluestore::Client::from_conf(config),
        STORE_ARN.to_owned(),
    )
}

#[tokio::test]
async fn the_key_store_describes_then_updates_both_slots_in_one_call_with_if_match() {
    let client = StaticReplayClient::new(vec![
        ReplayEvent::new(
            http::Request::builder().body(SdkBody::empty()).unwrap(),
            http::Response::builder()
                .status(200)
                .header("ETag", "ETVABCDEF")
                .body(SdkBody::from(
                    json!({"ItemCount": 2, "TotalSizeInBytes": 100, "KvsARN": STORE_ARN, "Created": 1.0, "ETag": "ETVABCDEF", "LastModified": 1.0}).to_string(),
                ))
                .unwrap(),
        ),
        ReplayEvent::new(
            http::Request::builder().body(SdkBody::empty()).unwrap(),
            http::Response::builder()
                .status(200)
                .body(SdkBody::from(
                    json!({"ItemCount": 2, "TotalSizeInBytes": 100, "ETag": "ETV2"}).to_string(),
                ))
                .unwrap(),
        ),
    ]);
    let store = key_store_over(&client);
    let etag = store.describe().await.unwrap();
    assert_eq!(etag, "ETVABCDEF");
    store
        .update(
            &etag,
            &[
                KeyPut {
                    slot: "current",
                    value: Secret::new("NEW".to_owned()),
                },
                KeyPut {
                    slot: "previous",
                    value: Secret::new("OLD".to_owned()),
                },
            ],
        )
        .await
        .unwrap();
    let requests: Vec<_> = client.actual_requests().collect();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1].headers().get("if-match"), Some("ETVABCDEF"));
    assert!(
        requests[1].uri().contains("/key-value-stores/"),
        "{}",
        requests[1].uri()
    );
    let body: Value = serde_json::from_slice(requests[1].body().bytes().unwrap()).unwrap();
    assert_eq!(
        body["Puts"],
        json!([{"Key": "current", "Value": "NEW"}, {"Key": "previous", "Value": "OLD"}])
    );
    assert!(body.get("Deletes").is_none());
}

#[tokio::test]
async fn a_stale_if_match_is_a_conflict() {
    let client = StaticReplayClient::new(vec![ReplayEvent::new(
        http::Request::builder().body(SdkBody::empty()).unwrap(),
        http::Response::builder()
            .status(409)
            .header("x-amzn-errortype", "ConflictException")
            .body(SdkBody::from(
                json!({"Message": "etag mismatch"}).to_string(),
            ))
            .unwrap(),
    )]);
    let error = key_store_over(&client)
        .update(
            "STALE",
            &[KeyPut {
                slot: "current",
                value: Secret::new("NEW".to_owned()),
            }],
        )
        .await
        .unwrap_err();
    assert!(matches!(error, KeyStoreError::Conflict), "{error:?}");
}

#[tokio::test]
async fn a_stale_if_match_reported_as_a_failed_precondition_is_a_conflict() {
    let client = StaticReplayClient::new(vec![ReplayEvent::new(
        http::Request::builder().body(SdkBody::empty()).unwrap(),
        http::Response::builder()
            .status(400)
            .header("x-amzn-errortype", "ValidationException")
            .body(SdkBody::from(
                json!({"Message": "Pre-Condition failed during UpdateKeys: ETag does not match"})
                    .to_string(),
            ))
            .unwrap(),
    )]);
    let error = key_store_over(&client)
        .update(
            "STALE",
            &[KeyPut {
                slot: "current",
                value: Secret::new("NEW".to_owned()),
            }],
        )
        .await
        .unwrap_err();
    assert!(matches!(error, KeyStoreError::Conflict), "{error:?}");
}

#[tokio::test]
async fn any_other_validation_failure_is_unavailable() {
    let client = StaticReplayClient::new(vec![ReplayEvent::new(
        http::Request::builder().body(SdkBody::empty()).unwrap(),
        http::Response::builder()
            .status(400)
            .header("x-amzn-errortype", "ValidationException")
            .body(SdkBody::from(
                json!({"Message": "Key too long"}).to_string(),
            ))
            .unwrap(),
    )]);
    let error = key_store_over(&client)
        .update(
            "ETAG",
            &[KeyPut {
                slot: "current",
                value: Secret::new("NEW".to_owned()),
            }],
        )
        .await
        .unwrap_err();
    assert!(matches!(error, KeyStoreError::Unavailable(_)), "{error:?}");
}
