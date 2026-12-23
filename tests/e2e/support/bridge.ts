import { randomBytes } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { FrameType, decodeAck, decodeFrame } from "@tunnel/codec";
import mqtt from "mqtt";
import { handleVisitorRequest } from "../../../lambdas/bridge/src/bridge.ts";
import { createMqttTransport } from "../../../lambdas/bridge/src/mqtt-transport.ts";
import { createPageStore } from "../../../lambdas/bridge/src/pages.ts";
import type {
  BridgeDeps,
  BridgeTransport,
  LogLine,
  MessageListener,
  ResponseSink,
  TunnelItem,
} from "../../../lambdas/bridge/src/ports.ts";
import type { FunctionUrlEvent } from "../../../lambdas/bridge/src/request.ts";
import { createTransportCache } from "../../../lambdas/bridge/src/transport-cache.ts";
import { acceleratedScheduler } from "./clock.ts";
import { environment } from "./environment.ts";
import { eventually } from "./waiting.ts";

export const OWNER = "owner@example.test";
export const VISITOR = "visitor@example.test";
const INGRESS_HEADER = "x-tunnel-ingress";
const INGRESS_SECRET = "e2e-secret-0123456789-abcdefghijklmn";

export interface TracedFrame {
  /** Real milliseconds since the bridge started. */
  atMs: number;
  direction: "to_cli" | "to_bridge";
  type: number;
  seq: number;
  streamId: string;
  bytes: number;
  /** The cumulative seq an `ACK` carries. */
  ack?: number;
}

/** Faults injected on the bridge's side of the broker connection. */
export interface BridgeFaults {
  /** Silently drop `PING` and `ACK` toward the CLI, as a bridge that went quiet would. */
  dropControlToCli: boolean;
  /** Publish every request frame twice, as QoS 1 may redeliver. */
  duplicateRequestFrames: boolean;
}

export interface Bridge {
  /** Base URL Visitors use; the HTTP front calls the real bridge code per request. */
  readonly url: string;
  readonly logs: readonly LogLine[];
  readonly trace: readonly TracedFrame[];
  readonly faults: BridgeFaults;
  /** The first stream log line matching `matches`, for outcomes that settle after the Visitor has its answer. */
  waitForLog(describe: string, matches: (line: LogLine) => boolean): Promise<LogLine>;
  /** What the registry now says about the Tunnel, as the CLI's presence write would set it. */
  setPresence(generation: string): void;
  /** Takes the Visitor off the Tunnel's list, as `visitors rm` would. */
  removeVisitor(email: string): void;
  /** Engages or clears the kill flag. */
  setKilled(engaged: boolean): void;
  stop(): Promise<void>;
}

export interface BridgeOptions {
  name: string;
  speedup: number;
  visitors?: string[];
}

