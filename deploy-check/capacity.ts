import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "./lib/ctx.ts";
import { patternBytes } from "./fixture/origin.ts";
import { drain, patternDigest } from "./lib/streams.ts";
import {
  evaluateScenario,
  type ScenarioMeasurements,
  type ScenarioReport,
  renderCapacityReport,
  type StreamTrace,
} from "./lib/stats.ts";
import type { LiveResponse } from "./lib/http.ts";
import { untilSlotsFree, untilStable, warmUpBridge } from "./checks/support.ts";

const MIB = 1024 * 1024;
const SSE = { accept: "text/event-stream" };
const QUIET_SSE_MS = 5 * 60_000;
const SSE_INTERVAL_MS = 3_000;
/** Enough events that the Origin, not the client, ends each stream just after 5 minutes. */
const SSE_EVENTS = QUIET_SSE_MS / SSE_INTERVAL_MS + 2;
const DOWNLOAD_TIMEOUT_MS = 360_000;
/** How long (d) waits for every Bridge slot to be free before it starts. */
const SLOTS_FREE_WAIT_MS = 120_000;
/** How long (a) waits for the freshly minted Session to be accepted everywhere before it starts. */
const STABLE_WAIT_MS = 120_000;
const SLOW_VIEWER_BYTES_PER_SECOND = 50 * 1024;

interface Outcome {
  measured: ScenarioMeasurements;
  detail: string;
}

/** Anomalies the CLI printed under requests, apart from the expected busy rejections. */
function cliWarnings(lines: readonly string[]): number {
  return lines.filter(
    (line) => line.startsWith("  ! ") && !/rejected a request with busy/.test(line),
  ).length;
}

/** A request that failed counts as not intact; nothing here rejects, so no stream is left unobserved. */
async function download(ctx: Ctx, bytes: number): Promise<{ trace: StreamTrace; intact: boolean }> {
  try {
    const live = await ctx.stream(`/bytes/${bytes}`, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
    const result = await drain(live.stream, live.startedAt);
    const intact =
      live.status === 200 &&
      result.completed &&
      result.bytes === bytes &&
      result.sha256 === patternDigest(bytes);
    return { trace: { startMs: 0, chunkAtMs: result.chunkAtMs, endMs: result.endedAtMs }, intact };
  } catch {
    return { trace: { startMs: 0, chunkAtMs: [], endMs: 0 }, intact: false };
  }
}

/** How a request ended, for a failure reason: its status, or the error that stopped it. */
const describeReply = (reply: { status: number } | Error): string =>
  reply instanceof Error ? reply.message : String(reply.status);

/** Counts outcomes by label: `{"200": 11, "504": 2}` reads as "11x 200, 2x 504". */
function tally(labels: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts].map(([label, count]) => `${count}x ${label}`).join(", ") || "none";
}

async function upload(ctx: Ctx, bytes: number): Promise<{ intact: boolean; ended: string }> {
  const body = patternBytes(0, bytes);
  try {
    const reply = await ctx.http("/echo", {
      method: "POST",
      body,
      headers: { "content-type": "application/octet-stream" },
      timeoutMs: 180_000,
    });
    const intact =
      reply.status === 200 && reply.body.includes(createHash("sha256").update(body).digest("hex"));
    return {
      intact,
      ended: intact ? "intact" : `status ${reply.status}, digest mismatch or error`,
    };
  } catch (error) {
    return { intact: false, ended: describeReply(error as Error) };
  }
}

/** Short GETs, one every 500 ms until `stop`, with each latency recorded. */
function shortRequests(ctx: Ctx): { stop(): Promise<{ latencies: number[]; statuses: string }> } {
  const latencies: number[] = [];
  const outcomes: string[] = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const reply = await ctx.http("/echo").catch((error: Error) => error);
      outcomes.push(describeReply(reply));
      latencies.push(
        !(reply instanceof Error) && reply.status === 200
          ? reply.elapsedMs
          : Number.POSITIVE_INFINITY,
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  })();
  return {
    async stop() {
      running = false;
      await loop;
      return { latencies, statuses: tally(outcomes) };
    },
  };
}

