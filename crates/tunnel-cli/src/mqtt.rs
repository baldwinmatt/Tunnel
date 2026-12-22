//! MQTT 3.1.1 over a SigV4-presigned websocket to AWS IoT Core: the one
//! production [`Transport`].

use std::collections::VecDeque;
use std::time::{Duration, SystemTime};

use aws_credential_types::provider::{ProvideCredentials, SharedCredentialsProvider};
use aws_credential_types::Credentials;
use aws_sigv4::http_request::{
    sign, SessionTokenMode, SignableBody, SignableRequest, SignatureLocation, SigningSettings,
};
use aws_sigv4::sign::v4;
use rumqttc::{
    AsyncClient, Event as MqttEvent, EventLoop, MqttOptions, Packet, QoS,
    Transport as MqttTransportKind,
};
use thiserror::Error;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tracing::{debug, warn};

use crate::transport::{Connector, Event, Transport, TransportError};

const SIGNING_NAME: &str = "iotdevicegateway";
const URL_VALIDITY: Duration = Duration::from_secs(300);
const KEEP_ALIVE: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const SUBSCRIBE_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_QUEUE: usize = 64;
const INCOMING_QUEUE: usize = 128;
/// Largest packet accepted or sent: a frame is at most 100 KB plus the topic.
const MAX_PACKET_BYTES: usize = 128 * 1024;

#[derive(Debug, Error)]
pub enum PresignError {
    #[error("could not sign the websocket URL: {0}")]
    Signing(String),
}

/// A `wss://<host>/mqtt?...` URL signed for `iotdevicegateway`.
///
/// The signer is asked to leave the session token out of the signature and
/// appends `X-Amz-Security-Token` itself after the signature, which is what
/// IoT Core requires; adding it by hand would duplicate the parameter.
pub fn presign_url(
    host: &str,
    region: &str,
    credentials: &Credentials,
    now: SystemTime,
    scheme: &str,
) -> Result<String, PresignError> {
    let mut settings = SigningSettings::default();
    settings.signature_location = SignatureLocation::QueryParams;
    settings.expires_in = Some(URL_VALIDITY);
    settings.session_token_mode = SessionTokenMode::Exclude;

    let identity = credentials.clone().into();
    let params = v4::SigningParams::builder()
        .identity(&identity)
        .region(region)
        .name(SIGNING_NAME)
        .time(now)
        .settings(settings)
        .build()
        .map_err(|e| PresignError::Signing(e.to_string()))?
        .into();

    let https_url = format!("https://{host}/mqtt");
    let signable = SignableRequest::new(
        "GET",
        https_url.as_str(),
        std::iter::empty(),
        SignableBody::Bytes(&[]),
    )
    .map_err(|e| PresignError::Signing(e.to_string()))?;
    let (instructions, _signature) = sign(signable, &params)
        .map_err(|e| PresignError::Signing(e.to_string()))?
        .into_parts();

    let mut request = http::Request::builder()
        .uri(https_url)
        .body(())
        .map_err(|e| PresignError::Signing(e.to_string()))?;
    instructions.apply_to_request_http1x(&mut request);
    let signed = request.uri().to_string();
    Ok(signed.replacen("https://", &format!("{scheme}://"), 1))
}

pub struct MqttConnector {
    /// `host` or `host:port` of the IoT Core data endpoint; the signed host
    /// must equal the one the socket connects to.
    host: String,
    region: String,
    credentials: SharedCredentialsProvider,
    tls: bool,
}

impl MqttConnector {
    pub fn new(host: String, region: String, credentials: SharedCredentialsProvider) -> Self {
        Self {
            host,
            region,
            credentials,
            tls: true,
        }
    }

    /// Plain `ws://`, for tests against a local listener.
    pub fn without_tls(mut self) -> Self {
        self.tls = false;
        self
    }

    /// Signs at the moment of connecting: every attempt gets its own options,
    /// so a fresh signature per attempt needs no request modifier, and a
    /// signing failure fails the attempt instead of sending an unsigned URL.
    async fn options(&self, client_id: &str) -> Result<MqttOptions, TransportError> {
        let credentials = self
            .credentials
            .provide_credentials()
            .await
            .map_err(|e| TransportError::Connect(format!("no AWS credentials: {e}")))?;
        let scheme = if self.tls { "wss" } else { "ws" };
        let url = presign_url(
            &self.host,
            &self.region,
            &credentials,
            SystemTime::now(),
            scheme,
        )
        .map_err(|e| TransportError::Connect(e.to_string()))?;

        let mut options = MqttOptions::new(client_id, url, 443);
        options
            .set_clean_session(true)
            .set_keep_alive(KEEP_ALIVE)
            .set_max_packet_size(MAX_PACKET_BYTES, MAX_PACKET_BYTES);
        if self.tls {
            options.set_transport(MqttTransportKind::wss_with_default_config());
        } else {
            options.set_transport(MqttTransportKind::ws());
        }
        Ok(options)
    }
}

