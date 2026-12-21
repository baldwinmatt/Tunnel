//! Tunnel wire protocol: frames, CBOR heads, sequencing, send scheduling and
//! admission caps. No I/O and no clock; callers inject time.

pub mod admission;
pub mod frame;
pub mod head;
pub mod limits;
pub mod scheduler;
pub mod seq;
