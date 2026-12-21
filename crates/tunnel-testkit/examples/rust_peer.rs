//! The Rust side of the shared-broker test; `tests/shared-broker/README.md`
//! describes the exchange. Exits 0 only if every frame it was owed arrived and
//! decoded as the vectors and the live stream say.
//!
//! Usage: rust_peer <bridge|cli> <port> <name> <frames.json>

use std::collections::HashMap;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use rumqttc::{AsyncClient, Event, MqttOptions, Packet, QoS};
use serde_json::Value;
use tunnel_proto::frame::{
    parse_ack_payload, Direction, Frame, FrameError, FrameType, Role, StreamId, HEADER_LEN,
};
use tunnel_proto::head::{self, RequestHead, ResponseHead};
use tunnel_proto::scheduler::{Poll, Scheduler};
use tunnel_proto::seq::{Arrival, Receiver};

const LIVE_STREAM: StreamId = StreamId([0x5a; 8]);
const LIVE_STREAM_HEX: &str = "5a5a5a5a5a5a5a5a";
const RUST_BODY_LEN: usize = 350_000;
const NODE_BODY_LEN: usize = 2_500;
const DEADLINE: Duration = Duration::from_secs(60);
const TICK: Duration = Duration::from_millis(10);

type Failure = String;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [role, port, name, vectors] = args.as_slice() else {
        eprintln!("usage: rust_peer <bridge|cli> <port> <name> <frames.json>");
        return ExitCode::from(2);
    };
    let role = match role.as_str() {
        "bridge" => Role::Bridge,
        "cli" => Role::Cli,
        other => {
            eprintln!("unknown role {other}");
            return ExitCode::from(2);
        }
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime starts");
    let port: u16 = port.parse().expect("port is a number");
    match runtime.block_on(run(role, port, name, vectors)) {
        Ok(()) => {
            println!("rust-peer ({role:?}) ok");
            ExitCode::SUCCESS
        }
        Err(failure) => {
            eprintln!("rust-peer ({role:?}) FAILED: {failure}");
            ExitCode::FAILURE
        }
    }
}

fn hex_decode(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).expect("valid hex"))
        .collect()
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn field<'a>(vector: &'a Value, key: &str) -> &'a str {
    vector[key].as_str().expect("vector field is a string")
}

/// Whole-frame bytes, from `bytes_hex` or from `header_hex` plus the repeat rule.
fn frame_bytes(vector: &Value) -> Vec<u8> {
    if let Some(bytes_hex) = vector["bytes_hex"].as_str() {
        return hex_decode(bytes_hex);
    }
    let repeat = &vector["payload_repeat"];
    let byte = hex_decode(field(repeat, "byte_hex"));
    let count = repeat["count"].as_u64().expect("count") as usize;
    let mut bytes = hex_decode(field(vector, "header_hex"));
    bytes.extend(byte.repeat(count));
    bytes
}

fn check_golden(vector: &Value, bytes: &[u8]) -> Result<(), Failure> {
    let name = field(vector, "name");
    if let Some(expected) = vector["expect_error"].as_str() {
        return match (expected, Frame::decode(bytes)) {
            ("too_large", Err(FrameError::PayloadTooLarge(_))) => Ok(()),
            ("too_large", other) => Err(format!("{name}: expected too_large, got {other:?}")),
            (unrecognised, _) => Err(format!("{name}: unrecognised expect_error {unrecognised}")),
        };
    }
    let wire_type = vector["type"].as_u64().expect("type") as u8;
    if FrameType::from_wire(wire_type).is_none() {
        return match Frame::decode(bytes) {
            Err(FrameError::UnknownType(seen)) if seen == wire_type => Ok(()),
            other => Err(format!("{name}: expected unknown type, got {other:?}")),
        };
    }
    let frame = Frame::decode(bytes).map_err(|error| format!("{name}: {error}"))?;
    let direction = match field(vector, "direction") {
        "to_cli" => Direction::BridgeToCli,
        "to_bridge" => Direction::CliToBridge,
        other => return Err(format!("{name}: direction {other}")),
    };
    let same_header = frame.kind as u8 == wire_type
        && frame.direction == direction
        && hex_encode(&frame.stream_id.0) == field(vector, "stream_id_hex")
        && u64::from(frame.seq) == vector["seq"].as_u64().expect("seq");
    if !same_header {
        return Err(format!("{name}: header fields differ: {frame:?}"));
    }
    if let Some(payload_hex) = vector["payload_hex"].as_str() {
        if frame.payload != hex_decode(payload_hex) {
            return Err(format!("{name}: payload differs"));
        }
    }
    let canonical = vector["decode_only"].as_bool() != Some(true);
    if canonical && frame.encode().map_err(|error| error.to_string())? != bytes {
        return Err(format!("{name}: re-encoded bytes differ"));
    }
    Ok(())
}