/** (a) 2 simultaneous 4 MB uploads plus short requests. */
async function scenarioA(ctx: Ctx): Promise<Outcome> {
  const shorts = shortRequests(ctx);
  const results = await Promise.all([upload(ctx, 4 * MIB), upload(ctx, 4 * MIB)]);
  const { latencies, statuses } = await shorts.stop();
  return {
    measured: {
      traces: [],
      seqGaps: results.filter((result) => !result.intact).length,
      shortRequestMs: latencies.length ? latencies : undefined,
    },
    detail: `${results.filter((result) => result.intact).length} of 2 uploads intact (${results.map((result) => result.ended).join("; ")}); short requests ran alongside: ${statuses}`,
  };
}

/** (b) 6 simultaneous 5 MB downloads. */
async function scenarioB(ctx: Ctx): Promise<Outcome> {
  const results = await Promise.all(Array.from({ length: 6 }, () => download(ctx, 5 * MIB)));
  return {
    measured: {
      traces: results.map((r) => r.trace),
      seqGaps: results.filter((r) => !r.intact).length,
      shortRequestMs: undefined,
    },
    detail: `${results.filter((r) => r.intact).length} of 6 downloads intact`,
  };
}

/**
 * (c) 6 SSE streams for 5 minutes, with short-request latency measured. Events every 3 s keep "no stall
 * over 5 s" meaningful. The Origin ends each stream: the Bridge cannot see a client leave, so a stream
 * the client abandoned would hold its slot far past the end of the scenario.
 */
async function scenarioC(ctx: Ctx): Promise<Outcome> {
  const attempts = await Promise.allSettled(
    Array.from({ length: 6 }, () =>
      ctx.stream(`/sse?count=${SSE_EVENTS}&interval=${SSE_INTERVAL_MS}`, {
        headers: SSE,
        timeoutMs: QUIET_SSE_MS + 60_000,
      }),
    ),
  );
  const lives = attempts.flatMap((attempt) =>
    attempt.status === "fulfilled" ? [attempt.value] : [],
  );
  if (lives.length < attempts.length) {
    lives.forEach((live) => live.request.destroy());
    throw new Error(`only ${lives.length} of 6 SSE streams opened`);
  }
  const shorts = shortRequests(ctx);
  const results = await Promise.all(lives.map((live) => drain(live.stream, live.startedAt)));
  const { latencies, statuses } = await shorts.stop();
  const endedEarly = results.filter((result) => result.endedAtMs < QUIET_SSE_MS - 5_000).length;
  return {
    measured: {
      traces: results.map((result) => ({
        startMs: 0,
        chunkAtMs: result.chunkAtMs,
        endMs: Math.min(result.endedAtMs, QUIET_SSE_MS),
      })),
      seqGaps: endedEarly,
      shortRequestMs: latencies,
    },
    detail: `${endedEarly} of 6 streams ended before 5 minutes; short requests: ${statuses}`,
  };
}

/** Reads a response at about 50 KB/s until it ends or `isDone` turns true. */
async function readSlowly(live: LiveResponse, isDone: () => boolean): Promise<number> {
  let bytes = 0;
  for await (const chunk of live.stream as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (isDone()) break;
    live.stream.pause();
    await new Promise((resolve) =>
      setTimeout(resolve, (chunk.length / SLOW_VIEWER_BYTES_PER_SECOND) * 1000),
    );
    live.stream.resume();
  }
  return bytes;
}

async function warmUp(ctx: Ctx, before: string): Promise<void> {
  const warm = await warmUpBridge(ctx);
  if (warm.failure) ctx.say(`warm-up failed, ${before} will show why: ${warm.failure}`);
  if (warm.coldBusyMs !== undefined)
    ctx.say(`cold busy page before ${before}: ${warm.coldBusyMs} ms (not judged)`);
}

/**
 * (d) 1 slow viewer plus 7 healthy streams; the 9th request must be refused. Slots abandoned by an
 * earlier scenario would leave fewer than 8 free, so it starts only once a burst of 8 is admitted.
 * A write completes when the Lambda runtime accepts the chunk, so a slow viewer is not noticed: what
 * it received is printed, not judged, and its pace is bounded by the CLI's per-connection pacing.
 */
