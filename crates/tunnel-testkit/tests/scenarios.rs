//! Scripted protocol scenarios: real `tunnel-proto` schedulers and receivers
//! on either side of the fake broker, on a fake clock. Each scenario covers
//! one failure the prototype found. Every scenario ends in a delivered stream
//! or a clean, detected failure, never a hang or corrupt bytes.

use std::time::Duration;

use tunnel_proto::frame::{parse_ack_payload, Direction, Frame, FrameType, Role, StreamId};
use tunnel_proto::head::{self, ResponseHead};
use tunnel_proto::limits::{GAP_TIMEOUT, LEASE_TIMEOUT, MAX_PAYLOAD, SILENCE_TIMEOUT};
use tunnel_proto::scheduler::{Poll, Scheduler};
use tunnel_proto::seq::{Arrival, Receiver, SeqError};
use tunnel_testkit::broker::{
    BrokerConfig, ConnectionId, FakeBroker, Faults, IotLimits, PublishOutcome,
};
use tunnel_testkit::clock::FakeClock;

const STREAM: StreamId = StreamId([0xAB; 8]);
const REQ_TOPIC: &str = "t/v1/demo/g/1/req";
const STREAM_TOPIC: &str = "t/v1/demo/s/abababababababab";
const TICK: Duration = Duration::from_millis(10);

fn secs(seconds: u64) -> Duration {
    Duration::from_secs(seconds)
}

fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
}

struct Endpoint {
    connection: ConnectionId,
    scheduler: Scheduler,
    receiver: Receiver<Frame>,
    last_heard: Duration,
}

/// A CLI and a bridge, each with a connection to one fake broker.
struct Rig {
    broker: FakeBroker,
    clock: FakeClock,
    cli: Endpoint,
    bridge: Endpoint,
}

impl Rig {
    fn new(seed: u64, faults: Faults) -> Self {
        let mut broker = FakeBroker::new(BrokerConfig {
            seed,
            limits: IotLimits::default(),
            faults,
        });
        let cli_connection = broker.connect();
        let bridge_connection = broker.connect();
        broker.subscribe(cli_connection, REQ_TOPIC);
        broker.subscribe(bridge_connection, STREAM_TOPIC);
        let endpoint = |connection, role| {
            let mut scheduler = Scheduler::new(role);
            scheduler.open_stream(STREAM);
            Endpoint {
                connection,
                scheduler,
                receiver: Receiver::new(),
                last_heard: Duration::ZERO,
            }
        };
        Self {
            broker,
            clock: FakeClock::default(),
            cli: endpoint(cli_connection, Role::Cli),
            bridge: endpoint(bridge_connection, Role::Bridge),
        }
    }

    /// Publishes every frame either scheduler has due. Returns outcomes so a
    /// test can see throttling the publisher itself could not.
    fn flush(&mut self) -> Vec<PublishOutcome> {
        let now = self.clock.now();
        let mut outcomes = Vec::new();
        for (endpoint, topic) in [(&mut self.cli, STREAM_TOPIC), (&mut self.bridge, REQ_TOPIC)] {
            while let Poll::Frame(frame) = endpoint.scheduler.poll(now) {
                let bytes = frame.encode().expect("scheduler frames fit");
                outcomes.push(self.broker.publish(endpoint.connection, topic, &bytes, now));
            }
        }
        outcomes
    }

    /// Frames reaching each side now, already filtered by direction.
    fn arrivals(&mut self) -> Arrivals {
        let now = self.clock.now();
        let mut arrivals = Arrivals::default();
        for delivery in self.broker.take_due(now) {
            let frame = Frame::decode(&delivery.payload).expect("test frames are valid");
            let (receiver, inbox) = if delivery.connection == self.cli.connection {
                (Role::Cli, &mut arrivals.at_cli)
            } else {
                (Role::Bridge, &mut arrivals.at_bridge)
            };
            if frame.is_addressed_to(receiver) {
                inbox.push(frame);
            }
        }
        arrivals
    }

    fn tick(&mut self) {
        self.clock.advance(TICK);
    }
}

#[derive(Default)]
struct Arrivals {
    at_cli: Vec<Frame>,
    at_bridge: Vec<Frame>,
}

#[derive(Debug, PartialEq, Eq)]
enum Ending {
    Intact,
    Gap(SeqError),
    Silence,
}

#[derive(PartialEq, Eq)]
struct Download {
    ending: Ending,
    body: Vec<u8>,
    finished_at: Duration,
}

fn body_pattern(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i % 251) as u8).collect()
}

