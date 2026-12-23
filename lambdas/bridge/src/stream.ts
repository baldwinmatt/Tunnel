import {
  CodecError,
  FrameType,
  decodeAck,
  decodeErrorPayload,
  decodeResponseHead,
  encodeAck,
  encodeFrame,
  receiveFrame,
  type Frame,
} from "@tunnel/codec";
import { toHex } from "./hex.ts";
import {
  ACK_EVERY_FRAMES,
  ACK_WAIT_MS,
  CLEANUP_TIMEOUT_MS,
  IDLE_CEILING_MS,
  MAX_RESPONSE_BYTES,
  MAX_STREAM_DURATION_MS,
  MIN_PUBLISH_INTERVAL_MS,
  PACING_BYTES_PER_SEC,
  PING_INTERVAL_MS,
  RECEIVE_BUFFER_FRAMES,
  RECHECK_INTERVAL_MS,
  RECHECK_MAX_CONSECUTIVE_FAILURES,
  RECHECK_READ_TIMEOUT_MS,
  REQUEST_BODY_DEADLINE_MS,
  RESPONSE_HEAD_DEADLINE_MS,
  SEND_WINDOW,
  SILENCE_TIMEOUT_MS,
  SLOW_VIEWER_TIMEOUT_MS,
  SSE_KEEPALIVE_MS,
  SUBSCRIBE_TIMEOUT_MS,
} from "./limits.ts";
import { isLive } from "./presence.ts";
import { RESPONSES, respondWithPage, type PageResponse } from "./pages.ts";
import type {
  BridgeTransport,
  PageStore,
  Registry,
  ResponseSink,
  Scheduler,
  TunnelItem,
  Unsubscribe,
} from "./ports.ts";
import { declaredLength, toResponseStart } from "./response.ts";
import { SequenceError, Sequencer } from "./sequencer.ts";
import { EventBoundary, KEEPALIVE_COMMENT, isKeepaliveEligible } from "./sse.ts";
import { Timers, settleWithin } from "./timers.ts";

export type CloseReason =
  | "offline"
  | "no_identity"
  | "not_on_visitor_list"
  | "visitor_removed"
  | "released"
  | "generation_changed"
  | "killed"
  | "recheck_failed"
  | "update_required"
  | "bad_request"
  | "too_large"
  | "head_too_large"
  | "complete"
  | "max_duration"
  | "no_ack"
  | "head_timeout"
  | "request_body_timeout"
  | "silence"
  | "idle_ceiling"
  | "gap_timeout"
  | "lost_frame"
  | "bad_frame"
  | "bad_head"
  | "declared_too_large"
  | "size_limit"
  | "slow_viewer"
  | "inbox_overflow"
  | "viewer_closed"
  | "cli_cancel"
  | "cli_error"
  | "transport_lost"
  | "connect_failed"
  | "publish_failed"
  | "internal_error";

/** Where a stream's setup time went, in ms; a phase that never ran is absent. */
export interface StreamTimings {
  subscribeMs?: number;
  /** The first request frame's publish, acknowledged by the broker. */
  publishMs?: number;
  /** From the start of that publish to the first frame from the CLI. */
  firstFrameMs?: number;
}

export interface StreamOutcome {
  /** The status the Visitor saw: the Origin's, or the bridge's own page. */
  status: number;
  bytes: number;
  framesLost: number;
  duplicatesDropped: number;
  closeReason: CloseReason;
  timings?: StreamTimings;
}

export interface StreamParams {
  tunnelName: string;
  generation: string;
  requestId: string;
  /** When the Visitor's request arrived; the response deadlines run from here, not from when setup ended. */
  startedAt: number;
  streamId: Uint8Array;
  /** Encoded request frames in seq order. */
  requestFrames: readonly Uint8Array[];
  transport: BridgeTransport;
  sink: ResponseSink;
  pages: PageStore;
  scheduler: Scheduler;
  registry: Registry;
  /** Lowercased email the request was authenticated as. */
  visitor: string;
  /** The Owner stays authorized whatever the visitor list says. */
  isOwner: boolean;
}

