import { describe, expect, it } from "vitest";
import { exitCode, formatLine, renderMatrix, summarize, type CheckResult } from "../lib/matrix.ts";

const results: CheckResult[] = [
  {
    id: "ingress.no-secret",
    area: "ingress",
    title: "No secret header",
    status: "PASS",
    reason: "403 forbidden",
  },
  {
    id: "streams.sse",
    area: "streams",
    title: "Quiet SSE",
    status: "FAIL",
    reason: "closed after 61 s",
  },
  {
    id: "logs.query",
    area: "logs",
    title: "Query absent",
    status: "SKIP",
    reason: "no log bucket configured",
  },
  {
    id: "baseline.login",
    area: "baseline",
    title: "Google login",
    status: "MANUAL",
    reason: "not answered",
  },
];

describe("results", () => {
  it("exits nonzero when a check failed or was skipped for any reason but --fast", () => {
    expect(exitCode(results)).toBe(1);
    const clean = results.filter((r) => r.status === "PASS" || r.status === "MANUAL");
    expect(exitCode(clean)).toBe(0);
    const skipped = results.filter((r) => r.status === "SKIP");
    expect(exitCode(skipped)).toBe(1);
    expect(exitCode(skipped.map((r) => ({ ...r, byFast: true })))).toBe(0);
  });

  it("counts every status", () => {
    expect(summarize(results)).toEqual({ PASS: 1, FAIL: 1, SKIP: 1, MANUAL: 1 });
  });

  it("prints one line with status, id and reason", () => {
    expect(formatLine(results[1]!)).toBe("FAIL   streams.sse: closed after 61 s");
  });

  it("renders a markdown matrix grouped by area with a header", () => {
    const text = renderMatrix(results, {
      startedAt: "2026-01-02T03:04:05.000Z",
      tunnelDomain: "t.example.test",
    });
    expect(text).toContain("# Deployed checks 2026-01-02T03:04:05.000Z");
    expect(text).toContain("| Area | Check | Status | Reason |");
    expect(text).toContain("| streams | Quiet SSE | FAIL | closed after 61 s |");
    expect(text).toContain("PASS 1, FAIL 1, SKIP 1, MANUAL 1");
  });

  it("escapes pipes and newlines in a reason so the table stays intact", () => {
    const text = renderMatrix(
      [{ id: "a.b", area: "ingress", title: "t", status: "FAIL", reason: "a|b\nc" }],
      { startedAt: "x", tunnelDomain: "d" },
    );
    expect(text).toContain("| ingress | t | FAIL | a\\|b c |");
  });
});
