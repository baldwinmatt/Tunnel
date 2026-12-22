//! Request and response flow through the fake transport against a real local Origin.

mod support;

use std::time::Duration;

use bytes::Bytes;
use support::origin::{HangingEvent, HangingOrigin, TestOrigin};
use support::rig::{get, stream, Rig};
use tunnel_proto::frame::{parse_ack_payload, FrameType};
use tunnel_proto::head::{self, ErrorBody, ErrorCode, ResponseHead};
use tunnel_proto::limits::MAX_PAYLOAD;

fn hello_origin(
) -> impl Fn(&support::origin::Received) -> (u16, Vec<(&'static str, &'static str)>, Bytes) {
    |_| {
        (
            200,
            vec![("content-type", "text/plain")],
            Bytes::from_static(b"hello"),
        )
    }
}

#[tokio::test]
async fn get_round_trip_reaches_the_origin_and_streams_the_answer_back() {
    let mut origin = TestOrigin::start(hello_origin()).await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(1);

    rig.bridge.req_head(
        id,
        &get(
            "/hello",
            Some("token=SECRET"),
            &[
                ("host", "demo.t.example.test"),
                ("x-tunnel-user", "visitor@example.test"),
                ("x-tunnel-request-id", "req-1"),
                ("connection", "keep-alive"),
            ],
        ),
    );
    rig.bridge.end(id);

    let ack = rig.bridge.recv_for(id).await;
    assert_eq!(ack.kind, FrameType::Ack);
    assert_eq!(parse_ack_payload(&ack.payload), Some(0));

    let res_head = rig.bridge.recv_for(id).await;
    assert_eq!((res_head.kind, res_head.seq), (FrameType::ResHead, 0));
    let res_head: ResponseHead = head::decode(&res_head.payload).unwrap();
    assert_eq!(res_head.status, 200);
    assert!(res_head
        .headers
        .contains(&("content-type".to_owned(), "text/plain".to_owned())));

    let body = rig.bridge.recv_for(id).await;
    assert_eq!(
        (body.kind, body.seq, body.payload.as_slice()),
        (FrameType::Data, 1, &b"hello"[..])
    );
    let end = rig.bridge.recv_for(id).await;
    assert_eq!((end.kind, end.seq), (FrameType::End, 2));

    let seen = origin.requests.recv().await.unwrap();
    assert_eq!(seen.method, "GET");
    assert_eq!(seen.target, "/hello?token=SECRET");
    assert_eq!(seen.header("host"), Some("demo.t.example.test"));
    assert_eq!(seen.header("x-forwarded-host"), Some("demo.t.example.test"));
    assert_eq!(seen.header("x-tunnel-user"), Some("visitor@example.test"));
    assert_eq!(seen.header("x-tunnel-request-id"), Some("req-1"));
    assert_eq!(seen.header("accept-encoding"), None);

    let lines = rig.drain_lines();
    let request_line = lines.iter().find(|l| l.starts_with("GET /hello")).unwrap();
    assert!(request_line.contains(" 200 "), "{request_line}");
    assert!(
        request_line.contains("visitor@example.test"),
        "{request_line}"
    );
    assert!(lines.iter().all(|l| !l.contains("SECRET")), "{lines:?}");
}

#[tokio::test]
async fn upload_is_acked_every_four_frames_and_dispatched_only_after_end() {
    let mut origin = TestOrigin::start(|_| (204, vec![], Bytes::new())).await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(2);
    let chunk = vec![7u8; 50_000];

    let mut head = get(
        "/upload",
        None,
        &[
            ("host", "demo.t.example.test"),
            ("content-length", "250000"),
        ],
    );
    head.method = "POST".into();
    rig.bridge.req_head(id, &head);
    for _ in 0..5 {
        rig.bridge.data(id, &chunk);
    }

    let first = rig.bridge.recv_for(id).await;
    assert_eq!(parse_ack_payload(&first.payload), Some(0));
    let second = rig.bridge.recv_for(id).await;
    assert_eq!(
        (second.kind, parse_ack_payload(&second.payload)),
        (FrameType::Ack, Some(4))
    );

    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(origin.requests.try_recv().is_err(), "dispatched before END");

    rig.bridge.end(id);
    let seen = origin.requests.recv().await.unwrap();
    assert_eq!(seen.method, "POST");
    assert_eq!(seen.body.len(), 250_000);
    assert_eq!(seen.header("content-length"), Some("250000"));
    let res_head = rig.bridge.recv_for(id).await;
    assert_eq!(
        head::decode::<ResponseHead>(&res_head.payload)
            .unwrap()
            .status,
        204
    );
}

