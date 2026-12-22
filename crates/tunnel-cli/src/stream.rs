//! One task per stream: buffers the request, calls the Origin and streams the
//! response back (spec sections 3.1 and 4). The task never touches the
//! scheduler; it talks to the connection task through messages.

use std::time::Duration;

use bytes::Bytes;
use http_body_util::BodyExt;
use tokio::sync::{mpsc, watch};
use tokio::time::{interval, sleep_until, Instant, MissedTickBehavior};
use tracing::{debug, warn};
use tunnel_proto::admission::check_request_size;
use tunnel_proto::frame::{FrameType, StreamId};
use tunnel_proto::head::{self, ErrorBody, ErrorCode, HeadError, RequestHead, ResponseHead};
use tunnel_proto::limits::{LEASE_TIMEOUT, REQUEST_COMPLETE_TIMEOUT};
use tunnel_proto::seq::{Arrival, Receiver, SeqError};

use crate::origin::{response_header_pairs, Origin, OriginError, OriginRequest, OriginResponse};
use crate::report::Reporter;
use crate::timing::Timing;

/// Cumulative `ACK`s for the request body go out once this many content
/// frames have arrived since the last one.
const ACK_EVERY_FRAMES: u32 = 4;
const GAP_CHECK_INTERVAL: Duration = Duration::from_millis(250);

#[derive(Debug)]
pub enum Inbound {
    Content {
        seq: u32,
        kind: FrameType,
        payload: Vec<u8>,
    },
    /// Any of these renews the lease.
    Ack,
    Ping,
    Cancel,
}

/// What a stream asks the connection task to send.
#[derive(Debug)]
pub enum StreamOut {
    Ack(u32),
    Head(Vec<u8>),
    Data(Bytes),
    End,
    Error(ErrorBody),
    Cancel,
    /// The last message of a stream task.
    Finished,
}

pub struct StreamTask {
    pub id: StreamId,
    pub origin: Origin,
    pub inbound: mpsc::Receiver<Inbound>,
    pub out: mpsc::Sender<(StreamId, StreamOut)>,
    /// True while the connection task can take more response bytes.
    pub writable: watch::Receiver<bool>,
    pub reporter: Reporter,
    pub timing: Timing,
}

/// Why a stream stopped before its response ended.
#[derive(Debug)]
enum Failure {
    /// The bridge cancelled, or the connection task went away; nothing to send.
    Cancelled,
    /// Tell the bridge with `ERROR` only; the stream never got a response.
    Rejected(ErrorCode, String),
    /// `ERROR` then `CANCEL`: the bridge must stop waiting.
    Aborted(ErrorCode, String),
    LeaseExpired,
}

struct Served {
    status: Option<u16>,
    failure: Option<Failure>,
}

impl StreamTask {
    pub async fn run(mut self, head: RequestHead) {
        let started = Instant::now();
        let method = head.method.clone();
        let path = head.path.clone();
        let visitor = header_value(&head, "x-tunnel-user");

        let served = self.serve(head).await;
        let mut warnings = Vec::new();
        match served.failure {
            None | Some(Failure::Cancelled) => {}
            Some(Failure::Rejected(code, message)) => {
                warnings.push(format!(
                    "rejected with {}: {message}",
                    String::from(code.clone())
                ));
                self.send(StreamOut::Error(ErrorBody {
                    code,
                    message: Some(message),
                }))
                .await;
            }
            Some(Failure::Aborted(code, message)) => {
                warnings.push(format!(
                    "aborted ({}): {message}",
                    String::from(code.clone())
                ));
                self.send(StreamOut::Error(ErrorBody {
                    code,
                    message: Some(message),
                }))
                .await;
                self.send(StreamOut::Cancel).await;
            }
            Some(Failure::LeaseExpired) => {
                warnings.push(format!(
                    "lease expired: no ACK, PING or CANCEL for {}s",
                    LEASE_TIMEOUT.as_secs()
                ));
                self.send(StreamOut::Cancel).await;
            }
        }
        self.reporter.request(
            &method,
            &path,
            served.status,
            started.elapsed(),
            visitor.as_deref(),
        );
        for warning in warnings {
            self.reporter.warning(&warning);
        }
        self.send(StreamOut::Finished).await;
    }