/// The CLI answers with a 200 and `body_len` bytes; the bridge acknowledges
/// each frame it can deliver in order.
fn run_download(seed: u64, faults: Faults, body_len: usize) -> (Download, Rig) {
    let mut rig = Rig::new(seed, faults);
    let expected = body_pattern(body_len);
    let head = head::encode(&ResponseHead {
        status: 200,
        headers: vec![],
    })
    .unwrap();
    rig.cli.scheduler.send_head(STREAM, head).unwrap();
    rig.cli
        .scheduler
        .send_data(STREAM, &expected, Duration::ZERO)
        .unwrap();
    rig.cli.scheduler.send_end(STREAM).unwrap();

    let mut body = Vec::new();
    let ending = loop {
        let now = rig.clock.now();
        rig.flush();
        let arrivals = rig.arrivals();

        for frame in arrivals.at_cli {
            if frame.kind == FrameType::Ack {
                rig.cli
                    .scheduler
                    .on_ack(STREAM, parse_ack_payload(&frame.payload).unwrap());
            }
        }

        let mut finished = false;
        let mut failure = None;
        for frame in arrivals.at_bridge {
            rig.bridge.last_heard = now;
            if !frame.kind.is_sequenced() {
                continue;
            }
            match rig.bridge.receiver.accept(frame.seq, frame, now) {
                Ok(Arrival::Delivered(frames)) => {
                    for frame in frames {
                        match frame.kind {
                            FrameType::Data => body.extend_from_slice(&frame.payload),
                            FrameType::End => finished = true,
                            _ => {}
                        }
                    }
                    let acked = rig.bridge.receiver.cumulative_ack().unwrap();
                    rig.bridge.scheduler.send_ack(STREAM, acked).unwrap();
                }
                Ok(Arrival::Buffered | Arrival::Duplicate) => {}
                Err(error) => failure = Some(error),
            }
        }

        if finished {
            break Ending::Intact;
        }
        if let Some(error) = failure {
            break Ending::Gap(error);
        }
        if let Err(error) = rig.bridge.receiver.check_gap(now) {
            break Ending::Gap(error);
        }
        if now - rig.bridge.last_heard >= SILENCE_TIMEOUT {
            break Ending::Silence;
        }
        rig.tick();
    };

    assert!(
        expected.starts_with(&body),
        "delivered bytes are not a prefix of the sent body"
    );
    let finished_at = rig.clock.now();
    (
        Download {
            ending,
            body,
            finished_at,
        },
        rig,
    )
}

impl std::fmt::Debug for Download {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{:?} after {} bytes at {:?}",
            self.ending,
            self.body.len(),
            self.finished_at
        )
    }
}

const TWO_MIB: usize = 20 * MAX_PAYLOAD;

fn seeds_for(faults: &Faults, body_len: usize) -> Vec<Download> {
    (0..60)
        .map(|seed| run_download(seed, faults.clone(), body_len).0)
        .collect()
}

#[test]
fn a_clean_link_delivers_the_stream_without_tripping_any_iot_cap() {
    let (download, rig) = run_download(1, Faults::default(), TWO_MIB);
    assert_eq!(download.ending, Ending::Intact);
    assert_eq!(download.body, body_pattern(TWO_MIB));

    let stats = rig.broker.stats();
    assert_eq!(stats.dropped_by_rate, 0);
    assert_eq!(stats.dropped_by_bytes, 0);
    assert_eq!(stats.too_large, 0);
}

#[test]
fn reordering_inside_the_gap_timeout_still_delivers_intact() {
    let faults = Faults {
        reorder_rate: 0.3,
        reorder_delay: ms(500),
        ..Faults::default()
    };
    let downloads = seeds_for(&faults, 8 * MAX_PAYLOAD);
    assert!(downloads
        .iter()
        .all(|download| download.ending == Ending::Intact));
}

#[test]
fn reordering_past_the_gap_timeout_fails_the_stream_by_gap_and_never_corrupts() {
    let faults = Faults {
        reorder_rate: 0.3,
        reorder_delay: GAP_TIMEOUT + secs(1),
        ..Faults::default()
    };
    let downloads = seeds_for(&faults, 8 * MAX_PAYLOAD);
    assert!(downloads
        .iter()
        .any(|download| matches!(download.ending, Ending::Gap(SeqError::GapTimeout { .. }))));
    assert!(downloads
        .iter()
        .any(|download| download.ending == Ending::Intact));
}

#[test]
fn dropped_frames_fail_the_stream_cleanly_within_the_silence_timeout() {
    let faults = Faults {
        drop_rate: 0.05,
        ..Faults::default()
    };
    let downloads = seeds_for(&faults, 8 * MAX_PAYLOAD);
    let failed: Vec<_> = downloads
        .iter()
        .filter(|download| download.ending != Ending::Intact)
        .collect();
    assert!(!failed.is_empty());
    assert!(downloads.iter().any(|d| d.ending == Ending::Intact));
    // A few seconds of transfer plus at most the silence timeout.
    for download in failed {
        assert!(download.finished_at <= secs(60), "{download:?}");
    }
}