fn body_pattern(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i % 251) as u8).collect()
}

/// What the Node side sends as the live stream, as heads this peer expects.
fn node_request_head() -> RequestHead {
    RequestHead {
        method: "PUT".into(),
        path: "/from-node/ünï".into(),
        query: Some("n=1&z=%C3%A9".into()),
        headers: vec![("x-peer".into(), "node".into())],
    }
}

fn node_response_head() -> ResponseHead {
    ResponseHead {
        status: 201,
        headers: vec![("x-peer".into(), "node".into())],
    }
}

fn rust_head(role: Role) -> Vec<u8> {
    match role {
        Role::Bridge => head::encode(&RequestHead {
            method: "POST".into(),
            path: "/upload/ünï".into(),
            query: Some("a=1&b=2".into()),
            headers: vec![
                ("content-type".into(), "application/octet-stream".into()),
                ("x-peer".into(), "rust".into()),
            ],
        }),
        Role::Cli => head::encode(&ResponseHead {
            status: 200,
            headers: vec![("x-peer".into(), "rust".into())],
        }),
    }
    .expect("head encodes")
}

struct Topics {
    req: String,
    name: String,
}

impl Topics {
    fn stream(&self, stream_hex: &str) -> String {
        format!("t/v1/{}/s/{stream_hex}", self.name)
    }

    /// Where a frame travelling in `direction` is published.
    fn for_frame(&self, direction: Direction, stream_hex: &str) -> String {
        match direction {
            Direction::BridgeToCli => self.req.clone(),
            Direction::CliToBridge => self.stream(stream_hex),
        }
    }

    fn control(&self, kind: &str, role: &str) -> String {
        format!("test/{}/ctl/{kind}/{role}", self.name)
    }
}

fn role_name(role: Role) -> &'static str {
    match role {
        Role::Bridge => "bridge",
        Role::Cli => "cli",
    }
}

fn peer_role(role: Role) -> Role {
    match role {
        Role::Bridge => Role::Cli,
        Role::Cli => Role::Bridge,
    }
}

