//! Dev-only test support for Tunnel. [`broker::FakeBroker`] is an in-memory MQTT
//! broker that enforces the IoT Core limits and injects seeded faults. Like
//! `tunnel-proto` it has no clock of its own: every call takes the current
//! time as a monotonic `Duration` from an epoch the caller keeps, so a scenario
//! covering minutes of protocol time runs instantly.

pub mod broker;
pub mod clock;
pub mod rng;
