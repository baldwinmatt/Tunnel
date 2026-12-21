//! Protocol constants from the build spec, sections 3.1 and 4. Both codecs
//! and the CLI take their numbers from here so they cannot drift.

use std::time::Duration;

/// "100 KB" is read as 100 * 1024 bytes, under the 128 KB IoT Core publish limit.
pub const MAX_PAYLOAD: usize = 100 * 1024;

pub const MAX_STREAMS: usize = 8;
pub const MAX_UPLOADS: usize = 2;
/// Streams that may be long-lived (SSE, or older than [`LONG_STREAM_AGE`]); the
/// remaining slots stay free for short requests.
pub const MAX_LONG_STREAMS: usize = 6;
pub const LONG_STREAM_AGE: Duration = Duration::from_secs(15);
pub const MAX_REQUEST_BYTES: usize = 4 * 1024 * 1024;

/// Content frames a sender may have unacknowledged per stream.
pub const SEND_WINDOW: u32 = 4;
/// Out-of-order frames a receiver buffers before failing the stream. Looser
/// than [`SEND_WINDOW`] because the window is only "about 4".
pub const RECEIVE_BUFFER_FRAMES: u32 = 16;

pub const COALESCE_INTERVAL: Duration = Duration::from_millis(20);
pub const PACING_BYTES_PER_SEC: u64 = 400 * 1024;
/// Spacing of 50 publishes per second, the shared pacing budget.
pub const PUBLISH_INTERVAL: Duration = Duration::from_millis(20);

pub const GAP_TIMEOUT: Duration = Duration::from_secs(2);
pub const PING_INTERVAL: Duration = Duration::from_secs(15);
pub const SILENCE_TIMEOUT: Duration = Duration::from_secs(45);
pub const LEASE_TIMEOUT: Duration = Duration::from_secs(45);
pub const REQUEST_COMPLETE_TIMEOUT: Duration = Duration::from_secs(30);