impl Connector for MqttConnector {
    type Transport = MqttTransport;

    async fn connect(&mut self, client_id: &str) -> Result<MqttTransport, TransportError> {
        let (client, mut event_loop) =
            AsyncClient::new(self.options(client_id).await?, REQUEST_QUEUE);
        timeout(CONNECT_TIMEOUT, wait_for_connack(&mut event_loop))
            .await
            .map_err(|_| TransportError::Connect("timed out".to_owned()))??;

        let (events_tx, events) = mpsc::channel(INCOMING_QUEUE);
        let driver = tokio::spawn(drive(event_loop, events_tx));
        Ok(MqttTransport {
            client,
            events,
            ready_events: VecDeque::new(),
            driver,
        })
    }
}

async fn wait_for_connack(event_loop: &mut EventLoop) -> Result<(), TransportError> {
    loop {
        match event_loop.poll().await {
            Ok(MqttEvent::Incoming(Packet::ConnAck(_))) => return Ok(()),
            Ok(_) => {}
            Err(error) => return Err(TransportError::Connect(error.to_string())),
        }
    }
}

enum Driven {
    Message { topic: String, payload: Vec<u8> },
    SubscribeAcknowledged,
    Lost,
}

/// Polls the event loop until it errors. It is never polled again after an
/// error, so rumqttc does not reconnect behind the supervisor's back.
///
/// It never waits on the consumer: publishing queues requests that only this
/// loop drains, so a consumer stuck in `publish` while this waits on it would
/// deadlock. A full queue instead ends the connection (see [`forward`]).
async fn drive(mut event_loop: EventLoop, events: mpsc::Sender<Driven>) {
    loop {
        let driven = match event_loop.poll().await {
            Ok(MqttEvent::Incoming(Packet::Publish(publish))) => Driven::Message {
                topic: publish.topic,
                payload: publish.payload.to_vec(),
            },
            Ok(MqttEvent::Incoming(Packet::SubAck(_))) => Driven::SubscribeAcknowledged,
            Ok(MqttEvent::Incoming(Packet::Disconnect)) => Driven::Lost,
            Ok(_) => continue,
            Err(error) => {
                debug!(%error, "mqtt event loop ended");
                Driven::Lost
            }
        };
        if !forward(&events, driven) {
            return;
        }
    }
}

/// Queues one event for the consumer. Returns false when the loop must stop:
/// the connection is lost, the consumer is gone, or the queue is full. A full
/// queue means the consumer cannot keep up and inbound frames would otherwise
/// be lost silently, so the connection fails and every stream with it; closing
/// the channel is how the consumer learns of it.
fn forward(events: &mpsc::Sender<Driven>, driven: Driven) -> bool {
    if matches!(driven, Driven::Lost) {
        let _ = events.try_send(Driven::Lost);
        return false;
    }
    match events.try_send(driven) {
        Ok(()) => true,
        Err(mpsc::error::TrySendError::Full(_)) => {
            warn!("inbound queue full; dropping the connection");
            false
        }
        Err(mpsc::error::TrySendError::Closed(_)) => false,
    }
}

pub struct MqttTransport {
    client: AsyncClient,
    events: mpsc::Receiver<Driven>,
    /// Messages that arrived while waiting for a `SUBACK`.
    ready_events: VecDeque<Event>,
    driver: JoinHandle<()>,
}

impl Drop for MqttTransport {
    fn drop(&mut self) {
        self.driver.abort();
    }
}

impl Transport for MqttTransport {
    async fn subscribe(&mut self, filter: &str) -> Result<(), TransportError> {
        self.client
            .subscribe(filter, QoS::AtLeastOnce)
            .await
            .map_err(|_| TransportError::Lost)?;
        let acknowledged = async {
            loop {
                match self.events.recv().await {
                    Some(Driven::SubscribeAcknowledged) => return Ok(()),
                    Some(Driven::Message { topic, payload }) => {
                        self.ready_events
                            .push_back(Event::Message { topic, payload });
                    }
                    Some(Driven::Lost) | None => return Err(TransportError::Lost),
                }
            }
        };
        timeout(SUBSCRIBE_TIMEOUT, acknowledged)
            .await
            .map_err(|_| TransportError::Lost)?
    }

    async fn publish(&mut self, topic: &str, payload: Vec<u8>) -> Result<(), TransportError> {
        self.client
            .publish(topic, QoS::AtLeastOnce, false, payload)
            .await
            .map_err(|_| TransportError::Lost)
    }

