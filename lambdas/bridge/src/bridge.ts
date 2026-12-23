import { toHex } from "./hex.ts";
import { MAX_REQUEST_BODY_BYTES, SUPPORTED_PROTOCOL_VERSION } from "./limits.ts";
import { isLive } from "./presence.ts";
import { RESPONSES, respondWithPage, type PageResponse } from "./pages.ts";
import type { BridgeDeps, RegistryRead, ResponseSink } from "./ports.ts";
import {
  buildRequestFrames,
  buildRequestHead,
  decodeBody,
  decodedBodySize,
  tunnelNameFromHost,
  type FunctionUrlEvent,
} from "./request.ts";
import { isTrustedRequest } from "./secret.ts";
import { BridgeStream, type CloseReason, type StreamOutcome } from "./stream.ts";

const REQUEST_ID_BYTES = 8;
const STREAM_ID_BYTES = 8;

type Verdict =
  | { serve: true; generation: string }
  | { serve: false; response: PageResponse; reason: CloseReason };

/**
 * Serves one Visitor request. The first thing it does is check the origin secret, so nothing else in the
 * system runs for a request that did not come through CloudFront.
 */
export async function handleVisitorRequest(
  event: FunctionUrlEvent,
  sink: ResponseSink,
  deps: BridgeDeps,
): Promise<void> {
  // Consumed before the origin check, so a request that is turned away still counts as this
  // environment's first invocation.
  const coldStart = deps.coldStart();
  const arrivedAt = deps.scheduler.monotonic();
  if (!(await isFromEdge(event, sink, deps))) return;

  const startedAt = deps.scheduler.now();
  const phases: PhaseTimings = { secretsMs: deps.scheduler.monotonic() - arrivedAt };
  const requestId = toHex(deps.randomBytes(REQUEST_ID_BYTES));
  const tunnelHost = event.headers["x-tunnel-host"] ?? "";
  const tunnelName = tunnelNameFromHost(tunnelHost);
  const visitor = event.headers["x-tunnel-user"]?.toLowerCase();

  const tracked = trackSink(sink);
  let outcome: StreamOutcome;
  try {
    outcome = await serve(event, tracked, deps, {
      requestId,
      tunnelName,
      tunnelHost,
      visitor,
      startedAt,
      phases,
    });
  } catch {
    outcome = await recoverFromFailure(tracked, deps, requestId);
  }

  deps.log({
    event: "stream",
    requestId,
    tunnel: tunnelName ?? null,
    visitor: visitor ?? null,
    status: outcome.status,
    bytes: outcome.bytes,
    framesLost: outcome.framesLost,
    duplicatesDropped: outcome.duplicatesDropped,
    closeReason: outcome.closeReason,
    coldStart,
    ...phases,
    ...outcome.timings,
    durationMs: deps.scheduler.now() - startedAt,
  });
}

async function isFromEdge(
  event: FunctionUrlEvent,
  sink: ResponseSink,
  deps: BridgeDeps,
): Promise<boolean> {
  try {
    const secrets = await deps.loadSecrets();
    if (isTrustedRequest(event.headers[deps.secretHeader], secrets)) return true;
    await plainResponse(sink, 403, "forbidden");
  } catch {
    await plainResponse(sink, 500, "unavailable");
  }
  return false;
}

async function plainResponse(sink: ResponseSink, status: number, body: string): Promise<void> {
  sink.start({ status, headers: { "content-type": "text/plain; charset=utf-8" }, cookies: [] });
  await sink.write(Buffer.from(body));
  sink.end();
}

/** Setup phases the bridge itself runs before it hands over to the stream, in ms. `secretsMs` precedes `durationMs`'s start. */
interface PhaseTimings {
  secretsMs: number;
  registryMs?: number;
  connectMs?: number;
}

interface RequestContext {
  requestId: string;
  tunnelName: string | undefined;
  tunnelHost: string;
  visitor: string | undefined;
  startedAt: number;
  phases: PhaseTimings;
}