#[test]
fn duplicated_frames_are_ignored() {
    let faults = Faults {
        duplicate_rate: 0.5,
        ..Faults::default()
    };
    let downloads = seeds_for(&faults, 8 * MAX_PAYLOAD);
    assert!(downloads
        .iter()
        .all(|download| download.ending == Ending::Intact));
}

#[test]
fn one_seed_replays_to_the_same_outcome() {
    let faults = Faults {
        drop_rate: 0.1,
        reorder_rate: 0.2,
        reorder_delay: ms(300),
        duplicate_rate: 0.1,
        delay_min: ms(5),
        delay_max: ms(60),
    };
    let first = run_download(77, faults.clone(), 8 * MAX_PAYLOAD).0;
    let again = run_download(77, faults, 8 * MAX_PAYLOAD).0;
    assert_eq!(first, again);
}

#[test]
fn a_dead_cli_is_noticed_by_silence_and_the_bridge_stops_sending() {
    let mut rig = Rig::new(1, Faults::default());
    rig.broker.cut_at(rig.cli.connection, Duration::ZERO);
    let head = head::encode(&ResponseHead {
        status: 200,
        headers: vec![],
    })
    .unwrap();
    rig.bridge.scheduler.send_head(STREAM, head).unwrap();
    rig.bridge
        .scheduler
        .send_data(STREAM, &body_pattern(10 * MAX_PAYLOAD), Duration::ZERO)
        .unwrap();

    let mut published = 0;
    let silent_since = loop {
        let now = rig.clock.now();
        published += rig.flush().len();
        assert!(rig.arrivals().at_bridge.is_empty());
        if now - rig.bridge.last_heard >= SILENCE_TIMEOUT {
            break now;
        }
        rig.tick();
    };

    assert_eq!(silent_since, SILENCE_TIMEOUT);
    // The window of 4 holds the sender back; it does not publish into the void.
    assert_eq!(published, 4);
}

#[test]
fn a_cli_that_dies_mid_stream_is_noticed_by_silence_after_its_last_frame() {
    let mut rig = Rig::new(1, Faults::default());
    let cut = secs(2);
    rig.broker.cut_at(rig.cli.connection, cut);
    let head = head::encode(&ResponseHead {
        status: 200,
        headers: vec![],
    })
    .unwrap();
    rig.cli.scheduler.send_head(STREAM, head).unwrap();
    rig.cli
        .scheduler
        .send_data(STREAM, &body_pattern(40 * MAX_PAYLOAD), Duration::ZERO)
        .unwrap();

    let noticed_at = loop {
        let now = rig.clock.now();
        rig.flush();
        let arrivals = rig.arrivals();
        for frame in arrivals.at_cli {
            if frame.kind == FrameType::Ack && rig.broker.is_connected(rig.cli.connection, now) {
                rig.cli
                    .scheduler
                    .on_ack(STREAM, parse_ack_payload(&frame.payload).unwrap());
            }
        }
        for frame in arrivals.at_bridge {
            rig.bridge.last_heard = now;
            if let Ok(Arrival::Delivered(_)) = rig.bridge.receiver.accept(frame.seq, frame, now) {
                let acked = rig.bridge.receiver.cumulative_ack().unwrap();
                rig.bridge.scheduler.send_ack(STREAM, acked).unwrap();
            }
        }
        if now - rig.bridge.last_heard >= SILENCE_TIMEOUT {
            break now;
        }
        rig.tick();
    };

    assert!(rig.bridge.last_heard < cut);
    assert_eq!(noticed_at, rig.bridge.last_heard + SILENCE_TIMEOUT);
}

#[test]
fn lease_expires_exactly_45_seconds_after_the_last_ack_when_the_bridge_goes_quiet() {
    let mut rig = Rig::new(1, Faults::default());
    let head = head::encode(&ResponseHead {
        status: 200,
        headers: vec![],
    })
    .unwrap();
    rig.cli.scheduler.send_head(STREAM, head).unwrap();
    rig.cli
        .scheduler
        .send_data(STREAM, &body_pattern(40 * MAX_PAYLOAD), Duration::ZERO)
        .unwrap();

    let bridge_goes_quiet_at = secs(2);
    let aborted_at = loop {
        let now = rig.clock.now();
        if now == bridge_goes_quiet_at {
            rig.broker.set_faults_for(
                REQ_TOPIC,
                Faults {
                    drop_rate: 1.0,
                    ..Faults::default()
                },
            );
        }
        rig.flush();
        let arrivals = rig.arrivals();
        for frame in arrivals.at_cli {
            if frame.kind == FrameType::Ack {
                rig.cli.last_heard = now;
                rig.cli
                    .scheduler
                    .on_ack(STREAM, parse_ack_payload(&frame.payload).unwrap());
            }
        }
        for frame in arrivals.at_bridge {
            if let Ok(Arrival::Delivered(_)) = rig.bridge.receiver.accept(frame.seq, frame, now) {
                let acked = rig.bridge.receiver.cumulative_ack().unwrap();
                rig.bridge.scheduler.send_ack(STREAM, acked).unwrap();
            }
        }
        if now - rig.cli.last_heard >= LEASE_TIMEOUT {
            break now;
        }
        rig.tick();
    };

    assert!(rig.cli.last_heard <= bridge_goes_quiet_at);
    assert!(rig.cli.last_heard > Duration::ZERO);
    assert_eq!(aborted_at, rig.cli.last_heard + LEASE_TIMEOUT);
}

