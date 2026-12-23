import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

/** Byte `index` of every deterministic body; checks recompute it to verify what arrived. */
export function patternBytes(offset: number, length: number): Buffer {
  const out = Buffer.alloc(length);
  for (let index = 0; index < length; index++) out[index] = ((offset + index) * 31 + 7) & 0xff;
  return out;
}

export interface Fixture {
  readonly port: number;
  readonly state: {
    requests: number;
    /** Requests whose client went away before the response finished. */
    closedEarly: { path: string; atMs: number }[];
    /** Every request that is over, whether the response finished or the client went away first. */
    ended: { path: string; atMs: number; early: boolean }[];
  };
  stop(): Promise<void>;
}

const CHUNK_BYTES = 64 * 1024;
const page = readFileSync(fileURLToPath(new URL("./page.html", import.meta.url)));

export async function startFixture(options: { id: string; port: number }): Promise<Fixture> {
  const state: Fixture["state"] = { requests: 0, closedEarly: [], ended: [] };
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((request, response) => {
    state.requests++;
    const url = new URL(request.url ?? "/", "http://fixture.invalid");
    response.on("close", () => {
      const early = !response.writableFinished;
      const atMs = Date.now();
      if (early) state.closedEarly.push({ path: url.pathname, atMs });
      state.ended.push({ path: url.pathname, atMs, early });
    });
    route(options.id, request, response, url).catch(() => response.destroy());
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "EADDRINUSE"
          ? new Error(
              `port ${options.port} is in use by another process: stop it or set FIXTURE_PORT to a free port`,
            )
          : error,
      );
    });
    server.listen(options.port, "127.0.0.1", resolve);
  });

  return {
    port: (server.address() as AddressInfo).port,
    state,
    stop: () =>
      new Promise<void>((resolve) => {
        sockets.forEach((socket) => socket.destroy());
        server.close(() => resolve());
      }),
  };
}

async function route(
  id: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<void> {
  const [, first = "", second = ""] = url.pathname.split("/");
  response.setHeader("x-fixture", id);

  if (url.pathname === "/") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
  } else if (first === "echo" || first === "upload") {
    await echo(id, request, response, url);
  } else if (first === "status") {
    response
      .writeHead(Number(second), { "content-type": "text/plain" })
      .end(`origin-status-${second}`);
  } else if (first === "sleep") {
    await delay(Number(second));
    response.writeHead(200, { "content-type": "text/plain" }).end("slept");
  } else if (first === "bytes" || first === "bytes-chunked") {
    await sendPattern(response, Number(second), first === "bytes");
  } else if (first === "cut") {
    await cut(response);
  } else if (first === "sse") {
    await events(response, url);
  } else if (first === "cookies") {
    cookies(request, response);
  } else if (first === "headers") {
    response.setHeader("x-dup", ["one", "two"]);
    for (const letter of ["a", "b", "c"]) response.setHeader(`x-order-${letter}`, letter);
    response.writeHead(200, { "content-type": "text/plain" }).end("headers");
  } else if (first === "redirect") {
    response.writeHead(302, { location: "/echo?redirected=1" }).end();
  } else if (first === "gzip") {
    response
      .writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" })
      .end(gzipSync("gzip-ok"));
  } else {
    response.writeHead(404, { "content-type": "text/plain" }).end("not found");
  }
}

async function echo(
  id: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<void> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of request) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  const headers: [string, string][] = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    headers.push([request.rawHeaders[index]!, request.rawHeaders[index + 1]!]);
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      fixture: id,
      method: request.method,
      path: url.pathname,
      query: url.search.slice(1),
      headers,
      bytes,
      sha256: hash.digest("hex"),
    }),
  );
}

async function write(response: ServerResponse, chunk: Buffer): Promise<void> {
  if (response.write(chunk)) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      response.off("drain", done);
      response.off("close", done);
      resolve();
    };
    response.on("drain", done);
    response.on("close", done);
  });
}

async function sendPattern(
  response: ServerResponse,
  total: number,
  declareLength: boolean,
): Promise<void> {
  response.writeHead(200, {
    "content-type": "application/octet-stream",
    ...(declareLength ? { "content-length": String(total) } : {}),
  });
  for (let sent = 0; sent < total && !response.destroyed; sent += CHUNK_BYTES) {
    await write(response, patternBytes(sent, Math.min(CHUNK_BYTES, total - sent)));
  }
  response.end();
}

/** Declares 5 MiB and dies after 1 MiB, so a Visitor sees a transfer that cannot complete. */
async function cut(response: ServerResponse): Promise<void> {
  response.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-length": String(5 * 1024 * 1024),
  });
  for (let sent = 0; sent < 1024 * 1024; sent += CHUNK_BYTES) {
    await write(response, patternBytes(sent, CHUNK_BYTES));
  }
  response.destroy();
}

/**
 * `first` ms to the first event, then one every `interval` ms; `count=0` never ends. With `hold=1`
 * the response stays open and silent after the last event until the client goes away.
 */
async function events(response: ServerResponse, url: URL): Promise<void> {
  const interval = Number(url.searchParams.get("interval") ?? 1000);
  const first = Number(url.searchParams.get("first") ?? 0);
  const count = Number(url.searchParams.get("count") ?? 3);
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.flushHeaders();
  for (let sent = 1; (count === 0 || sent <= count) && !response.destroyed; sent++) {
    await delay(sent === 1 ? first : interval);
    if (response.destroyed) return;
    response.write(`id: ${sent}\ndata: tick ${sent}\n\n`);
  }
  if (url.searchParams.get("hold") === "1") return;
  response.end();
}

function cookies(request: IncomingMessage, response: ServerResponse): void {
  const host = (request.headers.host ?? "localhost").split(":")[0]!;
  const parent = host.split(".").slice(1).join(".");
  response.setHeader("set-cookie", [
    "plain=1; Path=/",
    `scoped=1; Path=/; Domain=${parent || host}`,
    "__Host-tunnel-evil=1; Path=/; Secure",
    "second=2; Path=/",
  ]);
  response.writeHead(200, { "content-type": "text/plain" }).end("cookies");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] ?? 18080);
  try {
    const fixture = await startFixture({ id: process.argv[3] ?? "fixture", port });
    console.log(`fixture Origin listening on http://127.0.0.1:${fixture.port}`);
  } catch (error) {
    console.error(`fixture: ${(error as Error).message}`);
    process.exit(1);
  }
}
