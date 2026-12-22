//! The supervisor (spec section 3.1): owns the reconnect state machine
//! (connecting, online, reconnecting). Every connection attempt starts from a
//! fresh generation, claims it, connects, subscribes, marks the Tunnel ready
//! and then serves until the connection is lost.

use std::time::Duration;

use rand::Rng;
use thiserror::Error;
use tokio::time::{interval, sleep, timeout, MissedTickBehavior};
use tracing::{info, warn};

use crate::backoff::Backoff;
use crate::connection::{Connection, ConnectionEnd};
use crate::origin::Origin;
use crate::registry::{ClaimMode, PresenceError, Registry, HEARTBEAT_INTERVAL};
use crate::report::{ConnectionState, Reporter};
use crate::shutdown::Shutdown;
use crate::timing::Timing;
use crate::transport::{client_id, request_topic, Connector, Transport, TransportError};

#[derive(Debug, PartialEq, Eq)]
pub enum Exit {
    Shutdown,
    Displaced,
    Released,
}

#[derive(Debug, Error)]
pub enum SupervisorError {
    #[error(
        "`{name}` is already online elsewhere (state {state}, lease expires in \
         {lease_remaining_secs} s); stop that CLI, wait for the lease, or pass --takeover"
    )]
    NameInUse {
        name: String,
        state: String,
        lease_remaining_secs: u64,
    },
}

pub struct Supervisor<C, R> {
    pub name: String,
    /// Overwrite whoever holds the name on the first claim only; reconnects
    /// continue this CLI's own generation.
    pub takeover: bool,
    pub connector: C,
    pub registry: R,
    pub origin: Origin,
    pub reporter: Reporter,
    pub timing: Timing,
}

