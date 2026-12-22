//! Admission caps (spec section 3.1): decided by the CLI, answered at once.

mod support;

use std::time::Duration;

use support::origin::{HangingEvent, HangingOrigin};
use support::rig::{get, stream, Rig};
use tunnel_proto::frame::FrameType;
use tunnel_proto::head::{self, ErrorBody, ErrorCode, RequestHead};

const HOST: (&str, &str) = ("host", "demo.t.example.test");

fn upload_head(path: &str) -> RequestHead {
    let mut head = get(path, None, &[HOST, ("content-length", "200000")]);
    head.method = "POST".into();
    head
}

fn event_stream_head(path: &str) -> RequestHead {
    get(path, None, &[HOST, ("accept", "text/event-stream")])
}

async fn assert_admitted(rig: &mut Rig, id: tunnel_proto::frame::StreamId) {
    let frame = rig.bridge.recv_for(id).await;
    assert_eq!(
        frame.kind,
        FrameType::Ack,
        "expected the request to be admitted"
    );
}

async fn assert_busy(rig: &mut Rig, id: tunnel_proto::frame::StreamId) {
    let frame = rig.bridge.recv_for(id).await;
    assert_eq!(frame.kind, FrameType::Error);
    let body: ErrorBody = head::decode(&frame.payload).unwrap();
    assert_eq!(body.code, ErrorCode::Busy);
}

#[tokio::test]
async fn ninth_concurrent_stream_is_rejected_busy_without_disturbing_the_others() {
    let mut origin = HangingOrigin::start().await;
    let mut rig = Rig::start(origin.port).await;

    for n in 1..=8 {
        rig.bridge.req_head(stream(n), &get("/hang", None, &[HOST]));
        rig.bridge.end(stream(n));
        assert_admitted(&mut rig, stream(n)).await;
    }
    for _ in 0..8 {
        assert_eq!(
            origin.events.recv().await,
            Some(HangingEvent::RequestHeadersSeen)
        );
    }

    rig.bridge
        .req_head(stream(9), &get("/one-too-many", None, &[HOST]));
    assert_busy(&mut rig, stream(9)).await;
    assert!(
        origin.events.try_recv().is_err(),
        "a rejected stream reached the origin"
    );
}

#[tokio::test]
async fn third_concurrent_upload_is_rejected_but_short_requests_still_fit() {
    let origin = HangingOrigin::start().await;
    let mut rig = Rig::start(origin.port).await;

    rig.bridge.req_head(stream(1), &upload_head("/a"));
    assert_admitted(&mut rig, stream(1)).await;
    rig.bridge.req_head(stream(2), &upload_head("/b"));
    assert_admitted(&mut rig, stream(2)).await;

    rig.bridge.req_head(stream(3), &upload_head("/c"));
    assert_busy(&mut rig, stream(3)).await;

    rig.bridge
        .req_head(stream(4), &get("/short", None, &[HOST]));
    assert_admitted(&mut rig, stream(4)).await;
}

#[tokio::test]
async fn seventh_event_stream_is_rejected_but_two_short_slots_stay_free() {
    let origin = HangingOrigin::start().await;
    let mut rig = Rig::start(origin.port).await;

    for n in 1..=6 {
        rig.bridge
            .req_head(stream(n), &event_stream_head("/events"));
        assert_admitted(&mut rig, stream(n)).await;
    }
    rig.bridge
        .req_head(stream(7), &event_stream_head("/events"));
    assert_busy(&mut rig, stream(7)).await;

    rig.bridge
        .req_head(stream(8), &get("/short", None, &[HOST]));
    assert_admitted(&mut rig, stream(8)).await;
    rig.bridge
        .req_head(stream(9), &get("/short", None, &[HOST]));
    assert_admitted(&mut rig, stream(9)).await;
    rig.bridge
        .req_head(stream(10), &get("/short", None, &[HOST]));
    assert_busy(&mut rig, stream(10)).await;
}

