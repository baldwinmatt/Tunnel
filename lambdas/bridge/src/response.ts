import type { ResponseHead } from "@tunnel/codec";
import { filterOriginCookies } from "./cookies.ts";
import type { ResponseStart } from "./ports.ts";

const HOP_BY_HOP: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** `Content-Length` and `Content-Encoding` pass through: the CLI never compresses or decompresses. */
export function toResponseStart(head: ResponseHead): ResponseStart {
  const headers: Record<string, string> = {};
  const setCookies: string[] = [];
  for (const [rawName, value] of head.headers) {
    const name = rawName.toLowerCase();
    if (HOP_BY_HOP.has(name)) continue;
    if (name === "set-cookie") {
      setCookies.push(value);
      continue;
    }
    headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
  }
  return { status: head.status, headers, cookies: filterOriginCookies(setCookies) };
}

/** `undefined` when the Origin declared no usable length. */
export function declaredLength(head: ResponseHead): number | undefined {
  const pair = head.headers.find(([name]) => name.toLowerCase() === "content-length");
  if (!pair || !/^\d+$/.test(pair[1].trim())) return undefined;
  return Number(pair[1]);
}
