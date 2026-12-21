//! In-memory MQTT broker for protocol scenarios.
//!
//! Models what the Tunnel protocol depends on: per-connection IoT Core caps,
//! topic routing with `+` and `#` filters, and a seeded fault layer between
//! publish and delivery. There is no QoS, session or retained-message model.
//! Deliveries are held until the caller asks for those due by a given time.
//!
//! Randomness is drawn in a fixed order, four draws per delivery whatever the
//! configured rates, so one seed reproduces one run and changing a single rate
//! does not shift the draws behind it.

use std::collections::VecDeque;
use std::time::Duration;

use crate::rng::SplitMix64;

const RATE_WINDOW: Duration = Duration::from_secs(1);

/// AWS IoT Core's per-connection quotas.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IotLimits {
    /// A larger publish makes IoT Core close the connection.
    pub max_publish_bytes: usize,
    /// Publishes above this rate in any sliding second are silently dropped.
    pub max_publishes_per_sec: u32,
    /// Bytes above this rate in any sliding second are silently dropped.
    pub max_bytes_per_sec: u64,
}

impl Default for IotLimits {
    fn default() -> Self {
        Self {
            max_publish_bytes: 128 * 1024,
            max_publishes_per_sec: 100,
            max_bytes_per_sec: 512 * 1024,
        }
    }
}

impl IotLimits {
    /// For tests of the fault layer alone.
    pub fn unlimited() -> Self {
        Self {
            max_publish_bytes: usize::MAX,
            max_publishes_per_sec: u32::MAX,
            max_bytes_per_sec: u64::MAX,
        }
    }
}

/// Faults applied independently to each delivery. Rates are probabilities in
/// 0.0 to 1.0.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Faults {
    pub drop_rate: f64,
    /// The copy is delivered right after the original.
    pub duplicate_rate: f64,
    /// A reordered delivery is held back by `reorder_delay` on top of its
    /// normal delay, so later publishes overtake it.
    pub reorder_rate: f64,
    pub reorder_delay: Duration,
    /// Every delivery is delayed by a uniform draw from this range.
    pub delay_min: Duration,
    pub delay_max: Duration,
}

