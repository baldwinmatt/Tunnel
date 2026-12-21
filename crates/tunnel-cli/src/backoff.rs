//! Reconnect backoff: 1 s doubling to 30 s, each wait jittered down to as
//! little as half so a fleet of reconnecting CLIs does not move in lockstep.

use std::time::Duration;

const FIRST: Duration = Duration::from_secs(1);
const CEILING: Duration = Duration::from_secs(30);
const SHORTEST_FRACTION: f64 = 0.5;

#[derive(Debug, Default)]
pub struct Backoff {
    attempts: u32,
}

impl Backoff {
    /// `jitter` is a draw in [0, 1): 0 gives the shortest wait, 1 the full base.
    pub fn next_delay(&mut self, jitter: f64) -> Duration {
        let doubled = FIRST.saturating_mul(2u32.saturating_pow(self.attempts));
        self.attempts = self.attempts.saturating_add(1);
        let base = doubled.min(CEILING);
        base.mul_f64(SHORTEST_FRACTION + (1.0 - SHORTEST_FRACTION) * jitter)
    }

    pub fn reset(&mut self) {
        self.attempts = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_jitter_gives_one_two_four_to_thirty_seconds() {
        let mut backoff = Backoff::default();
        let delays: Vec<u64> = (0..8)
            .map(|_| backoff.next_delay(1.0).as_secs())
            .collect();
        assert_eq!(delays, [1, 2, 4, 8, 16, 30, 30, 30]);
    }

    #[test]
    fn jitter_shortens_each_wait_by_at_most_half() {
        let mut backoff = Backoff::default();
        assert_eq!(backoff.next_delay(0.0), Duration::from_millis(500));
        assert_eq!(backoff.next_delay(0.5), Duration::from_millis(1500));
    }

    #[test]
    fn reset_starts_the_schedule_over() {
        let mut backoff = Backoff::default();
        backoff.next_delay(1.0);
        backoff.next_delay(1.0);
        backoff.reset();
        assert_eq!(backoff.next_delay(1.0), Duration::from_secs(1));
    }
}
