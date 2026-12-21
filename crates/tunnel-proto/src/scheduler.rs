//! Send scheduler for one MQTT connection: assigns seqs, coalesces `DATA`,
//! enforces the per-stream window and shares one pacing budget across streams.
//! Time is injected as a monotonic `Duration` from any epoch the caller keeps.

use std::collections::VecDeque;
use std::time::Duration;

use thiserror::Error;

use crate::frame::{ack_payload, Direction, Frame, FrameType, Role, StreamId, HEADER_LEN};
use crate::limits::{
    COALESCE_INTERVAL, MAX_PAYLOAD, PACING_BYTES_PER_SEC, PUBLISH_INTERVAL, SEND_WINDOW,
};

const MICROS_PER_SEC: u64 = 1_000_000;

#[derive(Debug, PartialEq, Eq)]
pub enum Poll {
    /// Publish this frame now; poll again right away.
    Frame(Frame),
    /// Nothing may be sent before this time; poll again then or on new input.
    WaitUntil(Duration),
    /// Nothing is queued, or everything queued is waiting for an `ACK`.
    Idle,
    /// The stream has used every seq a u32 can carry. It has been closed here;
    /// the caller must fail it.
    SeqExhausted(StreamId),
}

/// A send was addressed to a stream that was never opened or has been closed.
#[derive(Debug, Error, PartialEq, Eq)]
#[error("stream is not open")]
pub struct StreamNotOpen;

struct QueuedContent {
    kind: FrameType,
    payload: Vec<u8>,
}

struct StreamQueue {
    id: StreamId,
    /// Unsequenced frames: never windowed, always ahead of content.
    unsequenced: VecDeque<Frame>,
    content: VecDeque<QueuedContent>,
    /// Bytes from `send_data` not yet cut into frames.
    coalescing: Vec<u8>,
    coalescing_since: Duration,
    /// One past the last seq assigned; exceeds `u32::MAX` once seqs run out.
    next_seq: u64,
    acked: Option<u32>,
}

impl StreamQueue {
    fn new(id: StreamId) -> Self {
        Self {
            id,
            unsequenced: VecDeque::new(),
            content: VecDeque::new(),
            coalescing: Vec::new(),
            coalescing_since: Duration::ZERO,
            next_seq: 0,
            acked: None,
        }
    }

    fn in_flight(&self) -> u64 {
        self.next_seq - self.acked.map_or(0, |acked| u64::from(acked) + 1)
    }

    fn window_open(&self) -> bool {
        self.in_flight() < u64::from(SEND_WINDOW)
    }

    fn cut_full_frames(&mut self) {
        while self.coalescing.len() >= MAX_PAYLOAD {
            let rest = self.coalescing.split_off(MAX_PAYLOAD);
            let payload = std::mem::replace(&mut self.coalescing, rest);
            self.content.push_back(QueuedContent {
                kind: FrameType::Data,
                payload,
            });
        }
    }

    fn cut_remainder(&mut self) {
        self.cut_full_frames();
        if !self.coalescing.is_empty() {
            let payload = std::mem::take(&mut self.coalescing);
            self.content.push_back(QueuedContent {
                kind: FrameType::Data,
                payload,
            });
        }
    }

    fn coalescing_deadline(&self) -> Option<Duration> {
        (!self.coalescing.is_empty()).then(|| self.coalescing_since + COALESCE_INTERVAL)
    }

    fn seqs_exhausted(&self) -> bool {
        self.next_seq > u64::from(u32::MAX) && !self.content.is_empty()
    }

    fn has_small_frame(&self) -> bool {
        !self.unsequenced.is_empty()
            || (self.window_open()
                && self
                    .content
                    .front()
                    .is_some_and(|c| c.kind != FrameType::Data))
    }

    fn has_bulk_frame(&self) -> bool {
        self.window_open()
            && self
                .content
                .front()
                .is_some_and(|c| c.kind == FrameType::Data)
    }