#[tokio::test]
async fn download_stops_at_the_window_until_the_bridge_acks() {
    let body = Bytes::from(vec![9u8; 450_000]);
    let served = body.clone();
    let origin = TestOrigin::start(move |_| (200, vec![], served.clone())).await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(3);

    rig.bridge
        .req_head(id, &get("/big", None, &[("host", "demo.t.example.test")]));
    rig.bridge.end(id);

    let mut total = 0usize;
    let mut bursts = 0;
    let mut finished = false;
    while !finished {
        let burst = rig.bridge.drain_for(Duration::from_millis(400)).await;
        let mut content_frames = 0;
        let mut highest = None;
        for frame in burst.into_iter().filter(|f| f.stream_id == id) {
            match frame.kind {
                FrameType::Data => total += frame.payload.len(),
                FrameType::End => finished = true,
                FrameType::ResHead => {}
                _ => continue,
            }
            content_frames += 1;
            highest = Some(frame.seq);
        }
        assert!(
            content_frames <= 4,
            "sent {content_frames} frames without an ACK"
        );
        bursts += 1;
        if let Some(seq) = highest {
            rig.bridge.ack(id, seq);
        }
    }
    assert!(bursts >= 2, "the whole download fit in one window");
    assert_eq!(total, 450_000);
    let stats = rig.hub.stats();
    assert_eq!(stats.dropped_by_rate + stats.dropped_by_bytes, 0);
}

#[tokio::test]
async fn duplicate_req_head_is_dropped_live_and_after_completion() {
    let mut origin = TestOrigin::start(hello_origin()).await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(4);
    let head = get("/once", None, &[("host", "demo.t.example.test")]);

    rig.bridge.req_head(id, &head);
    let redelivered = tunnel_proto::frame::Frame {
        kind: FrameType::ReqHead,
        direction: tunnel_proto::frame::Direction::BridgeToCli,
        stream_id: id,
        seq: 0,
        payload: head::encode(&head).unwrap(),
    };
    rig.bridge.send_frame(&redelivered);
    rig.bridge.end(id);
    loop {
        if rig.bridge.recv_for(id).await.kind == FrameType::End {
            break;
        }
    }
    // A redelivery after the stream ended hits the tombstone.
    rig.bridge.send_frame(&redelivered);
    let leftovers = rig.bridge.drain_for(Duration::from_millis(300)).await;
    assert!(leftovers.iter().all(|f| f.stream_id != id), "{leftovers:?}");
    assert!(origin.requests.recv().await.is_some());
    assert!(
        origin.requests.try_recv().is_err(),
        "origin saw the request twice"
    );
}

#[tokio::test]
async fn exact_duplicate_content_frames_are_dropped_without_failing_the_stream() {
    let mut origin = TestOrigin::start(|_| (200, vec![], Bytes::new())).await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(5);
    let mut head = get("/dup", None, &[("host", "demo.t.example.test")]);
    head.method = "POST".into();

    rig.bridge.req_head(id, &head);
    rig.bridge.data_with_seq(id, 1, b"abc");
    rig.bridge.data_with_seq(id, 1, b"abc");
    rig.bridge.data_with_seq(id, 2, b"def");
    rig.bridge.send_frame(&tunnel_proto::frame::Frame {
        kind: FrameType::End,
        direction: tunnel_proto::frame::Direction::BridgeToCli,
        stream_id: id,
        seq: 3,
        payload: Vec::new(),
    });

    let seen = origin.requests.recv().await.unwrap();
    assert_eq!(seen.body.as_ref(), b"abcdef");
}

