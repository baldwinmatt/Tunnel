import { describe, expect, it } from "vitest";
import {
  ON_FAILURE_LADDER,
  evaluateScenario,
  renderCapacityReport,
  findStalls,
  percentile,
  type StreamTrace,
} from "../lib/stats.ts";

describe("percentile", () => {
  it("uses the nearest rank", () => {
    const values = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile([5], 95)).toBe(5);
    expect(percentile([3, 1, 2], 100)).toBe(3);
  });

  it("refuses an empty sample", () => {
    expect(() => percentile([], 95)).toThrow();
  });
});

describe("findStalls", () => {
  it("returns the longest gap between chunks, including the wait for the first byte", () => {
    expect(findStalls({ startMs: 0, chunkAtMs: [100, 900, 7000], endMs: 7100 }).longestGapMs).toBe(
      6100,
    );
  });

  it("counts the gap to the end of the stream", () => {
    expect(findStalls({ startMs: 0, chunkAtMs: [100], endMs: 9000 }).longestGapMs).toBe(8900);
  });
});

const healthy: StreamTrace = { startMs: 0, chunkAtMs: [100, 1000, 2000], endMs: 2100 };

describe("evaluateScenario", () => {
  it("passes when streams progress, nothing is lost and the 9th is rejected quickly", () => {
    const verdict = evaluateScenario({
      traces: [healthy, healthy],
      seqGaps: 0,
      ninth: { rejectedAfterMs: 300 },
      shortRequestMs: undefined,
    });
    expect(verdict).toEqual({ pass: true, failures: [] });
  });

  it("fails on a stall over 5 s", () => {
    const stalled: StreamTrace = { startMs: 0, chunkAtMs: [100, 5200], endMs: 5300 };
    const verdict = evaluateScenario({
      traces: [stalled],
      seqGaps: 0,
      ninth: { rejectedAfterMs: 10 },
      shortRequestMs: undefined,
    });
    expect(verdict.pass).toBe(false);
    expect(verdict.failures[0]).toMatch(/stall of 5100 ms/);
  });

  it("fails on any short, corrupted or failed transfer", () => {
    const verdict = evaluateScenario({
      traces: [healthy],
      seqGaps: 1,
      ninth: { rejectedAfterMs: 10 },
      shortRequestMs: undefined,
    });
    expect(verdict.failures.join()).toMatch(/1 transfer\(s\) arrived short/);
  });

  it("fails when the 9th request was admitted or rejected too slowly", () => {
    const slow = evaluateScenario({
      traces: [healthy],
      seqGaps: 0,
      ninth: { rejectedAfterMs: 1500 },
      shortRequestMs: undefined,
    });
    expect(slow.failures.join()).toMatch(/9th request.*1500 ms/);
    const admitted = evaluateScenario({
      traces: [healthy],
      seqGaps: 0,
      ninth: { rejectedAfterMs: undefined },
      shortRequestMs: undefined,
    });
    expect(admitted.failures.join()).toMatch(/9th request was not rejected/);
  });

  it("fails when short-request p95 reaches 1 s", () => {
    const verdict = evaluateScenario({
      traces: [healthy],
      seqGaps: 0,
      shortRequestMs: [100, 200, 1200],
    });
    expect(verdict.failures.join()).toMatch(/p95 1200 ms/);
  });
});

describe("ON_FAILURE_LADDER", () => {
  it("lists the spec's three steps in order", () => {
    expect(ON_FAILURE_LADDER).toHaveLength(3);
    expect(ON_FAILURE_LADDER[0]).toMatch(/floor of 4/);
    expect(ON_FAILURE_LADDER[1]).toMatch(/second MQTT connection/);
    expect(ON_FAILURE_LADDER[2]).toMatch(/Relay/);
  });
});

describe("evaluateScenario without the 9th request", () => {
  it("does not require it when the scenario never fills the slots", () => {
    expect(
      evaluateScenario({ traces: [healthy], seqGaps: 0, shortRequestMs: undefined }).pass,
    ).toBe(true);
  });
});

describe("renderCapacityReport", () => {
  const pass = { name: "(a)", verdict: { pass: true, failures: [] }, detail: "2 uploads ok" };
  const failing = {
    name: "(b)",
    verdict: { pass: false, failures: ["stream 1: stall of 6000 ms"] },
    detail: "6 downloads",
  };

  it("prints the ladder only when a scenario failed", () => {
    expect(renderCapacityReport([pass], "t")).not.toContain("floor of 4");
    const text = renderCapacityReport([pass, failing], "t");
    expect(text).toContain("| (b) | FAIL | 6 downloads; stream 1: stall of 6000 ms |");
    expect(text).toContain("floor of 4");
  });
});