    fn pop_frame(&mut self, direction: Direction) -> Frame {
        if let Some(frame) = self.unsequenced.pop_front() {
            return frame;
        }
        let queued = self
            .content
            .pop_front()
            .expect("caller checked a frame is ready");
        let seq = u32::try_from(self.next_seq).expect("caller checked seqs remain");
        self.next_seq += 1;
        Frame {
            kind: queued.kind,
            direction,
            stream_id: self.id,
            seq,
            payload: queued.payload,
        }
    }
}

pub struct Scheduler {
    role: Role,
    /// Round-robin order is insertion order, resuming after the last stream served.
    streams: Vec<StreamQueue>,
    cursor: usize,
    next_publish_at: Duration,
    /// Byte pacing gates only bulk `DATA`, so small frames overtake it.
    next_bulk_at: Duration,
}

impl Scheduler {
    /// `role` is the side this scheduler sends as.
    pub fn new(role: Role) -> Self {
        Self {
            role,
            streams: Vec::new(),
            cursor: 0,
            next_publish_at: Duration::ZERO,
            next_bulk_at: Duration::ZERO,
        }
    }

    /// Starts tracking a stream. Sends to a stream that is not open are
    /// ignored, so a late `ACK` or `PING` cannot resurrect a finished stream.
    pub fn open_stream(&mut self, stream: StreamId) {
        if !self.streams.iter().any(|q| q.id == stream) {
            self.streams.push(StreamQueue::new(stream));
        }
    }

    /// Queues this role's head: `REQ_HEAD` from the bridge, `RES_HEAD` from the CLI.
    pub fn send_head(
        &mut self,
        stream: StreamId,
        encoded_head: Vec<u8>,
    ) -> Result<(), StreamNotOpen> {
        let kind = match self.role {
            Role::Bridge => FrameType::ReqHead,
            Role::Cli => FrameType::ResHead,
        };
        self.queue_content(stream, kind, encoded_head)
    }

    /// Adds body bytes; they leave as frames of up to 100 KB, held up to
    /// [`COALESCE_INTERVAL`] so small writes share a publish.
    pub fn send_data(
        &mut self,
        stream: StreamId,
        bytes: &[u8],
        now: Duration,
    ) -> Result<(), StreamNotOpen> {
        let queue = self.stream_mut(stream).ok_or(StreamNotOpen)?;
        if queue.coalescing.is_empty() {
            queue.coalescing_since = now;
        }
        queue.coalescing.extend_from_slice(bytes);
        queue.cut_full_frames();
        Ok(())
    }

    pub fn send_end(&mut self, stream: StreamId) -> Result<(), StreamNotOpen> {
        self.queue_content(stream, FrameType::End, Vec::new())
    }

    pub fn send_ack(&mut self, stream: StreamId, cumulative_seq: u32) -> Result<(), StreamNotOpen> {
        self.queue_unsequenced(stream, FrameType::Ack, ack_payload(cumulative_seq))
    }

    pub fn send_ping(&mut self, stream: StreamId) -> Result<(), StreamNotOpen> {
        self.queue_unsequenced(stream, FrameType::Ping, Vec::new())
    }

    pub fn send_error(
        &mut self,
        stream: StreamId,
        encoded_error: Vec<u8>,
    ) -> Result<(), StreamNotOpen> {
        self.queue_unsequenced(stream, FrameType::Error, encoded_error)
    }

    /// Discards everything still queued for the stream: a cancelled stream
    /// has no use for its remaining content.
    pub fn send_cancel(&mut self, stream: StreamId) -> Result<(), StreamNotOpen> {
        let queue = self.stream_mut(stream).ok_or(StreamNotOpen)?;
        queue.content.clear();
        queue.coalescing.clear();
        self.queue_unsequenced(stream, FrameType::Cancel, Vec::new())
    }

    /// Records the peer's cumulative `ACK`, opening the window. Stale or
    /// impossible values (beyond what was sent) are ignored.
    pub fn on_ack(&mut self, stream: StreamId, cumulative_seq: u32) {
        let Some(queue) = self.streams.iter_mut().find(|q| q.id == stream) else {
            return;
        };
        let newer = queue.acked.is_none_or(|acked| cumulative_seq > acked);
        if newer && u64::from(cumulative_seq) < queue.next_seq {
            queue.acked = Some(cumulative_seq);
        }
    }