#[tokio::test]
async fn a_closing_frame_that_overtakes_its_head_still_completes_the_request() {
    let mut origin = TestOrigin::start(|_| (200, vec![], Bytes::new())).await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(7);

    rig.bridge.send_frame(&tunnel_proto::frame::Frame {
        kind: FrameType::End,
        direction: tunnel_proto::frame::Direction::BridgeToCli,
        stream_id: id,
        seq: 1,
        payload: Vec::new(),
    });
    rig.bridge.req_head(
        id,
        &get("/overtaken", None, &[("host", "demo.t.example.test")]),
    );

    let seen = tokio::time::timeout(Duration::from_secs(5), origin.requests.recv())
        .await
        .expect("the request never reached the Origin")
        .unwrap();
    assert_eq!(seen.target, "/overtaken");
}

#[tokio::test]
async fn body_frames_that_overtake_their_head_are_replayed_in_order() {
    let mut origin = TestOrigin::start(|_| (200, vec![], Bytes::new())).await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(8);
    let mut head = get("/overtaken-body", None, &[("host", "demo.t.example.test")]);
    head.method = "POST".into();

    rig.bridge.send_frame(&tunnel_proto::frame::Frame {
        kind: FrameType::End,
        direction: tunnel_proto::frame::Direction::BridgeToCli,
        stream_id: id,
        seq: 3,
        payload: Vec::new(),
    });
    rig.bridge.data_with_seq(id, 2, b"def");
    rig.bridge.data_with_seq(id, 1, b"abc");
    rig.bridge.data_with_seq(id, 1, b"abc");
    rig.bridge.req_head(id, &head);

    let seen = tokio::time::timeout(Duration::from_secs(5), origin.requests.recv())
        .await
        .expect("the request never reached the Origin")
        .unwrap();
    assert_eq!(seen.body.as_ref(), b"abcdef");
}

#[tokio::test(start_paused = true)]
async fn incomplete_request_is_answered_with_error_timeout_after_30_seconds() {
    let mut rig = Rig::start(1).await;
    let id = stream(6);
    rig.bridge
        .req_head(id, &get("/slow", None, &[("host", "demo.t.example.test")]));
    assert_eq!(rig.bridge.recv_for(id).await.kind, FrameType::Ack);

    support::rig::advance(Duration::from_secs(29)).await;
    assert!(rig
        .bridge
        .drain_for(Duration::from_millis(1))
        .await
        .is_empty());

    support::rig::advance(Duration::from_secs(2)).await;
    let error = rig.bridge.recv_for(id).await;
    assert_eq!(error.kind, FrameType::Error);
    let body: ErrorBody = head::decode(&error.payload).unwrap();
    assert_eq!(body.code, ErrorCode::Timeout);
}

#[tokio::test]
async fn lease_expiry_aborts_the_origin_request_after_45_seconds_of_silence() {
    let mut origin = HangingOrigin::start().await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(7);
    rig.bridge
        .req_head(id, &get("/hang", None, &[("host", "demo.t.example.test")]));
    rig.bridge.end(id);
    assert_eq!(
        origin.events.recv().await,
        Some(HangingEvent::RequestHeadersSeen)
    );

    tokio::time::pause();
    support::rig::advance(Duration::from_secs(40)).await;
    // A PING from the bridge renews the lease for another 45 s.
    rig.bridge.ping(id);
    support::rig::advance(Duration::from_secs(40)).await;
    assert!(
        origin.events.try_recv().is_err(),
        "aborted while the lease was fresh"
    );
    rig.bridge.ack(id, 0);
    support::rig::advance(Duration::from_secs(40)).await;
    assert!(
        origin.events.try_recv().is_err(),
        "ACK did not renew the lease"
    );

    support::rig::advance(Duration::from_secs(10)).await;
    assert_eq!(origin.events.recv().await, Some(HangingEvent::ClientClosed));
    let mut saw_cancel = false;
    for frame in rig.bridge.drain_for(Duration::from_millis(1)).await {
        saw_cancel |= frame.kind == FrameType::Cancel && frame.stream_id == id;
    }
    assert!(saw_cancel);
    assert!(rig
        .drain_lines()
        .iter()
        .any(|l| l.contains("lease expired")));
}

#[tokio::test]
async fn bridge_cancel_aborts_the_origin_request_quietly() {
    let mut origin = HangingOrigin::start().await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(8);
    rig.bridge
        .req_head(id, &get("/hang", None, &[("host", "demo.t.example.test")]));
    rig.bridge.end(id);
    assert_eq!(
        origin.events.recv().await,
        Some(HangingEvent::RequestHeadersSeen)
    );

    rig.bridge.cancel(id);
    assert_eq!(origin.events.recv().await, Some(HangingEvent::ClientClosed));
}

