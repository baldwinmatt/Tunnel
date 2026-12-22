import { describe, expect, it } from "vitest";
import { classifyLogSearch } from "../lib/logs.ts";

describe("classifyLogSearch", () => {
  const marks = { stem: "stem-abc123", query: "qs-xyz789" };

  it("passes when the request is logged and its query is not", () => {
    expect(classifyLogSearch(["GET /stem-abc123 200"], marks)).toEqual({
      status: "PASS",
      reason: "request logged without its query string",
    });
  });

  it("fails when the query string appears anywhere", () => {
    const result = classifyLogSearch(["GET /stem-abc123?q=qs-xyz789 200"], marks);
    expect(result.status).toBe("FAIL");
  });

  it("is pending, not a pass, when the request itself is not in the log yet", () => {
    expect(classifyLogSearch(["unrelated"], marks).status).toBe("PENDING");
  });
});
