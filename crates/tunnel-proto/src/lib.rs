//! Tunnel wire protocol: frames, CBOR heads, sequencing, send scheduling and
//! admission caps. No I/O and no clock; callers inject time.

pub mod frame;
pub mod head;
pub mod limits;
