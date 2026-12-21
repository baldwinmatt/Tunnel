//! CBOR heads (spec section 4). Each head is a definite-length map with text
//! keys; `headers` is an ordered array of `[name, value]` text pairs, with
//! duplicates kept. Keys are written in struct field order. Readers accept any
//! key order and ignore unknown keys, so heads can gain fields.

use ciborium::{de, ser};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use thiserror::Error;

use crate::limits::MAX_PAYLOAD;

pub type HeaderPairs = Vec<(String, String)>;

/// Field order is the wire order; the vectors lock it in.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestHead {
    pub method: String,
    /// Excludes the query.
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    pub headers: HeaderPairs,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponseHead {
    pub status: u16,
    pub headers: HeaderPairs,
}

/// Peers may send codes this build does not know; they decode as `Other`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "String", into = "String")]
pub enum ErrorCode {
    Busy,
    TooLarge,
    BadHead,
    Timeout,
    Internal,
    Other(String),
}

impl ErrorCode {
    /// Treats an unrecognised code as `internal`, for deciding what to do with it.
    pub fn or_internal(self) -> Self {
        match self {
            Self::Other(_) => Self::Internal,
            known => known,
        }
    }
}

impl From<String> for ErrorCode {
    fn from(code: String) -> Self {
        match code.as_str() {
            "busy" => Self::Busy,
            "too_large" => Self::TooLarge,
            "bad_head" => Self::BadHead,
            "timeout" => Self::Timeout,
            "internal" => Self::Internal,
            _ => Self::Other(code),
        }
    }
}

