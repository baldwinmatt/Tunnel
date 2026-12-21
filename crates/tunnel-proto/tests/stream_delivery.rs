//! A stream crosses a faulty link under reorder, drop and duplicate faults:
//! whatever is delivered is an exact prefix of what was sent, and a missing
//! frame behind a later one fails the stream by gap timeout. Losing the tail of
//! a stream leaves no gap to detect; that case is ended by the 45 s silence
//! and lease timeouts, which are outside this crate and not tested here.

use std::time::Duration;

use proptest::prelude::*;
use tunnel_proto::frame::{Frame, FrameType, Role, StreamId};
use tunnel_proto::head::{self, ResponseHead};
use tunnel_proto::limits::GAP_TIMEOUT;
use tunnel_proto::scheduler::{Poll, Scheduler};
use tunnel_proto::seq::{Arrival, Receiver};

const STREAM: StreamId = StreamId([9; 8]);
const ARRIVAL_SPACING: Duration = Duration::from_millis(10);

#[derive(Clone, Copy, Debug)]
enum Fault {
    Deliver,
    Drop,
    Duplicate,
}

/// Sends head, body chunks and END through a real scheduler and returns the
/// frames as they would be published.
fn send_stream(chunks: &[Vec<u8>]) -> Vec<Frame> {
    let mut scheduler = Scheduler::new(Role::Cli);
    scheduler.open_stream(STREAM);
    let head = ResponseHead {
        status: 200,
        headers: vec![],
    };
    scheduler
        .send_head(STREAM, head::encode(&head).unwrap())
        .unwrap();

    let mut now = Duration::ZERO;
    let mut published = Vec::new();
    for chunk in chunks {
        scheduler.send_data(STREAM, chunk, now).unwrap();
        pump(&mut scheduler, now, &mut published);
        now += Duration::from_millis(25);
    }
    scheduler.send_end(STREAM).unwrap();
    while let Some(wake_at) = pump(&mut scheduler, now, &mut published) {
        now = wake_at;
    }
    published
}

/// Publishes everything due at `now`, acknowledging each content frame at
/// once; returns when the scheduler next needs polling, if ever.
fn pump(scheduler: &mut Scheduler, now: Duration, published: &mut Vec<Frame>) -> Option<Duration> {
    loop {
        match scheduler.poll(now) {
            Poll::Frame(frame) => {
                if frame.kind.is_sequenced() {
                    scheduler.on_ack(STREAM, frame.seq);
                }
                published.push(frame);
            }
            Poll::WaitUntil(at) => return Some(at),
            Poll::Idle => return None,
            Poll::SeqExhausted(stream) => panic!("seq exhausted on {stream:?}"),
        }
    }
}

fn apply_faults(frames: &[Frame], faults: &[Fault], swaps: &[bool]) -> Vec<Frame> {
    let mut link = Vec::new();
    for (frame, fault) in frames.iter().zip(faults.iter().cycle()) {
        match fault {
            Fault::Deliver => link.push(frame.clone()),
            Fault::Drop => {}
            Fault::Duplicate => link.extend([frame.clone(), frame.clone()]),
        }
    }
    for (index, swap) in swaps.iter().enumerate() {
        if *swap && index + 1 < link.len() {
            link.swap(index, index + 1);
        }
    }
    link
}

struct Outcome {
    delivered: Vec<Frame>,
    failed: bool,
}

fn receive(link: Vec<Frame>) -> Outcome {
    let mut receiver = Receiver::new();
    let mut delivered = Vec::new();
    let mut now = Duration::ZERO;
    for frame in link {
        let wire = Frame::decode(&frame.encode().unwrap()).unwrap();
        now += ARRIVAL_SPACING;
        match receiver.accept(wire.seq, wire, now) {
            Ok(Arrival::Delivered(frames)) => delivered.extend(frames),
            Ok(Arrival::Buffered | Arrival::Duplicate) => {}
            Err(_) => {
                return Outcome {
                    delivered,
                    failed: true,
                }
            }
        }
    }
    let failed = receiver.check_gap(now + GAP_TIMEOUT).is_err();
    Outcome { delivered, failed }
}

fn body(frames: &[Frame]) -> Vec<u8> {
    frames
        .iter()
        .filter(|frame| frame.kind == FrameType::Data)
        .flat_map(|frame| frame.payload.clone())
        .collect()
}

fn chunks() -> impl Strategy<Value = Vec<Vec<u8>>> {
    prop::collection::vec(prop::collection::vec(any::<u8>(), 1..300), 0..12)
}

fn fault(allow_drop: bool) -> BoxedStrategy<Fault> {
    if allow_drop {
        prop_oneof![
            Just(Fault::Deliver),
            Just(Fault::Drop),
            Just(Fault::Duplicate)
        ]
        .boxed()
    } else {
        prop_oneof![Just(Fault::Deliver), Just(Fault::Duplicate)].boxed()
    }
}

proptest! {
    #[test]
    fn faulty_link_never_corrupts_or_hangs(
        chunks in chunks(),
        faults in prop::collection::vec(fault(true), 1..20),
        swaps in prop::collection::vec(any::<bool>(), 0..20),
    ) {
        let sent = send_stream(&chunks);
        let outcome = receive(apply_faults(&sent, &faults, &swaps));

        let delivered_count = outcome.delivered.len();
        prop_assert_eq!(&outcome.delivered[..], &sent[..delivered_count], "delivered frames are an exact prefix");

        let complete = delivered_count == sent.len();
        let lost_nothing = faults.iter().all(|f| !matches!(f, Fault::Drop));
        if lost_nothing {
            prop_assert!(complete || outcome.failed);
        }
        if complete {
            prop_assert_eq!(body(&outcome.delivered), chunks.concat());
        }
    }

    #[test]
    fn reordered_and_duplicated_frames_still_deliver_intact(
        chunks in chunks(),
        faults in prop::collection::vec(fault(false), 1..20),
        swaps in prop::collection::vec(any::<bool>(), 0..20),
    ) {
        let sent = send_stream(&chunks);
        let outcome = receive(apply_faults(&sent, &faults, &swaps));

        prop_assert!(!outcome.failed);
        prop_assert_eq!(&outcome.delivered, &sent);
        prop_assert_eq!(body(&outcome.delivered), chunks.concat());
    }
}

#[test]
fn a_dropped_middle_frame_fails_the_stream_by_gap_timeout() {
    let sent = send_stream(&[vec![1; 10], vec![2; 10], vec![3; 10]]);
    let link: Vec<_> = sent
        .iter()
        .filter(|frame| frame.seq != 1)
        .cloned()
        .collect();
    let outcome = receive(link);
    assert!(outcome.failed);
    assert_eq!(outcome.delivered.len(), 1);
}