interface ContentItem {
  type: number;
  seq: number;
  payload: Uint8Array;
}

const CLI_ERROR_RESPONSES: ReadonlyMap<string, PageResponse> = new Map<string, PageResponse>([
  ["busy", RESPONSES.busy],
  ["too_large", RESPONSES.tooLarge],
  ["bad_head", RESPONSES.badRequest],
  ["timeout", RESPONSES.timeout],
  ["internal", RESPONSES.badGateway],
]);

/** Frames the sequencer may hold plus the CLI's window: more than this undrained means it ignores ACKs. */
const MAX_UNDRAINED_FRAMES = RECEIVE_BUFFER_FRAMES + SEND_WINDOW;

/** Node timers can fire a millisecond before their deadline; that must not lose the deadline. */
const TIMER_EARLY_TOLERANCE_MS = 1;

/** Status codes below this are interim responses, which a Function URL response cannot carry. */
const MIN_FINAL_STATUS = 200;

/**
 * One Visitor request's conversation with the CLI. Ends exactly once, through `finish`; every path that
 * ends it has either answered the Visitor or aborted the response.
 */
export class BridgeStream {
  private readonly timers: Timers;
  private readonly sequencer = new Sequencer<ContentItem>();
  private readonly requestTopic: string;
  private readonly streamTopic: string;

  private unsubscribe: Unsubscribe | undefined;
  private finished = false;
  private committed = false;
  private outcome: StreamOutcome = {
    status: 0,
    bytes: 0,
    framesLost: 0,
    duplicatesDropped: 0,
    closeReason: "complete",
  };
  private readonly timings: StreamTimings = {};
  private firstPublishStartedAt: number | undefined;
  private settle!: () => void;
  private readonly settled = new Promise<void>((resolve) => (this.settle = resolve));

  private highestAckedSeq = -1;
  private nextRequestSeq = 0;
  private publishingRequestFrame = false;
  private nextPublishAt = 0;

  private readonly inbox: ContentItem[] = [];
  private draining = false;
  private framesSinceAck = 0;
  private responseBytes = 0;

  private recheckFailures = 0;

  private keepaliveEligible = false;
  private readonly boundary = new EventBoundary();
  private keepaliveWrite: Promise<boolean> | undefined;
  /** A data write is in flight; the CLI is legitimately quiet then, because ACKs wait for the drain. */
  private writing = false;

  constructor(private readonly params: StreamParams) {
    this.timers = new Timers(params.scheduler);
    const streamHex = toHex(params.streamId);
    this.requestTopic = `t/v1/${params.tunnelName}/g/${params.generation}/req`;
    this.streamTopic = `t/v1/${params.tunnelName}/s/${streamHex}`;
  }

  /**
   * Resolves with the outcome, or `undefined` when the subscription failed: nothing was published or written
   * to the Visitor, so the caller may retry on a fresh connection. A failed publish is never retried, since
   * the broker may have delivered it.
   */
  async run(): Promise<StreamOutcome | undefined> {
    const subscribeStartedAt = this.params.scheduler.monotonic();
    try {
      this.unsubscribe = await this.subscribeWithTimeout();
    } catch {
      return undefined;
    }
    this.timings.subscribeMs = this.params.scheduler.monotonic() - subscribeStartedAt;
    this.begin();
    await this.settled;
    this.timers.stopAll();
    // Best effort: the subscription dies with the connection, and the stream id is never reused.
    // The connection may be half-dead and never answer; the Visitor's response is already finished.
    if (this.unsubscribe) {
      await settleWithin(this.params.scheduler, CLEANUP_TIMEOUT_MS, this.unsubscribe());
    }
    return { ...this.outcome, timings: this.timings };
  }