#[tokio::test]
async fn unreachable_origin_gets_error_internal() {
    let unused_port = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    };
    let mut rig = Rig::start(unused_port).await;
    let id = stream(9);
    rig.bridge.req_head(
        id,
        &get("/x", Some("a=1"), &[("host", "demo.t.example.test")]),
    );
    rig.bridge.end(id);
    assert_eq!(rig.bridge.recv_for(id).await.kind, FrameType::Ack);
    let error = rig.bridge.recv_for(id).await;
    assert_eq!(error.kind, FrameType::Error);
    assert_eq!(
        head::decode::<ErrorBody>(&error.payload).unwrap().code,
        ErrorCode::Internal
    );
}

#[tokio::test]
async fn request_bodies_over_four_megabytes_fail_with_too_large() {
    let origin = TestOrigin::start(hello_origin()).await;
    let mut rig = Rig::start_unlimited(origin.port).await;
    let id = stream(10);
    let mut head = get("/big", None, &[("host", "demo.t.example.test")]);
    head.method = "POST".into();
    rig.bridge.req_head(id, &head);
    let chunk = vec![0u8; MAX_PAYLOAD];
    // 42 chunks of 100 KB are over 4 MB; the window of four keeps the CLI's queue from overflowing.
    for group in 0..11 {
        for _ in 0..4 {
            rig.bridge.data(id, &chunk);
        }
        loop {
            let frame = rig.bridge.recv_for(id).await;
            match frame.kind {
                FrameType::Error => {
                    assert!(group >= 10, "failed too early, in group {group}");
                    let body: ErrorBody = head::decode(&frame.payload).unwrap();
                    assert_eq!(body.code, ErrorCode::TooLarge);
                    return;
                }
                FrameType::Ack if parse_ack_payload(&frame.payload) > Some(group * 4) => break,
                _ => {}
            }
        }
    }
    panic!("the oversized request was never refused");
}

#[tokio::test]
async fn request_heads_are_the_only_frames_that_can_start_a_stream() {
    let origin = TestOrigin::start(hello_origin()).await;
    let mut rig = Rig::start(origin.port).await;
    rig.bridge.data_with_seq(stream(11), 1, b"stray");
    rig.bridge.ack(stream(11), 3);
    let garbage_head = tunnel_proto::frame::Frame {
        kind: FrameType::ReqHead,
        direction: tunnel_proto::frame::Direction::BridgeToCli,
        stream_id: stream(12),
        seq: 0,
        payload: vec![0xff, 0x00, 0x13],
    };
    rig.bridge.send_frame(&garbage_head);
    let frame = rig.bridge.recv().await;
    assert_eq!(frame.stream_id, stream(12));
    assert_eq!(frame.kind, FrameType::Error);
    assert_eq!(
        head::decode::<ErrorBody>(&frame.payload).unwrap().code,
        ErrorCode::BadHead
    );
}

#[tokio::test]
async fn a_response_head_over_one_frame_fails_the_stream_with_bad_head() {
    let huge: &'static str = Box::leak("h".repeat(40_000).into_boxed_str());
    let origin = TestOrigin::start(move |_| {
        (
            200,
            vec![("x-a", huge), ("x-b", huge), ("x-c", huge)],
            Bytes::new(),
        )
    })
    .await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(13);
    rig.bridge
        .req_head(id, &get("/huge", None, &[("host", "demo.t.example.test")]));
    rig.bridge.end(id);

    loop {
        let frame = rig.bridge.recv_for(id).await;
        assert_ne!(frame.kind, FrameType::ResHead, "an oversized head was sent");
        if frame.kind == FrameType::Error {
            let body: ErrorBody = head::decode(&frame.payload).unwrap();
            assert_eq!(body.code, ErrorCode::BadHead);
            break;
        }
    }
    // The tunnel keeps serving afterwards.
    rig.bridge.req_head(
        stream(14),
        &get("/next", None, &[("host", "demo.t.example.test")]),
    );
    assert_eq!(rig.bridge.recv_for(stream(14)).await.kind, FrameType::Ack);
}
