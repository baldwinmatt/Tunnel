//! Diagnostics hygiene. Alone in its test binary: tracing caches whether a
//! call site is enabled, and tests running beside this one would cache "off"
//! before this test installs its subscriber.

mod support;

use std::io;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use support::origin::TestOrigin;
use support::rig::{get, stream, Rig};
use tracing_subscriber::fmt::MakeWriter;
use tunnel_proto::frame::{Direction, Frame, FrameType};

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

#[tokio::test]
async fn tracing_diagnostics_never_contain_query_strings() {
    let logs = CapturedLogs::default();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(logs.clone())
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);
    tracing::callsite::rebuild_interest_cache();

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
