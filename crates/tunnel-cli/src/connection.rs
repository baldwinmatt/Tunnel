//! The connection task (spec section 3.1): owns the transport and the send
//! scheduler, admits streams, routes frames by `stream_id` and never blocks
//! on a stream. Everything it hands a stream task goes through a bounded queue.

use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Duration;

use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{mpsc, watch};
use tokio::task::{AbortHandle, JoinSet};
use tokio::time::{interval, sleep_until, timeout, Instant, MissedTickBehavior};
use tracing::{debug, trace, warn};
use tunnel_proto::admission::{accepts_event_stream, admit, is_long, Load, NewRequest};
use tunnel_proto::frame::{parse_ack_payload, Frame, FrameType, Role, StreamId};
use tunnel_proto::head::{self, ErrorBody, ErrorCode, RequestHead};
use tunnel_proto::limits::{
    GAP_TIMEOUT, LEASE_TIMEOUT, MAX_PAYLOAD, MAX_UPLOADS, PING_INTERVAL, SEND_WINDOW,
};
use tunnel_proto::scheduler::{Poll, Scheduler};

use crate::origin::{check_request, Origin};
use crate::report::Reporter;
use crate::shutdown::Shutdown;
use crate::stream::{Inbound, StreamOut, StreamTask};
use crate::timing::Timing;
use crate::transport::{stream_topic, Event, Transport, TransportError};

const STREAM_QUEUE_FRAMES: usize = 8;
const SHARED_QUEUE_FRAMES: usize = 64;
const TOMBSTONE_TTL: Duration = Duration::from_secs(5 * 60);
const TOMBSTONE_LIMIT: usize = 4096;
const CLOSING_LIMIT: usize = 1024;
/// Matches the stream's inbound channel, which is where replayed frames go.
const EARLY_FRAMES_PER_STREAM: usize = STREAM_QUEUE_FRAMES;
/// Bounds memory held for streams that never get a head: at most 32 frames of up to 100 KB.
const EARLY_FRAMES_TOTAL: usize = 32;
const HOUSEKEEPING_INTERVAL: Duration = Duration::from_secs(5);
const REFRESH_FLUSH_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Debug, PartialEq, Eq)]
pub enum ConnectionEnd {
    Lost,
    Shutdown,
    /// The connection is old enough to be replaced before its credentials
    /// reach the 24 h cap.
    Refresh,
}

/// Remembers ended stream ids so a redelivered `REQ_HEAD` does not start the
/// request again.
#[derive(Default)]
pub struct Tombstones {
    ids: HashSet<StreamId>,
    order: VecDeque<(Instant, StreamId)>,
}

impl Tombstones {
    pub fn insert(&mut self, id: StreamId, now: Instant) {
        if self.ids.insert(id) {
            self.order.push_back((now, id));
        }
        while self.order.len() > TOMBSTONE_LIMIT {
            self.forget_oldest();
        }
    }

    pub fn contains(&self, id: &StreamId) -> bool {
        self.ids.contains(id)
    }

    pub fn expire(&mut self, now: Instant) {
        while self
            .order
            .front()
            .is_some_and(|(at, _)| now.duration_since(*at) >= TOMBSTONE_TTL)
        {
            self.forget_oldest();
        }
    }

    fn forget_oldest(&mut self) {
        if let Some((_, id)) = self.order.pop_front() {
            self.ids.remove(&id);
        }
    }
}

/// How much a stream has handed over that the bridge has not yet taken in,
/// which decides whether the stream task may read more of the Origin response.
#[derive(Default)]
struct Backlog {
    queued_bytes: usize,
    frames_published: u64,
    frames_acked: u64,
}

impl Backlog {
    fn writable(&self) -> bool {
        let in_flight = self.frames_published.saturating_sub(self.frames_acked);
        self.queued_bytes < MAX_PAYLOAD && in_flight < u64::from(SEND_WINDOW)
    }
}

struct LiveStream {
    inbound: mpsc::Sender<Inbound>,
    writable: watch::Sender<bool>,
    backlog: Backlog,
    started: Instant,
    event_stream: bool,
    upload: bool,
    /// The last unsequenced or final frame the task asked to send.
    terminal: Option<FrameType>,
    /// The terminal frame has already left, so there is nothing to wait for.
    terminal_published: bool,
    abort: AbortHandle,
}

/// `DATA` and `END` that the broker delivered ahead of their stream's `REQ_HEAD`. IoT Core does not
/// promise ordering across publishes, and the stream task's sequencing only exists once the head is in.
/// Frames older than the gap timeout are discarded, as a missing seq would be. A `CANCEL` or `ERROR`
/// that overtakes the head is not held: the stream then ends through its own timeouts.
struct EarlyBuffer {
    ttl: Duration,
    streams: HashMap<StreamId, EarlyFrames>,
}

