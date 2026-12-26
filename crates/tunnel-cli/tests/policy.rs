//! What the CLI will and will not send to the Origin, and back.

mod support;

use bytes::Bytes;
use support::origin::{HangingOrigin, TestOrigin};
use support::rig::{get, stream, Rig};
use tunnel_proto::frame::{FrameType, StreamId};
use tunnel_proto::head::{self, ErrorBody, ErrorCode, RequestHead, ResponseHead};

const HOST: (&str, &str) = ("host", "demo.t.example.test");

async fn expect_bad_head(rig: &mut Rig, id: StreamId) {
    let frame = rig.bridge.recv_for(id).await;
    assert_eq!(frame.kind, FrameType::Error, "{frame:?}");
    let body: ErrorBody = head::decode(&frame.payload).unwrap();
    assert_eq!(body.code, ErrorCode::BadHead);
}

fn request(method: &str, path: &str) -> RequestHead {
    let mut head = get(path, None, &[HOST]);
    head.method = method.into();
    head
}

#[tokio::test]
async fn request_targets_that_are_not_origin_form_paths_are_refused() {
    let mut origin = TestOrigin::start(|_| (200, vec![], Bytes::new())).await;
    let mut rig = Rig::start(origin.port).await;

    let targets = [
        "//evil.example/x",
        "http://evil.example/x",
        "*",
        "/http://evil.example",
        "relative",
        "",
    ];
    for (n, target) in targets.into_iter().enumerate() {
        let id = stream(n as u8 + 1);
        rig.bridge.req_head(id, &request("GET", target));
        expect_bad_head(&mut rig, id).await;
    }
    assert!(
        origin.requests.try_recv().is_err(),
        "a refused target reached the origin"
    );

    let good = stream(100);
    rig.bridge
        .req_head(good, &request("GET", "/a/http://fine/in/later/segments"));
    rig.bridge.end(good);
    assert!(origin.requests.recv().await.is_some());
}

#[tokio::test]
async fn only_ordinary_methods_reach_the_origin() {
    let mut origin = TestOrigin::start(|_| (200, vec![], Bytes::new())).await;
    let mut rig = Rig::start(origin.port).await;

    for (n, method) in ["CONNECT", "TRACE", "get", "PRI", "UPGRADE", "X Y"]
        .into_iter()
        .enumerate()
    {
        let id = stream(n as u8 + 1);
        rig.bridge.req_head(id, &request(method, "/"));
        expect_bad_head(&mut rig, id).await;
    }
    assert!(origin.requests.try_recv().is_err());

    for (n, method) in ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
        .into_iter()
        .enumerate()
    {
        let id = stream(n as u8 + 50);
        rig.bridge.req_head(id, &request(method, "/ok"));
        rig.bridge.end(id);
        assert_eq!(origin.requests.recv().await.unwrap().method, method);
    }
}

#[tokio::test]
async fn two_host_headers_are_refused() {
    let mut origin = TestOrigin::start(|_| (200, vec![], Bytes::new())).await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(1);
    rig.bridge
        .req_head(id, &get("/", None, &[HOST, ("host", "other.example")]));
    expect_bad_head(&mut rig, id).await;
    assert!(origin.requests.try_recv().is_err());
}

