use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tunnel_cli::origin::Origin;
use tunnel_cli::report::Reporter;
use tunnel_cli::shutdown::{self, ShutdownTrigger};
use tunnel_cli::supervisor::{Exit, Supervisor, SupervisorError};
use tunnel_cli::timing::Timing;
use tunnel_cli::transport::Event;
use tunnel_proto::frame::{ack_payload, Direction, Frame, FrameType, StreamId};
use tunnel_proto::head::{self, HeaderPairs, RequestHead};
use tunnel_testkit::broker::{BrokerConfig, IotLimits};

use super::fake_transport::{ConnectLog, Endpoint, FakeConnector, Hub};
use super::registry::StubRegistry;

pub const NAME: &str = "demo";

pub fn stream(n: u8) -> StreamId {
    StreamId([n; 8])
}

pub fn pairs(items: &[(&str, &str)]) -> HeaderPairs {
    items
        .iter()
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect()
}

pub fn get(path: &str, query: Option<&str>, headers: &[(&str, &str)]) -> RequestHead {
    RequestHead {
        method: "GET".into(),
        path: path.into(),
        query: query.map(str::to_owned),
        headers: pairs(headers),
    }
}

/// The bridge side of the fake broker, scripted by the test.
pub struct Bridge {
    endpoint: Endpoint,
    registry: StubRegistry,
    next_seq: HashMap<StreamId, u32>,
}

impl Bridge {
    pub fn request_topic(&self) -> String {
        let generation = self.registry.generation().expect("a generation is claimed");
        format!("t/v1/{NAME}/g/{generation}/req")
    }

    pub fn send_raw(&self, bytes: &[u8]) {
        self.endpoint.publish_now(&self.request_topic(), bytes);
    }

    pub fn send_frame(&self, frame: &Frame) {
        self.send_raw(&frame.encode().unwrap());
    }

    fn frame(kind: FrameType, stream: StreamId, seq: u32, payload: Vec<u8>) -> Frame {
        Frame {
            kind,
            direction: Direction::BridgeToCli,
            stream_id: stream,
            seq,
            payload,
        }
    }

    fn content(&mut self, kind: FrameType, stream: StreamId, payload: Vec<u8>) {
        let seq = self.next_seq.entry(stream).or_default();
        let frame = Self::frame(kind, stream, *seq, payload);
        *seq += 1;
        self.send_frame(&frame);
    }

    pub fn req_head(&mut self, stream: StreamId, head: &RequestHead) {
        self.content(FrameType::ReqHead, stream, head::encode(head).unwrap());
    }

    pub fn data(&mut self, stream: StreamId, bytes: &[u8]) {
        self.content(FrameType::Data, stream, bytes.to_vec());
    }

    pub fn end(&mut self, stream: StreamId) {
        self.content(FrameType::End, stream, Vec::new());
    }

    /// Sends content with an explicit seq, for duplicates and gaps.
    pub fn data_with_seq(&self, stream: StreamId, seq: u32, bytes: &[u8]) {
        self.send_frame(&Self::frame(FrameType::Data, stream, seq, bytes.to_vec()));
    }

    pub fn ack(&self, stream: StreamId, cumulative: u32) {
        self.send_frame(&Self::frame(
            FrameType::Ack,
            stream,
            0,
            ack_payload(cumulative),
        ));
    }

    pub fn ping(&self, stream: StreamId) {
        self.send_frame(&Self::frame(FrameType::Ping, stream, 0, Vec::new()));
    }

    pub fn cancel(&self, stream: StreamId) {
        self.send_frame(&Self::frame(FrameType::Cancel, stream, 0, Vec::new()));
    }

    /// The next frame from the CLI, `PING`s included.
    pub async fn recv_any(&mut self) -> Frame {
        match self.endpoint.recv().await {
            Event::Message { payload, .. } => Frame::decode(&payload).unwrap(),
            Event::Lost => panic!("bridge connection lost"),
        }
    }

    /// The next frame from the CLI, skipping `PING`s.
    pub async fn recv(&mut self) -> Frame {
        loop {
            let frame = self.recv_any().await;
            if frame.kind != FrameType::Ping {
                return frame;
            }
        }
    }

    pub async fn recv_for(&mut self, stream: StreamId) -> Frame {
        loop {
            let frame = self.recv().await;
            if frame.stream_id == stream {
                return frame;
            }
        }
    }

