import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { eventually } from "./waiting.ts";

export interface SeenRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

export type OriginHandler = (
  request: SeenRequest,
  response: ServerResponse,
  onAbort: (callback: () => void) => void,
) => void | Promise<void>;

export interface Origin {
  readonly port: number;
  readonly requests: readonly SeenRequest[];
  /** How many responses were cut off before the Origin finished them. */
  readonly aborted: number;
  waitForRequests(count: number): Promise<void>;
  waitForAborted(count: number): Promise<void>;
  stop(): Promise<void>;
}

/**
 * A real HTTP server on loopback. The handler runs once the request body is in, as an Origin
 * behind the CLI sees it, and learns of the CLI dropping its connection through `onAbort`.
 */
export async function startOrigin(handler: OriginHandler): Promise<Origin> {
  const requests: SeenRequest[] = [];
  let aborted = 0;
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const seen: SeenRequest = {
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(seen);
      const abortCallbacks: (() => void)[] = [];
      response.on("close", () => {
        if (response.writableFinished) return;
        aborted += 1;
        abortCallbacks.forEach((callback) => callback());
      });
      void Promise.resolve(
        handler(seen, response, (callback) => abortCallbacks.push(callback)),
      ).catch(() => response.destroy());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    requests,
    get aborted() {
      return aborted;
    },
    async waitForRequests(count) {
      await eventually(`${count} request(s) at the Origin`, () =>
        requests.length >= count ? true : undefined,
      );
    },
    async waitForAborted(count) {
      await eventually(`${count} aborted response(s) at the Origin`, () =>
        aborted >= count ? true : undefined,
      );
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A loopback port nothing listens on, for an Origin that refuses connections. */
export async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
