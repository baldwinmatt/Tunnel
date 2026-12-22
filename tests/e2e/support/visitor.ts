import {
  request,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";

export interface VisitorRequest {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: Buffer;
}

export interface VisitorResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  /** False when the connection ended before the response did: an aborted transfer. */
  complete: boolean;
}

/** Sends one request and resolves when the connection closes, however it ended. */
export function visit(baseUrl: string, options: VisitorRequest = {}): Promise<VisitorResponse> {
  return new Promise((resolve, reject) => {
    const { response, clientRequest } = open(baseUrl, options);
    response.then((incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("error", () => undefined);
      incoming.on("close", () =>
        resolve({
          status: incoming.statusCode ?? 0,
          headers: incoming.headers,
          body: Buffer.concat(chunks),
          complete: incoming.complete,
        }),
      );
    }, reject);
    clientRequest.on("error", reject);
  });
}

/** A request whose response the caller reads itself, to pause, abort or watch it. */
export function open(
  baseUrl: string,
  options: VisitorRequest = {},
): { clientRequest: ClientRequest; response: Promise<IncomingMessage> } {
  const url = new URL(options.path ?? "/", baseUrl);
  const headers: Record<string, string> = { ...options.headers };
  if (options.body) headers["content-length"] = String(options.body.length);
  const clientRequest = request(url, {
    method: options.method ?? "GET",
    headers,
    agent: false,
  });
  const response = new Promise<IncomingMessage>((resolve, reject) => {
    clientRequest.on("response", resolve);
    clientRequest.on("error", reject);
  });
  clientRequest.end(options.body);
  return { clientRequest, response };
}

/** Resolves when the response ends or is aborted; an abort is not an error here, it is the point. */
export function closed(incoming: IncomingMessage): Promise<void> {
  incoming.on("error", () => undefined);
  return new Promise((resolve) => incoming.once("close", () => resolve()));
}