    /// Forgets the stream and anything still queued for it. The owner of the
    /// stream calls this once the stream has ended, failed or been cancelled
    /// and its last frames (such as `CANCEL`) have been polled out.
    pub fn close_stream(&mut self, stream: StreamId) {
        let Some(position) = self.streams.iter().position(|q| q.id == stream) else {
            return;
        };
        self.streams.remove(position);
        if position < self.cursor {
            self.cursor -= 1;
        }
    }

    pub fn poll(&mut self, now: Duration) -> Poll {
        if let Some(exhausted) = self.streams.iter().find(|q| q.seqs_exhausted()) {
            let id = exhausted.id;
            self.close_stream(id);
            return Poll::SeqExhausted(id);
        }
        for queue in &mut self.streams {
            if queue.coalescing_deadline().is_some_and(|due| due <= now) {
                queue.cut_remainder();
            }
        }

        let small = self.next_stream_where(StreamQueue::has_small_frame);
        let bulk = self.next_stream_where(StreamQueue::has_bulk_frame);
        let bulk_ready_at = self.next_publish_at.max(self.next_bulk_at);

        let chosen = match (small, bulk) {
            (Some(index), _) if now >= self.next_publish_at => Some(index),
            (None, Some(index)) if now >= bulk_ready_at => Some(index),
            _ => None,
        };
        if let Some(index) = chosen {
            return Poll::Frame(self.publish(index, now));
        }

        let wake_times = [
            small.map(|_| self.next_publish_at),
            bulk.map(|_| bulk_ready_at),
            self.streams
                .iter()
                .filter_map(StreamQueue::coalescing_deadline)
                .min(),
        ];
        match wake_times.into_iter().flatten().min() {
            Some(at) => Poll::WaitUntil(at),
            None => Poll::Idle,
        }
    }

    fn publish(&mut self, index: usize, now: Duration) -> Frame {
        let frame = self.streams[index].pop_frame(self.role.sends());
        self.cursor = index + 1;
        self.next_publish_at = now + PUBLISH_INTERVAL;
        let wire_bytes = (HEADER_LEN + frame.payload.len()) as u64;
        let transmit_time =
            Duration::from_micros(wire_bytes * MICROS_PER_SEC / PACING_BYTES_PER_SEC);
        self.next_bulk_at = self.next_bulk_at.max(now) + transmit_time;
        frame
    }

    fn next_stream_where(&self, ready: impl Fn(&StreamQueue) -> bool) -> Option<usize> {
        let count = self.streams.len();
        (0..count)
            .map(|offset| (self.cursor + offset) % count)
            .find(|&index| ready(&self.streams[index]))
    }

    fn stream_mut(&mut self, id: StreamId) -> Option<&mut StreamQueue> {
        self.streams.iter_mut().find(|q| q.id == id)
    }

    fn queue_content(
        &mut self,
        stream: StreamId,
        kind: FrameType,
        payload: Vec<u8>,
    ) -> Result<(), StreamNotOpen> {
        let queue = self.stream_mut(stream).ok_or(StreamNotOpen)?;
        queue.cut_remainder();
        queue.content.push_back(QueuedContent { kind, payload });
        Ok(())
    }

