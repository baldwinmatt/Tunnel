import { describe, expect, it } from "vitest";
import { redact } from "../lib/redact.ts";

describe("redact", () => {
  it("removes known secrets verbatim", () => {
    expect(redact("cookie is abc123def", ["abc123def"])).toBe("cookie is [redacted]");
  });

  it("ignores empty and very short secrets instead of blanking the text", () => {
    expect(redact("hello", ["", "ab"])).toBe("hello");
  });

  it.each([
    ["session cookie", "__Host-tunnel-session=eyJhbGciOi.payload.sig; Path=/"],
    ["bearer", "Authorization: Bearer abcdefghijklmnop"],
    ["grant query", "https://x.example.test/_tunnel/grant?g=AAAA.BBBB&to=%2F"],
    ["aws key", "AKIAABCDEFGHIJKLMNOP"],
    ["aws temporary key", "ASIAABCDEFGHIJKLMNOP"],
    ["signed url", "wss://h/mqtt?X-Amz-Signature=deadbeef&X-Amz-Security-Token=tok"],
    ["minted token", "refused v1.eyJlIjoiYSJ9.64_jcZxM-E3l2AdGW1SfVSK8ciVRp8xnvy0qylM5ipI today"],
    ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln"],
  ])("removes a %s by shape", (_label, text) => {
    const out = redact(text, []);
    expect(out).toContain("[redacted]");
    expect(out).not.toMatch(/eyJhbGci|AKIAABC|ASIAABC|abcdefghijklmnop|deadbeef|AAAA\.BBBB|tok\b/);
  });

  it("leaves ordinary text alone", () => {
    expect(redact("GET /echo 200 12ms", [])).toBe("GET /echo 200 12ms");
  });
});
