//! Test rig: an in-memory `Transport` over `tunnel_testkit::broker::FakeBroker`,
//! a stub registry, local Origins and a scripted bridge peer. Test code only,
//! so a plain mutex around the broker is fine here.
#![allow(dead_code)]

pub mod fake_key_store;
pub mod fake_table;
pub mod fake_transport;
pub mod origin;
pub mod registry;
pub mod rig;
