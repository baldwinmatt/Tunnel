import { describe, expect, it } from "vitest";
import {
  ON_FAILURE_LADDER,
  evaluateScenario,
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
      ninthRejectedAfterMs: 300,
      shortRequestMs: undefined,
    });
    expect(verdict).toEqual({ pass: true, failures: [] });
  });

  it("fails on a stall over 5 s", () => {
    const stalled: StreamTrace = { startMs: 0, chunkAtMs: [100, 5200], endMs: 5300 };
    const verdict = evaluateScenario({
      traces: [stalled],
      seqGaps: 0,
      ninthRejectedAfterMs: 10,
      shortRequestMs: undefined,
    });
    expect(verdict.pass).toBe(false);
    expect(verdict.failures[0]).toMatch(/stall of 5100 ms/);
  });

  it("fails on any seq gap", () => {
    const verdict = evaluateScenario({
      traces: [healthy],
      seqGaps: 1,
      ninthRejectedAfterMs: 10,
      shortRequestMs: undefined,
    });
    expect(verdict.failures.join()).toMatch(/seq gap/);
  });

  it("fails when the 9th request was admitted or rejected too slowly", () => {
    const slow = evaluateScenario({
      traces: [healthy],
      seqGaps: 0,
      ninthRejectedAfterMs: 1500,
      shortRequestMs: undefined,
    });
    expect(slow.failures.join()).toMatch(/9th request.*1500 ms/);
    const admitted = evaluateScenario({
      traces: [healthy],
      seqGaps: 0,
      ninthRejectedAfterMs: undefined,
      shortRequestMs: undefined,
    });
    expect(admitted.failures.join()).toMatch(/9th request was not rejected/);
  });

  it("fails when short-request p95 reaches 1 s", () => {
    const verdict = evaluateScenario({
      traces: [healthy],
      seqGaps: 0,
      ninthRejectedAfterMs: 10,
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
