import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Reply } from "./expect.ts";

export interface HttpOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  timeoutMs?: number;
  /** Sent as the request path exactly as written, where a URL would normalise `..` and `//`. */
  rawPath?: string;
  /** Bytes of the response body kept as text; the rest is counted and discarded. */
  bodyLimit?: number;
}

export interface LiveResponse {
  status: number;
  headers: [string, string][];
  stream: IncomingMessage;
  request: ClientRequest;
  startedAt: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_BODY_LIMIT = 64 * 1024;

function pairs(raw: string[]): [string, string][] {
  const out: [string, string][] = [];
  for (let index = 0; index < raw.length; index += 2) out.push([raw[index]!, raw[index + 1]!]);
  return out;
}

/** Resolves when the response head arrives; the caller reads or destroys the stream. */
export function open(url: string, options: HttpOptions = {}): Promise<LiveResponse> {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const request = httpsRequest(
      url,
      {
        method: options.method ?? "GET",
        headers: options.headers,
        agent: false,
        ...(options.rawPath === undefined ? {} : { path: options.rawPath }),
      },
      (stream) =>
        resolve({
          status: stream.statusCode ?? 0,
          headers: pairs(stream.rawHeaders),
          stream,
          request,
          startedAt,
        }),
    );
    request.setTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, () =>
      request.destroy(
        new Error(`no response within ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms`),
      ),
    );
    request.on("error", reject);
    request.end(options.body);
  });
}

export async function send(url: string, options: HttpOptions = {}): Promise<Reply> {
  const live = await open(url, options);
  const limit = options.bodyLimit ?? DEFAULT_BODY_LIMIT;
  const kept: Buffer[] = [];
  let keptBytes = 0;
  let bytes = 0;
  for await (const chunk of live.stream as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (keptBytes < limit) {
      kept.push(chunk);
      keptBytes += chunk.length;
    }
  }
  return {
    status: live.status,
    headers: live.headers,
    body: Buffer.concat(kept).subarray(0, limit).toString("utf8"),
    bytes,
    elapsedMs: Math.round(performance.now() - live.startedAt),
  };
}