async function scenarioD(ctx: Ctx, slotsFreeWaitMs: number): Promise<Outcome> {
  const held = await untilSlotsFree(ctx, slotsFreeWaitMs, {
    everyMs: Math.min(5_000, slotsFreeWaitMs),
  });
  if (held) throw new Error(`the Bridge slots were not all free before the scenario: ${held}`);
  await warmUp(ctx, "the 9th request");
  const slow = await ctx.stream(`/bytes/${9 * MIB}`, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
  let healthyDone = false;
  const slowRead = readSlowly(slow, () => healthyDone).then(
    (bytes) => `read ${bytes} bytes`,
    (error: Error) => `failed: ${error.message}`,
  );
  const healthy = Array.from({ length: 7 }, () => download(ctx, 9 * MIB));
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const ninth = await ctx.http("/echo").catch((error: Error) => error);
  const results = await Promise.all(healthy);
  healthyDone = true;
  const slowSummary = await slowRead;
  slow.request.destroy();
  return {
    measured: {
      traces: results.map((r) => r.trace),
      seqGaps: results.filter((r) => !r.intact).length,
      ninth: {
        rejectedAfterMs:
          !(ninth instanceof Error) && ninth.status === 503 ? ninth.elapsedMs : undefined,
      },
      shortRequestMs: undefined,
    },
    detail: `${results.filter((r) => r.intact).length} of 7 healthy intact; slow viewer ${slowSummary} (information, not judged); 9th request ended: ${describeReply(ninth)}`,
  };
}

export async function runCapacity(
  ctx: Ctx,
  options: { slotsFreeWaitMs?: number; stableWaitMs?: number } = {},
): Promise<ScenarioReport[]> {
  const { slotsFreeWaitMs = SLOTS_FREE_WAIT_MS, stableWaitMs = STABLE_WAIT_MS } = options;
  const serving = await ctx.serving();
  // The 1 s short-request bound is the warm-path guarantee; the cold busy page's time is information.
  await warmUp(ctx, "the scenarios");
  const scenarios: [string, (ctx: Ctx) => Promise<Outcome>][] = [
    ["(a) 2 uploads of 4 MB plus short requests", scenarioA],
    ["(b) 6 simultaneous 5 MB downloads", scenarioB],
    ["(c) 6 SSE streams for 5 minutes", scenarioC],
    ["(d) 1 slow viewer plus 7 healthy streams", (ctx) => scenarioD(ctx, slotsFreeWaitMs)],
  ];
  const reports: ScenarioReport[] = [];
  for (const [index, [name, scenario]] of scenarios.entries()) {
    ctx.say(`running ${name}`);
    const warningsBefore = cliWarnings(serving.cli.lines);
    let report: ScenarioReport;
    try {
      // Earlier checks (revoke, secret rotation) replace the signing key, so a Session cached from before them is refused.
      ctx.forgetSessions();
      if (index === 0) {
        const unstable = await untilStable(ctx, {
          timeoutMs: stableWaitMs,
          everyMs: Math.min(500, stableWaitMs),
        });
        if (unstable)
          throw new Error(
            `requests were not accepted consistently before the scenario: ${unstable}`,
          );
      }
      const outcome = await scenario(ctx);
      outcome.measured.seqGaps += cliWarnings(serving.cli.lines) - warningsBefore;
      report = { name, verdict: evaluateScenario(outcome.measured), detail: outcome.detail };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      report = {
        name,
        verdict: { pass: false, failures: [message] },
        detail: "the scenario could not run",
      };
    }
    ctx.say(
      `${report.verdict.pass ? "PASS" : "FAIL"} ${name}: ${[report.detail, ...report.verdict.failures].join("; ")}`,
    );
    reports.push(report);
  }
  return reports;
}

/** Writes the report under `results/` and returns its path and text. */
export function writeCapacityReport(
  reports: readonly ScenarioReport[],
  startedAt: string,
): { file: string; text: string } {
  const directory = join(import.meta.dirname, "results");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `capacity-${startedAt.replace(/[:.]/g, "-")}.md`);
  const text = renderCapacityReport(reports, startedAt);
  writeFileSync(file, text);
  return { file, text };
}
