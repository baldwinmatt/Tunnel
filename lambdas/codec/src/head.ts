import { CborReader, CborWriter } from "./cbor.ts";
import { badHead } from "./errors.ts";

const MIN_STATUS = 100;
const MAX_STATUS = 599;

export type HeaderPair = readonly [name: string, value: string];

export interface RequestHead {
  method: string;
  /** Excludes the query string. */
  path: string;
  /** Absent when the request had no `?`; an empty string when it had a bare `?`. */
  query?: string;
  headers: readonly HeaderPair[];
}

export interface ResponseHead {
  status: number;
  headers: readonly HeaderPair[];
}

export interface ErrorPayload {
  code: string;
  message?: string;
}

export function encodeRequestHead(head: RequestHead): Uint8Array {
  const writer = new CborWriter().mapHeader(head.query === undefined ? 3 : 4);
  writer.text("method").text(head.method);
  writer.text("path").text(head.path);
  if (head.query !== undefined) writer.text("query").text(head.query);
  writeHeaders(writer, head.headers);
  return writer.finish();
}

export function encodeResponseHead(head: ResponseHead): Uint8Array {
  const writer = new CborWriter().mapHeader(2);
  writer.text("status").uint(head.status);
  writeHeaders(writer, head.headers);
  return writer.finish();
}

export function encodeErrorPayload(payload: ErrorPayload): Uint8Array {
  const writer = new CborWriter().mapHeader(payload.message === undefined ? 1 : 2);
  writer.text("code").text(payload.code);
  if (payload.message !== undefined) writer.text("message").text(payload.message);
  return writer.finish();
}

export function decodeRequestHead(bytes: Uint8Array): RequestHead {
  let method: string | undefined;
  let path: string | undefined;
  let query: string | undefined;
  let headers: HeaderPair[] | undefined;
  readMap(bytes, (key, reader) => {
    switch (key) {
      case "method":
        method = reader.text();
        return true;
      case "path":
        path = reader.text();
        return true;
      case "query":
        query = reader.text();
        return true;
      case "headers":
        headers = readHeaders(reader);
        return true;
      default:
        return false;
    }
  });
  if (method === undefined || path === undefined || headers === undefined) {
    throw badHead("request head needs method, path and headers");
  }
  return query === undefined ? { method, path, headers } : { method, path, query, headers };
}

export function decodeResponseHead(bytes: Uint8Array): ResponseHead {
  let status: number | undefined;
  let headers: HeaderPair[] | undefined;
  readMap(bytes, (key, reader) => {
    switch (key) {
      case "status":
        status = reader.uint();
        return true;
      case "headers":
        headers = readHeaders(reader);
        return true;
      default:
        return false;
    }
  });
  if (status === undefined || headers === undefined) {
    throw badHead("response head needs status and headers");
  }
  if (status < MIN_STATUS || status > MAX_STATUS)
    throw badHead(`status ${status} is not an HTTP status`);
  return { status, headers };
}

export function decodeErrorPayload(bytes: Uint8Array): ErrorPayload {
  let code: string | undefined;
  let message: string | undefined;
  readMap(bytes, (key, reader) => {
    switch (key) {
      case "code":
        code = reader.text();
        return true;
      case "message":
        message = reader.text();
        return true;
      default:
        return false;
    }
  });
  if (code === undefined) throw badHead("error payload needs code");
  return message === undefined ? { code } : { code, message };
}

/** `onKey` consumes the value and returns true for keys it knows; unknown values are skipped. */
function readMap(bytes: Uint8Array, onKey: (key: string, reader: CborReader) => boolean): void {
  const reader = new CborReader(bytes);
  const entries = reader.mapHeader();
  for (let entry = 0; entry < entries; entry++) {
    const key = reader.text();
    if (!onKey(key, reader)) reader.skip();
  }
  reader.expectEnd();
}

function writeHeaders(writer: CborWriter, headers: readonly HeaderPair[]): void {
  writer.text("headers").arrayHeader(headers.length);
  for (const [name, value] of headers) {
    writer.arrayHeader(2).text(name).text(value);
  }
}

function readHeaders(reader: CborReader): HeaderPair[] {
  const count = reader.arrayHeader();
  const headers: HeaderPair[] = [];
  for (let index = 0; index < count; index++) {
    if (reader.arrayHeader() !== 2) throw badHead("header pair must have two elements");
    headers.push([reader.text(), reader.text()]);
  }
  return headers;
}
