//! Hostile input, queue overflow and diagnostics hygiene.

mod support;

use std::io;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use support::origin::TestOrigin;
use support::rig::{get, stream, Rig};
use tracing_subscriber::fmt::MakeWriter;
use tunnel_proto::frame::{Direction, Frame, FrameType};
use tunnel_proto::head::{self, ErrorBody, ErrorCode};
use tunnel_testkit::rng::SplitMix64;

const HOST: (&str, &str) = ("host", "demo.t.example.test");

#[derive(Clone, Default)]
struct CapturedLogs(Arc<Mutex<Vec<u8>>>);

impl io::Write for CapturedLogs {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for CapturedLogs {
    type Writer = CapturedLogs;
    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

impl CapturedLogs {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
}

fn answer_ok(
) -> impl Fn(&support::origin::Received) -> (u16, Vec<(&'static str, &'static str)>, Bytes) {
    |_| (200, vec![], Bytes::from_static(b"ok"))
}

fn random_frame(rng: &mut SplitMix64) -> Vec<u8> {
    let length = (rng.next_u64() % 200) as usize;
    let mut bytes: Vec<u8> = (0..length).map(|_| rng.next_u64() as u8).collect();
    if bytes.len() >= 14 {
        // Mostly plausible headers, so frames reach the routing code.
        bytes[0] = (rng.next_u64() % 12) as u8;
        bytes[1] = (rng.next_u64() % 2) as u8;
        for slot in &mut bytes[2..10] {
            *slot = (rng.next_u64() % 3) as u8;
        }
        let seq = match rng.next_u64() % 4 {
            0 => u32::MAX,
            1 => 0,
            _ => (rng.next_u64() % 40) as u32,
        };
        bytes[10..14].copy_from_slice(&seq.to_be_bytes());
    }
    bytes
}

#[tokio::test]
async fn hostile_frames_never_panic_and_the_tunnel_keeps_serving() {
    let mut origin = TestOrigin::start(answer_ok()).await;
    let mut rig = Rig::start_unlimited(origin.port).await;

    let mut rng = SplitMix64::new(0xC0FFEE);
    for _ in 0..2000 {
        let frame = random_frame(&mut rng);
        rig.bridge.send_raw(&frame);
    }
    rig.bridge.send_raw(&[]);
    rig.bridge.send_raw(&[0x01; 13]);
    rig.bridge.send_raw(&vec![0x03; 14 + 102_400]);
    let mut oversized = vec![0x03; 14 + 102_401];
    oversized[1] = 0;
    rig.bridge.send_raw(&oversized);

    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert!(!rig.supervisor.is_finished(), "the supervisor stopped");

    let id = stream(200);
    rig.bridge.req_head(id, &get("/still-works", None, &[HOST]));
    rig.bridge.end(id);
    loop {
        let frame = rig.bridge.recv_for(id).await;
        if frame.kind == FrameType::End {
            break;
        }
    }
    assert_eq!(origin.requests.recv().await.unwrap().target, "/still-works");
}

#[tokio::test]
async fn frames_travelling_toward_the_bridge_are_ignored() {
    let origin = TestOrigin::start(answer_ok()).await;
    let mut rig = Rig::start_unlimited(origin.port).await;
    let wrong_way = Frame {
        kind: FrameType::ReqHead,
        direction: Direction::CliToBridge,
        stream_id: stream(5),
        seq: 0,
        payload: head::encode(&get("/x", None, &[HOST])).unwrap(),
    };
    rig.bridge.send_frame(&wrong_way);
    let frames = rig
        .bridge
        .drain_for(std::time::Duration::from_millis(200))
        .await;
    assert!(frames.is_empty(), "{frames:?}");
}

#[tokio::test]
async fn a_stream_flooded_past_its_queue_fails_alone_with_busy_and_cancel() {
    let origin = TestOrigin::start(answer_ok()).await;
    let mut rig = Rig::start_unlimited(origin.port).await;
    let flooded = stream(1);
    let neighbour = stream(2);

    let mut head = get("/flood", None, &[HOST]);
    head.method = "POST".into();
    rig.bridge.req_head(flooded, &head);
    for _ in 0..60 {
        rig.bridge.data(flooded, b"x");
    }
    rig.bridge
        .req_head(neighbour, &get("/neighbour", None, &[HOST]));
    rig.bridge.end(neighbour);

    let mut flooded_frames = Vec::new();
    let mut neighbour_finished = false;
    while !(neighbour_finished
        && flooded_frames
            .iter()
            .any(|f: &Frame| f.kind == FrameType::Cancel))
    {
        let frame = rig.bridge.recv().await;
        if frame.stream_id == neighbour {
            neighbour_finished |= frame.kind == FrameType::End;
        } else {
            flooded_frames.push(frame);
        }
    }
    let error = flooded_frames
        .iter()
        .find(|f| f.kind == FrameType::Error)
        .expect("an ERROR for the flooded stream");
    assert_eq!(
        head::decode::<ErrorBody>(&error.payload).unwrap().code,
        ErrorCode::Busy
    );
    let lines = rig.drain_lines();
    assert!(
        lines.iter().any(|l| l.contains("stream failed")),
        "{lines:?}"
    );
}

#[tokio::test]
async fn tracing_diagnostics_never_contain_query_strings() {
    let logs = CapturedLogs::default();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(logs.clone())
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);

    let origin = TestOrigin::start(answer_ok()).await;
    let mut rig = Rig::start(origin.port).await;
    let query = Some("token=SECRET-QUERY&session=SECRET-SESSION");

    let served = stream(1);
    rig.bridge.req_head(served, &get("/served", query, &[HOST]));
    rig.bridge.end(served);
    let broken = stream(2);
    rig.bridge.send_frame(&Frame {
        kind: FrameType::ReqHead,
        direction: Direction::BridgeToCli,
        stream_id: broken,
        seq: 0,
        payload: b"?token=SECRET-QUERY".to_vec(),
    });
    let unreachable_origin = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    };
    drop(rig);
    let mut refused = Rig::start(unreachable_origin).await;
    let failing = stream(3);
    refused
        .bridge
        .req_head(failing, &get("/failing", query, &[HOST]));
    refused.bridge.end(failing);
    loop {
        if refused.bridge.recv_for(failing).await.kind == FrameType::Error {
            break;
        }
    }

    let text = logs.text();
    assert!(
        text.contains("publish"),
        "the trace was not captured: {text}"
    );
    assert!(!text.contains("SECRET"), "{text}");
    assert!(!text.contains("token="), "{text}");
}