struct EarlyFrames {
    since: Instant,
    frames: Vec<Frame>,
}

impl EarlyBuffer {
    fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            streams: HashMap::new(),
        }
    }

    fn held(&self) -> usize {
        self.streams.values().map(|early| early.frames.len()).sum()
    }

    /// Returns false when the frame was not kept. A full buffer makes room by evicting the stream that
    /// has waited longest, so junk cannot starve a live request.
    fn hold(&mut self, frame: Frame, now: Instant) -> bool {
        if let Some(early) = self.streams.get(&frame.stream_id) {
            let duplicate = early.frames.iter().any(|held| held.seq == frame.seq);
            if duplicate || early.frames.len() >= EARLY_FRAMES_PER_STREAM {
                return false;
            }
        }
        while self.held() >= EARLY_FRAMES_TOTAL {
            let oldest = self
                .streams
                .iter()
                .filter(|(stream, _)| **stream != frame.stream_id)
                .min_by_key(|(_, early)| early.since)
                .map(|(stream, _)| *stream);
            match oldest {
                Some(stream) => self.streams.remove(&stream),
                None => return false,
            };
        }
        self.streams
            .entry(frame.stream_id)
            .or_insert_with(|| EarlyFrames {
                since: now,
                frames: Vec::new(),
            })
            .frames
            .push(frame);
        true
    }

    /// The fresh frames held for `stream`, in seq order.
    fn take(&mut self, stream: &StreamId, now: Instant) -> Vec<Frame> {
        let Some(early) = self.streams.remove(stream) else {
            return Vec::new();
        };
        if now.duration_since(early.since) >= self.ttl {
            return Vec::new();
        }
        let mut frames = early.frames;
        frames.sort_by_key(|frame| frame.seq);
        frames
    }

    fn forget(&mut self, stream: &StreamId) {
        self.streams.remove(stream);
    }

    fn expire(&mut self, now: Instant) {
        let ttl = self.ttl;
        self.streams
            .retain(|_, early| now.duration_since(early.since) < ttl);
    }
}

struct Closing {
    terminal: FrameType,
    since: Instant,
}

pub struct Connection<T: Transport> {
    transport: T,
    name: String,
    origin: Origin,
    reporter: Reporter,
    scheduler: Scheduler,
    timing: Timing,
    started: Instant,
    streams: HashMap<StreamId, LiveStream>,
    closing: HashMap<StreamId, Closing>,
    early: EarlyBuffer,
    tombstones: Tombstones,
    tasks: JoinSet<()>,
    task_streams: HashMap<tokio::task::Id, StreamId>,
    out_tx: mpsc::Sender<(StreamId, StreamOut)>,
}

impl<T: Transport> Connection<T> {
    pub fn new(
        transport: T,
        name: String,
        origin: Origin,
        reporter: Reporter,
        timing: Timing,
    ) -> (Self, mpsc::Receiver<(StreamId, StreamOut)>) {
        let (out_tx, out_rx) = mpsc::channel(SHARED_QUEUE_FRAMES);
        let connection = Self {
            transport,
            name,
            origin,
            reporter,
            scheduler: Scheduler::new(Role::Cli),
            timing,
            started: Instant::now(),
            streams: HashMap::new(),
            closing: HashMap::new(),
            early: EarlyBuffer::new(timing.wall(GAP_TIMEOUT)),
            tombstones: Tombstones::default(),
            tasks: JoinSet::new(),
            task_streams: HashMap::new(),
            out_tx,
        };
        (connection, out_rx)
    }

