import { headerValues, matchReply, type Reply } from "../lib/expect.ts";
import { redact } from "../lib/redact.ts";
import type { LiveResponse } from "../lib/http.ts";
import { fail } from "../lib/runner.ts";
import {
  parseReservedConcurrency,
  renderShell,
  reservedConcurrencyCommand,
} from "../lib/runbook-commands.ts";
import { allOf, poll, sleep, untilReachable, type DeployCheck } from "./support.ts";

const MAX_STREAMS = 8;
const HOLD_MS = 12_000;
/** The limit takes effect while earlier invocations may still be counted; a 429 on the first request is retried this long. */
const FIRST_REQUEST_ADMITTED_MS = 30_000;
const WARM_UP_HOLD_MS = 1_500;
/** Lets the Bridge and the CLI release the warm-up's slots before the holders take them. */
const WARM_UP_SETTLE_MS = 1_000;
const THROTTLED_TO = 1;
const THROTTLE_TAKES_EFFECT_MS = 90_000;

const SERVICE_RETURNS_WITHIN_MS = 180_000;
/**
 * Only 429 is accepted: it is what Lambda answers a throttled Function URL call with. The bridge's
 * own busy page is 503 and CloudFront's origin failures are 502 and 504, so those would prove nothing
 * about throttling. Unverified: whether CloudFront rewrites the 429 on a real deployment.
 */
const THROTTLE_STATUS = 429;

