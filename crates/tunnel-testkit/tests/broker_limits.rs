//! IoT Core limits as the fake broker enforces them. Above the publish-rate
//! cap the prototype saw silent drops, so the publisher gets no error.

use std::time::Duration;

use tunnel_testkit::broker::{BrokerConfig, ConnectionId, FakeBroker, IotLimits, PublishOutcome};

const TOPIC: &str = "t/v1/demo/g/1/req";

fn broker_with_subscriber() -> (FakeBroker, ConnectionId) {
    let mut broker = FakeBroker::new(BrokerConfig::default());
    let subscriber = broker.connect();
    broker.subscribe(subscriber, TOPIC);
    (broker, subscriber)
}

fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
}

#[test]
fn default_limits_are_the_iot_core_quotas() {
    let limits = IotLimits::default();
    assert_eq!(limits.max_publish_bytes, 128 * 1024);
    assert_eq!(limits.max_publishes_per_sec, 100);
    assert_eq!(limits.max_bytes_per_sec, 512 * 1024);
}

#[test]
fn publish_of_exactly_128_kib_is_accepted_and_one_byte_more_closes_the_connection() {
    let (mut broker, subscriber) = broker_with_subscriber();
    let publisher = broker.connect();

    let at_cap = vec![0; 128 * 1024];
    assert_eq!(
        broker.publish(publisher, TOPIC, &at_cap, ms(0)),
        PublishOutcome::Accepted
    );

    let over_cap = vec![0; 128 * 1024 + 1];
    assert_eq!(
        broker.publish(publisher, TOPIC, &over_cap, ms(1)),
        PublishOutcome::TooLarge
    );
    assert_eq!(
        broker.publish(publisher, TOPIC, b"x", ms(2)),
        PublishOutcome::NotConnected
    );

    let delivered = broker.take_due(ms(10));
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].connection, subscriber);
    assert_eq!(broker.stats().too_large, 1);
}

#[test]
fn publishes_above_100_per_second_are_silently_dropped() {
    let (mut broker, _) = broker_with_subscriber();
    let publisher = broker.connect();

    // 150 publishes 5 ms apart: the first 100 fill the first 500 ms, and the
    // window has not yet freed a slot by 745 ms.
    let outcomes: Vec<_> = (0..150)
        .map(|i| broker.publish(publisher, TOPIC, b"x", ms(i * 5)))
        .collect();

    assert!(outcomes[..100]
        .iter()
        .all(|outcome| *outcome == PublishOutcome::Accepted));
    assert!(outcomes[100..]
        .iter()
        .all(|outcome| *outcome == PublishOutcome::DroppedByRate));
    assert_eq!(broker.stats().dropped_by_rate, 50);
    assert_eq!(broker.take_due(Duration::from_secs(5)).len(), 100);
}

#[test]
fn the_rate_window_slides() {
    let (mut broker, _) = broker_with_subscriber();
    let publisher = broker.connect();
    for i in 0..100 {
        assert_eq!(
            broker.publish(publisher, TOPIC, b"x", ms(i)),
            PublishOutcome::Accepted
        );
    }
    assert_eq!(
        broker.publish(publisher, TOPIC, b"x", ms(999)),
        PublishOutcome::DroppedByRate
    );
    assert_eq!(
        broker.publish(publisher, TOPIC, b"x", ms(1000)),
        PublishOutcome::Accepted
    );
}

#[test]
fn bytes_above_512_kib_per_second_are_silently_dropped() {
    let (mut broker, _) = broker_with_subscriber();
    let publisher = broker.connect();
    let chunk = vec![0; 100 * 1024];

    let outcomes: Vec<_> = (0..7)
        .map(|i| broker.publish(publisher, TOPIC, &chunk, ms(i * 10)))
        .collect();

    assert!(outcomes[..5]
        .iter()
        .all(|outcome| *outcome == PublishOutcome::Accepted));
    assert_eq!(outcomes[5], PublishOutcome::DroppedByBytes);
    assert_eq!(outcomes[6], PublishOutcome::DroppedByBytes);
    assert_eq!(broker.stats().dropped_by_bytes, 2);
}

#[test]
fn caps_are_per_connection() {
    let (mut broker, _) = broker_with_subscriber();
    let first = broker.connect();
    let second = broker.connect();
    for _ in 0..100 {
        broker.publish(first, TOPIC, b"x", ms(0));
    }
    assert_eq!(
        broker.publish(first, TOPIC, b"x", ms(1)),
        PublishOutcome::DroppedByRate
    );
    assert_eq!(
        broker.publish(second, TOPIC, b"x", ms(1)),
        PublishOutcome::Accepted
    );
}

#[test]
fn limits_are_configurable() {
    let mut broker = FakeBroker::new(BrokerConfig {
        limits: IotLimits {
            max_publish_bytes: 10,
            max_publishes_per_sec: 2,
            max_bytes_per_sec: 15,
        },
        ..BrokerConfig::default()
    });
    let publisher = broker.connect();
    assert_eq!(
        broker.publish(publisher, TOPIC, &[0; 8], ms(0)),
        PublishOutcome::Accepted
    );
    assert_eq!(
        broker.publish(publisher, TOPIC, &[0; 8], ms(1)),
        PublishOutcome::DroppedByBytes
    );
    assert_eq!(
        broker.publish(publisher, TOPIC, &[0; 4], ms(2)),
        PublishOutcome::Accepted
    );
    assert_eq!(
        broker.publish(publisher, TOPIC, &[0; 1], ms(3)),
        PublishOutcome::DroppedByRate
    );
}
