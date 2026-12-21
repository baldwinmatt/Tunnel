//! The 14-byte-header frame (spec section 4).

use thiserror::Error;

use crate::limits::MAX_PAYLOAD;

pub const HEADER_LEN: usize = 14;
const DIRECTION_BIT: u8 = 0b1;

/// Which end of the tunnel a codec or scheduler runs as.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Bridge,
    Cli,
}

impl Role {
    /// The direction of frames this role sends.
    pub fn sends(self) -> Direction {
        match self {
            Self::Bridge => Direction::BridgeToCli,
            Self::Cli => Direction::CliToBridge,
        }
    }
}

/// Which way a frame travels, carried in flag bit 0.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    BridgeToCli,
    CliToBridge,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameType {
    ReqHead = 0x01,
    ResHead = 0x02,
    Data = 0x03,
    End = 0x04,
    Cancel = 0x05,
    Ack = 0x06,
    Ping = 0x07,
    Error = 0x08,
}

impl FrameType {
    /// Types 0x10 to 0x12 are reserved for WebSocket frames and read as unknown.
    pub fn from_wire(byte: u8) -> Option<Self> {
        match byte {
            0x01 => Some(Self::ReqHead),
            0x02 => Some(Self::ResHead),
            0x03 => Some(Self::Data),
            0x04 => Some(Self::End),
            0x05 => Some(Self::Cancel),
            0x06 => Some(Self::Ack),
            0x07 => Some(Self::Ping),
            0x08 => Some(Self::Error),
            _ => None,
        }
    }

