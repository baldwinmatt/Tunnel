//! Receive-side sequencing. There is no retransmit, so a gap, a late frame or
//! a frame beyond the buffer fails the stream.

use std::collections::BTreeMap;
use std::time::Duration;

use thiserror::Error;

use crate::limits::{GAP_TIMEOUT, RECEIVE_BUFFER_FRAMES};

#[derive(Debug, Error, PartialEq, Eq)]
pub enum SeqError {
    #[error("seq {missing} did not arrive within the gap timeout")]
    GapTimeout { missing: u32 },
    #[error("every seq a u32 can carry has been used")]
    Exhausted,
    #[error("seq {seq} is too far ahead of expected seq {expected}")]
    BeyondBuffer { seq: u32, expected: u32 },
}

#[derive(Debug, PartialEq, Eq)]
pub enum Arrival<T> {
    /// Items now deliverable, in seq order; never empty.
    Delivered(Vec<T>),
    /// Ahead of a gap; held until the missing seq arrives.
    Buffered,
    /// Already delivered or already buffered; dropped.
    Duplicate,
}

/// Orders content frames of one stream in one direction. `now` is a monotonic
/// reading from any epoch the caller keeps consistent.
#[derive(Debug)]
pub struct Receiver<T> {
    /// One past the highest delivered seq; exceeds `u32::MAX` once seqs run out.
    next_expected: u64,
    buffered: BTreeMap<u32, T>,
    gap_opened_at: Option<Duration>,
}

impl<T> Default for Receiver<T> {
    fn default() -> Self {
        Self {
            next_expected: 0,
            buffered: BTreeMap::new(),
            gap_opened_at: None,
        }
    }
}

impl<T> Receiver<T> {
    pub fn new() -> Self {
        Self::default()
    }

    /// The cumulative `ACK` value: highest contiguous seq received, if any.
    pub fn cumulative_ack(&self) -> Option<u32> {
        let highest = self.next_expected.checked_sub(1)?;
        u32::try_from(highest).ok()
    }

    pub fn accept(&mut self, seq: u32, item: T, now: Duration) -> Result<Arrival<T>, SeqError> {
        self.check_gap(now)?;
        if self.next_expected > u64::from(u32::MAX) {
            return Err(SeqError::Exhausted);
        }
        let wire_seq = u64::from(seq);
        if wire_seq < self.next_expected || self.buffered.contains_key(&seq) {
            return Ok(Arrival::Duplicate);
        }
        if wire_seq - self.next_expected >= u64::from(RECEIVE_BUFFER_FRAMES) {
            return Err(SeqError::BeyondBuffer {
                seq,
                expected: self.expected_wire_seq(),
            });
        }
        self.buffered.insert(seq, item);

        let mut delivered = Vec::new();
        while let Some(ready) = self.buffered.remove(&self.expected_wire_seq()) {
            delivered.push(ready);
            self.next_expected += 1;
        }
        if self.buffered.is_empty() {
            self.gap_opened_at = None;
        } else if !delivered.is_empty() || self.gap_opened_at.is_none() {
            self.gap_opened_at = Some(now);
        }

        if delivered.is_empty() {
            Ok(Arrival::Buffered)
        } else {
            Ok(Arrival::Delivered(delivered))
        }
    }

    /// Only called while `next_expected` still fits a u32: a buffered seq above
    /// it, or an arrival being classified, proves there is room.
    fn expected_wire_seq(&self) -> u32 {
        u32::try_from(self.next_expected).unwrap_or(u32::MAX)
    }