    /// Runs until the transport is lost or shutdown is requested. Dropping the
    /// connection aborts every stream task.
    pub async fn run(
        mut self,
        mut from_streams: mpsc::Receiver<(StreamId, StreamOut)>,
        mut shutdown: Shutdown,
    ) -> ConnectionEnd {
        let mut ping = interval(self.timing.wall(PING_INTERVAL));
        ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        ping.reset();
        let mut housekeeping = interval(self.timing.wall(HOUSEKEEPING_INTERVAL));
        housekeeping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        housekeeping.reset();

        loop {
            let wake = match self.drain_scheduler().await {
                Ok(wake) => wake,
                Err(_) => return ConnectionEnd::Lost,
            };
            let age = self.started.elapsed();
            if self.timing.refresh_due(age, self.streams.len()) {
                self.cancel_open_streams().await;
                return ConnectionEnd::Refresh;
            }
            let refresh_check = self
                .timing
                .next_refresh_check(age)
                .map(|at| self.started + at);
            tokio::select! {
                event = self.transport.next_event() => match event {
                    Event::Message { payload, .. } => self.on_payload(&payload),
                    Event::Lost => return ConnectionEnd::Lost,
                },
                Some((stream, message)) = from_streams.recv() => self.on_stream_message(stream, message),
                Some(joined) = self.tasks.join_next_with_id() => self.on_task_exit(joined),
                _ = sleep_until(wake.unwrap_or(self.started)), if wake.is_some() => {}
                _ = sleep_until(refresh_check.unwrap_or(self.started)), if refresh_check.is_some() => {}
                _ = ping.tick() => self.ping_open_streams(),
                _ = housekeeping.tick() => self.housekeeping(),
                () = shutdown.requested() => return ConnectionEnd::Shutdown,
            }
        }
    }

    /// Tells the bridge each open stream is over, so Visitors fail now and not
    /// after the 45 s silence deadline. Best effort and bounded: the transport
    /// is about to be dropped either way.
    async fn cancel_open_streams(&mut self) {
        let open: Vec<StreamId> = self.streams.keys().copied().collect();
        for stream in open {
            self.remove_live(stream);
            let _ = self.scheduler.send_cancel(stream);
        }
        let flush = async {
            while let Ok(Some(wake)) = self.drain_scheduler().await {
                sleep_until(wake).await;
            }
        };
        let _ = timeout(REFRESH_FLUSH_TIMEOUT, flush).await;
    }

    /// Protocol time since the connection started.
    fn now(&self) -> Duration {
        self.timing.protocol(self.started.elapsed())
    }

    /// Publishes every frame the scheduler will release now. Returns when the
    /// scheduler next needs a wake-up, or `Err` when the transport failed.
    async fn drain_scheduler(&mut self) -> Result<Option<Instant>, TransportError> {
        loop {
            match self.scheduler.poll(self.now()) {
                Poll::Frame(frame) => self.publish(frame).await?,
                Poll::WaitUntil(at) => return Ok(Some(self.started + self.timing.wall(at))),
                Poll::Idle => return Ok(None),
                Poll::SeqExhausted(stream) => {
                    self.abandon(stream, "ran out of sequence numbers");
                }
            }
        }
    }

    async fn publish(&mut self, frame: Frame) -> Result<(), TransportError> {
        let topic = stream_topic(&self.name, frame.stream_id);
        let (stream, kind, seq, len) =
            (frame.stream_id, frame.kind, frame.seq, frame.payload.len());
        let bytes = match frame.encode() {
            Ok(bytes) => bytes,
            Err(error) => {
                self.fail_stream(stream, ErrorCode::Internal, &error.to_string());
                return Ok(());
            }
        };
        trace!(stream = ?stream, ?kind, seq, len, "publish");
        self.transport.publish(&topic, bytes).await?;
        self.after_publish(stream, kind, len);
        Ok(())
    }

    fn after_publish(&mut self, stream: StreamId, kind: FrameType, len: usize) {
        if let Some(live) = self.streams.get_mut(&stream) {
            match kind {
                FrameType::Data => {
                    live.backlog.queued_bytes = live.backlog.queued_bytes.saturating_sub(len);
                    live.backlog.frames_published += 1;
                }
                FrameType::ResHead | FrameType::End => live.backlog.frames_published += 1,
                _ => {}
            }
            Self::refresh_writable(live);
            if live.terminal == Some(kind) {
                live.terminal_published = true;
            }
        }
        let finished = self
            .closing
            .get(&stream)
            .is_some_and(|closing| closing.terminal == kind);
        if finished {
            self.closing.remove(&stream);
            self.scheduler.close_stream(stream);
        }
    }

    fn refresh_writable(live: &LiveStream) {
        let writable = live.backlog.writable();
        live.writable.send_if_modified(|current| {
            let changed = *current != writable;
            *current = writable;
            changed
        });
    }

    fn on_payload(&mut self, payload: &[u8]) {
        let frame = match Frame::decode(payload) {
            Ok(frame) => frame,
            Err(error) => {
                debug!(%error, "dropped undecodable frame");
                return;
            }
        };
        if !frame.is_addressed_to(Role::Cli) {
            return;
        }
        trace!(stream = ?frame.stream_id, kind = ?frame.kind, seq = frame.seq, len = frame.payload.len(), "receive");

        if self.streams.contains_key(&frame.stream_id) {
            self.route_to_stream(frame);
        } else if self.closing.contains_key(&frame.stream_id) {
            self.on_closing_stream_frame(&frame);
        } else if frame.kind == FrameType::ReqHead
            && frame.seq == 0
            && !self.tombstones.contains(&frame.stream_id)
        {
            self.admit_request(&frame);
        } else if matches!(frame.kind, FrameType::Data | FrameType::End)
            && !self.tombstones.contains(&frame.stream_id)
        {
            self.hold_early(frame);
        } else {
            debug!(stream = ?frame.stream_id, kind = ?frame.kind, "dropped frame for an unknown or ended stream");
        }
    }

