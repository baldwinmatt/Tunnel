import {
  FrameType,
  MAX_PAYLOAD_BYTES,
  encodeFrame,
  encodeRequestHead,
  type HeaderPair,
  type RequestHead,
} from "@tunnel/codec";

/** The subset of the Function URL payload (format 2.0) the bridge reads. */
export interface FunctionUrlEvent {
  rawPath: string;
  /** Without the leading `?`. */
  rawQueryString: string;
  headers: Record<string, string | undefined>;
  cookies?: string[];
  requestContext: { http: { method: string } };
  body?: string;
  isBase64Encoded: boolean;
}

const NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{1,30})[a-z0-9]$/;
const DROPPED_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "cookie",
  "x-tunnel-host",
  "x-tunnel-request-id",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
]);
const DROPPED_PREFIXES = ["x-amzn-"];

/**
 * The Tunnel name is the first label of the Visitor's host. Which parent domain follows is a deploy-time
 * value the bridge does not need: a host that is not under it never gets this far.
 */
export function tunnelNameFromHost(host: string): string | undefined {
  const label = host.split(":")[0]!.split(".")[0]!;
  if (label.startsWith("xn--")) return undefined;
  return NAME_PATTERN.test(label) ? label : undefined;
}

export function decodedBodySize(event: FunctionUrlEvent): number {
  const body = event.body;
  if (!body) return 0;
  if (!event.isBase64Encoded) return Buffer.byteLength(body);
  const padding = body.endsWith("==") ? 2 : body.endsWith("=") ? 1 : 0;
  return (body.length / 4) * 3 - padding;
}

export function decodeBody(event: FunctionUrlEvent): Uint8Array {
  if (!event.body) return new Uint8Array();
  return Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8");
}

interface HeadContext {
  requestId: string;
  secretHeader: string;
  tunnelHost: string;
}

export function buildRequestHead(event: FunctionUrlEvent, context: HeadContext): RequestHead {
  const headers: HeaderPair[] = [["host", context.tunnelHost]];
  for (const [name, value] of Object.entries(event.headers)) {
    if (value === undefined || isDroppedHeader(name, context.secretHeader)) continue;
    headers.push([name, value]);
  }
  if (event.cookies?.length) headers.push(["cookie", event.cookies.join("; ")]);
  headers.push(["x-tunnel-request-id", context.requestId]);

  const head: RequestHead = {
    method: event.requestContext.http.method,
    path: event.rawPath,
    headers,
  };
  if (event.rawQueryString) head.query = event.rawQueryString;
  return head;
}

function isDroppedHeader(name: string, secretHeader: string): boolean {
  return (
    name === secretHeader ||
    DROPPED_HEADERS.has(name) ||
    DROPPED_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

/** Every encoded request frame in seq order; `undefined` when the head alone exceeds one frame (431). */
export function buildRequestFrames(
  streamId: Uint8Array,
  head: RequestHead,
  body: Uint8Array,
): Uint8Array[] | undefined {
  const headPayload = encodeRequestHead(head);
  if (headPayload.length > MAX_PAYLOAD_BYTES) return undefined;

  const payloads: [number, Uint8Array][] = [[FrameType.REQ_HEAD, headPayload]];
  for (let offset = 0; offset < body.length; offset += MAX_PAYLOAD_BYTES) {
    payloads.push([FrameType.DATA, body.subarray(offset, offset + MAX_PAYLOAD_BYTES)]);
  }
  payloads.push([FrameType.END, new Uint8Array()]);

  return payloads.map(([type, payload], seq) =>
    encodeFrame({ type, direction: "to_cli", streamId, seq, payload }),
  );
}