    /// Content frames consume a seq; the rest always carry seq 0.
    pub fn is_sequenced(self) -> bool {
        matches!(self, Self::ReqHead | Self::ResHead | Self::Data | Self::End)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct StreamId(pub [u8; 8]);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Frame {
    pub kind: FrameType,
    pub direction: Direction,
    pub stream_id: StreamId,
    pub seq: u32,
    pub payload: Vec<u8>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum FrameError {
    #[error("frame is {0} bytes, shorter than the {HEADER_LEN}-byte header")]
    Truncated(usize),
    #[error("payload is {0} bytes, over the {MAX_PAYLOAD}-byte limit")]
    PayloadTooLarge(usize),
    /// Receivers ignore these frames rather than failing the stream.
    #[error("unknown frame type {0:#04x}")]
    UnknownType(u8),
}

impl Frame {
    pub fn encode(&self) -> Result<Vec<u8>, FrameError> {
        if self.payload.len() > MAX_PAYLOAD {
            return Err(FrameError::PayloadTooLarge(self.payload.len()));
        }
        let flags = match self.direction {
            Direction::BridgeToCli => 0,
            Direction::CliToBridge => DIRECTION_BIT,
        };
        let mut bytes = Vec::with_capacity(HEADER_LEN + self.payload.len());
        bytes.push(self.kind as u8);
        bytes.push(flags);
        bytes.extend_from_slice(&self.stream_id.0);
        bytes.extend_from_slice(&self.seq.to_be_bytes());
        bytes.extend_from_slice(&self.payload);
        Ok(bytes)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, FrameError> {
        if bytes.len() < HEADER_LEN {
            return Err(FrameError::Truncated(bytes.len()));
        }
        let (header, payload) = bytes.split_at(HEADER_LEN);
        let kind = FrameType::from_wire(header[0]).ok_or(FrameError::UnknownType(header[0]))?;
        if payload.len() > MAX_PAYLOAD {
            return Err(FrameError::PayloadTooLarge(payload.len()));
        }
        let direction = if header[1] & DIRECTION_BIT == 0 {
            Direction::BridgeToCli
        } else {
            Direction::CliToBridge
        };
        let stream_id = StreamId(header[2..10].try_into().expect("slice is 8 bytes"));
        let seq = u32::from_be_bytes(header[10..14].try_into().expect("slice is 4 bytes"));
        Ok(Self {
            kind,
            direction,
            stream_id,
            seq,
            payload: payload.to_vec(),
        })
    }

    /// A receiver drops frames carrying its own role's direction bit.
    pub fn is_addressed_to(&self, receiver: Role) -> bool {
        self.direction != receiver.sends()
    }
}

/// `ACK` payload: the cumulative highest contiguous seq received, big-endian.
pub fn ack_payload(seq: u32) -> Vec<u8> {
    seq.to_be_bytes().to_vec()
}

pub fn parse_ack_payload(payload: &[u8]) -> Option<u32> {
    Some(u32::from_be_bytes(payload.try_into().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_TYPES: [FrameType; 8] = [
        FrameType::ReqHead,
        FrameType::ResHead,
        FrameType::Data,
        FrameType::End,
        FrameType::Cancel,
        FrameType::Ack,
        FrameType::Ping,
        FrameType::Error,
    ];

    fn frame(kind: FrameType, direction: Direction, seq: u32, payload: &[u8]) -> Frame {
        Frame {
            kind,
            direction,
            stream_id: StreamId([1, 2, 3, 4, 5, 6, 7, 8]),
            seq,
            payload: payload.to_vec(),
        }
    }

    #[test]
    fn every_type_round_trips_in_both_directions() {
        for kind in ALL_TYPES {
            for direction in [Direction::BridgeToCli, Direction::CliToBridge] {
                let original = frame(kind, direction, 7, b"payload");
                let decoded = Frame::decode(&original.encode().unwrap()).unwrap();
                assert_eq!(decoded, original);
            }
        }
    }

    #[test]
    fn header_layout_is_exact() {
        let bytes = frame(FrameType::Data, Direction::CliToBridge, 0x0102_0304, b"hi")
            .encode()
            .unwrap();
        assert_eq!(
            bytes,
            [0x03, 0x01, 1, 2, 3, 4, 5, 6, 7, 8, 0x01, 0x02, 0x03, 0x04, b'h', b'i']
        );
    }

    #[test]
    fn direction_bit_is_zero_for_bridge_to_cli() {
        let bytes = frame(FrameType::Ping, Direction::BridgeToCli, 0, b"")
            .encode()
            .unwrap();
        assert_eq!(bytes[1], 0);
    }

    #[test]
    fn reserved_flag_bits_are_ignored_on_read() {
        let mut bytes = frame(FrameType::End, Direction::CliToBridge, 3, b"")
            .encode()
            .unwrap();
        bytes[1] |= 0b1111_1110;
        let decoded = Frame::decode(&bytes).unwrap();
        assert_eq!(decoded.direction, Direction::CliToBridge);
        assert_eq!(decoded.encode().unwrap()[1], 1);
    }

    #[test]
    fn unknown_and_reserved_types_are_reported_for_ignoring() {
        for wire in [0x00, 0x09, 0x10, 0x11, 0x12, 0xff] {
            let mut bytes = frame(FrameType::Ping, Direction::BridgeToCli, 0, b"")
                .encode()
                .unwrap();
            bytes[0] = wire;
            assert_eq!(Frame::decode(&bytes), Err(FrameError::UnknownType(wire)));
        }
    }

    #[test]
    fn payload_at_the_limit_is_accepted_and_over_it_rejected() {
        let at_limit = frame(
            FrameType::Data,
            Direction::BridgeToCli,
            1,
            &[0; MAX_PAYLOAD],
        );
        let bytes = at_limit.encode().unwrap();
        assert_eq!(Frame::decode(&bytes).unwrap(), at_limit);

        let over = frame(
            FrameType::Data,
            Direction::BridgeToCli,
            1,
            &[0; MAX_PAYLOAD + 1],
        );
        assert_eq!(
            over.encode(),
            Err(FrameError::PayloadTooLarge(MAX_PAYLOAD + 1))
        );
        let mut oversized_wire = bytes;
        oversized_wire.push(0);
        assert_eq!(
            Frame::decode(&oversized_wire),
            Err(FrameError::PayloadTooLarge(MAX_PAYLOAD + 1))
        );
    }

    #[test]
    fn truncated_header_is_rejected() {
        assert_eq!(
            Frame::decode(&[0x03; HEADER_LEN - 1]),
            Err(FrameError::Truncated(HEADER_LEN - 1))
        );
    }

    #[test]
    fn frames_with_own_direction_bit_are_not_addressed_to_the_receiver() {
        let from_cli = frame(FrameType::Ack, Direction::CliToBridge, 0, b"");
        assert!(from_cli.is_addressed_to(Role::Bridge));
        assert!(!from_cli.is_addressed_to(Role::Cli));
    }

    #[test]
    fn only_content_frames_are_sequenced() {
        let sequenced: Vec<_> = ALL_TYPES.into_iter().filter(|k| k.is_sequenced()).collect();
        assert_eq!(
            sequenced,
            [
                FrameType::ReqHead,
                FrameType::ResHead,
                FrameType::Data,
                FrameType::End
            ]
        );
    }

    #[test]
    fn ack_payload_is_big_endian_u32() {
        assert_eq!(ack_payload(0x0102_0304), [1, 2, 3, 4]);
        assert_eq!(parse_ack_payload(&[0, 0, 1, 0]), Some(256));
        assert_eq!(parse_ack_payload(&[0, 0, 1]), None);
    }
}
