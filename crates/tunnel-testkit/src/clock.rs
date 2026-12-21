//! A hand-advanced clock for scenarios; nothing here sleeps.

use std::time::Duration;

#[derive(Clone, Debug, Default)]
pub struct FakeClock {
    now: Duration,
}

impl FakeClock {
    pub fn now(&self) -> Duration {
        self.now
    }

    pub fn advance(&mut self, by: Duration) {
        self.now += by;
    }

    /// Moves to `to` unless that is in the past; time never runs backwards.
    pub fn advance_to(&mut self, to: Duration) {
        self.now = self.now.max(to);
    }
}
