//! The clock the protocol timers run on. A real run uses the spec's numbers.
//! Tests that cross a process boundary cannot pause time, so they speed it up:
//! every protocol duration shrinks by the same factor, and pacing and gap
//! detection see the same stretched clock.

use std::time::Duration;

/// A Tunnel connection lives at most 24 h (the SigV4 cap on the presigned URL).
const REFRESH_WHEN_IDLE_AFTER: Duration = Duration::from_secs(23 * 60 * 60);
const REFRESH_AT_LATEST: Duration = Duration::from_secs(23 * 60 * 60 + 30 * 60);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Timing {
    speedup: u32,
    /// Age at which a connection with no open streams is replaced.
    refresh_when_idle_after: Duration,
    /// Age at which a connection is replaced even with streams open.
    refresh_at_latest: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self::accelerated(1)
    }
}

impl Timing {
    /// Protocol time runs `speedup` times faster than the wall clock.
    ///
    /// # Panics
    /// When `speedup` is zero.
    pub fn accelerated(speedup: u32) -> Self {
        assert!(speedup >= 1, "protocol time cannot stand still");
        Self {
            speedup,
            refresh_when_idle_after: REFRESH_WHEN_IDLE_AFTER,
            refresh_at_latest: REFRESH_AT_LATEST,
        }
    }

    /// Replaces the connection once it is `when_idle_after` old and has no
    /// open streams, and at `at_latest` whatever is open.
    pub fn with_refresh_schedule(self, when_idle_after: Duration, at_latest: Duration) -> Self {
        Self {
            refresh_when_idle_after: when_idle_after,
            refresh_at_latest: at_latest,
            ..self
        }
    }

    /// How long to wait on the wall clock for `protocol` time to pass.
    pub fn wall(&self, protocol: Duration) -> Duration {
        protocol / self.speedup
    }

    /// How much protocol time `wall` of real time amounts to.
    pub fn protocol(&self, wall: Duration) -> Duration {
        wall.saturating_mul(self.speedup)
    }

    /// Whether a connection of `age` should be replaced now.
    pub fn refresh_due(&self, age: Duration, open_streams: usize) -> bool {
        age >= self.refresh_at_latest || (age >= self.refresh_when_idle_after && open_streams == 0)
    }

    /// The age at which `refresh_due` can next change without a stream
    /// finishing, or `None` once only a stream finishing can matter.
    pub fn next_refresh_check(&self, age: Duration) -> Option<Duration> {
        [self.refresh_when_idle_after, self.refresh_at_latest]
            .into_iter()
            .find(|milestone| *milestone > age)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: Duration = Duration::from_secs(3600);

    #[test]
    fn real_timing_refreshes_when_idle_after_23_hours_and_at_the_latest_at_23_and_a_half() {
        let timing = Timing::default();
        assert!(!timing.refresh_due(HOUR * 23 - Duration::from_secs(1), 0));
        assert!(timing.refresh_due(HOUR * 23, 0));
        assert!(!timing.refresh_due(HOUR * 23, 1));
        assert!(!timing.refresh_due(HOUR * 23 + Duration::from_secs(29 * 60), 3));
        assert!(timing.refresh_due(HOUR * 23 + Duration::from_secs(30 * 60), 3));
    }

    #[test]
    fn checks_are_scheduled_at_each_milestone_in_turn() {
        let timing = Timing::default();
        assert_eq!(timing.next_refresh_check(Duration::ZERO), Some(HOUR * 23));
        assert_eq!(
            timing.next_refresh_check(HOUR * 23),
            Some(HOUR * 23 + Duration::from_secs(1800))
        );
        assert_eq!(timing.next_refresh_check(HOUR * 24), None);
    }

    #[test]
    fn speedup_shrinks_waits_and_stretches_measured_time() {
        let timing = Timing::accelerated(20);
        assert_eq!(
            timing.wall(Duration::from_secs(45)),
            Duration::from_millis(2250)
        );
        assert_eq!(
            timing.protocol(Duration::from_millis(500)),
            Duration::from_secs(10)
        );
    }
}