async function serve(
  event: FunctionUrlEvent,
  sink: TrackedSink,
  deps: BridgeDeps,
  context: RequestContext,
): Promise<StreamOutcome> {
  const { requestId, tunnelName, visitor } = context;
  const answer = (response: PageResponse, reason: CloseReason) =>
    answerWithPage(sink, deps, response, requestId, reason);

  if (event.headers["upgrade"] !== undefined)
    return answer(RESPONSES.upgradeUnsupported, "bad_request");
  if (!visitor) {
    await plainResponse(sink, 403, "forbidden");
    return { ...viewerGone(), status: 403, closeReason: "no_identity" };
  }
  if (tunnelName === undefined) return answer(RESPONSES.offline, "offline");

  const registryStartedAt = deps.scheduler.monotonic();
  const { tunnel, killed } = await deps.registry.read(tunnelName);
  context.phases.registryMs = deps.scheduler.monotonic() - registryStartedAt;
  const isOwner = visitor === deps.ownerEmail.toLowerCase();
  const verdict = judge({ tunnel, killed, visitor, isOwner }, deps.scheduler.now());
  if (!verdict.serve) return answer(verdict.response, verdict.reason);

  if (decodedBodySize(event) > MAX_REQUEST_BODY_BYTES)
    return answer(RESPONSES.tooLarge, "too_large");

  const head = buildRequestHead(event, {
    requestId,
    secretHeader: deps.secretHeader,
    tunnelHost: context.tunnelHost,
  });
  const body = decodeBody(event);

  // A connection that cannot be opened or subscribed on is replaced once. Nothing has been published by
  // then. A failed publish is never retried, because the broker may still have delivered it and the
  // request might not be safe to repeat.
  for (const fresh of [false, true]) {
    if (sink.closed()) return viewerGone();
    const streamId = deps.randomBytes(STREAM_ID_BYTES);
    const requestFrames = buildRequestFrames(streamId, head, body);
    if (!requestFrames) return answer(RESPONSES.headTooLarge, "head_too_large");

    const connectStartedAt = deps.scheduler.monotonic();
    const transport = await deps.connect(fresh).catch(() => undefined);
    context.phases.connectMs =
      (context.phases.connectMs ?? 0) + (deps.scheduler.monotonic() - connectStartedAt);
    if (sink.closed()) return viewerGone();
    if (!transport) continue;

    const outcome = await new BridgeStream({
      tunnelName,
      generation: verdict.generation,
      requestId,
      startedAt: context.startedAt,
      streamId,
      requestFrames,
      transport,
      sink,
      pages: deps.pages,
      scheduler: deps.scheduler,
      registry: deps.registry,
      visitor,
      isOwner,
    }).run();
    if (outcome) return outcome;
  }
  return answer(RESPONSES.badGateway, "connect_failed");
}

function viewerGone(): StreamOutcome {
  return { status: 0, bytes: 0, framesLost: 0, duplicatesDropped: 0, closeReason: "viewer_closed" };
}

/**
 * Every reason a Visitor cannot reach a Tunnel (unclaimed, not on its list, offline) returns the same page
 * and does the same work, so none can be told from another. Access is judged before presence, so only
 * someone entitled to the Tunnel learns that its CLI needs updating. The real reason goes to the log only.
 */
function judge(
  { tunnel, killed, visitor, isOwner }: RegistryRead & { visitor: string; isOwner: boolean },
  now: number,
): Verdict {
  if (killed) return { serve: false, response: RESPONSES.offline, reason: "killed" };
  if (!tunnel) return { serve: false, response: RESPONSES.offline, reason: "offline" };

  if (!isOwner && !tunnel.visitors.has(visitor)) {
    return { serve: false, response: RESPONSES.offline, reason: "not_on_visitor_list" };
  }

  if (!isLive(tunnel, now)) {
    return { serve: false, response: RESPONSES.offline, reason: "offline" };
  }
  if (tunnel.protocolVersion !== SUPPORTED_PROTOCOL_VERSION) {
    return { serve: false, response: RESPONSES.update, reason: "update_required" };
  }
  return { serve: true, generation: tunnel.generation };
}

async function answerWithPage(
  sink: ResponseSink,
  deps: BridgeDeps,
  response: PageResponse,
  requestId: string,
  closeReason: CloseReason,
): Promise<StreamOutcome> {
  await respondWithPage(sink, deps.pages, response, requestId);
  return {
    status: response.status,
    bytes: 0,
    framesLost: 0,
    duplicatesDropped: 0,
    closeReason,
  };
}

interface TrackedSink extends ResponseSink {
  started(): boolean;
  /** True once the Visitor's connection has closed, however long ago. */
  closed(): boolean;
}

/**
 * Registered at request start so a Visitor who leaves during setup is noticed. A listener added after the
 * close is told at once. Also remembers whether the response was started, since a second `start` is an
 * error in the Lambda runtime.
 */
function trackSink(sink: ResponseSink): TrackedSink {
  let started = false;
  let closed = false;
  const listeners: (() => void)[] = [];
  sink.onClose(() => {
    closed = true;
    listeners.splice(0).forEach((listener) => listener());
  });
  return {
    start: (head) => {
      started = true;
      sink.start(head);
    },
    write: (chunk) => sink.write(chunk),
    end: () => sink.end(),
    destroy: () => sink.destroy(),
    onClose: (listener) => {
      if (closed) listener();
      else listeners.push(listener);
    },
    started: () => started,
    closed: () => closed,
  };
}

/** The last resort: answer with the error page if nothing was sent yet, otherwise abort; always report. */
async function recoverFromFailure(
  tracked: TrackedSink,
  deps: BridgeDeps,
  requestId: string,
): Promise<StreamOutcome> {
  const outcome: StreamOutcome = {
    status: 0,
    bytes: 0,
    framesLost: 0,
    duplicatesDropped: 0,
    closeReason: "internal_error",
  };
  if (!tracked.started()) {
    try {
      await respondWithPage(tracked, deps.pages, RESPONSES.badGateway, requestId);
      outcome.status = RESPONSES.badGateway.status;
      return outcome;
    } catch {
      // Fall through to aborting the response.
    }
  }
  tracked.destroy();
  return outcome;
}
