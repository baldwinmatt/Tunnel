import { describe, expect, it } from "vitest";
import { matchReply, type Reply } from "../lib/expect.ts";

const reply: Reply = {
  status: 503,
  headers: [
    ["content-type", "text/html"],
    ["retry-after", "2"],
    ["set-cookie", "a=1"],
    ["set-cookie", "b=2"],
  ],
  body: "<p>busy</p>",
  bytes: 11,
  elapsedMs: 40,
};

describe("matchReply", () => {
  it("accepts a reply that meets every expectation", () => {
    expect(
      matchReply(reply, { status: 503, headers: { "retry-after": "2" }, bodyIncludes: "busy" }),
    ).toBeUndefined();
  });

  it("reports the status mismatch first", () => {
    expect(matchReply(reply, { status: 200 })).toBe("status 503, expected 200");
  });

  it("accepts any of several statuses", () => {
    expect(matchReply(reply, { status: [502, 503] })).toBeUndefined();
    expect(matchReply(reply, { status: [200, 204] })).toBe("status 503, expected 200 or 204");
  });

  it("matches header names case-insensitively and values by regex", () => {
    expect(matchReply(reply, { headers: { "Content-Type": /^text\// } })).toBeUndefined();
    expect(matchReply(reply, { headers: { "retry-after": "5" } })).toBe(
      'header retry-after is "2", expected "5"',
    );
  });

  it("flags a missing or forbidden header", () => {
    expect(matchReply(reply, { headers: { location: /./ } })).toBe("header location is missing");
    expect(matchReply(reply, { headersAbsent: ["retry-after"] })).toBe(
      "header retry-after is present",
    );
  });

  it("flags a missing body fragment", () => {
    expect(matchReply(reply, { bodyIncludes: "offline" })).toBe('body lacks "offline"');
  });
});
