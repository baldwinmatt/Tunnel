//! Fault injection is a pure function of the seed and the call sequence.

use std::time::Duration;

use tunnel_testkit::broker::{
    BrokerConfig, ConnectionId, FakeBroker, Faults, IotLimits, PublishOutcome,
};
use tunnel_testkit::rng::SplitMix64;

const TOPIC: &str = "t/v1/demo/s/0102030405060708";

fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
}

fn unlimited(seed: u64, faults: Faults) -> BrokerConfig {
    BrokerConfig {
        seed,
        limits: IotLimits::unlimited(),
        faults,
    }
}

/// Publishes one single-byte message every 10 ms and returns every delivery as
/// (due time in microseconds, payload).
fn run(config: BrokerConfig, publishes: u8) -> Vec<(u64, Vec<u8>)> {
    let mut broker = FakeBroker::new(config);
    let subscriber = broker.connect();
    let publisher = broker.connect();
    broker.subscribe(subscriber, TOPIC);
    for i in 0..publishes {
        broker.publish(publisher, TOPIC, &[i], ms(u64::from(i) * 10));
    }
    broker
        .take_due(Duration::from_secs(3600))
        .into_iter()
        .map(|delivery| (delivery.due.as_micros() as u64, delivery.payload))
        .collect()
}

fn payloads(deliveries: &[(u64, Vec<u8>)]) -> Vec<u8> {
    deliveries.iter().map(|(_, payload)| payload[0]).collect()
}

#[test]
fn splitmix64_matches_its_reference_outputs() {
    // The Node mirror pins the same numbers, so both brokers draw alike.
    let mut rng = SplitMix64::new(1234567);
    let first: Vec<u64> = (0..5).map(|_| rng.next_u64()).collect();
    assert_eq!(
        first,
        [
            6457827717110365317,
            3203168211198807973,
            9817491932198370423,
            4593380528125082431,
            16408922859458223821
        ]
    );
}

#[test]
fn without_faults_everything_arrives_once_in_order() {
    let delivered = run(unlimited(1, Faults::default()), 50);
    assert_eq!(payloads(&delivered), (0..50).collect::<Vec<u8>>());
}

#[test]
fn the_same_seed_gives_the_same_deliveries_and_another_seed_differs() {
    let faults = Faults {
        drop_rate: 0.2,
        duplicate_rate: 0.2,
        reorder_rate: 0.3,
        reorder_delay: ms(500),
        delay_min: ms(5),
        delay_max: ms(80),
    };
    let first = run(unlimited(42, faults.clone()), 100);
    let again = run(unlimited(42, faults.clone()), 100);
    let other = run(unlimited(43, faults), 100);
    assert_eq!(first, again);
    assert_ne!(first, other);
}

#[test]
fn drop_rate_one_drops_everything() {
    let all = Faults {
        drop_rate: 1.0,
        ..Faults::default()
    };
    assert!(run(unlimited(7, all), 20).is_empty());
}

#[test]
fn drops_are_counted() {
    let mut broker = FakeBroker::new(unlimited(
        9,
        Faults {
            drop_rate: 0.5,
            ..Faults::default()
        },
    ));
    let subscriber = broker.connect();
    let publisher = broker.connect();
    broker.subscribe(subscriber, TOPIC);
    for i in 0..200u8 {
        assert_eq!(
            broker.publish(publisher, TOPIC, &[i], ms(0)),
            PublishOutcome::Accepted
        );
    }
    let delivered = broker.take_due(Duration::from_secs(1)).len() as u64;
    let stats = broker.stats();
    assert_eq!(stats.dropped_by_fault + delivered, 200);
    assert!((60..140).contains(&stats.dropped_by_fault));
}

#[test]
fn duplicates_arrive_twice_back_to_back() {
    let delivered = run(
        unlimited(
            3,
            Faults {
                duplicate_rate: 1.0,
                ..Faults::default()
            },
        ),
        10,
    );
    assert_eq!(
        payloads(&delivered),
        (0..10).flat_map(|i| [i, i]).collect::<Vec<u8>>()
    );
}

#[test]
fn reordering_delays_some_messages_past_later_ones() {
    let delivered = run(
        unlimited(
            11,
            Faults {
                reorder_rate: 0.3,
                reorder_delay: ms(500),
                ..Faults::default()
            },
        ),
        100,
    );
    let order = payloads(&delivered);
    assert_ne!(order, (0..100).collect::<Vec<u8>>());
    let mut sorted = order;
    sorted.sort_unstable();
    assert_eq!(sorted, (0..100).collect::<Vec<u8>>());
}