    async fn next_event(&mut self) -> Event {
        if let Some(event) = self.ready_events.pop_front() {
            return event;
        }
        loop {
            match self.events.recv().await {
                Some(Driven::Message { topic, payload }) => {
                    return Event::Message { topic, payload }
                }
                Some(Driven::SubscribeAcknowledged) => {}
                Some(Driven::Lost) | None => return Event::Lost,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tunnel_proto::limits::{MAX_STREAMS, MAX_UPLOADS, SEND_WINDOW};

    fn message(n: u8) -> Driven {
        Driven::Message {
            topic: "t".to_owned(),
            payload: vec![n],
        }
    }

    #[tokio::test]
    async fn a_full_inbound_queue_ends_the_connection_without_waiting() {
        let (events_tx, mut events) = mpsc::channel(INCOMING_QUEUE);
        for n in 0..INCOMING_QUEUE {
            assert!(forward(&events_tx, message(n as u8)));
        }
        assert!(
            !forward(&events_tx, message(0)),
            "an event past the queue must not wait"
        );
        drop(events_tx);

        let mut delivered = 0;
        while let Some(Driven::Message { .. }) = events.recv().await {
            delivered += 1;
        }
        assert_eq!(
            delivered, INCOMING_QUEUE,
            "queued events are still delivered, then the channel closes"
        );
    }

    #[tokio::test]
    async fn the_worst_burst_the_admission_caps_allow_fits_with_double_headroom() {
        // Uploads hold a head, a full send window of DATA and END each; the
        // other streams a head and END. Every stream may also have three PINGs
        // (the 45 s lease at one per 15 s) and two ACKs queued behind a slow publish.
        let uploads = MAX_UPLOADS * (1 + SEND_WINDOW as usize + 1);
        let others = (MAX_STREAMS - MAX_UPLOADS) * 2;
        let controls = MAX_STREAMS * (3 + 2);
        let worst = uploads + others + controls;
        assert!(INCOMING_QUEUE >= 2 * worst, "worst case {worst} frames");

        let (events_tx, _events) = mpsc::channel(INCOMING_QUEUE);
        for n in 0..worst {
            assert!(forward(&events_tx, message(n as u8)), "dropped event {n}");
        }
    }

    #[tokio::test]
    async fn loss_is_queued_when_there_is_room_and_stops_the_loop() {
        let (events_tx, mut events) = mpsc::channel(2);
        assert!(!forward(&events_tx, Driven::Lost));
        assert!(matches!(events.recv().await, Some(Driven::Lost)));
    }

    fn credentials(session_token: Option<&str>) -> Credentials {
        Credentials::new(
            "AKIDEXAMPLE",
            "secret-example-key",
            session_token.map(str::to_owned),
            None,
            "test",
        )
    }

    fn query_parameter_names(url: &str) -> Vec<String> {
        let query = url.split_once('?').expect("url has a query").1;
        query
            .split('&')
            .map(|pair| {
                pair.split_once('=')
                    .map_or(pair, |(name, _)| name)
                    .to_owned()
            })
            .collect()
    }

    #[test]
    fn presigned_url_names_the_iot_service_and_region() {
        let url = presign_url(
            "example-ats.iot.example-region-1.amazonaws.com",
            "example-region-1",
            &credentials(None),
            SystemTime::UNIX_EPOCH + Duration::from_secs(1_798_156_800),
            "wss",
        )
        .unwrap();
        assert!(url.starts_with("wss://example-ats.iot.example-region-1.amazonaws.com/mqtt?"));
        assert!(url.contains("X-Amz-Algorithm=AWS4-HMAC-SHA256"));
        assert!(url.contains("%2Fexample-region-1%2Fiotdevicegateway%2Faws4_request"));
        assert!(url.contains("X-Amz-Date=20261225T000000Z"));
        assert!(url.contains("X-Amz-Expires=300"));
        assert!(!url.contains("X-Amz-Security-Token"));
    }

    #[test]
    fn session_token_is_appended_once_after_the_signature() {
        let url = presign_url(
            "example-ats.iot.example-region-1.amazonaws.com",
            "example-region-1",
            &credentials(Some("session-token")),
            SystemTime::UNIX_EPOCH + Duration::from_secs(1_798_156_800),
            "wss",
        )
        .unwrap();
        let names = query_parameter_names(&url);
        let tokens: Vec<_> = names
            .iter()
            .filter(|n| *n == "X-Amz-Security-Token")
            .collect();
        assert_eq!(tokens.len(), 1);
        let signature_at = names.iter().position(|n| n == "X-Amz-Signature").unwrap();
        let token_at = names
            .iter()
            .position(|n| n == "X-Amz-Security-Token")
            .unwrap();
        assert!(token_at > signature_at);
    }

    #[test]
    fn signature_changes_with_time_so_reconnects_need_a_new_one() {
        let sign_at = |seconds| {
            presign_url(
                "example-ats.iot.example-region-1.amazonaws.com",
                "example-region-1",
                &credentials(None),
                SystemTime::UNIX_EPOCH + Duration::from_secs(seconds),
                "wss",
            )
            .unwrap()
        };
        assert_ne!(sign_at(1_798_156_800), sign_at(1_798_156_900));
    }
}