async fn run(role: Role, port: u16, name: &str, vectors_path: &str) -> Result<(), Failure> {
    let vectors: Vec<Value> = serde_json::from_str(
        &std::fs::read_to_string(vectors_path)
            .map_err(|error| format!("cannot read {vectors_path}: {error}"))?,
    )
    .map_err(|error| format!("{vectors_path}: {error}"))?;
    let topics = Topics {
        req: format!("t/v1/{name}/g/g1/req"),
        name: name.to_owned(),
    };

    let (sends, receives) = match role {
        Role::Bridge => ("to_cli", "to_bridge"),
        Role::Cli => ("to_bridge", "to_cli"),
    };
    let mut owed: HashMap<Vec<u8>, Value> = vectors
        .iter()
        .filter(|vector| field(vector, "direction") == receives)
        .map(|vector| (frame_bytes(vector), vector.clone()))
        .collect();
    let outbound: Vec<&Value> = vectors
        .iter()
        .filter(|vector| field(vector, "direction") == sends)
        .collect();

    let mut subscriptions = vec![format!("test/{name}/ctl/#")];
    match role {
        Role::Cli => subscriptions.push(topics.req.clone()),
        Role::Bridge => {
            subscriptions.push(topics.stream(LIVE_STREAM_HEX));
            for stream_hex in &inbound_streams(&vectors, receives) {
                subscriptions.push(topics.stream(stream_hex));
            }
        }
    }

    let mut options = MqttOptions::new(
        format!("rust-{}-{name}", role_name(role)),
        "127.0.0.1",
        port,
    );
    options.set_keep_alive(Duration::from_secs(10));
    options.set_max_packet_size(400_000, 400_000);
    let (client, mut eventloop) = AsyncClient::new(options, 512);
    let start_delay = std::env::var("SHARED_BROKER_START_DELAY_MS")
        .ok()
        .and_then(|ms| ms.parse().ok())
        .map(Duration::from_millis);
    // Subscribing is driven by the event loop below; the control subscription goes
    // first and the rest follow after the optional delay, so the peer's `ready` can
    // arrive while the data subscriptions are still missing.
    client
        .subscribe(&subscriptions[0], QoS::AtLeastOnce)
        .await
        .map_err(|error| error.to_string())?;

    let started = Instant::now();
    let mut ticker = tokio::time::interval(TICK);
    let mut scheduler = Scheduler::new(role);
    let mut live_receiver: Receiver<Frame> = Receiver::new();
    let mut live_body = Vec::new();
    let mut live_complete = false;
    let mut subacks = 0;
    let mut data_subscribed = false;
    let mut peer_ready = false;
    let mut peer_done = false;
    let mut exchange_started = false;
    let mut pubacks = 0;
    let published = std::cell::Cell::new(0usize);
    let mut sent_done = false;
    // Forces the peer's `done` to arrive first, the order that exposes an exit before flush.
    let done_last = std::env::var_os("SHARED_BROKER_DONE_LAST").is_some();
    let mut sent_end = false;
    let mut sent_ready = false;
    let mut last_ready = Duration::ZERO;

    let publish = |client: &AsyncClient, topic: String, payload: Vec<u8>| -> Result<(), Failure> {
        published.set(published.get() + 1);
        client
            .try_publish(topic, QoS::AtLeastOnce, false, payload)
            .map_err(|error| format!("publish failed: {error}"))
    };

    loop {
        if started.elapsed() > DEADLINE {
            return Err(format!(
                "timed out: {} golden frames still owed, live stream complete: {live_complete}, peer ready: {peer_ready}",
                owed.len()
            ));
        }
        tokio::select! {
            event = eventloop.poll() => {
                let event = event.map_err(|error| format!("broker connection failed: {error}"))?;
                match event {
                    Event::Incoming(Packet::SubAck(_)) => subacks += 1,
                    Event::Incoming(Packet::PubAck(_)) => pubacks += 1,
                    Event::Incoming(Packet::Publish(message)) => {
                        let bytes = message.payload.to_vec();
                        if message.topic.starts_with("test/") {
                            if message.topic.ends_with(&format!("ready/{}", role_name(peer_role(role)))) {
                                if !peer_ready && subacks == subscriptions.len() {
                                    // The peer may have missed our earlier markers.
                                    publish(&client, topics.control("ready", role_name(role)), vec![])?;
                                }
                                peer_ready = true;
                            }
                            if message.topic.ends_with(&format!("done/{}", role_name(peer_role(role)))) {
                                peer_done = true;
                            }
                            continue;
                        }
                        if bytes.len() < HEADER_LEN {
                            return Err(format!("runt publish on {}", message.topic));
                        }
                        if bytes[2..10] == LIVE_STREAM.0 {
                            let frame = Frame::decode(&bytes).map_err(|error| error.to_string())?;
                            let now = started.elapsed();
                            match frame.kind {
                                FrameType::Ack => {
                                    let acked = parse_ack_payload(&frame.payload).ok_or("bad ack")?;
                                    scheduler.on_ack(LIVE_STREAM, acked);
                                }
                                kind if kind.is_sequenced() => {
                                    let arrival = live_receiver
                                        .accept(frame.seq, frame, now)
                                        .map_err(|error| error.to_string())?;
                                    if let Arrival::Delivered(frames) = arrival {
                                        for frame in frames {
                                            absorb_live_frame(role, &frame, &mut live_body, &mut live_complete)?;
                                        }
                                    }
                                }
                                _ => {}
                            }
                        } else {
                            let vector = owed.remove(&bytes).ok_or_else(|| {
                                format!(
                                    "unexpected frame {} on {}",
                                    hex_encode(&bytes[..HEADER_LEN]),
                                    message.topic
                                )
                            })?;
                            check_golden(&vector, &bytes)?;
                        }
                    }
                    _ => {}
                }
            }
            _ = ticker.tick() => {
                let now = started.elapsed();
                if !data_subscribed && subacks >= 1 && now >= start_delay.unwrap_or_default() {
                    data_subscribed = true;
                    for filter in &subscriptions[1..] {
                        client
                            .try_subscribe(filter, QoS::AtLeastOnce)
                            .map_err(|error| error.to_string())?;
                    }
                }
                let ready_to_exchange = subacks == subscriptions.len();
                let resend_due = !peer_ready && now - last_ready >= Duration::from_millis(100);
                if ready_to_exchange && (!sent_ready || resend_due) {
                    sent_ready = true;
                    publish(&client, topics.control("ready", role_name(role)), vec![])?;
                    last_ready = now;
                }
                if peer_ready && ready_to_exchange && !exchange_started {
                    exchange_started = true;
                    for vector in &outbound {
                        let bytes = frame_bytes(vector);
                        let direction = if field(vector, "direction") == "to_cli" {
                            Direction::BridgeToCli
                        } else {
                            Direction::CliToBridge
                        };
                        publish(&client, topics.for_frame(direction, field(vector, "stream_id_hex")), bytes)?;
                    }
                    scheduler.open_stream(LIVE_STREAM);
                    scheduler.send_head(LIVE_STREAM, rust_head(role)).map_err(|e| e.to_string())?;
                    scheduler.send_data(LIVE_STREAM, &body_pattern(RUST_BODY_LEN), now).map_err(|e| e.to_string())?;
                    scheduler.send_end(LIVE_STREAM).map_err(|e| e.to_string())?;
                }
                if exchange_started {
                    loop {
                        match scheduler.poll(now) {
                            Poll::Frame(frame) => {
                                sent_end |= frame.kind == FrameType::End;
                                let bytes = frame.encode().map_err(|error| error.to_string())?;
                                publish(&client, topics.for_frame(frame.direction, LIVE_STREAM_HEX), bytes)?;
                                    }
                            Poll::WaitUntil(_) | Poll::Idle => break,
                            Poll::SeqExhausted(_) => return Err("seq exhausted".into()),
                        }
                    }
                    live_receiver.check_gap(now).map_err(|error| error.to_string())?;
                    let finished = owed.is_empty()
                        && live_complete
                        && pubacks >= published.get()
                        && sent_end;
                    if finished && !sent_done && (!done_last || peer_done) {
                        sent_done = true;
                        publish(&client, topics.control("done", role_name(role)), vec![])?;
                    }
                    // Exiting earlier can drop `done` still in the client's queue, leaving the peer waiting.
                    if sent_done && peer_done && pubacks >= published.get() {
                        return Ok(());
                    }
                }
            }
        }
    }
}

