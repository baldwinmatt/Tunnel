import { toHex } from "./hex.ts";
import { MAX_REQUEST_BODY_BYTES, SUPPORTED_PROTOCOL_VERSION } from "./limits.ts";
import { RESPONSES, respondWithPage, type PageResponse } from "./pages.ts";
import type { BridgeDeps, ResponseSink, TunnelItem } from "./ports.ts";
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
  if (!(await isFromEdge(event, sink, deps))) return;

  const startedAt = deps.scheduler.now();
  const requestId = toHex(deps.randomBytes(REQUEST_ID_BYTES));
  const tunnelHost = event.headers["x-tunnel-host"] ?? "";
  const tunnelName = tunnelNameFromHost(tunnelHost);
  const visitor = event.headers["x-tunnel-user"]?.toLowerCase();

  const tracked = trackStart(sink);
  let outcome: StreamOutcome;
  try {
    outcome = await serve(event, tracked.sink, deps, {
      requestId,
      tunnelName,
      tunnelHost,
      visitor,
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

interface RequestContext {
  requestId: string;
  tunnelName: string | undefined;
  tunnelHost: string;
  visitor: string | undefined;
}

async function serve(
  event: FunctionUrlEvent,
  sink: ResponseSink,
  deps: BridgeDeps,
  context: RequestContext,
): Promise<StreamOutcome> {
  const { requestId, tunnelName, visitor } = context;
  const answer = (response: PageResponse, reason: CloseReason) =>
    answerWithPage(sink, deps, response, requestId, reason);

  if (event.headers["upgrade"] !== undefined)
    return answer(RESPONSES.upgradeUnsupported, "bad_request");
  if (tunnelName === undefined) return answer(RESPONSES.offline, "offline");

  const tunnel = await deps.registry.getTunnel(tunnelName);
  const verdict = judge(tunnel, visitor, deps);
  if (!verdict.serve) return answer(verdict.response, verdict.reason);

  if (decodedBodySize(event) > MAX_REQUEST_BODY_BYTES)
    return answer(RESPONSES.tooLarge, "too_large");

  const streamId = deps.randomBytes(STREAM_ID_BYTES);
  const head = buildRequestHead(event, {
    requestId,
    secretHeader: deps.secretHeader,
    tunnelHost: context.tunnelHost,
  });
  const requestFrames = buildRequestFrames(streamId, head, decodeBody(event));
  if (!requestFrames) return answer(RESPONSES.headTooLarge, "head_too_large");

  const transport = await deps.connect();
  const stream = new BridgeStream({
    tunnelName,
    generation: verdict.generation,
    requestId,
    streamId,
    requestFrames,
    transport,
    sink,
    pages: deps.pages,
    scheduler: deps.scheduler,
  });
  return stream.run();
}

/**
 * Access is judged before presence, so only someone entitled to the Tunnel learns whether it is online.
 * An unclaimed name and an offline one read the same.
 */
function judge(
  tunnel: TunnelItem | undefined,
  visitor: string | undefined,
  deps: BridgeDeps,
): Verdict {
  if (!tunnel) return { serve: false, response: RESPONSES.offline, reason: "offline" };

  const isOwner = visitor === deps.ownerEmail.toLowerCase();
  if (!visitor || (!isOwner && !tunnel.visitors.has(visitor))) {
    return { serve: false, response: RESPONSES.forbidden, reason: "forbidden" };
  }

  const leaseLive =
    tunnel.leaseExpiresAt !== undefined && tunnel.leaseExpiresAt * 1000 > deps.scheduler.now();
  if (tunnel.generation === undefined || tunnel.state !== "ready" || !leaseLive) {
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

/** Remembers whether the response was started, since a second `start` is an error in the Lambda runtime. */
function trackStart(sink: ResponseSink): { sink: ResponseSink; started: () => boolean } {
  let started = false;
  const wrapped: ResponseSink = {
    start: (head) => {
      started = true;
      sink.start(head);
    },
    write: (chunk) => sink.write(chunk),
    end: () => sink.end(),
    destroy: () => sink.destroy(),
    onClose: (listener) => sink.onClose(listener),
  };
  return { sink: wrapped, started: () => started };
}

/** The last resort: answer with the error page if nothing was sent yet, otherwise abort; always report. */
async function recoverFromFailure(
  tracked: { sink: ResponseSink; started: () => boolean },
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
      await respondWithPage(tracked.sink, deps.pages, RESPONSES.badGateway, requestId);
      outcome.status = RESPONSES.badGateway.status;
      return outcome;
    } catch {
      // Fall through to aborting the response.
    }
  }
  tracked.sink.destroy();
  return outcome;
}
