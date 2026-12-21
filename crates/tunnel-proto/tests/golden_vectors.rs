//! Contract layer: every vector under `spec/vectors/` must decode and re-encode
//! byte-identically. The vectors come from the TypeScript codec package; when
//! they are absent the tests fail.
//! Other negative cases (truncated, non-UTF-8 head) are in the unit tests.

use std::path::PathBuf;

use serde_json::Value;
use tunnel_proto::frame::{Direction, Frame, FrameError, FrameType, StreamId, HEADER_LEN};
use tunnel_proto::head::{self, ErrorBody, RequestHead, ResponseHead};

fn vector_file(name: &str) -> Vec<Value> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../spec/vectors")
        .join(name);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "golden vectors missing at {}: {e}. They live under spec/ (package P2); \
             this test must not pass without them.",
            path.display()
        )
    });
    let vectors: Value = serde_json::from_str(&text).expect("vector file is JSON");
    vectors.as_array().expect("vector file is an array").clone()
}

fn hex_decode(text: &str) -> Vec<u8> {
    assert!(text.len().is_multiple_of(2), "odd-length hex: {text}");
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).expect("valid hex"))
        .collect()
}

fn text<'a>(vector: &'a Value, field: &str) -> &'a str {
    vector[field]
        .as_str()
        .unwrap_or_else(|| panic!("vector {vector}: `{field}` is not a string"))
}

fn direction(vector: &Value) -> Direction {
    match text(vector, "direction") {
        "to_cli" => Direction::BridgeToCli,
        "to_bridge" => Direction::CliToBridge,
        other => panic!("unrecognised direction {other}"),
    }
}

fn decode_only(vector: &Value) -> bool {
    vector["decode_only"].as_bool().unwrap_or(false)
}

/// Whole-frame bytes, from `bytes_hex` or from `header_hex` plus the repeat rule.
fn frame_bytes(vector: &Value) -> Vec<u8> {
    if let Some(bytes_hex) = vector["bytes_hex"].as_str() {
        return hex_decode(bytes_hex);
    }
    let repeat = &vector["payload_repeat"];
    let byte = hex_decode(repeat["byte_hex"].as_str().expect("byte_hex"));
    let count = repeat["count"].as_u64().expect("count") as usize;
    let mut bytes = hex_decode(text(vector, "header_hex"));
    bytes.extend(byte.repeat(count));
    bytes
}

#[test]
fn frame_vectors_decode_and_reencode_identically() {
    for vector in vector_file("frames.json") {
        let name = text(&vector, "name");
        let bytes = frame_bytes(&vector);
        if let Some(expected) = vector["expect_error"].as_str() {
            assert_eq!(expected, "too_large", "{name}: unrecognised expect_error");
            assert_eq!(
                Frame::decode(&bytes),
                Err(FrameError::PayloadTooLarge(bytes.len() - HEADER_LEN)),
                "{name}"
            );
            continue;
        }
        let wire_type = vector["type"].as_u64().expect("integer type") as u8;
        let seq = vector["seq"].as_u64().expect("seq");
        let stream_id: [u8; 8] = hex_decode(text(&vector, "stream_id_hex"))
            .try_into()
            .expect("stream_id_hex is 8 bytes");

        if FrameType::from_wire(wire_type).is_none() {
            assert_eq!(
                Frame::decode(&bytes),
                Err(FrameError::UnknownType(wire_type)),
                "{name}"
            );
            continue;
        }
        let frame = Frame::decode(&bytes).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(frame.kind as u8, wire_type, "{name}: type");
        assert_eq!(frame.direction, direction(&vector), "{name}: direction");
        assert_eq!(frame.stream_id, StreamId(stream_id), "{name}: stream_id");
        assert_eq!(u64::from(frame.seq), seq, "{name}: seq");
        if let Some(payload_hex) = vector["payload_hex"].as_str() {
            assert_eq!(frame.payload, hex_decode(payload_hex), "{name}: payload");
        }
        if !decode_only(&vector) {
            assert_eq!(frame.encode().unwrap(), bytes, "{name}: re-encode");
        }
    }
}

fn check_head<T>(name: &str, vector: &Value, known_keys: &[&str], cbor: &[u8])
where
    T: serde::Serialize + serde::de::DeserializeOwned,
{
    let decoded: T = head::decode(cbor).unwrap_or_else(|e| panic!("{name}: {e}"));
    let known_fields: serde_json::Map<String, Value> = vector["value"]
        .as_object()
        .expect("value is an object")
        .iter()
        .filter(|(key, _)| known_keys.contains(&key.as_str()))
        .map(|(key, field)| (key.clone(), field.clone()))
        .collect();
    assert_eq!(
        serde_json::to_value(&decoded).unwrap(),
        Value::Object(known_fields),
        "{name}: decoded value"
    );
    if !decode_only(vector) {
        assert_eq!(head::encode(&decoded).unwrap(), cbor, "{name}: re-encode");
    }
}

#[test]
fn head_vectors_decode_and_reencode_identically() {
    for vector in vector_file("heads.json") {
        let name = text(&vector, "name");
        let cbor = hex_decode(text(&vector, "cbor_hex"));
        match text(&vector, "kind") {
            "request" => check_head::<RequestHead>(
                name,
                &vector,
                &["method", "path", "query", "headers"],
                &cbor,
            ),
            "response" => check_head::<ResponseHead>(name, &vector, &["status", "headers"], &cbor),
            "error" => check_head::<ErrorBody>(name, &vector, &["code", "message"], &cbor),
            other => panic!("{name}: unknown head kind {other}"),
        }
    }
}