/// Stream ids of the vectors this side receives; a bridge subscribes to each.
fn inbound_streams(vectors: &[Value], receives: &str) -> Vec<String> {
    let mut streams: Vec<String> = vectors
        .iter()
        .filter(|vector| field(vector, "direction") == receives)
        .map(|vector| field(vector, "stream_id_hex").to_owned())
        .collect();
    streams.sort();
    streams.dedup();
    streams
}

/// Checks the Node side's live frames as they are delivered in order.
fn absorb_live_frame(
    role: Role,
    frame: &Frame,
    body: &mut Vec<u8>,
    complete: &mut bool,
) -> Result<(), Failure> {
    match frame.kind {
        FrameType::ReqHead if role == Role::Cli => {
            let decoded: RequestHead = head::decode(&frame.payload).map_err(|e| e.to_string())?;
            if decoded != node_request_head() {
                return Err(format!("request head differs: {decoded:?}"));
            }
        }
        FrameType::ResHead if role == Role::Bridge => {
            let decoded: ResponseHead = head::decode(&frame.payload).map_err(|e| e.to_string())?;
            if decoded != node_response_head() {
                return Err(format!("response head differs: {decoded:?}"));
            }
        }
        FrameType::Data => body.extend_from_slice(&frame.payload),
        FrameType::End => {
            if *body != body_pattern(NODE_BODY_LEN) {
                return Err(format!("live body differs ({} bytes)", body.len()));
            }
            *complete = true;
        }
        other => return Err(format!("unexpected live frame {other:?}")),
    }
    Ok(())
}
