import { matchReply } from "../lib/expect.ts";
import { send } from "../lib/http.ts";
import { fail } from "../lib/runner.ts";
import { allOf, manualCheck, sleep, type DeployCheck } from "./support.ts";

const MAX_STREAMS = 8;
const HOLD_MS = 12_000;

export const edgeErrors: DeployCheck[] = [
  {
    id: "edge-errors.origin-statuses",
    area: "edge-errors",
    title: "An Origin's own 429, 502 and 503 pass through unchanged",
    needs: ["sessionCookie"],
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
    needs: ["sessionCookie"],
    async run(ctx) {
      await ctx.serving();
      const url = `https://${ctx.env.tunnelHost}/sleep/${HOLD_MS}`;
      const cookie = `__Host-tunnel-session=${ctx.env.sessionCookie}`;
      // Each holder's error is captured at creation, so one failing early cannot go unobserved.
      const holders = Array.from({ length: MAX_STREAMS }, () =>
        send(url, { headers: { cookie } }).then(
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
  manualCheck({
    id: "edge-errors.throttling",
    area: "edge-errors",
    title: "Under Lambda throttling the Visitor gets AWS's native error",
    steps: `Not scripted: it changes the bridge's reserved concurrency.
1. aws lambda put-function-concurrency --function-name <BridgeFunctionName output> --reserved-concurrent-executions 1
2. In two browser tabs open a long SSE URL (…/sse?count=0&interval=1000) on the Tunnel; the second request is throttled.
3. Record the status and body the second tab shows in the results table of docs/release-checklist.md and in docs/runbooks.md.
4. Restore: aws lambda put-function-concurrency --function-name <BridgeFunctionName output> --reserved-concurrent-executions <BRIDGE_RESERVED_CONCURRENCY>`,
  }),
];
