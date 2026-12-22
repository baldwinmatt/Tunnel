use std::sync::{Arc, Mutex};

use tokio::time::Instant;
use tunnel_cli::registry::{ClaimMode, PresenceError, Registry, LEASE};

/// The presence part of a Tunnel item, with the same conditions the DynamoDB
/// implementation writes.
#[derive(Clone, Debug, Default)]
pub struct Item {
    pub generation: Option<String>,
    pub ready: bool,
    pub lease_until: Option<Instant>,
    pub exists: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Write {
    Claim {
        generation: String,
        previous: Option<String>,
    },
    Renew {
        generation: String,
        at: Instant,
    },
}

#[derive(Clone, Default)]
pub struct StubRegistry {
    /// Claims made with `--takeover`.
    pub takeover_claims: Arc<Mutex<usize>>,
    pub item: Arc<Mutex<Item>>,
    pub writes: Arc<Mutex<Vec<Write>>>,
    /// Claims that fail as if the registry were unreachable.
    pub fail_next_claims: Arc<Mutex<usize>>,
    /// Claims that land and then fail as if the response were lost.
    pub land_then_fail_claims: Arc<Mutex<usize>>,
    /// Claims that never return.
    pub hang_claims: Arc<Mutex<bool>>,
    /// Clears that never return.
    pub hang_clears: Arc<Mutex<bool>>,
    /// Generations a clear was attempted for, whether or not the condition held.
    pub clears: Arc<Mutex<Vec<String>>>,
}

impl StubRegistry {
    pub fn generation(&self) -> Option<String> {
        self.item.lock().unwrap().generation.clone()
    }

    pub fn is_ready(&self) -> bool {
        self.item.lock().unwrap().ready
    }

    pub fn renews(&self) -> Vec<(String, Instant)> {
        self.writes
            .lock()
            .unwrap()
            .iter()
            .filter_map(|write| match write {
                Write::Renew { generation, at } => Some((generation.clone(), *at)),
                Write::Claim { .. } => None,
            })
            .collect()
    }

    /// Another CLI takes the name over.
    pub fn take_over(&self, generation: &str) {
        let mut item = self.item.lock().unwrap();
        item.generation = Some(generation.to_owned());
        item.lease_until = Some(Instant::now() + LEASE);
    }

    /// What the lifecycle rule does when a connection drops.
    pub fn clear_presence(&self) {
        let mut item = self.item.lock().unwrap();
        item.generation = None;
        item.ready = false;
        item.lease_until = None;
    }

    pub fn release(&self) {
        *self.item.lock().unwrap() = Item::default();
    }
}

impl Registry for StubRegistry {
    async fn claim(
        &self,
        _name: &str,
        generation: &str,
        mode: ClaimMode<'_>,
    ) -> Result<(), PresenceError> {
        if *self.hang_claims.lock().unwrap() {
            std::future::pending::<()>().await;
        }
        {
            let mut failures = self.fail_next_claims.lock().unwrap();
            if *failures > 0 {
                *failures -= 1;
                return Err(PresenceError::Unavailable("unreachable".to_owned()));
            }
        }
        let mut item = self.item.lock().unwrap();
        if !item.exists {
            return Err(PresenceError::Released);
        }
        let previous = match mode {
            ClaimMode::Continue { previous } => Some(previous),
            ClaimMode::Fresh | ClaimMode::Takeover => None,
        };
        let lease_live = item.lease_until.is_some_and(|until| until > Instant::now());
        let held_by_previous = previous.is_some() && item.generation.as_deref() == previous;
        if mode != ClaimMode::Takeover
            && item.generation.is_some()
            && lease_live
            && !held_by_previous
        {
            return Err(PresenceError::NameInUse {
                state: if item.ready { "ready" } else { "connecting" }.to_owned(),
                lease_remaining_secs: item
                    .lease_until
                    .map_or(0, |until| (until - Instant::now()).as_secs()),
            });
        }
        if mode == ClaimMode::Takeover {
            *self.takeover_claims.lock().unwrap() += 1;
        }
        item.generation = Some(generation.to_owned());
        item.ready = false;
        item.lease_until = Some(Instant::now() + LEASE);
        self.writes.lock().unwrap().push(Write::Claim {
            generation: generation.to_owned(),
            previous: previous.map(str::to_owned),
        });
        let mut lost = self.land_then_fail_claims.lock().unwrap();
        if *lost > 0 {
            *lost -= 1;
            return Err(PresenceError::Unavailable("response lost".to_owned()));
        }
        Ok(())
    }

    async fn renew(&self, _name: &str, generation: &str) -> Result<(), PresenceError> {
        let mut item = self.item.lock().unwrap();
        if !item.exists {
            return Err(PresenceError::Released);
        }
        if item.generation.is_none() {
            return Err(PresenceError::Cleared);
        }
        if item.generation.as_deref() != Some(generation) {
            return Err(PresenceError::Displaced);
        }
        item.ready = true;
        item.lease_until = Some(Instant::now() + LEASE);
        self.writes.lock().unwrap().push(Write::Renew {
            generation: generation.to_owned(),
            at: Instant::now(),
        });
        Ok(())
    }

    async fn clear(&self, _name: &str, generation: &str) -> Result<(), PresenceError> {
        self.clears.lock().unwrap().push(generation.to_owned());
        if *self.hang_clears.lock().unwrap() {
            std::future::pending::<()>().await;
        }
        let mut item = self.item.lock().unwrap();
        if !item.exists {
            return Err(PresenceError::Released);
        }
        if item.generation.as_deref() != Some(generation) {
            return Err(PresenceError::Displaced);
        }
        item.generation = None;
        item.ready = false;
        item.lease_until = None;
        Ok(())
    }
}
