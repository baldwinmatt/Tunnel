export interface StreamTrace {
  /** All times are milliseconds on one clock, from the request being sent. */
  startMs: number;
  chunkAtMs: number[];
  endMs: number;
}

export interface ScenarioMeasurements {
  traces: StreamTrace[];
  seqGaps: number;
  /** Time the 9th concurrent request took to be rejected; undefined if it was admitted. */
  ninthRejectedAfterMs: number | undefined;
  /** Scenario (c) only. */
  shortRequestMs: number[] | undefined;
}

export interface Verdict {
  pass: boolean;
  failures: string[];
}

const MAX_STALL_MS = 5_000;
const MAX_REJECTION_MS = 1_000;
const MAX_SHORT_P95_MS = 1_000;

export const ON_FAILURE_LADDER = [
  "1. Lower the stream cap or the upload limit and retest, down to a floor of 4 streams.",
  "2. If that cannot pass, or real usage needs more than the passing cap: add a second MQTT connection per CLI, sharded by stream id, and rerun the scenarios.",
  "3. If sharding fails the same scenarios: adopt the Relay (docs/spec.md section 12).",
];

export function percentile(values: readonly number[], rank: number): number {
  if (values.length === 0) throw new Error("percentile of an empty sample");
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil((rank / 100) * sorted.length) - 1);
  return sorted[index]!;
}

export function findStalls(trace: StreamTrace): { longestGapMs: number } {
  let previous = trace.startMs;
  let longest = 0;
  for (const at of [...trace.chunkAtMs, trace.endMs]) {
    longest = Math.max(longest, at - previous);
    previous = at;
  }
  return { longestGapMs: longest };
}

export function evaluateScenario(measured: ScenarioMeasurements): Verdict {
  const failures: string[] = [];

  measured.traces.forEach((trace, index) => {
    const { longestGapMs } = findStalls(trace);
    if (longestGapMs > MAX_STALL_MS) {
      failures.push(`stream ${index + 1}: stall of ${longestGapMs} ms (limit ${MAX_STALL_MS} ms)`);
    }
  });
  if (measured.seqGaps > 0) failures.push(`${measured.seqGaps} seq gap(s) or silent drop(s)`);

  if (measured.ninthRejectedAfterMs === undefined) {
    failures.push("the 9th request was not rejected with busy");
  } else if (measured.ninthRejectedAfterMs > MAX_REJECTION_MS) {
    failures.push(
      `the 9th request took ${measured.ninthRejectedAfterMs} ms to be rejected (limit ${MAX_REJECTION_MS} ms)`,
    );
  }

  if (measured.shortRequestMs !== undefined) {
    const p95 = percentile(measured.shortRequestMs, 95);
    if (p95 >= MAX_SHORT_P95_MS) {
      failures.push(`short-request p95 ${p95} ms (limit under ${MAX_SHORT_P95_MS} ms)`);
    }
  }
  return { pass: failures.length === 0, failures };
}