/// A fresh random generation: never a counter, so it cannot repeat after the
/// name is released and claimed again.
pub fn new_generation() -> String {
    let bytes: [u8; 16] = rand::rng().random();
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

enum Attempt {
    Ended(Exit),
    /// The attempt failed before or while serving; reconnect after a backoff.
    Retry {
        was_online: bool,
    },
    /// The connection was retired on schedule and is healthy: claim its
    /// replacement now, with no backoff.
    Refresh,
}

/// Generations this CLI may have written. A claim cut short by Ctrl-C may or
/// may not have landed, so the one in flight is cleared too.
#[derive(Default)]
struct Held {
    confirmed: Option<String>,
    pending: Option<String>,
}

/// How long shutdown waits for the presence clear before leaving it to the
/// lease; Ctrl-C must not hang on an unreachable registry.
const CLEAR_TIMEOUT: Duration = Duration::from_secs(3);

impl<C: Connector, R: Registry> Supervisor<C, R> {
    pub async fn run(mut self, mut shutdown: Shutdown) -> Result<Exit, SupervisorError> {
        let mut held = Held::default();
        let exit = self.serve(&mut held, &mut shutdown).await?;
        if exit == Exit::Shutdown {
            // Best effort: a lost condition or a slow registry leaves the lease to expire.
            for generation in held.confirmed.iter().chain(&held.pending) {
                let _ = timeout(CLEAR_TIMEOUT, self.registry.clear(&self.name, generation)).await;
            }
        }
        Ok(exit)
    }

    async fn serve(
        &mut self,
        held: &mut Held,
        shutdown: &mut Shutdown,
    ) -> Result<Exit, SupervisorError> {
        let mut backoff = Backoff::default();
        self.reporter.state(ConnectionState::Connecting);

        loop {
            let generation = new_generation();
            let attempt = tokio::select! {
                attempt = self.attempt(&generation, held, shutdown.clone()) => attempt?,
                () = shutdown.requested() => return Ok(Exit::Shutdown),
            };
            let was_online = match attempt {
                Attempt::Ended(exit) => return Ok(exit),
                Attempt::Refresh => {
                    backoff.reset();
                    self.reporter.state(ConnectionState::Connecting);
                    continue;
                }
                Attempt::Retry { was_online } => was_online,
            };
            if was_online {
                backoff.reset();
            }
            let retry_in = backoff.next_delay(rand::rng().random());
            self.reporter
                .state(ConnectionState::Reconnecting { retry_in });
            tokio::select! {
                () = sleep(retry_in) => {}
                () = shutdown.requested() => return Ok(Exit::Shutdown),
            }
            self.reporter.state(ConnectionState::Connecting);
        }
    }

    async fn attempt(
        &mut self,
        generation: &str,
        held: &mut Held,
        shutdown: Shutdown,
    ) -> Result<Attempt, SupervisorError> {
        // A claim that was cut short or lost its response may have landed: it
        // must not be refused as someone else's.
        let in_flight = held.pending.replace(generation.to_owned());
        let mode = match (held.confirmed.as_deref(), in_flight.as_deref()) {
            (Some(previous), _) => ClaimMode::Continue { previous },
            (None, _) if self.takeover => ClaimMode::Takeover,
            (None, Some(previous)) => ClaimMode::Continue { previous },
            (None, None) => ClaimMode::Fresh,
        };
        let claim = self.registry.claim(&self.name, generation, mode).await;
        match claim {
            Ok(()) => {
                held.confirmed = held.pending.take();
            }
            Err(PresenceError::NameInUse { .. }) if held.confirmed.is_some() => {
                held.pending = None;
                return Ok(Attempt::Ended(Exit::Displaced));
            }
            Err(PresenceError::NameInUse {
                state,
                lease_remaining_secs,
            }) => {
                held.pending = None;
                return Err(SupervisorError::NameInUse {
                    name: self.name.clone(),
                    state,
                    lease_remaining_secs,
                });
            }
            Err(PresenceError::Released) => {
                held.pending = None;
                return Ok(Attempt::Ended(Exit::Released));
            }
            Err(error) => {
                warn!(%error, "claim failed");
                return Ok(Attempt::Retry { was_online: false });
            }
        }
        let mut transport = match self
            .connector
            .connect(&client_id(&self.name, generation))
            .await
        {
            Ok(transport) => transport,
            Err(error) => {
                warn!(%error, "connect failed");
                return Ok(Attempt::Retry { was_online: false });
            }
        };
        let topic = request_topic(&self.name, generation);
        if let Err(error) = subscribe_and_mark_ready(
            &mut transport,
            &self.registry,
            &self.name,
            &topic,
            generation,
        )
        .await
        {
            return Ok(match error {
                ReadyError::Presence(PresenceError::Displaced) => Attempt::Ended(Exit::Displaced),
                ReadyError::Presence(PresenceError::Released) => Attempt::Ended(Exit::Released),
                other => {
                    warn!(error = %other, "could not become ready");
                    Attempt::Retry { was_online: false }
                }
            });
        }

        self.reporter.state(ConnectionState::Online);
        info!("online");
        let (connection, from_streams) = Connection::new(
            transport,
            self.name.clone(),
            self.origin.clone(),
            self.reporter.clone(),
            self.timing,
        );
        let serving = connection.run(from_streams, shutdown);
        let heartbeats = heartbeat(&self.registry, &self.name, generation);
        tokio::pin!(serving, heartbeats);
        tokio::select! {
            end = &mut serving => Ok(match end {
                ConnectionEnd::Shutdown => Attempt::Ended(Exit::Shutdown),
                ConnectionEnd::Lost => {
                    warn!("connection lost");
                    Attempt::Retry { was_online: true }
                }
                ConnectionEnd::Refresh => {
                    info!("replacing the connection before its credentials expire");
                    Attempt::Refresh
                }
            }),
            end = &mut heartbeats => Ok(match end {
                HeartbeatEnd::Exit(exit) => Attempt::Ended(exit),
                HeartbeatEnd::Cleared => {
                    warn!("the lifecycle rule cleared this presence; claiming again");
                    Attempt::Retry { was_online: true }
                }
            }),
        }
    }
}

#[derive(Debug, Error)]
enum ReadyError {
    #[error(transparent)]
    Transport(#[from] TransportError),
    #[error(transparent)]
    Presence(#[from] PresenceError),
}

async fn subscribe_and_mark_ready<T: Transport>(
    transport: &mut T,
    registry: &impl Registry,
    name: &str,
    topic: &str,
    generation: &str,
) -> Result<(), ReadyError> {
    transport.subscribe(topic).await?;
    registry.renew(name, generation).await?;
    Ok(())
}

enum HeartbeatEnd {
    Exit(Exit),
    /// The item is still there with no generation: the connection dropped and
    /// the lifecycle rule cleared presence, so a fresh claim is in order.
    Cleared,
}

/// Renews the lease every [`HEARTBEAT_INTERVAL`]. Returns only when the
/// registry says this CLI no longer holds the name; a transient failure is
/// retried on the next beat, since the lease outlasts three of them.
async fn heartbeat(registry: &impl Registry, name: &str, generation: &str) -> HeartbeatEnd {
    let mut beats = interval(HEARTBEAT_INTERVAL);
    beats.set_missed_tick_behavior(MissedTickBehavior::Delay);
    beats.reset();
    loop {
        beats.tick().await;
        match registry.renew(name, generation).await {
            Ok(()) => {}
            Err(PresenceError::Displaced) => return HeartbeatEnd::Exit(Exit::Displaced),
            Err(PresenceError::Released) => return HeartbeatEnd::Exit(Exit::Released),
            Err(PresenceError::Cleared) => return HeartbeatEnd::Cleared,
            Err(error) => warn!(%error, "heartbeat failed"),
        }
    }
}
