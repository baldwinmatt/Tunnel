import { FrameType, decodeFrame, decodeRequestHead } from "@tunnel/codec";
import { describe, expect, it } from "vitest";
import {
  buildRequestFrames,
  buildRequestHead,
  decodedBodySize,
  tunnelNameFromHost,
} from "../src/request.ts";
import { functionUrlEvent } from "./support/events.ts";

describe("tunnelNameFromHost", () => {
  it("takes the first label and ignores a port", () => {
    expect(tunnelNameFromHost("demo.t.example.test")).toBe("demo");
    expect(tunnelNameFromHost("demo-1.t.example.test:443")).toBe("demo-1");
  });

  it.each([
    "t.example.test",
    "xn--demo.t.example.test",
    "-demo.t.example.test",
    "Demo.t.x",
    "",
    "a_b.t.x",
  ])("rejects %j, which cannot be a claimed name", (host) => {
    expect(tunnelNameFromHost(host)).toBeUndefined();
  });
});

describe("buildRequestHead", () => {
  it("carries method, path, query and the visitor's host, and drops infrastructure headers", () => {
    const head = buildRequestHead(
      functionUrlEvent({
        method: "POST",
        rawPath: "/a/b",
        rawQueryString: "x=1&y=2",
        headers: {
          host: "abc.lambda-url.example.test",
          "x-tunnel-host": "demo.t.example.test",
          "x-tunnel-origin-secret": "cur-secret",
          "x-tunnel-user": "visitor@example.test",
          "x-tunnel-request-id": "forged",
          "x-forwarded-host": "evil.test",
          "x-forwarded-for": "203.0.113.9",
          "x-amzn-trace-id": "Root=1",
          connection: "keep-alive",
          "transfer-encoding": "chunked",
          accept: "text/html",
        },
        cookies: ["a=1", "b=2"],
      }),
      {
        requestId: "req-1",
        secretHeader: "x-tunnel-origin-secret",
        tunnelHost: "demo.t.example.test",
      },
    );
    expect(head.method).toBe("POST");
    expect(head.path).toBe("/a/b");
    expect(head.query).toBe("x=1&y=2");
    const names = head.headers.map(([name]) => name);
    expect(names).not.toContain("x-tunnel-origin-secret");
    expect(names).not.toContain("x-tunnel-host");
    expect(names).not.toContain("x-forwarded-host");
    expect(names).not.toContain("x-amzn-trace-id");
    expect(names).not.toContain("connection");
    expect(names).not.toContain("transfer-encoding");
    expect(head.headers).toContainEqual(["host", "demo.t.example.test"]);
    expect(head.headers).toContainEqual(["x-tunnel-request-id", "req-1"]);
    expect(head.headers).toContainEqual(["x-tunnel-user", "visitor@example.test"]);
    expect(head.headers).toContainEqual(["x-forwarded-for", "203.0.113.9"]);
    expect(head.headers).toContainEqual(["cookie", "a=1; b=2"]);
    expect(head.headers.filter(([name]) => name === "x-tunnel-request-id")).toHaveLength(1);
  });

  it("omits the query when the request had none", () => {
    const head = buildRequestHead(functionUrlEvent({ rawQueryString: "" }), {
      requestId: "r",
      secretHeader: "x-tunnel-origin-secret",
      tunnelHost: "demo.t.example.test",
    });
    expect(head.query).toBeUndefined();
  });
});

describe("decodedBodySize", () => {
  it("measures base64 and plain bodies without decoding them", () => {
    expect(decodedBodySize(functionUrlEvent({ body: "aGVsbG8=", isBase64Encoded: true }))).toBe(5);
    expect(decodedBodySize(functionUrlEvent({ body: "héllo", isBase64Encoded: false }))).toBe(6);
    expect(decodedBodySize(functionUrlEvent({ body: undefined }))).toBe(0);
  });
});

describe("buildRequestFrames", () => {
  const streamId = new Uint8Array(8).fill(7);

  it("is REQ_HEAD, DATA chunks of at most 100 KiB, then END, with consecutive seqs", () => {
    const body = new Uint8Array(102_400 * 2 + 10).fill(1);
    const frames = buildRequestFrames(
      streamId,
      { method: "POST", path: "/", headers: [] },
      body,
    )!.map((bytes) => decodeFrame(bytes));
    expect(frames.map((frame) => frame.type)).toEqual([
      FrameType.REQ_HEAD,
      FrameType.DATA,
      FrameType.DATA,
      FrameType.DATA,
      FrameType.END,
    ]);
    expect(frames.map((frame) => frame.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(frames.every((frame) => frame.direction === "to_cli")).toBe(true);
    expect(frames[3]!.payload.length).toBe(10);
    expect(decodeRequestHead(frames[0]!.payload).method).toBe("POST");
  });

  it("sends no DATA for an empty body", () => {
    const frames = buildRequestFrames(
      streamId,
      { method: "GET", path: "/", headers: [] },
      new Uint8Array(),
    );
    expect(frames!).toHaveLength(2);
  });

  it("returns undefined when the head does not fit one frame", () => {
    const frames = buildRequestFrames(
      streamId,
      { method: "GET", path: "/", headers: [["x", "y".repeat(102_400)]] },
      new Uint8Array(),
    );
    expect(frames).toBeUndefined();
  });
});