    fn hold_early(&mut self, frame: Frame) {
        let stream = frame.stream_id;
        if !self.early.hold(frame, Instant::now()) {
            debug!(stream = ?stream, "dropped early frame");
        }
    }

    fn replay_early(&mut self, stream: StreamId) {
        for frame in self.early.take(&stream, Instant::now()) {
            if !self.streams.contains_key(&stream) {
                return;
            }
            self.route_to_stream(frame);
        }
    }

    fn route_to_stream(&mut self, frame: Frame) {
        let stream = frame.stream_id;
        if frame.kind == FrameType::Data && frame.seq >= 2 && !self.is_upload(&stream) {
            if self.open_uploads() >= MAX_UPLOADS {
                warn!(stream = ?stream, "rejected a body of unknown length: no upload slot");
                self.fail_stream(stream, ErrorCode::Busy, "no upload capacity");
                return;
            }
            if let Some(live) = self.streams.get_mut(&stream) {
                live.upload = true;
            }
        }
        let inbound = match frame.kind {
            FrameType::ReqHead | FrameType::Data | FrameType::End => Inbound::Content {
                seq: frame.seq,
                kind: frame.kind,
                payload: frame.payload,
            },
            FrameType::Ack => {
                let Some(cumulative) = parse_ack_payload(&frame.payload) else {
                    return;
                };
                self.scheduler.on_ack(stream, cumulative);
                if let Some(live) = self.streams.get_mut(&stream) {
                    live.backlog.frames_acked =
                        live.backlog.frames_acked.max(u64::from(cumulative) + 1);
                    Self::refresh_writable(live);
                }
                Inbound::Ack
            }
            FrameType::Ping => Inbound::Ping,
            FrameType::Cancel | FrameType::Error => Inbound::Cancel,
            FrameType::ResHead => return,
        };
        let queued = match self.streams.get(&stream) {
            Some(live) => live.inbound.try_send(inbound),
            None => return,
        };
        match queued {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => {
                self.fail_stream(stream, ErrorCode::Busy, "inbound queue full");
            }
            // The task returned and its `Finished` is still on the way, with the response
            // possibly still queued: only the bridge giving up may discard that.
            Err(TrySendError::Closed(Inbound::Cancel)) => {
                self.remove_live(stream);
                self.scheduler.close_stream(stream);
            }
            Err(TrySendError::Closed(_)) => {}
        }
    }

    /// A stream whose task is done can still be cancelled by the bridge, which
    /// frees its remaining frames; late `ACK`s keep the window moving.
    fn on_closing_stream_frame(&mut self, frame: &Frame) {
        match frame.kind {
            FrameType::Cancel | FrameType::Error => {
                self.closing.remove(&frame.stream_id);
                self.scheduler.close_stream(frame.stream_id);
            }
            FrameType::Ack => {
                if let Some(cumulative) = parse_ack_payload(&frame.payload) {
                    self.scheduler.on_ack(frame.stream_id, cumulative);
                }
            }
            _ => {}
        }
    }

    fn admit_request(&mut self, frame: &Frame) {
        let stream = frame.stream_id;
        let now = Instant::now();
        let request: RequestHead = match head::decode(&frame.payload) {
            Ok(request) => request,
            Err(error) => {
                self.reject(stream, ErrorCode::BadHead, &error.to_string());
                return;
            }
        };
        if let Err(reason) = check_request(&request) {
            self.reject(stream, ErrorCode::BadHead, &reason);
            return;
        }
        let event_stream = request.headers.iter().any(|(name, value)| {
            name.eq_ignore_ascii_case("accept") && accepts_event_stream(value)
        });
        let upload = looks_like_upload(&request);

        if admit(
            self.load(now),
            NewRequest {
                event_stream,
                upload,
            },
        )
        .is_err()
        {
            warn!(stream = ?stream, "rejected a request: no capacity");
            self.reject(stream, ErrorCode::Busy, "no capacity");
            self.reporter
                .warning("rejected a request with busy: all stream slots are in use");
            return;
        }

        let (inbound_tx, inbound_rx) = mpsc::channel(STREAM_QUEUE_FRAMES);
        let (writable_tx, writable_rx) = watch::channel(true);
        self.scheduler.open_stream(stream);
        let task = StreamTask {
            id: stream,
            origin: self.origin.clone(),
            inbound: inbound_rx,
            out: self.out_tx.clone(),
            writable: writable_rx,
            reporter: self.reporter.clone(),
            timing: self.timing,
        };
        let handle = self.tasks.spawn(task.run(request));
        self.task_streams.insert(handle.id(), stream);
        self.streams.insert(
            stream,
            LiveStream {
                inbound: inbound_tx,
                writable: writable_tx,
                backlog: Backlog::default(),
                started: now,
                event_stream,
                upload,
                terminal: None,
                terminal_published: false,
                abort: handle,
            },
        );
        self.replay_early(stream);
    }

