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

const HEADER_NAME_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const UNSAFE_VALUE_CHARS = /[\r\n\0]/;

/**
 * `Content-Length` and `Content-Encoding` pass through: the CLI never compresses or decompresses. Pairs
 * that are not valid HTTP header syntax are dropped, because a CR or LF in a value would split the
 * response. Headers are collected in a `Map` so names such as `constructor` are ordinary keys.
 */
export function toResponseStart(head: ResponseHead): ResponseStart {
  const headers = new Map<string, string>();
  const setCookies: string[] = [];
  for (const [rawName, value] of head.headers) {
    const name = rawName.toLowerCase();
    if (!HEADER_NAME_TOKEN.test(name) || UNSAFE_VALUE_CHARS.test(value)) continue;
    if (HOP_BY_HOP.has(name)) continue;
    if (name === "set-cookie") {
      setCookies.push(value);
      continue;
    }
    const earlier = headers.get(name);
    headers.set(name, earlier === undefined ? value : `${earlier}, ${value}`);
  }
  return {
    status: head.status,
    headers: Object.fromEntries(headers),
    cookies: filterOriginCookies(setCookies),
  };
}

/** `undefined` when the Origin declared no usable length. */
export function declaredLength(head: ResponseHead): number | undefined {
  const pair = head.headers.find(([name]) => name.toLowerCase() === "content-length");
  if (!pair || !/^\d+$/.test(pair[1].trim())) return undefined;
  return Number(pair[1]);
}
