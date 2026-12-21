import { describe, expect, it } from "vitest";
import {
  decodeErrorPayload,
  decodeRequestHead,
  decodeResponseHead,
  encodeRequestHead,
  encodeResponseHead,
} from "../src/index.ts";

const hex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));
const badHead = expect.objectContaining({ code: "bad_head" });

describe("head decoding rejects", () => {
  it("empty and truncated input", () => {
    const whole = encodeRequestHead({ method: "GET", path: "/", headers: [["a", "b"]] });
    expect(() => decodeRequestHead(new Uint8Array(0))).toThrowError(badHead);
    for (let length = 1; length < whole.length; length++) {
      expect(() => decodeRequestHead(whole.subarray(0, length))).toThrowError(badHead);
    }
  });

  it("trailing bytes after the map", () => {
    const whole = encodeResponseHead({ status: 200, headers: [] });
    expect(() => decodeResponseHead(new Uint8Array([...whole, 0]))).toThrowError(badHead);
  });

  it("a non-UTF-8 header value", () => {
    // {"status":200,"headers":[["x", h'ff' as text]]}
    const bytes = hex(
      "a2" + "66737461747573" + "18c8" + "67686561646572" + "73" + "81" + "82" + "6178" + "61ff",
    );
    expect(() => decodeResponseHead(bytes)).toThrowError(badHead);
  });

  it("a non-UTF-8 path", () => {
    const bytes = hex(
      "a3" + "666d6574686f64" + "63474554" + "6470617468" + "61ff" + "676865616465727380",
    );
    expect(() => decodeRequestHead(bytes)).toThrowError(badHead);
  });

  it("a missing required key", () => {
    expect(() => decodeRequestHead(hex("a1" + "666d6574686f64" + "63474554"))).toThrowError(
      badHead,
    );
    expect(() => decodeResponseHead(hex("a1676865616465727380"))).toThrowError(badHead);
    expect(() => decodeErrorPayload(hex("a0"))).toThrowError(badHead);
  });

  it("a wrongly typed value", () => {
    // status as text
    expect(() =>
      decodeResponseHead(hex("a2" + "66737461747573" + "6132" + "676865616465727380")),
    ).toThrowError(badHead);
    // header pair with three elements
    expect(() =>
      decodeResponseHead(
        hex(
          "a2" +
            "66737461747573" +
            "18c8" +
            "67686561646572" +
            "73" +
            "81" +
            "83" +
            "6161" +
            "6162" +
            "6163",
        ),
      ),
    ).toThrowError(badHead);
  });

  it("a top-level value that is not a map", () => {
    expect(() => decodeRequestHead(hex("80"))).toThrowError(badHead);
  });

  it("indefinite-length items", () => {
    expect(() => decodeRequestHead(hex("bfff"))).toThrowError(badHead);
  });
});

describe("head decoding bounds", () => {
  const responseWithStatus = (statusCbor: string) =>
    hex("a2" + "66737461747573" + statusCbor + "67686561646572" + "73" + "80");

  it.each([
    ["99", "1863"],
    ["600", "190258"],
    ["0", "00"],
    ["65535", "19ffff"],
  ])("rejects status %s", (_label, cbor) => {
    expect(() => decodeResponseHead(responseWithStatus(cbor))).toThrowError(badHead);
  });

  it.each([
    ["100", "1864"],
    ["599", "190257"],
  ])("accepts status %s", (_label, cbor) => {
    expect(decodeResponseHead(responseWithStatus(cbor)).status).toBe(Number(_label));
  });

  it("rejects a 64-bit argument above the safe integer range, even in an ignored key", () => {
    const unknownKeyWithHugeInt = hex(
      "a3" +
        "66737461747573" +
        "18c8" +
        "67686561646572" +
        "73" +
        "80" +
        "6178" +
        "1b0020000000000000",
    );
    expect(() => decodeResponseHead(unknownKeyWithHugeInt)).toThrowError(badHead);
  });

  it("accepts a 64-bit argument at the largest safe integer in an ignored key", () => {
    const unknownKeyWithMaxSafe = hex(
      "a3" +
        "66737461747573" +
        "18c8" +
        "67686561646572" +
        "73" +
        "80" +
        "6178" +
        "1b001fffffffffffff",
    );
    expect(decodeResponseHead(unknownKeyWithMaxSafe).status).toBe(200);
  });
});

describe("head text keeps a leading byte order mark", () => {
  it("round-trips U+FEFF in the path and a header value", () => {
    const head = { method: "GET", path: "/\uFEFFp", headers: [["x-bom", "\uFEFFv"]] as const };
    expect(decodeRequestHead(encodeRequestHead(head))).toEqual(head);
  });

  it("does not strip a BOM at the start of a text item", () => {
    const errorBytes = hex("a1" + "64636f6465" + "63efbbbf");
    expect(decodeErrorPayload(errorBytes).code).toBe("\uFEFF");
  });
});

describe("head decoding tolerates", () => {
  it("non-shortest integer encodings", () => {
    const bytes = hex("a2" + "66737461747573" + "1900c8" + "67686561646572" + "73" + "80");
    expect(decodeResponseHead(bytes)).toEqual({ status: 200, headers: [] });
  });

  it("unknown keys holding nested values of every type", () => {
    const bytes = hex(
      "a3" +
        "66737461747573" +
        "18c8" +
        "67686561646572" +
        "73" +
        "80" +
        "6178" +
        "a2" +
        "6161" +
        "83010203" +
        "6162" +
        "f6",
    );
    expect(decodeResponseHead(bytes)).toEqual({ status: 200, headers: [] });
  });
});

describe("head encoding", () => {
  it("omits an absent query and keeps an empty one", () => {
    const without = encodeRequestHead({ method: "GET", path: "/", headers: [] });
    const empty = encodeRequestHead({ method: "GET", path: "/", query: "", headers: [] });
    expect(decodeRequestHead(without)).not.toHaveProperty("query");
    expect(decodeRequestHead(empty).query).toBe("");
  });
});