#[derive(Clone, Debug, Default)]
pub struct BrokerConfig {
    pub seed: u64,
    pub limits: IotLimits,
    /// Applies to every topic that no rule from [`FakeBroker::set_faults_for`] matches.
    pub faults: Faults,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ConnectionId(pub u32);

/// What the broker did with a publish. A real publisher sees `Accepted` for
/// the two silent drops too; the distinction is for test assertions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PublishOutcome {
    Accepted,
    DroppedByRate,
    DroppedByBytes,
    /// Over the per-publish size limit; the connection is closed.
    TooLarge,
    NotConnected,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Delivery {
    pub connection: ConnectionId,
    pub topic: String,
    pub payload: Vec<u8>,
    pub due: Duration,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BrokerStats {
    pub published: u64,
    pub delivered: u64,
    pub dropped_by_rate: u64,
    pub dropped_by_bytes: u64,
    pub too_large: u64,
    pub dropped_by_fault: u64,
    pub duplicated: u64,
    pub reordered: u64,
    /// Deliveries that fell due after their connection was cut.
    pub dropped_by_cut: u64,
}

struct Connection {
    subscriptions: Vec<String>,
    cut_at: Option<Duration>,
    /// Accepted publishes inside the sliding second: (time, bytes).
    window: VecDeque<(Duration, usize)>,
}

struct Pending {
    order: u64,
    delivery: Delivery,
}

pub struct FakeBroker {
    limits: IotLimits,
    default_faults: Faults,
    fault_rules: Vec<(String, Faults)>,
    rng: SplitMix64,
    connections: Vec<Connection>,
    pending: Vec<Pending>,
    next_order: u64,
    stats: BrokerStats,
}

impl FakeBroker {
    pub fn new(config: BrokerConfig) -> Self {
        Self {
            limits: config.limits,
            default_faults: config.faults,
            fault_rules: Vec::new(),
            rng: SplitMix64::new(config.seed),
            connections: Vec::new(),
            pending: Vec::new(),
            next_order: 0,
            stats: BrokerStats::default(),
        }
    }

    pub fn connect(&mut self) -> ConnectionId {
        self.connections.push(Connection {
            subscriptions: Vec::new(),
            cut_at: None,
            window: VecDeque::new(),
        });
        ConnectionId(self.connections.len() as u32 - 1)
    }

    pub fn subscribe(&mut self, connection: ConnectionId, filter: &str) {
        self.connection_mut(connection)
            .subscriptions
            .push(filter.to_owned());
    }

    /// Faults for topics matching `filter`, overriding the default. The first
    /// matching rule wins.
    pub fn set_faults_for(&mut self, filter: &str, faults: Faults) {
        self.fault_rules.push((filter.to_owned(), faults));
    }

    /// Closes the connection at `at`: it publishes nothing from then on and
    /// receives nothing due from then on.
    pub fn cut_at(&mut self, connection: ConnectionId, at: Duration) {
        self.connection_mut(connection).cut_at = Some(at);
    }

    pub fn is_connected(&self, connection: ConnectionId, now: Duration) -> bool {
        self.connections[connection.0 as usize]
            .cut_at
            .is_none_or(|cut| now < cut)
    }

    pub fn publish(
        &mut self,
        publisher: ConnectionId,
        topic: &str,
        payload: &[u8],
        now: Duration,
    ) -> PublishOutcome {
        if !self.is_connected(publisher, now) {
            return PublishOutcome::NotConnected;
        }
        if payload.len() > self.limits.max_publish_bytes {
            self.stats.too_large += 1;
            self.connection_mut(publisher).cut_at = Some(now);
            return PublishOutcome::TooLarge;
        }
        if let Some(refusal) = self.charge_publisher(publisher, payload.len(), now) {
            return refusal;
        }
        self.stats.published += 1;
        self.fan_out(topic, payload, now);
        PublishOutcome::Accepted
    }

    /// Removes and returns every delivery due at or before `now`, earliest
    /// first, with equal times in publish order.
    pub fn take_due(&mut self, now: Duration) -> Vec<Delivery> {
        let (mut due, waiting): (Vec<Pending>, Vec<Pending>) = std::mem::take(&mut self.pending)
            .into_iter()
            .partition(|pending| pending.delivery.due <= now);
        self.pending = waiting;
        due.sort_by_key(|pending| (pending.delivery.due, pending.order));

        let mut delivered = Vec::new();
        for pending in due {
            let connection = &self.connections[pending.delivery.connection.0 as usize];
            if connection
                .cut_at
                .is_some_and(|cut| pending.delivery.due >= cut)
            {
                self.stats.dropped_by_cut += 1;
                continue;
            }
            self.stats.delivered += 1;
            delivered.push(pending.delivery);
        }
        delivered
    }

    /// When the next held delivery falls due, for driving a clock forward.
    pub fn next_due(&self) -> Option<Duration> {
        self.pending
            .iter()
            .map(|pending| pending.delivery.due)
            .min()
    }

    pub fn stats(&self) -> &BrokerStats {
        &self.stats
    }

    fn connection_mut(&mut self, connection: ConnectionId) -> &mut Connection {
        &mut self.connections[connection.0 as usize]
    }

    /// Records the publish against the caps, or says which cap it broke.
    fn charge_publisher(
        &mut self,
        publisher: ConnectionId,
        bytes: usize,
        now: Duration,
    ) -> Option<PublishOutcome> {
        let limits = self.limits.clone();
        let window = &mut self.connections[publisher.0 as usize].window;
        while window
            .front()
            .is_some_and(|(at, _)| *at + RATE_WINDOW <= now)
        {
            window.pop_front();
        }
        if window.len() as u64 >= u64::from(limits.max_publishes_per_sec) {
            self.stats.dropped_by_rate += 1;
            return Some(PublishOutcome::DroppedByRate);
        }
        let windowed_bytes: u64 = window.iter().map(|(_, size)| *size as u64).sum();
        if windowed_bytes + bytes as u64 > limits.max_bytes_per_sec {
            self.stats.dropped_by_bytes += 1;
            return Some(PublishOutcome::DroppedByBytes);
        }
        window.push_back((now, bytes));
        None
    }

    fn fan_out(&mut self, topic: &str, payload: &[u8], now: Duration) {
        let faults = self.faults_for(topic).clone();
        let subscribers: Vec<ConnectionId> = self
            .connections
            .iter()
            .enumerate()
            .filter(|(_, connection)| {
                connection
                    .subscriptions
                    .iter()
                    .any(|filter| topic_matches(filter, topic))
            })
            .map(|(index, _)| ConnectionId(index as u32))
            .collect();

        for subscriber in subscribers {
            let drop_draw = self.rng.next_unit();
            let duplicate_draw = self.rng.next_unit();
            let reorder_draw = self.rng.next_unit();
            let delay_draw = self.rng.next_u64();

            if drop_draw < faults.drop_rate {
                self.stats.dropped_by_fault += 1;
                continue;
            }
            let mut delay = faults.delay_min + jitter(&faults, delay_draw);
            if reorder_draw < faults.reorder_rate {
                self.stats.reordered += 1;
                delay += faults.reorder_delay;
            }
            let copies = if duplicate_draw < faults.duplicate_rate {
                self.stats.duplicated += 1;
                2
            } else {
                1
            };
            for _ in 0..copies {
                self.pending.push(Pending {
                    order: self.next_order,
                    delivery: Delivery {
                        connection: subscriber,
                        topic: topic.to_owned(),
                        payload: payload.to_vec(),
                        due: now + delay,
                    },
                });
                self.next_order += 1;
            }
        }
    }

    fn faults_for(&self, topic: &str) -> &Faults {
        self.fault_rules
            .iter()
            .find(|(filter, _)| topic_matches(filter, topic))
            .map_or(&self.default_faults, |(_, faults)| faults)
    }
}

fn jitter(faults: &Faults, draw: u64) -> Duration {
    let span_micros = faults
        .delay_max
        .saturating_sub(faults.delay_min)
        .as_micros() as u64;
    Duration::from_micros(draw % (span_micros + 1))
}

/// MQTT filter matching: `+` is one level, a trailing `#` is any remainder.
fn topic_matches(filter: &str, topic: &str) -> bool {
    let mut filter_levels = filter.split('/');
    let mut topic_levels = topic.split('/');
    loop {
        match (filter_levels.next(), topic_levels.next()) {
            (Some("#"), _) => return true,
            (Some("+"), Some(_)) => {}
            (Some(wanted), Some(actual)) if wanted == actual => {}
            (None, None) => return true,
            _ => return false,
        }
    }
}