#[tokio::test(start_paused = true)]
async fn streams_older_than_fifteen_seconds_count_as_long() {
    let mut rig = Rig::start(1).await;

    // Each request is still waiting for its body, so none has reached the origin.
    for n in 1..=6 {
        rig.bridge.req_head(stream(n), &get("/old", None, &[HOST]));
        assert_admitted(&mut rig, stream(n)).await;
    }
    support::rig::advance(Duration::from_secs(16)).await;

    rig.bridge
        .req_head(stream(7), &event_stream_head("/events"));
    assert_busy(&mut rig, stream(7)).await;
    rig.bridge
        .req_head(stream(8), &get("/short", None, &[HOST]));
    assert_admitted(&mut rig, stream(8)).await;
}

#[tokio::test]
async fn busy_rejection_is_final_and_a_redelivered_head_is_not_answered_twice() {
    let origin = HangingOrigin::start().await;
    let mut rig = Rig::start(origin.port).await;
    for n in 1..=8 {
        rig.bridge.req_head(stream(n), &get("/hang", None, &[HOST]));
        assert_admitted(&mut rig, stream(n)).await;
    }
    let head = get("/nine", None, &[HOST]);
    rig.bridge.req_head(stream(9), &head);
    assert_busy(&mut rig, stream(9)).await;

    let redelivery = tunnel_proto::frame::Frame {
        kind: FrameType::ReqHead,
        direction: tunnel_proto::frame::Direction::BridgeToCli,
        stream_id: stream(9),
        seq: 0,
        payload: head::encode(&head).unwrap(),
    };
    rig.bridge.send_frame(&redelivery);
    let frames = rig.bridge.drain_for(Duration::from_millis(300)).await;
    assert!(
        frames.iter().all(|f| f.stream_id != stream(9)),
        "{frames:?}"
    );
}

fn chunked_post_head(path: &str) -> RequestHead {
    let mut head = get(path, None, &[HOST]);
    head.method = "POST".into();
    head
}

#[tokio::test]
async fn a_post_without_content_length_and_without_a_body_is_not_an_upload() {
    let origin = HangingOrigin::start().await;
    let mut rig = Rig::start(origin.port).await;
    rig.bridge.req_head(stream(1), &upload_head("/a"));
    assert_admitted(&mut rig, stream(1)).await;
    rig.bridge.req_head(stream(2), &upload_head("/b"));
    assert_admitted(&mut rig, stream(2)).await;

    rig.bridge
        .req_head(stream(3), &chunked_post_head("/empty-post"));
    rig.bridge.end(stream(3));

    assert_admitted(&mut rig, stream(3)).await;
}

#[tokio::test]
async fn a_body_of_unknown_length_counts_as_an_upload_once_a_second_data_frame_arrives() {
    let origin = HangingOrigin::start().await;
    let mut rig = Rig::start(origin.port).await;
    for n in 1..=2 {
        let id = stream(n);
        rig.bridge.req_head(id, &chunked_post_head("/stream-up"));
        rig.bridge.data(id, b"first");
        assert_admitted(&mut rig, id).await;
    }
    rig.bridge.data(stream(1), b"second");
    rig.bridge.data(stream(2), b"second");

    rig.bridge.req_head(stream(3), &upload_head("/e"));
    assert_busy(&mut rig, stream(3)).await;
}

#[tokio::test]
async fn unknown_length_uploads_cannot_exceed_the_upload_cap() {
    let origin = HangingOrigin::start().await;
    let mut rig = Rig::start(origin.port).await;
    for n in 1..=3 {
        let id = stream(n);
        rig.bridge.req_head(id, &chunked_post_head("/chunked"));
        assert_admitted(&mut rig, id).await;
    }
    for n in 1..=3 {
        rig.bridge.data(stream(n), b"one");
        rig.bridge.data(stream(n), b"two");
    }

    assert_busy(&mut rig, stream(3)).await;
    let cancel = rig.bridge.recv_for(stream(3)).await;
    assert_eq!(cancel.kind, FrameType::Cancel);

    // The two admitted uploads are untouched: a fourth upload is still refused.
    rig.bridge.req_head(stream(4), &upload_head("/d"));
    assert_busy(&mut rig, stream(4)).await;
}