export const edgeErrors: DeployCheck[] = [
  {
    id: "edge-errors.origin-statuses",
    area: "edge-errors",
    title: "An Origin's own 429, 502 and 503 pass through unchanged",
    needs: ["ownerSession"],
    async run(ctx) {
      await ctx.serving();
      const problems: (string | undefined)[] = [];
      for (const status of [429, 502, 503]) {
        const reply = await ctx.http(`/status/${status}`);
        problems.push(
          matchReply(reply, { status, bodyIncludes: `origin-status-${status}` })?.replace(
            /^/,
            `${status}: `,
          ),
        );
      }
      return allOf(problems, "429, 502 and 503 arrived with the Origin's own bodies");
    },
  },
  {
    id: "edge-errors.busy",
    area: "edge-errors",
    title:
      "The 9th concurrent request gets the busy page with Retry-After 2 (warm path within 1 s)",
    needs: ["ownerSession"],
    async run(ctx) {
      await ctx.serving();
      // Every in-flight request occupies its own Bridge execution environment, so without a
      // warm-up the 9th request would start a cold one. The 1 s bound below is therefore the warm-path
      // guarantee; the cold busy page's time is only reported. The warm-up's own 9th request is
      // busy-rejected, which is expected, and it is the cold measurement.
      const warmUp = await Promise.all(
        Array.from({ length: MAX_STREAMS + 1 }, () =>
          ctx.http(`/sleep/${WARM_UP_HOLD_MS}`).catch((error: Error) => error),
        ),
      );
      const failedWarmUps = warmUp.filter((result) => result instanceof Error);
      if (failedWarmUps.length === warmUp.length)
        return fail(`every warm-up request failed: ${failedWarmUps[0]!.message}`);
      const cold = warmUp[MAX_STREAMS];
      const coldNote =
        cold && !(cold instanceof Error) && cold.status === 503
          ? `; cold busy page ${cold.elapsedMs} ms`
          : "";
      await sleep(WARM_UP_SETTLE_MS);
      // Each holder's error is captured at creation, so one failing early cannot go unobserved.
      const holders = Array.from({ length: MAX_STREAMS }, () =>
        ctx.http(`/sleep/${HOLD_MS}`).then(
          () => undefined,
          (error: Error) => error.message,
        ),
      );
      // Short requests stay short until 15 s old, so eight 12 s requests fill every slot.
      await sleep(2_000);
      const ninth = await ctx.http("/echo").catch((error: Error) => error);
      const holderErrors = (await Promise.all(holders)).filter((message) => message !== undefined);
      if (ninth instanceof Error) return fail(`the 9th request failed: ${ninth.message}`);
      return allOf(
        [
          matchReply(ninth, { status: 503, headers: { "retry-after": "2" } }),
          ninth.elapsedMs < 1_000
            ? undefined
            : `the busy page took ${ninth.elapsedMs} ms (limit 1000 ms)`,
          holderErrors.length === 0 ? undefined : `a holding request failed: ${holderErrors[0]}`,
        ],
        `503 busy with Retry-After 2 in ${ninth.elapsedMs} ms${coldNote}`,
      );
    },
  },
  {
    id: "edge-errors.throttling",
    area: "edge-errors",
    title: "Under Lambda throttling the Visitor gets AWS's native error",
    needs: ["ownerSession", "bridgeFunctionName"],
    async run(ctx) {
      const functionName = ctx.env.bridgeFunctionName!;
      await ctx.serving();
      // The busy check's holders end on the client before their Bridge invocations do, and a
      // concurrency limit of 1 counts every invocation still running; the first request below
      // is retried on 429 for the same reason.
      const unreachable = await untilReachable(ctx);
      if (unreachable) return fail(`before limiting concurrency, /echo ${unreachable}`);
      const original = parseReservedConcurrency(
        await ctx.awsJson(["lambda", "get-function-concurrency", "--function-name", functionName]),
      );
      if (original === 0) {
        return fail(
          "the bridge's reserved concurrency is already 0: an earlier run may have left the kill switch engaged; resume it with docs/runbooks.md",
        );
      }
      const restore = reservedConcurrencyCommand(functionName, original);

      // Registered before the first change, so an interrupt at any point still restores the reservation.
      let restored = false;
      const restoreOnce = async (): Promise<string | undefined> => {
        const result = await ctx.aws(restore);
        restored = result.code === 0;
        return restored ? undefined : result.stderr.trim();
      };
      ctx.onDispose(async () => {
        if (restored) return;
        const problem = await restoreOnce();
        ctx.say(
          problem
            ? `CONCURRENCY NOT RESTORED, run: ${renderShell(restore)} (${problem})`
            : "bridge concurrency restored after an interrupted run",
        );
      });

      let held: LiveResponse | undefined;
      try {
        const limited = await ctx.aws(reservedConcurrencyCommand(functionName, THROTTLED_TO));
        if (limited.code !== 0)
          return fail(`could not limit concurrency: ${limited.stderr.trim()}`);

        const firstStatuses: number[] = [];
        held = await poll(
          async () => {
            const stream = await ctx.stream("/sse?count=0&interval=1000", {
              headers: { accept: "text/event-stream" },
              timeoutMs: 180_000,
            });
            firstStatuses.push(stream.status);
            if (stream.status === 200) return stream;
            stream.request.destroy();
            // Anything but a throttle means the stream cannot be held, so retrying proves nothing.
            return stream.status === THROTTLE_STATUS ? undefined : stream;
          },
          FIRST_REQUEST_ADMITTED_MS,
          2_000,
        );
        if (held?.status !== 200)
          return fail(
            `the first request never became a stream; statuses seen: ${firstStatuses.join(", ")}`,
          );
        let lastOther: Reply | undefined;
        const throttled = await poll(
          async () => {
            const reply = await ctx.http("/echo");
            if (reply.status === THROTTLE_STATUS) return reply;
            if (reply.status !== 200) lastOther = reply;
            return undefined;
          },
          THROTTLE_TAKES_EFFECT_MS,
          3_000,
        );
        if (!throttled) {
          return fail(
            lastOther
              ? `no 429 within ${THROTTLE_TAKES_EFFECT_MS / 1000} s; the last other response was ${lastOther.status}`
              : `requests still succeeded ${THROTTLE_TAKES_EFFECT_MS / 1000} s after limiting`,
          );
        }
        const bridged = headerValues(throttled, "x-tunnel-request-id").length > 0;
        return allOf(
          [bridged ? "the 429 came from the bridge, not from Lambda throttling" : undefined],
          `second request got ${throttled.status} with body "${redact(throttled.body, ctx.secrets).trim().slice(0, 80)}"`,
        );
      } finally {
        held?.request.destroy();
        const problem = await restoreOnce();
        if (problem) {
          throw new Error(`CONCURRENCY NOT RESTORED, run: ${renderShell(restore)} (${problem})`);
        }
        const back = await poll(
          async () => ((await ctx.http("/echo")).status === 200 ? true : undefined),
          SERVICE_RETURNS_WITHIN_MS,
          5_000,
        );
        if (!back) {
          throw new Error(
            `service did not return within ${SERVICE_RETURNS_WITHIN_MS / 1000} s of restoring concurrency`,
          );
        }
      }
    },
  },
];