#[test]
fn delay_stays_inside_its_range() {
    let delivered = run(
        unlimited(
            5,
            Faults {
                delay_min: ms(20),
                delay_max: ms(40),
                ..Faults::default()
            },
        ),
        30,
    );
    for (due_micros, payload) in delivered {
        let published_at = u64::from(payload[0]) * 10_000;
        let delay = due_micros - published_at;
        assert!((20_000..=40_000).contains(&delay), "delay {delay} us");
    }
}

#[test]
fn nothing_is_delivered_before_it_is_due() {
    let mut broker = FakeBroker::new(unlimited(
        1,
        Faults {
            delay_min: ms(100),
            delay_max: ms(100),
            ..Faults::default()
        },
    ));
    let subscriber = broker.connect();
    let publisher = broker.connect();
    broker.subscribe(subscriber, TOPIC);
    broker.publish(publisher, TOPIC, b"x", ms(0));
    assert_eq!(broker.next_due(), Some(ms(100)));
    assert!(broker.take_due(ms(99)).is_empty());
    assert_eq!(broker.take_due(ms(100)).len(), 1);
    assert_eq!(broker.next_due(), None);
}

#[test]
fn topic_rules_override_the_default_faults() {
    let mut broker = FakeBroker::new(unlimited(1, Faults::default()));
    let subscriber = broker.connect();
    let publisher = broker.connect();
    broker.subscribe(subscriber, "t/v1/demo/#");
    broker.set_faults_for(
        "t/v1/demo/g/+/req",
        Faults {
            drop_rate: 1.0,
            ..Faults::default()
        },
    );
    broker.publish(publisher, "t/v1/demo/g/1/req", b"lost", ms(0));
    broker.publish(publisher, TOPIC, b"kept", ms(0));
    let delivered = broker.take_due(ms(1));
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].payload, b"kept");
}

#[test]
fn only_matching_subscriptions_receive() {
    let mut broker = FakeBroker::new(unlimited(1, Faults::default()));
    let exact = broker.connect();
    let other = broker.connect();
    let publisher = broker.connect();
    broker.subscribe(exact, TOPIC);
    broker.subscribe(other, "t/v1/other/s/+");
    broker.publish(publisher, TOPIC, b"x", ms(0));
    let delivered = broker.take_due(ms(1));
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].connection, exact);
    assert_eq!(delivered[0].topic, TOPIC);
}

#[test]
fn a_cut_connection_receives_nothing_due_at_or_after_the_cut() {
    let mut broker = FakeBroker::new(unlimited(
        1,
        Faults {
            delay_min: ms(10),
            delay_max: ms(10),
            ..Faults::default()
        },
    ));
    let subscriber: ConnectionId = broker.connect();
    let publisher = broker.connect();
    broker.subscribe(subscriber, TOPIC);
    broker.cut_at(subscriber, ms(105));
    for i in 0..20u64 {
        broker.publish(publisher, TOPIC, &[i as u8], ms(i * 10));
    }
    // Deliveries are due at 10, 20, ... 200 ms; those up to 100 ms arrive.
    assert_eq!(broker.take_due(Duration::from_secs(10)).len(), 10);
    assert!(broker.is_connected(subscriber, ms(104)));
    assert!(!broker.is_connected(subscriber, ms(105)));
}

#[test]
fn the_draws_match_the_node_broker() {
    // The Node mirror pins the identical list in lambdas/testkit.
    let faults = Faults {
        drop_rate: 0.2,
        duplicate_rate: 0.2,
        reorder_rate: 0.3,
        reorder_delay: ms(500),
        delay_min: ms(5),
        delay_max: ms(80),
    };
    let trace = run(unlimited(42, faults), 12);
    let expected: [(u64, u8); 11] = [
        (45059, 3),
        (117465, 8),
        (119528, 5),
        (119528, 5),
        (137598, 7),
        (555260, 0),
        (555260, 0),
        (576114, 2),
        (638654, 11),
        (677107, 10),
        (677107, 10),
    ];
    let actual: Vec<(u64, u8)> = trace.iter().map(|(due, p)| (*due, p[0])).collect();
    assert_eq!(actual, expected);
}
