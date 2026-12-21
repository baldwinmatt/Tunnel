use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{mpsc, Notify};
use tokio::time::Instant;
use tunnel_cli::transport::{Connector, Event, Transport, TransportError};
use tunnel_testkit::broker::{BrokerConfig, ConnectionId, FakeBroker, PublishOutcome};

struct HubState {
    broker: FakeBroker,
    endpoints: HashMap<ConnectionId, mpsc::UnboundedSender<Event>>,
}

/// One fake broker plus the task that delivers what falls due.
#[derive(Clone)]
pub struct Hub {
    state: Arc<Mutex<HubState>>,
    wake: Arc<Notify>,
    start: Instant,
}

impl Hub {
    pub fn new(config: BrokerConfig) -> Self {
        let hub = Self {
            state: Arc::new(Mutex::new(HubState {
                broker: FakeBroker::new(config),
                endpoints: HashMap::new(),
            })),
            wake: Arc::new(Notify::new()),
            start: Instant::now(),
        };
        tokio::spawn(hub.clone().deliver_forever());
        hub
    }

    fn now(&self) -> Duration {
        self.start.elapsed()
    }

    pub fn endpoint(&self) -> Endpoint {
        let (events_tx, events) = mpsc::unbounded_channel();
        let mut state = self.state.lock().unwrap();
        let connection = state.broker.connect();
        state.endpoints.insert(connection, events_tx);
        Endpoint {
            hub: self.clone(),
            connection,
            events,
        }
    }

    pub fn stats(&self) -> tunnel_testkit::broker::BrokerStats {
        self.state.lock().unwrap().broker.stats().clone()
    }

    /// Cuts the connection now and tells its owner.
    pub fn cut(&self, connection: ConnectionId) {
        let mut state = self.state.lock().unwrap();
        let now = self.now();
        state.broker.cut_at(connection, now);
        if let Some(endpoint) = state.endpoints.get(&connection) {
            let _ = endpoint.send(Event::Lost);
        }
    }

    async fn deliver_forever(self) {
        loop {
            let next_due = {
                let mut state = self.state.lock().unwrap();
                for delivery in state.broker.take_due(self.now()) {
                    if let Some(endpoint) = state.endpoints.get(&delivery.connection) {
                        let _ = endpoint.send(Event::Message {
                            topic: delivery.topic,
                            payload: delivery.payload,
                        });
                    }
                }
                state.broker.next_due()
            };
            match next_due {
                Some(due) => {
                    let wait = due.saturating_sub(self.now());
                    tokio::select! {
                        () = tokio::time::sleep(wait) => {}
                        () = self.wake.notified() => {}
                    }
                }
                None => self.wake.notified().await,
            }
        }
    }
}

pub struct Endpoint {
    hub: Hub,
    pub connection: ConnectionId,
    events: mpsc::UnboundedReceiver<Event>,
}

impl Endpoint {
    pub fn subscribe_now(&self, filter: &str) {
        self.hub
            .state
            .lock()
            .unwrap()
            .broker
            .subscribe(self.connection, filter);
    }

    pub fn publish_now(&self, topic: &str, payload: &[u8]) -> PublishOutcome {
        let outcome = {
            let mut state = self.hub.state.lock().unwrap();
            state
                .broker
                .publish(self.connection, topic, payload, self.hub.now())
        };
        self.hub.wake.notify_one();
        outcome
    }

    pub async fn recv(&mut self) -> Event {
        self.events.recv().await.unwrap_or(Event::Lost)
    }
}

pub struct FakeTransport {
    endpoint: Endpoint,
}

impl Transport for FakeTransport {
    async fn subscribe(&mut self, filter: &str) -> Result<(), TransportError> {
        self.endpoint.subscribe_now(filter);
        Ok(())
    }

    async fn publish(&mut self, topic: &str, payload: Vec<u8>) -> Result<(), TransportError> {
        match self.endpoint.publish_now(topic, &payload) {
            PublishOutcome::TooLarge | PublishOutcome::NotConnected => Err(TransportError::Lost),
            _ => Ok(()),
        }
    }

    async fn next_event(&mut self) -> Event {
        self.endpoint.recv().await
    }
}

/// Everything a test wants to know about connection attempts.
#[derive(Default)]
pub struct ConnectLog {
    pub attempts: Vec<(Instant, String)>,
    pub cutters: Vec<ConnectionId>,
}

pub struct FakeConnector {
    pub hub: Hub,
    pub log: Arc<Mutex<ConnectLog>>,
    pub fail_next: Arc<Mutex<usize>>,
}

impl FakeConnector {
    pub fn new(hub: Hub) -> Self {
        Self {
            hub,
            log: Arc::default(),
            fail_next: Arc::default(),
        }
    }
}

impl Connector for FakeConnector {
    type Transport = FakeTransport;

    async fn connect(&mut self, client_id: &str) -> Result<FakeTransport, TransportError> {
        self.log
            .lock()
            .unwrap()
            .attempts
            .push((Instant::now(), client_id.to_owned()));
        {
            let mut failures = self.fail_next.lock().unwrap();
            if *failures > 0 {
                *failures -= 1;
                return Err(TransportError::Connect("refused by test".to_owned()));
            }
        }
        let endpoint = self.hub.endpoint();
        self.log.lock().unwrap().cutters.push(endpoint.connection);
        Ok(FakeTransport { endpoint })
    }
}