  /** A half-dead cached connection can accept a subscribe and never answer; that must not hang the Visitor. */
  private subscribeWithTimeout(): Promise<Unsubscribe> {
    const { scheduler, transport } = this.params;
    return new Promise((resolve, reject) => {
      let timedOut = false;
      // Called before the timer starts, so a synchronous throw leaves nothing running.
      const subscribing = transport.subscribe(this.streamTopic, {
        onMessage: (payload) => this.onMessage(payload),
        onLost: () =>
          void this.finish("transport_lost", RESPONSES.badGateway, { notifyCli: false }),
      });
      const cancelTimer = scheduler.after(SUBSCRIBE_TIMEOUT_MS, () => {
        timedOut = true;
        // The caller retries on another connection and answers the Visitor from there; this stream's late
        // listener callbacks must not.
        this.finished = true;
        reject(new Error("subscribe timed out"));
      });
      subscribing.then(
        (unsubscribe) => {
          cancelTimer();
          if (timedOut) void unsubscribe().catch(() => undefined);
          else resolve(unsubscribe);
        },
        (error: unknown) => {
          cancelTimer();
          reject(error);
        },
      );
    });
  }

  private begin(): void {
    const { sink } = this.params;
    sink.onClose(() => void this.finish("viewer_closed", RESPONSES.badGateway));
    if (this.finished) return;
    this.timers.start("ack", ACK_WAIT_MS, () => void this.finish("no_ack", RESPONSES.noAck));
    this.timers.start(
      "head",
      this.remaining(RESPONSE_HEAD_DEADLINE_MS),
      () => void this.finish("head_timeout", RESPONSES.timeout),
    );
    this.timers.start(
      "body",
      this.remaining(REQUEST_BODY_DEADLINE_MS),
      () => void this.finish("request_body_timeout", RESPONSES.timeout),
    );
    this.timers.start(
      "duration",
      this.remaining(MAX_STREAM_DURATION_MS),
      () => void this.finish("max_duration", RESPONSES.timeout, { clean: true }),
    );
    this.startSilenceTimer();
    this.schedulePing();
    this.scheduleRecheck(this.remaining(RECHECK_INTERVAL_MS));
    this.pumpRequest();
  }

  private remaining(limitMs: number): number {
    return Math.max(0, limitMs - (this.params.scheduler.now() - this.params.startedAt));
  }

  private startSilenceTimer(): void {
    this.timers.start(
      "silence",
      SILENCE_TIMEOUT_MS,
      () => void this.finish("silence", RESPONSES.timeout),
    );
  }

  private restartIdleTimer(): void {
    this.timers.start(
      "idle",
      IDLE_CEILING_MS,
      () => void this.finish("idle_ceiling", RESPONSES.timeout),
    );
  }

  private schedulePing(): void {
    this.timers.start("ping", PING_INTERVAL_MS, () => {
      // A lost PING only risks the CLI's lease; the next one is 15 s away and the lease is 45 s.
      void this.publishControl(FrameType.PING).catch(() => undefined);
      this.schedulePing();
    });
  }

  /**
   * The first tick is due 30 s after the request started, so a slow setup cannot stretch the window since
   * the first read. Each next tick is scheduled before its read starts, so nothing a read does postpones it.
   */
  private scheduleRecheck(delayMs: number = RECHECK_INTERVAL_MS): void {
    this.timers.start("recheck", delayMs, () => {
      this.scheduleRecheck();
      void this.recheck();
    });
  }

  private async recheck(): Promise<void> {
    let abandoned = false;
    // A hung read must not stand in for a verdict; the next tick issues a fresh one.
    this.timers.start("recheck-read", RECHECK_READ_TIMEOUT_MS, () => {
      abandoned = true;
      void this.recordRecheckFailure();
    });
    try {
      const { tunnel, killed } = await this.params.registry.read(this.params.tunnelName);
      if (abandoned || this.finished) return;
      this.timers.stop("recheck-read");
      this.recheckFailures = 0;
      const reason = this.recheckVerdict(tunnel, killed);
      if (reason) await this.finish(reason, RESPONSES.offline);
    } catch {
      if (abandoned) return;
      this.timers.stop("recheck-read");
      await this.recordRecheckFailure();
    }
  }