    fn is_upload(&self, stream: &StreamId) -> bool {
        self.streams.get(stream).is_some_and(|live| live.upload)
    }

    fn open_uploads(&self) -> usize {
        self.streams.values().filter(|live| live.upload).count()
    }

    fn load(&self, now: Instant) -> Load {
        let mut load = Load::default();
        for live in self.streams.values() {
            load.open += 1;
            load.uploads += usize::from(live.upload);
            let age = self.timing.protocol(now.duration_since(live.started));
            load.long += usize::from(is_long(live.event_stream, age));
        }
        load
    }

    /// Waits for `terminal` to be published before the stream is closed. The
    /// map is capped so a flood of rejected requests cannot grow it: past the
    /// cap the stream waiting longest is closed without its last frame.
    fn start_closing(&mut self, stream: StreamId, terminal: FrameType, since: Instant) {
        if self.closing.len() >= CLOSING_LIMIT && !self.closing.contains_key(&stream) {
            let oldest = self
                .closing
                .iter()
                .min_by_key(|(_, closing)| closing.since)
                .map(|(stream, _)| *stream);
            if let Some(oldest) = oldest {
                self.closing.remove(&oldest);
                self.scheduler.close_stream(oldest);
            }
        }
        self.closing.insert(stream, Closing { terminal, since });
    }

    /// Answers a request that never got a task: `ERROR`, then forget the stream.
    fn reject(&mut self, stream: StreamId, code: ErrorCode, message: &str) {
        self.early.forget(&stream);
        self.scheduler.open_stream(stream);
        self.send_error(stream, code, message);
        self.tombstones.insert(stream, Instant::now());
        self.start_closing(stream, FrameType::Error, Instant::now());
    }

    fn send_error(&mut self, stream: StreamId, code: ErrorCode, message: &str) {
        let body = ErrorBody {
            code,
            message: Some(message.to_owned()),
        };
        if let Ok(encoded) = head::encode(&body) {
            let _ = self.scheduler.send_error(stream, encoded);
        }
    }

    fn fail_stream(&mut self, stream: StreamId, code: ErrorCode, message: &str) {
        warn!(stream = ?stream, message, "failing stream");
        self.reporter.warning(&format!("stream failed: {message}"));
        self.remove_live(stream);
        self.send_error(stream, code, message);
        let _ = self.scheduler.send_cancel(stream);
        self.start_closing(stream, FrameType::Cancel, Instant::now());
    }

    fn abandon(&mut self, stream: StreamId, why: &str) {
        warn!(stream = ?stream, why, "abandoning stream");
        self.remove_live(stream);
        self.scheduler.open_stream(stream);
        let _ = self.scheduler.send_cancel(stream);
        self.start_closing(stream, FrameType::Cancel, Instant::now());
    }

    fn remove_live(&mut self, stream: StreamId) {
        if let Some(live) = self.streams.remove(&stream) {
            live.abort.abort();
        }
        self.tombstones.insert(stream, Instant::now());
    }

    fn on_stream_message(&mut self, stream: StreamId, message: StreamOut) {
        let now = self.now();
        if matches!(message, StreamOut::Finished) {
            self.on_stream_finished(stream);
            return;
        }
        if !self.streams.contains_key(&stream) {
            return;
        }
        let result = match message {
            StreamOut::Ack(cumulative) => self.scheduler.send_ack(stream, cumulative),
            StreamOut::Head(encoded) => self.scheduler.send_head(stream, encoded),
            StreamOut::Data(bytes) => {
                if let Some(live) = self.streams.get_mut(&stream) {
                    live.backlog.queued_bytes += bytes.len();
                    Self::refresh_writable(live);
                }
                self.scheduler.send_data(stream, &bytes, now)
            }
            StreamOut::End => self.mark_terminal(stream, FrameType::End, |s| s.send_end(stream)),
            StreamOut::Error(body) => match head::encode(&body) {
                Ok(encoded) => {
                    self.mark_terminal(stream, FrameType::Error, |s| s.send_error(stream, encoded))
                }
                Err(_) => Ok(()),
            },
            StreamOut::Cancel => {
                self.mark_terminal(stream, FrameType::Cancel, |s| s.send_cancel(stream))
            }
            StreamOut::Finished => Ok(()),
        };
        if result.is_err() {
            debug!(stream = ?stream, "ignored a send to a stream that is not open");
        }
    }