    async fn serve(&mut self, head: RequestHead) -> Served {
        let mut served = Served {
            status: None,
            failure: None,
        };
        let body = match self.receive_request().await {
            Ok(body) => body,
            Err(failure) => {
                served.failure = Some(failure);
                return served;
            }
        };
        let request = OriginRequest {
            method: head.method,
            path: head.path,
            query: head.query,
            headers: head.headers,
            body,
        };
        if let Err(failure) = self.relay(request, &mut served.status).await {
            served.failure = Some(failure);
        }
        served
    }

    /// Reads the whole request: the head is already known, so this waits for
    /// `DATA` and `END` in order. `ACK`s the head at once and the body every
    /// few frames.
    async fn receive_request(&mut self) -> Result<Bytes, Failure> {
        let epoch = Instant::now();
        let deadline = epoch + self.timing.wall(REQUEST_COMPLETE_TIMEOUT);
        let mut receiver: Receiver<(FrameType, Vec<u8>)> = Receiver::new();
        let mut gap_check = interval(self.timing.wall(GAP_CHECK_INTERVAL));
        gap_check.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut body: Vec<u8> = Vec::new();
        let mut last_acked = 0;

        receiver
            .accept(
                0,
                (FrameType::ReqHead, Vec::new()),
                self.protocol_elapsed(epoch),
            )
            .map_err(|e| seq_failure(&e))?;
        self.send(StreamOut::Ack(0)).await;

        loop {
            tokio::select! {
                message = self.inbound.recv() => {
                    let Some(message) = message else { return Err(Failure::Cancelled) };
                    let (seq, kind, payload) = match message {
                        Inbound::Content { seq, kind, payload } => (seq, kind, payload),
                        Inbound::Ack | Inbound::Ping => continue,
                        Inbound::Cancel => return Err(Failure::Cancelled),
                    };
                    let arrival = receiver
                        .accept(seq, (kind, payload), self.protocol_elapsed(epoch))
                        .map_err(|e| seq_failure(&e))?;
                    let delivered = match arrival {
                        Arrival::Delivered(items) => items,
                        Arrival::Buffered => continue,
                        Arrival::Duplicate => {
                            debug!(stream = ?self.id, seq, "dropped duplicate frame");
                            continue;
                        }
                    };
                    for (kind, payload) in delivered {
                        match kind {
                            FrameType::Data => {
                                body.extend_from_slice(&payload);
                                check_request_size(body.len()).map_err(|e| {
                                    Failure::Rejected(ErrorCode::TooLarge, e.to_string())
                                })?;
                            }
                            FrameType::End => return Ok(Bytes::from(body)),
                            _ => {
                                return Err(Failure::Rejected(
                                    ErrorCode::BadHead,
                                    "unexpected frame in request body".to_owned(),
                                ))
                            }
                        }
                    }
                    if let Some(cumulative) = receiver.cumulative_ack() {
                        if cumulative - last_acked >= ACK_EVERY_FRAMES {
                            last_acked = cumulative;
                            self.send(StreamOut::Ack(cumulative)).await;
                        }
                    }
                }
                _ = sleep_until(deadline) => {
                    return Err(Failure::Rejected(
                        ErrorCode::Timeout,
                        format!("request not complete after {}s", REQUEST_COMPLETE_TIMEOUT.as_secs()),
                    ));
                }
                _ = gap_check.tick() => {
                    receiver.check_gap(self.protocol_elapsed(epoch)).map_err(|e| seq_failure(&e))?;
                }
            }
        }
    }