  private recheckVerdict(tunnel: TunnelItem | undefined, killed: boolean): CloseReason | undefined {
    if (killed) return "killed";
    if (!tunnel) return "released";
    if (tunnel.generation !== this.params.generation) return "generation_changed";
    if (!this.params.isOwner && !tunnel.visitors.has(this.params.visitor)) return "visitor_removed";
    if (!isLive(tunnel, this.params.scheduler.now())) return "offline";
    return undefined;
  }

  /** A failed read says nothing about authorization, so one is not a reason to cut a Visitor off. */
  private async recordRecheckFailure(): Promise<void> {
    if (this.finished) return;
    this.recheckFailures += 1;
    if (this.recheckFailures >= RECHECK_MAX_CONSECUTIVE_FAILURES) {
      await this.finish("recheck_failed", RESPONSES.badGateway);
    }
  }

  private onMessage(bytes: Uint8Array): void {
    if (this.finished) return;
    let frame: Frame | undefined;
    try {
      frame = receiveFrame(bytes, "bridge");
    } catch (error) {
      if (!(error instanceof CodecError)) throw error;
      void this.finish("bad_frame", RESPONSES.badGateway);
      return;
    }
    if (!frame || toHex(frame.streamId) !== toHex(this.params.streamId)) return;

    if (this.timings.firstFrameMs === undefined && this.firstPublishStartedAt !== undefined) {
      this.timings.firstFrameMs = this.params.scheduler.monotonic() - this.firstPublishStartedAt;
    }

    if (!this.writing) this.startSilenceTimer();
    switch (frame.type) {
      case FrameType.ACK:
        this.onAck(frame);
        break;
      case FrameType.CANCEL:
        void this.finish("cli_cancel", RESPONSES.badGateway, { notifyCli: false });
        break;
      case FrameType.ERROR:
        this.onCliError(frame);
        break;
      case FrameType.RES_HEAD:
      case FrameType.DATA:
      case FrameType.END:
        this.timers.stop("ack");
        if (frame.type === FrameType.DATA && this.committed) this.restartIdleTimer();
        this.onContent({ type: frame.type, seq: frame.seq, payload: frame.payload.slice() });
        break;
    }
  }

  private onAck(frame: Frame): void {
    let seq: number;
    try {
      seq = decodeAck(frame.payload);
    } catch {
      void this.finish("bad_frame", RESPONSES.badGateway);
      return;
    }
    this.timers.stop("ack");
    this.highestAckedSeq = Math.max(this.highestAckedSeq, seq);
    this.pumpRequest();
  }

  private onCliError(frame: Frame): void {
    let code: string;
    try {
      code = decodeErrorPayload(frame.payload).code;
    } catch {
      void this.finish("bad_frame", RESPONSES.badGateway);
      return;
    }
    const response = CLI_ERROR_RESPONSES.get(code) ?? RESPONSES.badGateway;
    void this.finish("cli_error", response, { notifyCli: false });
  }

  private onContent(item: ContentItem): void {
    const now = this.params.scheduler.now();
    try {
      const arrival = this.sequencer.accept(item.seq, item, now);
      if (arrival.kind === "duplicate") this.outcome.duplicatesDropped += 1;
      if (arrival.kind === "delivered") {
        this.inbox.push(...arrival.items);
        if (this.inbox.length > MAX_UNDRAINED_FRAMES) {
          void this.finish("inbox_overflow", RESPONSES.badGateway);
          return;
        }
        void this.drainInbox();
      }
    } catch (error) {
      if (!(error instanceof SequenceError)) throw error;
      this.outcome.framesLost = Math.max(1, this.sequencer.missingCount());
      const reason = error.reason === "gap_timeout" ? "gap_timeout" : "lost_frame";
      void this.finish(reason, RESPONSES.badGateway);
      return;
    }
    this.watchGap();
  }

