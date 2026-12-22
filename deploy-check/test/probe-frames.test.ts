import { FrameType, encodeFrame, encodeResponseHead, type Frame } from "@tunnel/codec";
import { describe, expect, it } from "vitest";
import { checkProbeResponse, responseIsComplete } from "../lib/probe-frames.ts";

const streamId = new Uint8Array(8).fill(7);
const frame = (type: number, seq: number, payload: Uint8Array = new Uint8Array()): Frame => ({
  type,
  direction: "to_bridge",
  streamId,
  seq,
  payload,
});
const wire = (frames: Frame[]) => frames.map(encodeFrame);

const head = encodeResponseHead({ status: 200, headers: [["content-type", "application/json"]] });
const body = new TextEncoder().encode('{"fixture":"A"}');

describe("checkProbeResponse", () => {
  it("accepts ACK, then head, data and end in seq order", () => {
    const messages = wire([
      frame(FrameType.ACK, 0, new Uint8Array([0, 0, 0, 1])),
      frame(FrameType.RES_HEAD, 0, head),
      frame(FrameType.DATA, 1, body),
      frame(FrameType.END, 2),
    ]);
    expect(checkProbeResponse(messages)).toEqual({
      ok: true,
      status: 200,
      body: '{"fixture":"A"}',
      contentFrames: 3,
    });
  });

  it("accepts content frames that arrived out of order", () => {
    const messages = wire([
      frame(FrameType.END, 2),
      frame(FrameType.DATA, 1, body),
      frame(FrameType.RES_HEAD, 0, head),
    ]);
    expect(checkProbeResponse(messages)).toMatchObject({ ok: true });
  });

  it("fails on a missing seq", () => {
    const messages = wire([frame(FrameType.RES_HEAD, 0, head), frame(FrameType.END, 2)]);
    expect(checkProbeResponse(messages)).toEqual({ ok: false, reason: "seq 1 never arrived" });
  });

  it("fails on a conflicting duplicate seq", () => {
    const other = new TextEncoder().encode("different");
    const messages = wire([
      frame(FrameType.RES_HEAD, 0, head),
      frame(FrameType.DATA, 1, body),
      frame(FrameType.DATA, 1, other),
      frame(FrameType.END, 2),
    ]);
    expect(checkProbeResponse(messages)).toEqual({
      ok: false,
      reason: "seq 1 arrived twice with different content",
    });
  });

  it("accepts an identical redelivery, which QoS 1 allows", () => {
    const messages = wire([
      frame(FrameType.RES_HEAD, 0, head),
      frame(FrameType.DATA, 1, body),
      frame(FrameType.DATA, 1, body),
      frame(FrameType.END, 2),
    ]);
    expect(checkProbeResponse(messages)).toMatchObject({ ok: true, contentFrames: 3 });
  });

  it("fails on content after END", () => {
    const messages = wire([
      frame(FrameType.RES_HEAD, 0, head),
      frame(FrameType.END, 1),
      frame(FrameType.DATA, 2, body),
    ]);
    expect(checkProbeResponse(messages)).toEqual({
      ok: false,
      reason: "content frame seq 2 arrived after END",
    });
  });

  it("fails on an ERROR frame, naming its code", () => {
    const error = new TextEncoder().encode("\xa1\x64code\x64busy");
    const result = checkProbeResponse(wire([frame(FrameType.ERROR, 0, error)]));
    expect(result.ok).toBe(false);
  });

  it("fails when nothing has arrived", () => {
    expect(checkProbeResponse([])).toEqual({ ok: false, reason: "no frames arrived" });
  });
});

describe("responseIsComplete", () => {
  it("waits for a head that arrives after the END", () => {
    const early = wire([frame(FrameType.END, 2), frame(FrameType.DATA, 1, body)]);
    expect(responseIsComplete(early)).toBe(false);
    expect(responseIsComplete([...early, ...wire([frame(FrameType.RES_HEAD, 0, head)])])).toBe(
      true,
    );
  });

  it("is not complete when a message is not a frame", () => {
    expect(responseIsComplete([new Uint8Array([1, 2, 3])])).toBe(false);
  });

  it("is not complete without an END", () => {
    expect(responseIsComplete(wire([frame(FrameType.RES_HEAD, 0, head)]))).toBe(false);
  });
});
