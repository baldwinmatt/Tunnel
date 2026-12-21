//! Contract layer: every vector under `spec/vectors/` must decode and re-encode
//! byte-identically. The vectors come from the TypeScript codec package; when
//! they are absent the tests report that and pass.

use std::path::PathBuf;

use serde_json::Value;
use tunnel_proto::frame::{Direction, Frame, FrameType, StreamId};
use tunnel_proto::head::{self, ErrorBody, RequestHead, ResponseHead};

fn vector_file(name: &str) -> Option<Vec<Value>> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../spec/vectors")
        .join(name);
    let Ok(text) = std::fs::read_to_string(&path) else {
        eprintln!("SKIPPED: {} not present", path.display());
        return None;
    };
    let vectors: Value = serde_json::from_str(&text).expect("vector file is JSON");
    Some(vectors.as_array().expect("vector file is an array").clone())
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

fn frame_type(vector: &Value) -> FrameType {
    let wire = match &vector["type"] {
        Value::Number(number) => number.as_u64().expect("type is a small integer") as u8,
        Value::String(name) => match name.to_ascii_uppercase().replace('_', "").as_str() {
            "REQHEAD" => 0x01,
            "RESHEAD" => 0x02,
            "DATA" => 0x03,
            "END" => 0x04,
            "CANCEL" => 0x05,
            "ACK" => 0x06,
            "PING" => 0x07,
            "ERROR" => 0x08,
            other => panic!("unrecognised type name {other}"),
        },
        other => panic!("unrecognised type field {other}"),
    };
    FrameType::from_wire(wire).expect("vector type is a known frame type")
}

fn direction(vector: &Value) -> Direction {
    let cli_to_bridge = match &vector["direction"] {
        Value::Number(number) => number.as_u64() == Some(1),
        Value::String(name) => name.to_ascii_lowercase().starts_with("cli"),
        other => panic!("unrecognised direction field {other}"),
    };
    if cli_to_bridge {
        Direction::CliToBridge
    } else {
        Direction::BridgeToCli
    }
}

#[test]
fn frame_vectors_decode_and_reencode_identically() {
    let Some(vectors) = vector_file("frames.json") else {
        return;
    };
    for vector in vectors {
        let name = text(&vector, "name");
        let Some(bytes_hex) = vector["bytes_hex"].as_str() else {
            eprintln!("SKIPPED {name}: bytes_hex is not inline hex (repeat rule)");
            continue;
        };
        let bytes = hex_decode(bytes_hex);

        let frame = Frame::decode(&bytes).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(frame.kind, frame_type(&vector), "{name}: type");
        assert_eq!(frame.direction, direction(&vector), "{name}: direction");
        let stream_id: [u8; 8] = hex_decode(text(&vector, "stream_id_hex"))
            .try_into()
            .expect("stream_id_hex is 8 bytes");
        assert_eq!(frame.stream_id, StreamId(stream_id), "{name}: stream_id");
        assert_eq!(
            u64::from(frame.seq),
            vector["seq"].as_u64().unwrap(),
            "{name}: seq"
        );
        if let Some(payload_hex) = vector["payload_hex"].as_str() {
            assert_eq!(frame.payload, hex_decode(payload_hex), "{name}: payload");
        }
        assert_eq!(frame.encode().unwrap(), bytes, "{name}: re-encode");
    }
}

fn check_head<T>(name: &str, value: &Value, cbor: &[u8])
where
    T: serde::Serialize + serde::de::DeserializeOwned + PartialEq + std::fmt::Debug,
{
    let decoded: T = head::decode(cbor).unwrap_or_else(|e| panic!("{name}: {e}"));
    assert_eq!(
        &serde_json::to_value(&decoded).unwrap(),
        value,
        "{name}: decoded value"
    );
    let reencoded = head::encode(&decoded).unwrap();
    if name.contains("unknown") {
        // Unknown keys are dropped on read, so only the decoded content must survive.
        assert_eq!(
            head::decode::<T>(&reencoded).unwrap_or_else(|e| panic!("{name}: {e}")),
            decoded
        );
    } else {
        assert_eq!(reencoded, cbor, "{name}: re-encode");
    }
}

#[test]
fn head_vectors_decode_and_reencode_identically() {
    let Some(vectors) = vector_file("heads.json") else {
        return;
    };
    for vector in vectors {
        let name = text(&vector, "name");
        let cbor = hex_decode(text(&vector, "cbor_hex"));
        let value = &vector["value"];
        match text(&vector, "kind") {
            "request" => check_head::<RequestHead>(name, value, &cbor),
            "response" => check_head::<ResponseHead>(name, value, &cbor),
            "error" => check_head::<ErrorBody>(name, value, &cbor),
            other => panic!("{name}: unknown head kind {other}"),
        }
    }
}
