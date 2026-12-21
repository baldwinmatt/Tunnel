//! The one seam of the CLI (spec section 3.1): publish, subscribe, incoming
//! messages and connection loss. MQTT is the only production binding; tests
//! use an in-memory one.

use std::future::Future;

use thiserror::Error;

#[derive(Debug, PartialEq, Eq)]
pub enum Event {
    Message {
        topic: String,
        payload: Vec<u8>,
    },
    /// The connection is gone. A transport never delivers another event after it.
    Lost,
}

#[derive(Debug, Error)]
pub enum TransportError {
    #[error("connection lost")]
    Lost,
    #[error("could not connect: {0}")]
    Connect(String),
}

pub trait Transport: Send + 'static {
    fn subscribe(
        &mut self,
        filter: &str,
    ) -> impl Future<Output = Result<(), TransportError>> + Send;

    /// Delivery is at least once toward the broker; the caller never retransmits.
    fn publish(
        &mut self,
        topic: &str,
        payload: Vec<u8>,
    ) -> impl Future<Output = Result<(), TransportError>> + Send;

    /// Cancel safe: dropping the future loses no event.
    fn next_event(&mut self) -> impl Future<Output = Event> + Send;
}

/// Opens a fresh connection per attempt, because the client id carries the
/// generation, which changes on every reconnect, and credentials are re-signed.
pub trait Connector: Send {
    type Transport: Transport;

    fn connect(
        &mut self,
        client_id: &str,
    ) -> impl Future<Output = Result<Self::Transport, TransportError>> + Send;
}

pub fn request_topic(name: &str, generation: &str) -> String {
    format!("t/v1/{name}/g/{generation}/req")
}

pub fn stream_topic(name: &str, stream: tunnel_proto::frame::StreamId) -> String {
    let id: String = stream.0.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("t/v1/{name}/s/{id}")
}

pub fn client_id(name: &str, generation: &str) -> String {
    format!("{name}-{generation}")
}