  private watchGap(): void {
    const deadline = this.sequencer.gapDeadline();
    if (deadline === undefined) {
      this.timers.stop("gap");
      return;
    }
    this.timers.start("gap", Math.max(0, deadline - this.params.scheduler.now()), () => {
      const early = deadline - this.params.scheduler.now();
      if (early > TIMER_EARLY_TOLERANCE_MS) {
        this.watchGap();
        return;
      }
      this.outcome.framesLost = Math.max(1, this.sequencer.missingCount());
      void this.finish("gap_timeout", RESPONSES.badGateway);
    });
  }

  private async drainInbox(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (let item = this.inbox.shift(); item && !this.finished; item = this.inbox.shift()) {
        await this.deliver(item);
      }
    } catch {
      await this.finish("internal_error", RESPONSES.badGateway);
    } finally {
      this.draining = false;
    }
  }

  private async deliver(item: ContentItem): Promise<void> {
    if (item.type === FrameType.RES_HEAD) return this.deliverHead(item);
    if (!this.committed) {
      await this.finish("bad_frame", RESPONSES.badGateway);
      return;
    }
    if (item.type === FrameType.END) {
      await this.finish("complete", RESPONSES.badGateway, { clean: true, notifyCli: false });
      return;
    }
    await this.deliverData(item);
  }

  private async deliverHead(item: ContentItem): Promise<void> {
    if (this.committed || item.seq !== 0) {
      await this.finish("bad_frame", RESPONSES.badGateway);
      return;
    }
    let head;
    try {
      head = decodeResponseHead(item.payload);
    } catch {
      await this.finish("bad_head", RESPONSES.badGateway);
      return;
    }
    if (head.status < MIN_FINAL_STATUS) {
      await this.finish("bad_head", RESPONSES.badGateway);
      return;
    }
    const length = declaredLength(head);
    if (length !== undefined && length > MAX_RESPONSE_BYTES) {
      await this.finish("declared_too_large", RESPONSES.badGateway);
      return;
    }
    this.timers.stop("head");
    this.params.sink.start(toResponseStart(head));
    this.committed = true;
    this.outcome.status = head.status;
    this.keepaliveEligible = isKeepaliveEligible(toResponseStart(head).headers);
    this.armKeepalive();
    this.restartIdleTimer();
    await this.countDrained(item.seq);
  }

  private async deliverData(item: ContentItem): Promise<void> {
    if (this.responseBytes + item.payload.length > MAX_RESPONSE_BYTES) {
      await this.finish("size_limit", RESPONSES.badGateway);
      return;
    }
    // A keepalive still draining must reach the Visitor before the bytes that follow it.
    await this.keepaliveWrite;
    if (this.finished) return;
    this.timers.stop("silence");
    this.timers.stop("keepalive");
    this.writing = true;
    const written = await this.writeBody(item.payload);
    this.writing = false;
    if (!written) return;
    this.startSilenceTimer();
    this.armKeepalive();
    this.responseBytes += item.payload.length;
    this.outcome.bytes = this.responseBytes;
    await this.countDrained(item.seq);
  }

  /**
   * Both a blocked data write and a blocked keepalive write end at the slow-viewer limit; a quiet event
   * stream with nothing to write is not slow. Returns false once the stream has ended, however it did.
   */
  private async writeBody(chunk: Uint8Array): Promise<boolean> {
    this.timers.start(
      "write",
      SLOW_VIEWER_TIMEOUT_MS,
      () => void this.finish("slow_viewer", RESPONSES.badGateway),
    );
    try {
      await this.params.sink.write(chunk);
    } catch {
      await this.finish("viewer_closed", RESPONSES.badGateway);
      return false;
    }
    this.timers.stop("write");
    if (this.finished) return false;
    this.boundary.observe(chunk);
    return true;
  }

  private armKeepalive(): void {
    if (!this.keepaliveEligible) return;
    this.timers.start("keepalive", SSE_KEEPALIVE_MS, () => void this.sendKeepalive());
  }

  /** The write doubles as the disconnect probe: a failure ends the stream and cancels the CLI's request. */
  private async sendKeepalive(): Promise<void> {
    if (!this.boundary.atBlankLine()) {
      this.armKeepalive();
      return;
    }
    const write = this.writeBody(KEEPALIVE_COMMENT);
    this.keepaliveWrite = write;
    const written = await write;
    this.keepaliveWrite = undefined;
    if (written) this.armKeepalive();
  }

  /** The ACK is what lets the CLI send more, so it is withheld until the frames are out of this process. */
  private async countDrained(seq: number): Promise<void> {
    this.framesSinceAck += 1;
    if (this.framesSinceAck < ACK_EVERY_FRAMES) return;
    this.framesSinceAck = 0;
    try {
      await this.publishControl(FrameType.ACK, encodeAck(seq));
    } catch {
      await this.finish("publish_failed", RESPONSES.badGateway, { notifyCli: false });
    }
  }

  private pumpRequest(): void {
    const frames = this.params.requestFrames;
    if (this.finished || this.publishingRequestFrame || this.nextRequestSeq >= frames.length)
      return;
    if (this.nextRequestSeq - (this.highestAckedSeq + 1) >= SEND_WINDOW) return;

    this.publishingRequestFrame = true;
    const wait = Math.max(0, this.nextPublishAt - this.params.scheduler.now());
    if (wait === 0) {
      void this.publishRequestFrame();
      return;
    }
    this.timers.start("pacing", wait, () => void this.publishRequestFrame());
  }

  private async publishRequestFrame(): Promise<void> {
    const frame = this.params.requestFrames[this.nextRequestSeq]!;
    const publishStartedAt = this.params.scheduler.monotonic();
    if (this.nextRequestSeq === 0) this.firstPublishStartedAt = publishStartedAt;
    try {
      await this.params.transport.publish(this.requestTopic, frame);
    } catch {
      await this.finish("publish_failed", RESPONSES.badGateway, { notifyCli: false });
      return;
    }
    if (this.finished) return;
    if (this.nextRequestSeq === 0) {
      this.timings.publishMs = this.params.scheduler.monotonic() - publishStartedAt;
    }
    this.nextRequestSeq += 1;
    this.publishingRequestFrame = false;
    const transferMs = Math.ceil((frame.length * 1000) / PACING_BYTES_PER_SEC);
    this.nextPublishAt =
      this.params.scheduler.now() + Math.max(MIN_PUBLISH_INTERVAL_MS, transferMs);

    if (this.nextRequestSeq === this.params.requestFrames.length) {
      this.timers.stop("body");
      return;
    }
    this.pumpRequest();
  }

  private publishControl(type: number, payload: Uint8Array = new Uint8Array()): Promise<void> {
    const frame = encodeFrame({
      type,
      direction: "to_cli",
      streamId: this.params.streamId,
      seq: 0,
      payload,
    });
    return this.params.transport.publish(this.requestTopic, frame);
  }

  private async finish(
    reason: CloseReason,
    failurePage: PageResponse,
    options: { clean?: boolean; notifyCli?: boolean } = {},
  ): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    this.timers.stopAll();
    this.outcome.closeReason = reason;

    const { sink, pages } = this.params;
    try {
      if (options.clean && this.committed) {
        sink.end();
      } else if (this.committed) {
        sink.destroy();
      } else {
        this.outcome.status = failurePage.status;
        await respondWithPage(sink, pages, failurePage, this.params.requestId);
      }
    } catch {
      // The Visitor's connection is already unusable; destroying it is all that is left to do for them.
      sink.destroy();
    }

    const completedByCli = reason === "complete" || options.notifyCli === false;
    if (!completedByCli) {
      // Best effort: if CANCEL is lost, the CLI's 45 s lease on our ACKs and PINGs ends the request anyway.
      await this.publishControl(FrameType.CANCEL).catch(() => undefined);
    }
    this.settle();
  }
}