    /// Fails once a seq has been missing for [`GAP_TIMEOUT`]. Callers poll this
    /// on their own timer; it is also checked on every arrival.
    pub fn check_gap(&self, now: Duration) -> Result<(), SeqError> {
        match self.gap_opened_at {
            Some(opened) if now.saturating_sub(opened) >= GAP_TIMEOUT => {
                Err(SeqError::GapTimeout {
                    missing: self.expected_wire_seq(),
                })
            }
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: Duration = Duration::ZERO;

    fn ms(millis: u64) -> Duration {
        Duration::from_millis(millis)
    }

    #[test]
    fn in_order_frames_are_delivered_immediately_starting_at_zero() {
        let mut receiver = Receiver::new();
        assert_eq!(receiver.cumulative_ack(), None);
        assert_eq!(
            receiver.accept(0, "head", T0),
            Ok(Arrival::Delivered(vec!["head"]))
        );
        assert_eq!(
            receiver.accept(1, "data", T0),
            Ok(Arrival::Delivered(vec!["data"]))
        );
        assert_eq!(receiver.cumulative_ack(), Some(1));
    }

    #[test]
    fn out_of_order_frame_is_held_until_the_gap_fills() {
        let mut receiver = Receiver::new();
        receiver.accept(0, 'a', T0).unwrap();
        assert_eq!(receiver.accept(2, 'c', T0), Ok(Arrival::Buffered));
        assert_eq!(receiver.cumulative_ack(), Some(0));
        assert_eq!(
            receiver.accept(1, 'b', ms(10)),
            Ok(Arrival::Delivered(vec!['b', 'c']))
        );
        assert_eq!(receiver.cumulative_ack(), Some(2));
    }

    #[test]
    fn repeated_seq_is_a_duplicate_whether_delivered_or_buffered() {
        let mut receiver = Receiver::new();
        receiver.accept(0, 'a', T0).unwrap();
        assert_eq!(receiver.accept(0, 'a', T0), Ok(Arrival::Duplicate));
        receiver.accept(2, 'c', T0).unwrap();
        assert_eq!(receiver.accept(2, 'c', T0), Ok(Arrival::Duplicate));
    }

    #[test]
    fn missing_seq_fails_the_stream_after_the_gap_timeout() {
        let mut receiver = Receiver::new();
        receiver.accept(0, 'a', T0).unwrap();
        receiver.accept(2, 'c', ms(100)).unwrap();
        assert_eq!(receiver.check_gap(ms(2_099)), Ok(()));
        assert_eq!(
            receiver.check_gap(ms(2_100)),
            Err(SeqError::GapTimeout { missing: 1 })
        );
    }

    #[test]
    fn late_arrival_after_the_gap_timeout_still_fails() {
        let mut receiver = Receiver::new();
        receiver.accept(0, 'a', T0).unwrap();
        receiver.accept(2, 'c', T0).unwrap();
        assert_eq!(
            receiver.accept(1, 'b', ms(2_000)),
            Err(SeqError::GapTimeout { missing: 1 })
        );
    }

    #[test]
    fn filling_a_gap_stops_its_timer() {
        let mut receiver = Receiver::new();
        receiver.accept(1, 'b', T0).unwrap();
        receiver.accept(0, 'a', ms(500)).unwrap();
        assert_eq!(receiver.check_gap(ms(60_000)), Ok(()));
    }

    #[test]
    fn a_new_gap_behind_a_filled_one_restarts_the_timer() {
        let mut receiver = Receiver::new();
        receiver.accept(1, 'b', T0).unwrap();
        receiver.accept(3, 'd', ms(100)).unwrap();
        receiver.accept(0, 'a', ms(1_500)).unwrap();
        assert_eq!(receiver.check_gap(ms(3_000)), Ok(()));
        assert_eq!(
            receiver.check_gap(ms(3_500)),
            Err(SeqError::GapTimeout { missing: 2 })
        );
    }

    #[test]
    fn duplicate_does_not_restart_the_gap_timer() {
        let mut receiver = Receiver::new();
        receiver.accept(1, 'b', T0).unwrap();
        receiver.accept(1, 'b', ms(1_900)).unwrap();
        assert_eq!(
            receiver.check_gap(ms(2_000)),
            Err(SeqError::GapTimeout { missing: 0 })
        );
    }

    #[test]
    fn delivering_the_last_u32_seq_then_any_frame_fails_with_exhausted() {
        let mut receiver = Receiver::new();
        receiver.next_expected = u64::from(u32::MAX);
        assert_eq!(
            receiver.accept(u32::MAX, 'z', T0),
            Ok(Arrival::Delivered(vec!['z']))
        );
        assert_eq!(receiver.cumulative_ack(), Some(u32::MAX));
        assert_eq!(receiver.accept(0, 'a', T0), Err(SeqError::Exhausted));
    }

    #[test]
    fn reordering_across_the_u32_boundary_still_delivers() {
        let mut receiver = Receiver::new();
        receiver.next_expected = u64::from(u32::MAX) - 1;
        assert_eq!(receiver.accept(u32::MAX, 'b', T0), Ok(Arrival::Buffered));
        assert_eq!(
            receiver.accept(u32::MAX - 1, 'a', ms(5)),
            Ok(Arrival::Delivered(vec!['a', 'b']))
        );
    }

    #[test]
    fn seq_far_beyond_the_buffer_fails_at_once() {
        let mut receiver: Receiver<char> = Receiver::new();
        assert_eq!(
            receiver.accept(RECEIVE_BUFFER_FRAMES, 'x', T0),
            Err(SeqError::BeyondBuffer {
                seq: RECEIVE_BUFFER_FRAMES,
                expected: 0
            })
        );
        assert!(receiver.accept(RECEIVE_BUFFER_FRAMES - 1, 'x', T0).is_ok());
    }
}