#[tokio::test]
async fn identity_and_forwarding_headers_have_one_source_and_hop_headers_are_stripped() {
    let mut origin = TestOrigin::start(|_| (200, vec![], Bytes::new())).await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(1);
    rig.bridge.req_head(
        id,
        &get(
            "/",
            None,
            &[
                HOST,
                ("x-tunnel-user", "visitor@example.test"),
                ("x-tunnel-user", "forged@example.test"),
                ("x-forwarded-for", "6.6.6.6"),
                ("x-forwarded-host", "evil.example"),
                ("x-forwarded-proto", "http"),
                ("connection", "x-private, close"),
                ("x-private", "secret"),
                ("te", "trailers"),
                ("trailer", "x"),
                ("proxy-authorization", "Basic abc"),
                ("proxy-authenticate", "Basic"),
                ("keep-alive", "timeout=5"),
                ("x-keep", "yes"),
            ],
        ),
    );
    rig.bridge.end(id);

    let seen = origin.requests.recv().await.unwrap();
    let values = |name: &str| -> Vec<&str> {
        seen.headers
            .iter()
            .filter(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
            .collect()
    };
    assert_eq!(values("x-tunnel-user"), ["visitor@example.test"]);
    assert_eq!(values("x-forwarded-host"), ["demo.t.example.test"]);
    assert_eq!(values("x-forwarded-proto"), ["https"]);
    assert!(values("x-forwarded-for").is_empty());
    for stripped in [
        "x-private",
        "te",
        "trailer",
        "proxy-authorization",
        "proxy-authenticate",
        "keep-alive",
    ] {
        assert!(values(stripped).is_empty(), "{stripped} reached the origin");
    }
    assert_eq!(values("x-keep"), ["yes"]);
}

#[tokio::test]
async fn rewriting_the_host_presents_the_tunnel_as_localhost() {
    let mut origin = TestOrigin::start(|_| (200, vec![], Bytes::new())).await;
    let mut rig = Rig::start_rewriting_host(origin.port).await;
    let local_host = format!("localhost:{}", origin.port);
    let local_origin = format!("http://{local_host}");

    let cases = [
        ("https://demo.t.example.test", local_origin.as_str()),
        (
            "https://other.t.example.test",
            "https://other.t.example.test",
        ),
        ("http://demo.t.example.test", "http://demo.t.example.test"),
        ("null", "null"),
    ];
    for (n, (sent, expected)) in cases.into_iter().enumerate() {
        let id = stream(n as u8 + 1);
        rig.bridge
            .req_head(id, &get("/", None, &[HOST, ("origin", sent)]));
        rig.bridge.end(id);

        let seen = origin.requests.recv().await.unwrap();
        assert_eq!(seen.header("origin"), Some(expected), "sent {sent}");
        assert_eq!(seen.header("host"), Some(local_host.as_str()));
        assert_eq!(seen.header("x-forwarded-host"), Some(HOST.1));
    }
}

#[tokio::test]
async fn response_hop_headers_and_connection_named_headers_are_stripped() {
    let origin = TestOrigin::start(|_| {
        (
            200,
            vec![
                ("connection", "x-private"),
                ("x-private", "secret"),
                ("proxy-authenticate", "Basic"),
                ("trailer", "x"),
                ("te", "trailers"),
                ("x-keep", "yes"),
            ],
            Bytes::new(),
        )
    })
    .await;
    let mut rig = Rig::start(origin.port).await;
    let id = stream(1);
    rig.bridge.req_head(id, &get("/", None, &[HOST]));
    rig.bridge.end(id);

    loop {
        let frame = rig.bridge.recv_for(id).await;
        if frame.kind != FrameType::ResHead {
            continue;
        }
        let response: ResponseHead = head::decode(&frame.payload).unwrap();
        let names: Vec<&str> = response.headers.iter().map(|(n, _)| n.as_str()).collect();
        for stripped in [
            "connection",
            "x-private",
            "proxy-authenticate",
            "trailer",
            "te",
        ] {
            assert!(!names.contains(&stripped), "{stripped} in {names:?}");
        }
        assert!(names.contains(&"x-keep"));
        return;
    }
}

#[tokio::test]
async fn a_stream_that_sends_a_second_data_frame_is_reclassified_as_an_upload() {
    let origin = HangingOrigin::start().await;
    let mut rig = Rig::start(origin.port).await;

    for n in 1..=2 {
        rig.bridge.req_head(stream(n), &request("DELETE", "/big"));
        assert_eq!(rig.bridge.recv_for(stream(n)).await.kind, FrameType::Ack);
        rig.bridge.data(stream(n), b"one");
        rig.bridge.data(stream(n), b"two");
    }
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;

    let mut upload = request("PUT", "/third");
    upload
        .headers
        .push(("content-length".into(), "200000".into()));
    rig.bridge.req_head(stream(3), &upload);
    let frame = rig.bridge.recv_for(stream(3)).await;
    assert_eq!(frame.kind, FrameType::Error);
    assert_eq!(
        head::decode::<ErrorBody>(&frame.payload).unwrap().code,
        ErrorCode::Busy
    );
}

#[tokio::test]
async fn double_slashes_after_the_first_segment_and_urls_in_the_query_are_ordinary_input() {
    let mut origin = TestOrigin::start(|_| (200, vec![], Bytes::new())).await;
    let mut rig = Rig::start(origin.port).await;

    let mut with_query = request("GET", "/login");
    with_query.query = Some("next=https://app.example.test/home".to_owned());
    for (n, head) in [request("GET", "/a//b"), with_query]
        .into_iter()
        .enumerate()
    {
        let id = stream(n as u8 + 1);
        rig.bridge.req_head(id, &head);
        rig.bridge.end(id);
    }

    let first = origin.requests.recv().await.unwrap();
    let second = origin.requests.recv().await.unwrap();
    let mut targets = [first.target, second.target];
    targets.sort();
    assert_eq!(
        targets,
        ["/a//b", "/login?next=https://app.example.test/home"]
    );
}