    /// Calls the Origin and streams its response, renewing the lease on any
    /// `ACK`, `PING` or `CANCEL` and aborting the Origin request when it lapses.
    async fn relay(
        &mut self,
        request: OriginRequest,
        status: &mut Option<u16>,
    ) -> Result<(), Failure> {
        let mut lease = self.new_lease();
        let response = {
            let call = self.origin.send(request);
            tokio::pin!(call);
            loop {
                tokio::select! {
                    result = &mut call => break result,
                    _ = sleep_until(lease) => return Err(Failure::LeaseExpired),
                    message = self.inbound.recv() => {
                        lease = self.on_control(message, lease)?;
                    }
                }
            }
        };
        let response = response.map_err(|error| match error {
            OriginError::BadRequest(reason) => Failure::Rejected(ErrorCode::BadHead, reason),
            other => {
                warn!(stream = ?self.id, error = %other, "origin request failed");
                Failure::Rejected(ErrorCode::Internal, other.to_string())
            }
        })?;
        *status = Some(response.status);
        self.stream_response(response, lease).await
    }

    async fn stream_response(
        &mut self,
        mut response: OriginResponse,
        mut lease: Instant,
    ) -> Result<(), Failure> {
        let head = response_head(&response)
            .map_err(|e| Failure::Rejected(ErrorCode::BadHead, e.to_string()))?;
        self.wait_writable(&mut lease).await?;
        self.send(StreamOut::Head(head)).await;

        let mut body_done = false;
        loop {
            let can_write = *self.writable.borrow();
            if body_done && can_write {
                self.send(StreamOut::End).await;
                return Ok(());
            }
            tokio::select! {
                frame = response.body.frame(), if !body_done && can_write => match frame {
                    Some(Ok(frame)) => {
                        if let Ok(data) = frame.into_data() {
                            if !data.is_empty() {
                                self.send(StreamOut::Data(data)).await;
                            }
                        }
                    }
                    Some(Err(e)) => {
                        return Err(Failure::Aborted(ErrorCode::Internal, format!("origin body failed: {e}")));
                    }
                    None => body_done = true,
                },
                changed = self.writable.changed(), if !can_write => {
                    if changed.is_err() {
                        return Err(Failure::Cancelled);
                    }
                }
                _ = sleep_until(lease) => return Err(Failure::LeaseExpired),
                message = self.inbound.recv() => {
                    lease = self.on_control(message, lease)?;
                }
            }
        }
    }

    async fn wait_writable(&mut self, lease: &mut Instant) -> Result<(), Failure> {
        while !*self.writable.borrow() {
            tokio::select! {
                changed = self.writable.changed() => {
                    if changed.is_err() {
                        return Err(Failure::Cancelled);
                    }
                }
                _ = sleep_until(*lease) => return Err(Failure::LeaseExpired),
                message = self.inbound.recv() => {
                    *lease = self.on_control(message, *lease)?;
                }
            }
        }
        Ok(())
    }

    fn on_control(&self, message: Option<Inbound>, lease: Instant) -> Result<Instant, Failure> {
        match message {
            None | Some(Inbound::Cancel) => Err(Failure::Cancelled),
            Some(Inbound::Ack | Inbound::Ping) => Ok(self.new_lease()),
            Some(Inbound::Content { seq, .. }) => {
                debug!(stream = ?self.id, seq, "ignored request frame after the request completed");
                Ok(lease)
            }
        }
    }

    fn new_lease(&self) -> Instant {
        Instant::now() + self.timing.wall(LEASE_TIMEOUT)
    }

    fn protocol_elapsed(&self, since: Instant) -> Duration {
        self.timing.protocol(since.elapsed())
    }

    async fn send(&self, message: StreamOut) {
        let _ = self.out.send((self.id, message)).await;
    }
}

fn response_head(response: &OriginResponse) -> Result<Vec<u8>, HeadError> {
    head::encode(&ResponseHead {
        status: response.status,
        headers: response_header_pairs(&response.headers)?,
    })
}

fn header_value(head: &RequestHead, name: &str) -> Option<String> {
    head.headers
        .iter()
        .find(|(candidate, _)| candidate.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.clone())
}

fn seq_failure(error: &SeqError) -> Failure {
    Failure::Aborted(ErrorCode::Internal, error.to_string())
}