    fn queue_unsequenced(
        &mut self,
        stream: StreamId,
        kind: FrameType,
        payload: Vec<u8>,
    ) -> Result<(), StreamNotOpen> {
        let direction = self.role.sends();
        let queue = self.stream_mut(stream).ok_or(StreamNotOpen)?;
        queue.unsequenced.push_back(Frame {
            kind,
            direction,
            stream_id: stream,
            seq: 0,
            payload,
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLI: Direction = Direction::CliToBridge;
    const A: StreamId = StreamId([1; 8]);
    const B: StreamId = StreamId([2; 8]);
    const C: StreamId = StreamId([3; 8]);

    fn ms(millis: u64) -> Duration {
        Duration::from_millis(millis)
    }

    fn scheduler() -> Scheduler {
        let mut scheduler = Scheduler::new(Role::Cli);
        for stream in [A, B, C] {
            scheduler.open_stream(stream);
        }
        scheduler
    }

    fn expect_frame(poll: Poll) -> Frame {
        match poll {
            Poll::Frame(frame) => frame,
            other => panic!("expected a frame, got {other:?}"),
        }
    }

    /// Polls at each successive allowed time until idle; returns (time, frame) pairs.
    fn drain(scheduler: &mut Scheduler, start: Duration) -> Vec<(Duration, Frame)> {
        let mut now = start;
        let mut sent = Vec::new();
        loop {
            match scheduler.poll(now) {
                Poll::Frame(frame) => sent.push((now, frame)),
                Poll::WaitUntil(at) => now = at,
                Poll::Idle => return sent,
                Poll::SeqExhausted(stream) => panic!("unexpected seq exhaustion on {stream:?}"),
            }
        }
    }

    #[test]
    fn content_seqs_start_at_zero_and_unsequenced_frames_carry_zero() {
        let mut scheduler = scheduler();
        scheduler.send_head(A, vec![0xa0]).unwrap();
        scheduler.send_end(A).unwrap();
        scheduler.send_ping(A).unwrap();
        scheduler.send_ack(A, 5).unwrap();
        let sent: Vec<_> = drain(&mut scheduler, ms(0))
            .into_iter()
            .map(|(_, f)| f)
            .collect();
        let summary: Vec<_> = sent.iter().map(|f| (f.kind, f.seq)).collect();
        assert_eq!(
            summary,
            [
                (FrameType::Ping, 0),
                (FrameType::Ack, 0),
                (FrameType::ResHead, 0),
                (FrameType::End, 1),
            ]
        );
        assert!(sent.iter().all(|f| f.direction == CLI));
    }

    #[test]
    fn bridge_sends_req_head() {
        let mut scheduler = Scheduler::new(Role::Bridge);
        scheduler.open_stream(A);
        scheduler.send_head(A, vec![0xa0]).unwrap();
        assert_eq!(expect_frame(scheduler.poll(ms(0))).kind, FrameType::ReqHead);
    }

    #[test]
    fn small_data_writes_are_held_for_twenty_milliseconds_and_merged() {
        let mut scheduler = scheduler();
        scheduler.send_data(A, b"ab", ms(100)).unwrap();
        scheduler.send_data(A, b"cd", ms(110)).unwrap();
        assert_eq!(scheduler.poll(ms(119)), Poll::WaitUntil(ms(120)));
        let frame = expect_frame(scheduler.poll(ms(120)));
        assert_eq!(
            (frame.kind, frame.payload),
            (FrameType::Data, b"abcd".to_vec())
        );
        assert_eq!(scheduler.poll(ms(120)), Poll::Idle);
    }

    #[test]
    fn end_flushes_pending_data_ahead_of_itself() {
        let mut scheduler = scheduler();
        scheduler.send_data(A, b"tail", ms(0)).unwrap();
        scheduler.send_end(A).unwrap();
        let sent = drain(&mut scheduler, ms(0));
        let kinds: Vec<_> = sent.iter().map(|(_, f)| f.kind).collect();
        assert_eq!(kinds, [FrameType::Data, FrameType::End]);
    }

    #[test]
    fn full_frames_leave_without_waiting_and_are_capped_at_100_kb() {
        let mut scheduler = scheduler();
        scheduler
            .send_data(A, &vec![7; MAX_PAYLOAD * 2 + 10], ms(0))
            .unwrap();
        let first = expect_frame(scheduler.poll(ms(0)));
        assert_eq!(first.payload.len(), MAX_PAYLOAD);
        let rest = drain(&mut scheduler, ms(0));
        let sizes: Vec<_> = rest.iter().map(|(_, f)| f.payload.len()).collect();
        assert_eq!(sizes, [MAX_PAYLOAD, 10]);
    }

    #[test]
    fn bulk_data_is_paced_to_about_400_kb_per_second() {
        let mut scheduler = scheduler();
        scheduler
            .send_data(A, &vec![0; MAX_PAYLOAD * 3], ms(0))
            .unwrap();
        let sent = drain(&mut scheduler, ms(0));
        let times: Vec<_> = sent.iter().map(|(at, _)| *at).collect();
        // 100 KB at 400 KB/s is 250 ms per frame (plus the 14-byte header).
        assert_eq!(times.len(), 3);
        assert_eq!(times[0], ms(0));
        let gap = times[1] - times[0];
        assert!(gap >= ms(250) && gap < ms(251), "{gap:?}");
        assert!(times[2] - times[1] >= ms(250));
    }

    #[test]
    fn publishes_are_spaced_to_at_most_fifty_per_second() {
        let mut scheduler = scheduler();
        for _ in 0..10 {
            scheduler.send_ping(A).unwrap();
        }
        let times: Vec<_> = drain(&mut scheduler, ms(0))
            .iter()
            .map(|(at, _)| *at)
            .collect();
        assert_eq!(times.len(), 10);
        assert!(times.windows(2).all(|pair| pair[1] - pair[0] >= ms(20)));
        assert_eq!(times[9], ms(180));
    }

    #[test]
    fn window_of_four_blocks_content_until_an_ack_arrives() {
        let mut scheduler = scheduler();
        for _ in 0..6 {
            scheduler
                .send_data(A, &vec![0; MAX_PAYLOAD], ms(0))
                .unwrap();
        }
        let first_round = drain(&mut scheduler, ms(0));
        let seqs: Vec<_> = first_round.iter().map(|(_, f)| f.seq).collect();
        assert_eq!(seqs, [0, 1, 2, 3]);
        assert_eq!(scheduler.poll(ms(10_000)), Poll::Idle);

        scheduler.on_ack(A, 1);
        let second_round = drain(&mut scheduler, ms(10_000));
        let seqs: Vec<_> = second_round.iter().map(|(_, f)| f.seq).collect();
        assert_eq!(seqs, [4, 5]);
    }

    #[test]
    fn stale_and_impossible_acks_are_ignored() {
        let mut scheduler = scheduler();
        for _ in 0..5 {
            scheduler
                .send_data(A, &vec![0; MAX_PAYLOAD], ms(0))
                .unwrap();
        }
        let sent = drain(&mut scheduler, ms(0)).len();
        assert_eq!(sent, 4);
        scheduler.on_ack(A, 99);
        assert_eq!(scheduler.poll(ms(10_000)), Poll::Idle);
        scheduler.on_ack(A, 2);
        scheduler.on_ack(A, 0);
        let next = expect_frame(scheduler.poll(ms(10_000)));
        assert_eq!(next.seq, 4);
        assert_eq!(scheduler.poll(ms(10_000)), Poll::Idle);
    }

    #[test]
    fn unsequenced_frames_pass_a_closed_window() {
        let mut scheduler = scheduler();
        for _ in 0..5 {
            scheduler
                .send_data(A, &vec![0; MAX_PAYLOAD], ms(0))
                .unwrap();
        }
        drain(&mut scheduler, ms(0));
        scheduler.send_ping(A).unwrap();
        assert_eq!(
            expect_frame(scheduler.poll(ms(10_000))).kind,
            FrameType::Ping
        );
    }

    #[test]
    fn streams_share_the_connection_round_robin() {
        let mut scheduler = scheduler();
        for stream in [A, B, C] {
            scheduler
                .send_data(stream, &vec![0; MAX_PAYLOAD * 2], ms(0))
                .unwrap();
        }
        let order: Vec<_> = drain(&mut scheduler, ms(0))
            .iter()
            .map(|(_, f)| f.stream_id)
            .collect();
        assert_eq!(order, [A, B, C, A, B, C]);
    }

    #[test]
    fn small_frames_overtake_queued_bulk_data() {
        let mut scheduler = scheduler();
        scheduler
            .send_data(A, &vec![0; MAX_PAYLOAD * 3], ms(0))
            .unwrap();
        expect_frame(scheduler.poll(ms(0)));

        scheduler.send_head(B, vec![0xa0]).unwrap();
        scheduler.send_ack(C, 0).unwrap();
        let sent = drain(&mut scheduler, ms(20));
        let order: Vec<_> = sent.iter().map(|(_, f)| (f.stream_id, f.kind)).collect();
        assert_eq!(&order[..2], [(B, FrameType::ResHead), (C, FrameType::Ack)]);
        // The small frames did not wait out the bulk pacing delay.
        assert!(sent[0].0 < ms(250));
    }

    #[test]
    fn cancel_discards_queued_content_and_sends_only_cancel() {
        let mut scheduler = scheduler();
        scheduler.send_head(A, vec![0xa0]).unwrap();
        scheduler.send_data(A, b"body", ms(0)).unwrap();
        scheduler.send_cancel(A).unwrap();
        let kinds: Vec<_> = drain(&mut scheduler, ms(0))
            .iter()
            .map(|(_, f)| f.kind)
            .collect();
        assert_eq!(kinds, [FrameType::Cancel]);
    }

    #[test]
    fn closing_a_stream_drops_its_queue() {
        let mut scheduler = scheduler();
        scheduler.send_head(A, vec![0xa0]).unwrap();
        scheduler.send_head(B, vec![0xa0]).unwrap();
        scheduler.close_stream(A);
        let sent = drain(&mut scheduler, ms(0));
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].1.stream_id, B);
    }

    #[test]
    fn cli_may_ack_first_on_a_stream_it_has_only_opened() {
        let mut scheduler = Scheduler::new(Role::Cli);
        scheduler.open_stream(A);
        scheduler.send_ack(A, 0).unwrap();
        let frame = expect_frame(scheduler.poll(ms(0)));
        assert_eq!(
            (frame.kind, frame.seq, frame.payload),
            (FrameType::Ack, 0, vec![0, 0, 0, 0])
        );
    }

    #[test]
    fn seq_space_running_out_fails_the_stream_instead_of_wrapping() {
        let mut scheduler = scheduler();
        scheduler.send_head(A, vec![0xa0]).unwrap();
        scheduler.send_end(A).unwrap();
        scheduler.streams[0].next_seq = u64::from(u32::MAX);
        scheduler.streams[0].acked = Some(u32::MAX - 1);
        let last = expect_frame(scheduler.poll(ms(0)));
        assert_eq!((last.kind, last.seq), (FrameType::ResHead, u32::MAX));
        assert_eq!(scheduler.poll(ms(1_000)), Poll::SeqExhausted(A));
        assert_eq!(scheduler.send_ping(A), Err(StreamNotOpen));
    }

    #[test]
    fn sends_to_unopened_or_closed_streams_are_rejected() {
        let mut scheduler = scheduler();
        let stranger = StreamId([9; 8]);
        assert_eq!(scheduler.send_ack(stranger, 0), Err(StreamNotOpen));
        assert_eq!(scheduler.send_ping(stranger), Err(StreamNotOpen));
        assert_eq!(
            scheduler.send_error(stranger, vec![0xa0]),
            Err(StreamNotOpen)
        );
        assert_eq!(scheduler.send_cancel(stranger), Err(StreamNotOpen));
        assert_eq!(
            scheduler.send_head(stranger, vec![0xa0]),
            Err(StreamNotOpen)
        );
        assert_eq!(
            scheduler.send_data(stranger, b"x", ms(0)),
            Err(StreamNotOpen)
        );
        assert_eq!(scheduler.send_end(stranger), Err(StreamNotOpen));

        scheduler.close_stream(A);
        assert_eq!(scheduler.send_ping(A), Err(StreamNotOpen));

        assert_eq!(scheduler.poll(ms(1_000)), Poll::Idle);
    }

    #[test]
    fn empty_scheduler_is_idle() {
        assert_eq!(scheduler().poll(ms(0)), Poll::Idle);
    }
}
