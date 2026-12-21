//! Stream and upload admission (spec section 3.1). Pure: the CLI owns the
//! counts and passes them in.

use std::time::Duration;

use thiserror::Error;

use crate::limits::{
    LONG_STREAM_AGE, MAX_LONG_STREAMS, MAX_REQUEST_BYTES, MAX_STREAMS, MAX_UPLOADS,
};

/// Open streams at the moment a new request arrives.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Load {
    pub open: usize,
    pub long: usize,
    pub uploads: usize,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct NewRequest {
    pub event_stream: bool,
    /// Body larger than one frame.
    pub upload: bool,
}

/// Maps to `ERROR busy`, sent before any buffering.
#[derive(Debug, Error, PartialEq, Eq)]
#[error("no capacity for this request")]
pub struct Busy;

#[derive(Debug, Error, PartialEq, Eq)]
#[error("request body of {0} bytes is over the {MAX_REQUEST_BYTES}-byte cap")]
pub struct RequestTooLarge(pub usize);

pub fn admit(load: Load, request: NewRequest) -> Result<(), Busy> {
    let full = load.open >= MAX_STREAMS;
    let no_long_slot = request.event_stream && load.long >= MAX_LONG_STREAMS;
    let no_upload_slot = request.upload && load.uploads >= MAX_UPLOADS;
    if full || no_long_slot || no_upload_slot {
        return Err(Busy);
    }
    Ok(())
}

pub fn check_request_size(body_len: usize) -> Result<(), RequestTooLarge> {
    if body_len > MAX_REQUEST_BYTES {
        return Err(RequestTooLarge(body_len));
    }
    Ok(())
}

/// A stream counts as long once it is an SSE request or has outlived [`LONG_STREAM_AGE`].
pub fn is_long(event_stream: bool, age: Duration) -> bool {
    event_stream || age > LONG_STREAM_AGE
}

/// Whether an `Accept` header value asks for `text/event-stream`.
pub fn accepts_event_stream(accept: &str) -> bool {
    accept.split(',').any(|range| {
        let mut parts = range.split(';');
        let media_type = parts.next().unwrap_or("").trim();
        let refused = parts.any(|param| {
            let param = param.trim();
            let weight = param
                .strip_prefix("q=")
                .or_else(|| param.strip_prefix("Q="));
            weight.is_some_and(|w| w.trim().parse::<f32>() == Ok(0.0))
        });
        media_type.eq_ignore_ascii_case("text/event-stream") && !refused
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHORT: NewRequest = NewRequest {
        event_stream: false,
        upload: false,
    };

    fn load(open: usize, long: usize, uploads: usize) -> Load {
        Load {
            open,
            long,
            uploads,
        }
    }

    #[test]
    fn short_requests_are_admitted_up_to_eight_streams() {
        assert_eq!(admit(load(7, 0, 0), SHORT), Ok(()));
        assert_eq!(admit(load(8, 0, 0), SHORT), Err(Busy));
    }

    #[test]
    fn sse_is_admitted_only_while_fewer_than_six_long_streams_are_open() {
        let sse = NewRequest {
            event_stream: true,
            upload: false,
        };
        assert_eq!(admit(load(5, 5, 0), sse), Ok(()));
        assert_eq!(admit(load(6, 6, 0), sse), Err(Busy));
        assert_eq!(admit(load(6, 6, 0), SHORT), Ok(()));
    }

    #[test]
    fn third_concurrent_upload_is_rejected() {
        let upload = NewRequest {
            event_stream: false,
            upload: true,
        };
        assert_eq!(admit(load(1, 0, 1), upload), Ok(()));
        assert_eq!(admit(load(2, 0, 2), upload), Err(Busy));
        assert_eq!(admit(load(2, 0, 2), SHORT), Ok(()));
    }

    #[test]
    fn request_size_cap_is_four_megabytes_inclusive() {
        assert_eq!(check_request_size(MAX_REQUEST_BYTES), Ok(()));
        assert_eq!(
            check_request_size(MAX_REQUEST_BYTES + 1),
            Err(RequestTooLarge(MAX_REQUEST_BYTES + 1))
        );
    }

    #[test]
    fn stream_is_long_if_sse_or_older_than_fifteen_seconds() {
        assert!(is_long(true, Duration::ZERO));
        assert!(!is_long(false, Duration::from_secs(15)));
        assert!(is_long(false, Duration::from_millis(15_001)));
    }

    #[test]
    fn accept_header_matching_is_case_and_parameter_insensitive() {
        assert!(accepts_event_stream("text/event-stream"));
        assert!(accepts_event_stream("text/html, Text/Event-Stream;q=0.9"));
        assert!(!accepts_event_stream("text/html, */*"));
        assert!(!accepts_event_stream(""));
        assert!(!accepts_event_stream("text/event-stream;q=0"));
        assert!(!accepts_event_stream(
            "text/event-stream; q=0.000, text/html"
        ));
        assert!(accepts_event_stream("text/event-stream;q=0.1"));
    }
}
