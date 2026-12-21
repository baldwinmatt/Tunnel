import type { FunctionUrlEvent } from "../../src/request.ts";

export const SECRET_HEADER = "x-tunnel-ingress";
export const CURRENT_SECRET = "current-secret-0123456789-abcdefghij";
export const VISITOR = "visitor@example.test";
export const TUNNEL_HOST = "demo.t.example.test";

interface EventOptions {
  method?: string;
  rawPath?: string;
  rawQueryString?: string;
  headers?: Record<string, string>;
  cookies?: string[];
  body?: string | undefined;
  isBase64Encoded?: boolean;
}

export function functionUrlEvent(options: EventOptions = {}): FunctionUrlEvent {
  const event: FunctionUrlEvent = {
    rawPath: options.rawPath ?? "/",
    rawQueryString: options.rawQueryString ?? "",
    headers: options.headers ?? {},
    requestContext: { http: { method: options.method ?? "GET" } },
    isBase64Encoded: options.isBase64Encoded ?? false,
  };
  if (options.cookies) event.cookies = options.cookies;
  if ("body" in options && options.body !== undefined) event.body = options.body;
  return event;
}

/** An event that CloudFront would deliver for a signed-in Visitor of `demo`. */
export function visitorEvent(options: EventOptions = {}): FunctionUrlEvent {
  return functionUrlEvent({
    ...options,
    headers: {
      [SECRET_HEADER]: CURRENT_SECRET,
      "x-tunnel-host": TUNNEL_HOST,
      "x-tunnel-user": VISITOR,
      ...options.headers,
    },
  });
}