    fn mark_terminal(
        &mut self,
        stream: StreamId,
        kind: FrameType,
        send: impl FnOnce(&mut Scheduler) -> Result<(), tunnel_proto::scheduler::StreamNotOpen>,
    ) -> Result<(), tunnel_proto::scheduler::StreamNotOpen> {
        if let Some(live) = self.streams.get_mut(&stream) {
            live.terminal = Some(kind);
            live.terminal_published = false;
        }
        send(&mut self.scheduler)
    }

    fn on_stream_finished(&mut self, stream: StreamId) {
        let Some(live) = self.streams.remove(&stream) else {
            return;
        };
        let now = Instant::now();
        self.tombstones.insert(stream, now);
        match live.terminal {
            Some(terminal) if !live.terminal_published => {
                self.start_closing(stream, terminal, now);
            }
            _ => self.scheduler.close_stream(stream),
        }
    }

    fn on_task_exit(&mut self, joined: Result<(tokio::task::Id, ()), tokio::task::JoinError>) {
        match joined {
            Ok((id, ())) => {
                self.task_streams.remove(&id);
            }
            Err(error) if error.is_panic() => {
                if let Some(stream) = self.task_streams.remove(&error.id()) {
                    warn!(stream = ?stream, "stream task panicked");
                    self.fail_stream(stream, ErrorCode::Internal, "internal error");
                }
            }
            Err(error) => {
                self.task_streams.remove(&error.id());
            }
        }
    }

    fn ping_open_streams(&mut self) {
        let open: Vec<StreamId> = self.streams.keys().copied().collect();
        for stream in open {
            let _ = self.scheduler.send_ping(stream);
        }
    }

    fn housekeeping(&mut self) {
        let now = Instant::now();
        self.tombstones.expire(now);
        self.early.expire(now);
        let stale: Vec<StreamId> = self
            .closing
            .iter()
            .filter(|(_, closing)| {
                self.timing.protocol(now.duration_since(closing.since)) >= LEASE_TIMEOUT
            })
            .map(|(stream, _)| *stream)
            .collect();
        for stream in stale {
            self.closing.remove(&stream);
            self.scheduler.close_stream(stream);
        }
    }
}

