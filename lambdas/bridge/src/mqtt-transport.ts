import { Sha256 } from "@aws-crypto/sha256-js";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AwsCredentialIdentityProvider } from "@smithy/types";
import mqtt from "mqtt";
import type { BridgeTransport, MessageListener } from "./ports.ts";

/** The slice of mqtt.js's client the transport uses, so tests can stub it. */
export interface MqttClientLike {
  readonly connected: boolean;
  on(event: "message", handler: (topic: string, payload: Uint8Array) => void): unknown;
  on(event: "close", handler: () => void): unknown;
  on(event: "error", handler: (error: Error) => void): unknown;
  publishAsync(topic: string, message: Buffer, options: { qos: 1 }): Promise<unknown>;
  subscribeAsync(topic: string, options: { qos: 1 }): Promise<unknown>;
  unsubscribeAsync(topic: string): Promise<unknown>;
  /** `force` skips waiting for in-flight packets, which a half-dead connection never acknowledges. */
  endAsync(force?: boolean): Promise<void>;
}

export interface MqttTransportOptions {
  /** IoT data endpoint host name. */
  endpoint: string;
  region: string;
  credentials: AwsCredentialIdentityProvider;
  /** Must start with `br_`: the bridge role's `iot:Connect` is scoped to `client/br_*`. */
  clientId: string;
  now?: () => Date;
  connect?: (url: string, options: mqtt.IClientOptions) => Promise<MqttClientLike>;
}

const PRESIGN_EXPIRES_SECONDS = 300;

/**
 * IoT Core takes MQTT over a SigV4-presigned websocket URL. The session token must be appended after the
 * signature, not signed, or the connection is refused.
 */
export async function presignIotUrl(
  options: Pick<MqttTransportOptions, "endpoint" | "region" | "credentials" | "now">,
): Promise<string> {
  const { accessKeyId, secretAccessKey, sessionToken } = await options.credentials();
  const signer = new SignatureV4({
    service: "iotdevicegateway",
    region: options.region,
    credentials: { accessKeyId, secretAccessKey },
    sha256: Sha256,
  });
  const request = new HttpRequest({
    method: "GET",
    protocol: "wss:",
    hostname: options.endpoint,
    path: "/mqtt",
    headers: { host: options.endpoint },
  });
  const signed = await signer.presign(request, {
    expiresIn: PRESIGN_EXPIRES_SECONDS,
    signingDate: options.now?.() ?? new Date(),
  });

  const parameters = Object.entries(signed.query ?? {}).map(
    ([name, value]) => `${encode(name)}=${encode(String(value))}`,
  );
  if (sessionToken) parameters.push(`X-Amz-Security-Token=${encode(sessionToken)}`);
  return `wss://${options.endpoint}/mqtt?${parameters.join("&")}`;
}

function encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export async function createMqttTransport(options: MqttTransportOptions): Promise<BridgeTransport> {
  const url = await presignIotUrl(options);
  const connect = options.connect ?? defaultConnect;
  const client = await connect(url, {
    clientId: options.clientId,
    protocolVersion: 4,
    clean: true,
    reconnectPeriod: 0,
  });

  const listeners = new Map<string, MessageListener>();
  let closed = false;
  // An unhandled `error` event would crash the execution environment. The failure also ends in `close`,
  // which is where recovery happens; the error itself can carry the presigned URL, so it is not logged.
  client.on("error", () => undefined);
  client.on("message", (topic, payload) => listeners.get(topic)?.onMessage(payload));
  client.on("close", () => {
    closed = true;
    const lost = [...listeners.values()];
    listeners.clear();
    lost.forEach((listener) => listener.onLost());
  });

  return {
    async publish(topic, payload) {
      const message = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
      await client.publishAsync(topic, message, { qos: 1 });
    },
    async subscribe(topic, listener) {
      listeners.set(topic, listener);
      try {
        await client.subscribeAsync(topic, { qos: 1 });
      } catch (error) {
        listeners.delete(topic);
        throw error;
      }
      return async () => {
        listeners.delete(topic);
        await client.unsubscribeAsync(topic);
      };
    },
    async close() {
      await client.endAsync(true);
    },
    isConnected: () => !closed && client.connected,
  };
}

function defaultConnect(url: string, options: mqtt.IClientOptions): Promise<MqttClientLike> {
  return mqtt.connectAsync(url, options);
}