impl From<ErrorCode> for String {
    fn from(code: ErrorCode) -> Self {
        match code {
            ErrorCode::Busy => "busy".to_owned(),
            ErrorCode::TooLarge => "too_large".to_owned(),
            ErrorCode::BadHead => "bad_head".to_owned(),
            ErrorCode::Timeout => "timeout".to_owned(),
            ErrorCode::Internal => "internal".to_owned(),
            ErrorCode::Other(raw) => raw,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorBody {
    pub code: ErrorCode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum HeadError {
    #[error("head encodes to {0} bytes and does not fit one frame")]
    TooLarge(usize),
    #[error("malformed head: {0}")]
    Malformed(String),
}

/// Both head failures are answered with `bad_head`.
impl From<&HeadError> for ErrorCode {
    fn from(_: &HeadError) -> Self {
        ErrorCode::BadHead
    }
}

impl HeadError {
    /// The Visitor-facing status: 431 for an oversized head, 400 otherwise.
    pub fn http_status(&self) -> u16 {
        match self {
            Self::TooLarge(_) => 431,
            Self::Malformed(_) => 400,
        }
    }
}

pub fn encode<T: Serialize>(head: &T) -> Result<Vec<u8>, HeadError> {
    let mut bytes = Vec::new();
    ser::into_writer(head, &mut bytes).map_err(|e| HeadError::Malformed(e.to_string()))?;
    if bytes.len() > MAX_PAYLOAD {
        return Err(HeadError::TooLarge(bytes.len()));
    }
    Ok(bytes)
}

/// Unknown map keys are ignored so heads can gain fields.
pub fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, HeadError> {
    de::from_reader(bytes).map_err(|e| HeadError::Malformed(e.to_string()))
}

/// Builds a header pair from raw Origin bytes; a non-UTF-8 name or value is `bad_head`.
pub fn header_pair(name: &[u8], value: &[u8]) -> Result<(String, String), HeadError> {
    let text = |bytes: &[u8]| {
        std::str::from_utf8(bytes)
            .map(str::to_owned)
            .map_err(|_| HeadError::Malformed("header is not valid UTF-8".to_owned()))
    };
    Ok((text(name)?, text(value)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pairs(items: &[(&str, &str)]) -> HeaderPairs {
        items
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect()
    }

    fn request() -> RequestHead {
        RequestHead {
            method: "GET".into(),
            path: "/a".into(),
            query: Some("x=1".into()),
            headers: pairs(&[("accept", "*/*"), ("accept", "text/html")]),
        }
    }

    #[test]
    fn request_encodes_as_a_text_key_map_in_field_order() {
        let bytes = encode(&request()).unwrap();
        let expected: Vec<u8> = [
            &[0xa4][..],
            &[0x66],
            b"method",
            &[0x63],
            b"GET",
            &[0x64],
            b"path",
            &[0x62],
            b"/a",
            &[0x65],
            b"query",
            &[0x63],
            b"x=1",
            &[0x67],
            b"headers",
            &[0x82],
            &[0x82, 0x66],
            b"accept",
            &[0x63],
            b"*/*",
            &[0x82, 0x66],
            b"accept",
            &[0x69],
            b"text/html",
        ]
        .concat();
        assert_eq!(bytes, expected);
    }

    #[test]
    fn request_round_trips_keeping_duplicate_headers_in_order() {
        let decoded: RequestHead = decode(&encode(&request()).unwrap()).unwrap();
        assert_eq!(decoded, request());
    }

    #[test]
    fn absent_query_is_omitted_and_reads_back_as_none() {
        let head = RequestHead {
            query: None,
            ..request()
        };
        let bytes = encode(&head).unwrap();
        assert_eq!(bytes[0], 0xa3);
        assert_eq!(decode::<RequestHead>(&bytes).unwrap(), head);
    }

    #[test]
    fn response_round_trips_with_empty_headers_and_non_ascii_values() {
        let empty = ResponseHead {
            status: 204,
            headers: vec![],
        };
        assert_eq!(
            decode::<ResponseHead>(&encode(&empty).unwrap()).unwrap(),
            empty
        );

        let unicode = ResponseHead {
            status: 200,
            headers: pairs(&[("x-name", "żółć ✓")]),
        };
        assert_eq!(
            decode::<ResponseHead>(&encode(&unicode).unwrap()).unwrap(),
            unicode
        );
    }

    #[test]
    fn unknown_keys_are_ignored_on_read() {
        #[derive(Serialize)]
        struct Extended {
            status: u16,
            headers: HeaderPairs,
            upgrade: bool,
        }
        let bytes = encode(&Extended {
            status: 200,
            headers: vec![],
            upgrade: true,
        })
        .unwrap();
        let decoded: ResponseHead = decode(&bytes).unwrap();
        assert_eq!(
            decoded,
            ResponseHead {
                status: 200,
                headers: vec![]
            }
        );
    }

    #[test]
    fn error_body_uses_snake_case_codes_and_optional_message() {
        let body = ErrorBody {
            code: ErrorCode::TooLarge,
            message: None,
        };
        let bytes = encode(&body).unwrap();
        let expected: Vec<u8> = [&[0xa1, 0x64][..], b"code", &[0x69], b"too_large"].concat();
        assert_eq!(bytes, expected);
        assert_eq!(decode::<ErrorBody>(&bytes).unwrap(), body);

        let with_message = ErrorBody {
            code: ErrorCode::Busy,
            message: Some("full".into()),
        };
        assert_eq!(
            decode::<ErrorBody>(&encode(&with_message).unwrap()).unwrap(),
            with_message
        );
    }

    #[test]
    fn unknown_error_code_decodes_and_is_treated_as_internal() {
        let body = ErrorBody {
            code: ErrorCode::Other("rate_limited".into()),
            message: None,
        };
        let decoded: ErrorBody = decode(&encode(&body).unwrap()).unwrap();
        assert_eq!(decoded, body);
        assert_eq!(decoded.code.or_internal(), ErrorCode::Internal);
        assert_eq!(ErrorCode::Busy.or_internal(), ErrorCode::Busy);
    }

    #[test]
    fn every_error_code_has_its_spec_name() {
        let names = [
            (ErrorCode::Busy, "busy"),
            (ErrorCode::TooLarge, "too_large"),
            (ErrorCode::BadHead, "bad_head"),
            (ErrorCode::Timeout, "timeout"),
            (ErrorCode::Internal, "internal"),
        ];
        for (code, name) in names {
            let bytes = encode(&ErrorBody {
                code: code.clone(),
                message: None,
            })
            .unwrap();
            assert!(
                bytes.windows(name.len()).any(|w| w == name.as_bytes()),
                "{name}"
            );
        }
    }

    #[test]
    fn head_that_does_not_fit_one_frame_reports_431() {
        let head = ResponseHead {
            status: 200,
            headers: pairs(&[("x", &"a".repeat(MAX_PAYLOAD))]),
        };
        let err = encode(&head).unwrap_err();
        assert!(matches!(err, HeadError::TooLarge(len) if len > MAX_PAYLOAD));
        assert_eq!(err.http_status(), 431);
        assert_eq!(ErrorCode::from(&err), ErrorCode::BadHead);
    }

    #[test]
    fn malformed_head_reports_400_bad_head() {
        let err = decode::<RequestHead>(&[0xff, 0x00]).unwrap_err();
        assert_eq!(err.http_status(), 400);
        assert_eq!(ErrorCode::from(&err), ErrorCode::BadHead);
    }

    #[test]
    fn non_utf8_header_bytes_are_bad_head() {
        assert!(header_pair(b"x", &[0xff, 0xfe]).is_err());
        assert!(header_pair(&[0xc3], b"v").is_err());
        assert_eq!(header_pair(b"x", b"v").unwrap(), ("x".into(), "v".into()));
    }

    #[test]
    fn non_utf8_text_in_cbor_fails_to_decode() {
        // map(2) {"status": 200, "headers": [["x", <invalid utf-8 text(1) 0xff>]]}
        let mut bytes = vec![0xa2, 0x66];
        bytes.extend_from_slice(b"status");
        bytes.extend_from_slice(&[0x18, 0xc8, 0x67]);
        bytes.extend_from_slice(b"headers");
        bytes.extend_from_slice(&[0x81, 0x82, 0x61, b'x', 0x61, 0xff]);
        let err = decode::<ResponseHead>(&bytes).unwrap_err();
        assert_eq!(ErrorCode::from(&err), ErrorCode::BadHead);
    }
}