/// An upload is a request body over one frame. A body of unknown length (no
/// `Content-Length`) is not one yet: an empty POST must not take an upload
/// slot, so such a stream is reclassified when its second `DATA` frame arrives.
fn looks_like_upload(request: &RequestHead) -> bool {
    let declared = request
        .headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .map(|(_, value)| value.trim().parse::<usize>());
    match declared {
        Some(Ok(length)) => length > MAX_PAYLOAD,
        Some(Err(_)) => true,
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;

    #[derive(Clone, Default)]
    struct SilentTransport {
        published: Arc<Mutex<Vec<Vec<u8>>>>,
    }

    impl Transport for SilentTransport {
        async fn subscribe(&mut self, _filter: &str) -> Result<(), TransportError> {
            Ok(())
        }

        async fn publish(&mut self, _topic: &str, payload: Vec<u8>) -> Result<(), TransportError> {
            self.published.lock().unwrap().push(payload);
            Ok(())
        }

        async fn next_event(&mut self) -> Event {
            std::future::pending().await
        }
    }

    fn silent_connection() -> (Connection<SilentTransport>, SilentTransport) {
        let transport = SilentTransport::default();
        let (reporter, _lines) = Reporter::channel();
        let (connection, _from_streams) = Connection::new(
            transport.clone(),
            "demo".to_owned(),
            Origin::new(1),
            reporter,
            Timing::default(),
        );
        (connection, transport)
    }

    fn stream_number(n: u64) -> StreamId {
        StreamId(n.to_be_bytes())
    }

    /// A live stream whose task has returned but whose `Finished` is not yet handled.
    fn stream_with_returned_task(connection: &mut Connection<SilentTransport>, id: StreamId) {
        let (inbound, _) = mpsc::channel(STREAM_QUEUE_FRAMES);
        connection.scheduler.open_stream(id);
        connection.scheduler.send_end(id).unwrap();
        let live = LiveStream {
            inbound,
            writable: watch::channel(true).0,
            backlog: Backlog::default(),
            started: Instant::now(),
            event_stream: false,
            upload: false,
            terminal: Some(FrameType::End),
            terminal_published: false,
            abort: connection.tasks.spawn(async {}),
        };
        connection.streams.insert(id, live);
    }

    fn from_bridge(stream_id: StreamId, kind: FrameType) -> Frame {
        Frame {
            kind,
            direction: Role::Bridge.sends(),
            stream_id,
            seq: 0,
            payload: Vec::new(),
        }
    }

    async fn published_kinds(
        connection: &mut Connection<SilentTransport>,
        transport: &SilentTransport,
    ) -> Vec<FrameType> {
        while let Some(wake) = connection.drain_scheduler().await.unwrap() {
            sleep_until(wake).await;
        }
        let published = transport.published.lock().unwrap();
        published
            .iter()
            .map(|bytes| Frame::decode(bytes).unwrap().kind)
            .collect()
    }

    #[tokio::test(start_paused = true)]
    async fn a_late_ping_for_a_returned_task_leaves_its_response_queued() {
        let (mut connection, transport) = silent_connection();
        let stream = stream_number(1);
        stream_with_returned_task(&mut connection, stream);

        connection.route_to_stream(from_bridge(stream, FrameType::Ping));
        connection.on_stream_finished(stream);

        assert_eq!(
            published_kinds(&mut connection, &transport).await,
            [FrameType::End]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_cancel_for_a_returned_task_drops_its_queued_response() {
        let (mut connection, transport) = silent_connection();
        let stream = stream_number(1);
        stream_with_returned_task(&mut connection, stream);

        connection.route_to_stream(from_bridge(stream, FrameType::Cancel));
        connection.on_stream_finished(stream);

        assert_eq!(published_kinds(&mut connection, &transport).await, []);
    }

    #[tokio::test(start_paused = true)]
    async fn a_frame_that_cannot_be_encoded_fails_its_stream_with_internal_and_cancel() {
        let (mut connection, transport) = silent_connection();
        let broken = stream_number(1);
        let healthy = stream_number(2);
        for stream in [broken, healthy] {
            connection.scheduler.open_stream(stream);
        }
        connection
            .scheduler
            .send_head(broken, vec![0; MAX_PAYLOAD + 1])
            .unwrap();
        connection.scheduler.send_head(healthy, vec![0xa0]).unwrap();

        while let Some(wake) = connection.drain_scheduler().await.unwrap() {
            sleep_until(wake).await;
        }

        let frames: Vec<Frame> = transport
            .published
            .lock()
            .unwrap()
            .iter()
            .map(|bytes| Frame::decode(bytes).unwrap())
            .collect();
        let of_broken: Vec<FrameType> = frames
            .iter()
            .filter(|frame| frame.stream_id == broken)
            .map(|frame| frame.kind)
            .collect();
        assert_eq!(of_broken, [FrameType::Error, FrameType::Cancel]);
        let error = frames.iter().find(|f| f.kind == FrameType::Error).unwrap();
        assert_eq!(
            head::decode::<ErrorBody>(&error.payload).unwrap().code,
            ErrorCode::Internal
        );
        assert!(frames
            .iter()
            .any(|frame| frame.stream_id == healthy && frame.kind == FrameType::ResHead));
        assert!(connection.tombstones.contains(&broken));
    }

    fn early_frame(stream: StreamId, kind: FrameType, seq: u32) -> Frame {
        Frame {
            kind,
            direction: tunnel_proto::frame::Direction::BridgeToCli,
            stream_id: stream,
            seq,
            payload: Vec::new(),
        }
    }

    fn buffer() -> EarlyBuffer {
        EarlyBuffer::new(GAP_TIMEOUT)
    }

    #[tokio::test]
    async fn a_full_early_buffer_never_grows_and_makes_room_for_the_newest_stream() {
        let mut early = buffer();
        let start = Instant::now();
        for n in 0..EARLY_FRAMES_TOTAL as u64 {
            assert!(early.hold(early_frame(stream_number(n), FrameType::End, 1), start));
        }
        let entries = early.streams.len();

        let newest = stream_number(1000);
        assert!(early.hold(early_frame(newest, FrameType::End, 1), Instant::now()));

        assert_eq!(early.held(), EARLY_FRAMES_TOTAL);
        assert_eq!(early.streams.len(), entries);
        assert!(early.streams.contains_key(&newest));
    }

    #[tokio::test]
    async fn one_stream_cannot_fill_the_whole_buffer_with_its_own_frames() {
        let mut early = buffer();
        let stream = stream_number(1);
        for seq in 1..=EARLY_FRAMES_PER_STREAM as u32 {
            assert!(early.hold(early_frame(stream, FrameType::Data, seq), Instant::now()));
        }
        assert!(!early.hold(early_frame(stream, FrameType::End, 99), Instant::now()));
        assert_eq!(early.held(), EARLY_FRAMES_PER_STREAM);
    }

    #[tokio::test]
    async fn a_redelivered_early_frame_takes_no_slot() {
        let mut early = buffer();
        let stream = stream_number(1);
        assert!(early.hold(early_frame(stream, FrameType::Data, 1), Instant::now()));
        assert!(!early.hold(early_frame(stream, FrameType::Data, 1), Instant::now()));
        assert_eq!(early.held(), 1);
    }

    #[tokio::test]
    async fn early_frames_come_back_in_seq_order() {
        let mut early = buffer();
        let stream = stream_number(1);
        early.hold(early_frame(stream, FrameType::End, 2), Instant::now());
        early.hold(early_frame(stream, FrameType::Data, 1), Instant::now());

        let seqs: Vec<u32> = early
            .take(&stream, Instant::now())
            .iter()
            .map(|frame| frame.seq)
            .collect();
        assert_eq!(seqs, [1, 2]);
        assert_eq!(early.held(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn early_frames_older_than_the_gap_timeout_are_not_replayed() {
        let mut early = buffer();
        let stream = stream_number(1);
        early.hold(early_frame(stream, FrameType::End, 1), Instant::now());

        tokio::time::advance(GAP_TIMEOUT + Duration::from_millis(1)).await;

        assert!(early.take(&stream, Instant::now()).is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn expiry_drops_stale_entries_and_keeps_fresh_ones() {
        let mut early = buffer();
        early.hold(
            early_frame(stream_number(1), FrameType::End, 1),
            Instant::now(),
        );
        tokio::time::advance(GAP_TIMEOUT).await;
        early.hold(
            early_frame(stream_number(2), FrameType::End, 1),
            Instant::now(),
        );

        early.expire(Instant::now());

        assert!(!early.streams.contains_key(&stream_number(1)));
        assert!(early.streams.contains_key(&stream_number(2)));
    }

    #[tokio::test]
    async fn a_tombstoned_streams_frame_is_not_held() {
        let (mut connection, _transport) = silent_connection();
        let ended = stream_number(1);
        connection.tombstones.insert(ended, Instant::now());

        let late_end = early_frame(ended, FrameType::End, 1).encode().unwrap();
        connection.on_payload(&late_end);

        assert_eq!(connection.early.held(), 0);
    }

    #[tokio::test]
    async fn a_rejected_head_clears_what_was_held_for_it() {
        let (mut connection, _transport) = silent_connection();
        let stream = stream_number(1);
        connection
            .early
            .hold(early_frame(stream, FrameType::End, 1), Instant::now());

        let garbage_head = Frame {
            payload: vec![0xff, 0x00, 0x13],
            ..early_frame(stream, FrameType::ReqHead, 0)
        };
        connection.on_payload(&garbage_head.encode().unwrap());

        assert_eq!(connection.early.held(), 0);
    }

    #[tokio::test]
    async fn closing_a_stream_again_at_the_cap_evicts_nobody() {
        let (mut connection, _transport) = silent_connection();
        let start = Instant::now();
        for n in 0..CLOSING_LIMIT as u64 {
            connection.start_closing(stream_number(n), FrameType::Error, start);
        }

        connection.start_closing(stream_number(1), FrameType::Cancel, Instant::now());

        assert_eq!(connection.closing.len(), CLOSING_LIMIT);
        assert!(connection.closing.contains_key(&stream_number(0)));
        assert_eq!(
            connection.closing[&stream_number(1)].terminal,
            FrameType::Cancel
        );
    }

    #[tokio::test]
    async fn a_new_stream_at_the_cap_evicts_the_one_waiting_longest() {
        let (mut connection, _transport) = silent_connection();
        let start = Instant::now();
        for n in 0..CLOSING_LIMIT as u64 {
            let since = start + Duration::from_millis(n);
            connection.start_closing(stream_number(n), FrameType::Error, since);
        }

        connection.start_closing(stream_number(5000), FrameType::Error, Instant::now());

        assert_eq!(connection.closing.len(), CLOSING_LIMIT);
        assert!(!connection.closing.contains_key(&stream_number(0)));
        assert!(connection.closing.contains_key(&stream_number(5000)));
    }
}
