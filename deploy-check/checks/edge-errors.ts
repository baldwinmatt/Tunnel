import { matchReply } from "../lib/expect.ts";
import type { LiveResponse } from "../lib/http.ts";
import { fail } from "../lib/runner.ts";
import {
  parseReservedConcurrency,
  renderShell,
  reservedConcurrencyCommand,
} from "../lib/runbook-commands.ts";
import { allOf, poll, sleep, type DeployCheck } from "./support.ts";

const MAX_STREAMS = 8;
const HOLD_MS = 12_000;
const THROTTLED_TO = 1;
const THROTTLE_TAKES_EFFECT_MS = 90_000;

/** Lambda answers a throttled Function URL call with 429; CloudFront may surface its own 5xx for the origin. */
const isNativeThrottle = (status: number) => [429, 502, 503, 504].includes(status);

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
    title: "The 9th concurrent request gets the busy page with Retry-After 2",
    needs: ["ownerSession"],
    async run(ctx) {
      await ctx.serving();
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
        `503 busy with Retry-After 2 in ${ninth.elapsedMs} ms`,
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
      const original = parseReservedConcurrency(
        await ctx.awsJson(["lambda", "get-function-concurrency", "--function-name", functionName]),
      );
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

        held = await ctx.stream("/sse?count=0&interval=1000", {
          headers: { accept: "text/event-stream" },
          timeoutMs: 180_000,
        });
        if (held.status !== 200) return fail(`the first request got ${held.status}, not a stream`);
        const degraded = await poll(
          async () => {
            const reply = await ctx.http("/echo");
            return reply.status === 200 ? undefined : reply;
          },
          THROTTLE_TAKES_EFFECT_MS,
          3_000,
        );
        if (!degraded) {
          return fail(
            `requests still succeeded ${THROTTLE_TAKES_EFFECT_MS / 1000} s after limiting`,
          );
        }
        const problem = isNativeThrottle(degraded.status)
          ? undefined
          : `status ${degraded.status} is not AWS's throttling response`;
        return allOf(
          [problem],
          `second request got ${degraded.status} with body "${degraded.body.trim().slice(0, 80)}"`,
        );
      } finally {
        held?.request.destroy();
        const problem = await restoreOnce();
        if (problem) {
          throw new Error(`CONCURRENCY NOT RESTORED, run: ${renderShell(restore)} (${problem})`);
        }
      }
    },
  },
];