export async function startBridge(options: BridgeOptions): Promise<Bridge> {
  const logs: LogLine[] = [];
  const trace: TracedFrame[] = [];
  const faults: BridgeFaults = { dropControlToCli: false, duplicateRequestFrames: false };
  const startedAt = performance.now();
  const trail = (direction: TracedFrame["direction"], bytes: Uint8Array) => {
    const frame = decodeFrame(bytes);
    const traced: TracedFrame = {
      atMs: performance.now() - startedAt,
      direction,
      type: frame.type,
      seq: frame.seq,
      streamId: Buffer.from(frame.streamId).toString("hex"),
      bytes: bytes.length,
    };
    if (frame.type === FrameType.ACK) traced.ack = decodeAck(frame.payload);
    trace.push(traced);
  };

  let tunnel: TunnelItem | undefined;
  let killed = false;
  const scheduler = acceleratedScheduler(options.speedup);
  const opened: BridgeTransport[] = [];
  const transports = createTransportCache(async () => {
    const transport = withFaults(
      await createMqttTransport({
        endpoint: "iot.example.test",
        region: "example-region-1",
        credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "example" }),
        clientId: `br_${randomBytes(8).toString("hex")}`,
        // The presigned URL is built and ignored: the broker takes plain MQTT on loopback.
        connect: (_url, mqttOptions) =>
          mqtt.connectAsync(`mqtt://127.0.0.1:${environment.brokerPort}`, mqttOptions),
      }),
      faults,
      trail,
    );
    opened.push(transport);
    return transport;
  }, scheduler);

  const deps: BridgeDeps = {
    secretHeader: INGRESS_HEADER,
    coldStart: () => false,
    loadSecrets: async () => ({ current: INGRESS_SECRET }),
    registry: {
      read: async (name) => ({ tunnel: name === options.name ? tunnel : undefined, killed }),
    },
    pages: createPageStore(async () => ({}), scheduler),
    connect: transports.connect,
    release: transports.release,
    scheduler,
    randomBytes: (length) => randomBytes(length),
    log: (line) => logs.push(line),
    ownerEmail: OWNER,
  };

  const server = createServer((request, response) => {
    void serveVisitor(request, response);
  });
  async function serveVisitor(
    request: import("node:http").IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(request.url ?? "/", "http://placeholder");
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(", ") : value;
    }
    headers[INGRESS_HEADER] = INGRESS_SECRET;
    headers["x-tunnel-host"] = `${options.name}.t.example.test`;
    headers["x-tunnel-user"] ??= VISITOR;

    // Function URL events carry cookies as their own list, not as a header.
    const cookies = headers["cookie"]?.split("; ");
    delete headers["cookie"];

    const event: FunctionUrlEvent = {
      rawPath: url.pathname,
      rawQueryString: url.search.slice(1),
      headers,
      requestContext: { http: { method: request.method ?? "GET" } },
      isBase64Encoded: true,
    };
    if (cookies) event.cookies = cookies;
    if (body.length > 0) event.body = body.toString("base64");
    await handleVisitorRequest(event, responseSink(response), deps);
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    logs,
    trace,
    faults,
    waitForLog: (describe, matches) => eventually(describe, () => logs.find(matches)),
    setPresence(generation) {
      tunnel = {
        visitors: new Set([VISITOR, ...(options.visitors ?? [])]),
        generation,
        state: "ready",
        leaseExpiresAt: Math.floor(scheduler.now() / 1000) + 10_000_000,
        protocolVersion: 1,
      };
    },
    removeVisitor(email) {
      (tunnel?.visitors as Set<string> | undefined)?.delete(email);
    },
    setKilled(engaged) {
      killed = engaged;
    },
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all(opened.map((transport) => transport.close().catch(() => undefined)));
    },
  };
}

/** The Lambda response stream, as an HTTP response a Visitor can read. */
function responseSink(response: ServerResponse): ResponseSink {
  return {
    start(head) {
      response.statusCode = head.status;
      for (const [name, value] of Object.entries(head.headers)) response.setHeader(name, value);
      if (head.cookies.length > 0) response.setHeader("set-cookie", [...head.cookies]);
      response.flushHeaders();
    },
    write: (chunk) =>
      new Promise((resolve, reject) => {
        response.write(chunk, (error) => (error ? reject(error) : resolve()));
      }),
    end: () => response.end(),
    destroy: () => response.destroy(),
    onClose: (listener) => response.on("close", listener),
  };
}

function withFaults(
  inner: BridgeTransport,
  faults: BridgeFaults,
  trail: (direction: TracedFrame["direction"], bytes: Uint8Array) => void,
): BridgeTransport {
  return {
    async publish(topic, payload) {
      const type = payload[0];
      if (faults.dropControlToCli && (type === FrameType.PING || type === FrameType.ACK)) return;
      trail("to_cli", payload);
      await inner.publish(topic, payload);
      if (faults.duplicateRequestFrames && topic.endsWith("/req") && isRequestContent(type)) {
        trail("to_cli", payload);
        await inner.publish(topic, payload);
      }
    },
    subscribe(topic, listener) {
      const traced: MessageListener = {
        onMessage(payload) {
          trail("to_bridge", payload);
          listener.onMessage(payload);
        },
        onLost: () => listener.onLost(),
      };
      return inner.subscribe(topic, traced);
    },
    close: () => inner.close(),
    isConnected: () => inner.isConnected(),
  };
}

function isRequestContent(type: number | undefined): boolean {
  return type === FrameType.REQ_HEAD || type === FrameType.DATA || type === FrameType.END;
}