#[test]
fn an_sse_stream_is_cut_cleanly_at_880_seconds_without_real_sleeping() {
    const CUT_AT: Duration = Duration::from_secs(880);
    const EVENT_EVERY: Duration = Duration::from_secs(5);
    const PING_EVERY: Duration = Duration::from_secs(15);
    const ACK_EVERY: Duration = Duration::from_secs(2);

    let mut rig = Rig::new(1, Faults::default());
    let head = head::encode(&ResponseHead {
        status: 200,
        headers: vec![("content-type".into(), "text/event-stream".into())],
    })
    .unwrap();
    rig.cli.scheduler.send_head(STREAM, head).unwrap();

    let mut events_sent = 0u64;
    let mut events_received = 0u64;
    let mut cancel_seen_at = None;
    let mut bridge_cancelled = false;

    while cancel_seen_at.is_none() {
        let now = rig.clock.now();
        let at_boundary = |every: Duration| now.as_millis().is_multiple_of(every.as_millis());

        if now > Duration::ZERO && at_boundary(EVENT_EVERY) && !bridge_cancelled {
            rig.cli
                .scheduler
                .send_data(STREAM, b"data: tick\n\n", now)
                .unwrap();
            events_sent += 1;
        }
        if now > Duration::ZERO && at_boundary(PING_EVERY) && !bridge_cancelled {
            rig.cli.scheduler.send_ping(STREAM).unwrap();
        }
        if now > Duration::ZERO && at_boundary(ACK_EVERY) && !bridge_cancelled {
            if let Some(acked) = rig.bridge.receiver.cumulative_ack() {
                rig.bridge.scheduler.send_ack(STREAM, acked).unwrap();
            }
        }
        if now >= CUT_AT && !bridge_cancelled {
            bridge_cancelled = true;
            rig.bridge.scheduler.send_cancel(STREAM).unwrap();
        }

        rig.flush();
        let arrivals = rig.arrivals();
        for frame in arrivals.at_cli {
            match frame.kind {
                FrameType::Ack => rig
                    .cli
                    .scheduler
                    .on_ack(STREAM, parse_ack_payload(&frame.payload).unwrap()),
                FrameType::Cancel => cancel_seen_at = Some(now),
                _ => {}
            }
        }
        for frame in arrivals.at_bridge {
            rig.bridge.last_heard = now;
            if !frame.kind.is_sequenced() {
                continue;
            }
            let delivered = rig
                .bridge
                .receiver
                .accept(frame.seq, frame, now)
                .expect("no gap on a clean link");
            if let Arrival::Delivered(frames) = delivered {
                events_received += frames
                    .iter()
                    .filter(|frame| frame.kind == FrameType::Data)
                    .count() as u64;
            }
        }
        assert!(
            now - rig.bridge.last_heard < SILENCE_TIMEOUT,
            "pings keep the stream alive"
        );
        rig.tick();
    }

    let cancel_seen_at = cancel_seen_at.unwrap();
    assert!(cancel_seen_at >= CUT_AT && cancel_seen_at <= CUT_AT + ms(100));
    assert_eq!(events_received, events_sent);
    assert!(events_sent >= 175);
    let stats = rig.broker.stats();
    assert_eq!(stats.dropped_by_rate + stats.dropped_by_bytes, 0);
}

#[test]
fn frames_are_addressed_by_direction_bit() {
    let mut rig = Rig::new(1, Faults::default());
    // A frame carrying the CLI's own direction bit, delivered to the CLI, is dropped.
    let echo = Frame {
        kind: FrameType::Ping,
        direction: Direction::CliToBridge,
        stream_id: STREAM,
        seq: 0,
        payload: vec![],
    };
    let bytes = echo.encode().unwrap();
    rig.broker
        .publish(rig.bridge.connection, REQ_TOPIC, &bytes, Duration::ZERO);
    rig.tick();
    let arrivals = rig.arrivals();
    // The broker delivered it to the CLI's connection; the direction filter dropped it.
    assert_eq!(rig.broker.stats().delivered, 1);
    assert!(arrivals.at_cli.is_empty());
}