    /// Frames that arrive within `window`, skipping `PING`s.
    pub async fn drain_for(&mut self, window: Duration) -> Vec<Frame> {
        let mut frames = Vec::new();
        while let Ok(frame) = timeout(window, self.recv()).await {
            frames.push(frame);
        }
        frames
    }
}

pub struct Rig {
    pub hub: Hub,
    pub registry: StubRegistry,
    pub bridge: Bridge,
    pub lines: mpsc::Receiver<String>,
    pub connect_log: Arc<Mutex<ConnectLog>>,
    pub fail_next_connects: Arc<Mutex<usize>>,
    pub trigger: ShutdownTrigger,
    pub supervisor: JoinHandle<Result<Exit, SupervisorError>>,
}

impl Rig {
    pub async fn start(origin_port: u16) -> Self {
        let mut rig = Self::start_offline(origin_port).await;
        rig.wait_until_ready().await;
        rig
    }

    /// Without IoT Core's per-connection rate caps, for tests that blast frames.
    pub async fn start_unlimited(origin_port: u16) -> Self {
        let config = BrokerConfig {
            limits: IotLimits::unlimited(),
            ..BrokerConfig::default()
        };
        let mut rig =
            Self::start_offline_with(Origin::new(origin_port), config, Timing::default(), false)
                .await;
        rig.wait_until_ready().await;
        rig
    }

    /// As `tunnel --rewrite-host` would run.
    pub async fn start_rewriting_host(origin_port: u16) -> Self {
        let mut rig = Self::start_offline_with(
            Origin::new(origin_port).rewriting_host(),
            BrokerConfig::default(),
            Timing::default(),
            false,
        )
        .await;
        rig.wait_until_ready().await;
        rig
    }

    pub async fn start_with_timing(origin_port: u16, timing: Timing) -> Self {
        let mut rig = Self::start_offline_with(
            Origin::new(origin_port),
            BrokerConfig::default(),
            timing,
            false,
        )
        .await;
        rig.wait_until_ready().await;
        rig
    }

    pub async fn start_offline(origin_port: u16) -> Self {
        Self::start_offline_with(
            Origin::new(origin_port),
            BrokerConfig::default(),
            Timing::default(),
            false,
        )
        .await
    }

    /// Like `start_offline`, as `tunnel --takeover` would run.
    pub async fn start_offline_takeover(origin_port: u16) -> Self {
        Self::start_offline_with(
            Origin::new(origin_port),
            BrokerConfig::default(),
            Timing::default(),
            true,
        )
        .await
    }

    async fn start_offline_with(
        origin: Origin,
        config: BrokerConfig,
        timing: Timing,
        takeover: bool,
    ) -> Self {
        let hub = Hub::new(config);
        let registry = StubRegistry::default();
        registry.item.lock().unwrap().exists = true;
        let mut bridge_endpoint = hub.endpoint();
        bridge_endpoint.subscribe_now(&format!("t/v1/{NAME}/s/+"));
        let _ = &mut bridge_endpoint;

        let connector = FakeConnector::new(hub.clone());
        let connect_log = connector.log.clone();
        let fail_next_connects = connector.fail_next.clone();
        let (reporter, lines) = Reporter::channel();
        let (trigger, shutdown) = shutdown::channel();
        let supervisor = Supervisor {
            name: NAME.to_owned(),
            takeover,
            connector,
            registry: registry.clone(),
            origin,
            reporter,
            timing,
        };
        Self {
            hub,
            registry: registry.clone(),
            bridge: Bridge {
                endpoint: bridge_endpoint,
                registry,
                next_seq: HashMap::new(),
            },
            lines,
            connect_log,
            fail_next_connects,
            trigger,
            supervisor: tokio::spawn(supervisor.run(shutdown)),
        }
    }

    pub async fn wait_until_ready(&mut self) {
        while !self.registry.is_ready() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }

    pub fn drain_lines(&mut self) -> Vec<String> {
        let mut lines = Vec::new();
        while let Ok(line) = self.lines.try_recv() {
            lines.push(line);
        }
        lines
    }
}

/// Advances the paused clock in small steps so tasks woken by each step run
/// before the next one.
pub async fn advance(total: Duration) {
    let step = Duration::from_millis(250);
    let mut elapsed = Duration::ZERO;
    while elapsed < total {
        let next = step.min(total - elapsed);
        tokio::time::advance(next).await;
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
        elapsed += next;
    }
}
