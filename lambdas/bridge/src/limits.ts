/** Protocol and guardrail numbers from `docs/spec.md` sections 3.3, 3.5 and 4. */

export const SUPPORTED_PROTOCOL_VERSION = 1;

export const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
/** Long downloads are best-effort: Function URLs truncate a streamed response silently past their quota. */
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** Content frames the bridge may have unacknowledged while uploading. */
export const SEND_WINDOW = 4;
/** Out-of-order frames buffered before the stream fails. Looser than the window, as in `tunnel-proto`. */
export const RECEIVE_BUFFER_FRAMES = 16;
/** Content frames drained to the Visitor between cumulative ACKs. */
export const ACK_EVERY_FRAMES = 4;

export const PACING_BYTES_PER_SEC = 400 * 1024;
export const MIN_PUBLISH_INTERVAL_MS = 20;

export const ACK_WAIT_MS = 3_000;
export const RESPONSE_HEAD_DEADLINE_MS = 50_000;
export const REQUEST_BODY_DEADLINE_MS = 30_000;
export const GAP_TIMEOUT_MS = 2_000;
export const SILENCE_TIMEOUT_MS = 45_000;
export const PING_INTERVAL_MS = 15_000;
export const SLOW_VIEWER_TIMEOUT_MS = 30_000;
export const SSE_KEEPALIVE_MS = 15_000;
export const SUBSCRIBE_TIMEOUT_MS = 10_000;
/** How often an open stream re-reads its Tunnel item and the kill flag. */
export const RECHECK_INTERVAL_MS = 30_000;
/** A re-check read that has not answered by now counts as failed; the next tick reads afresh. */
export const RECHECK_READ_TIMEOUT_MS = 5_000;
export const RECHECK_MAX_CONSECUTIVE_FAILURES = 3;
export const MAX_STREAM_DURATION_MS = 880_000;
/**
 * How long past the 880 s clean cut an invocation may run. The stream's own deadline normally ends it
 * first; this bounds an invocation whose cause of hanging nobody foresaw, well inside the 900 s timeout.
 */
export const HANDLER_CEILING_GRACE_MS = 5_000;
/**
 * A started response with no DATA from the CLI for this long is aborted. PING and ACK do not count: a CLI
 * whose Origin request is still open sends them forever, so only DATA shows the response is going anywhere.
 */
export const IDLE_CEILING_MS = 120_000;

export const BUSY_RETRY_AFTER_SECONDS = 2;
/** Cleanup on a connection that may be half-dead must never hold up the Visitor's request for longer. */
export const CLEANUP_TIMEOUT_MS = 2_000;
/** A pages bucket read that has not answered by now is given up on, so an error page is never held hostage. */
export const PAGE_LOAD_TIMEOUT_MS = 3_000;
