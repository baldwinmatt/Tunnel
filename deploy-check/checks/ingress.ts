import { originReadTimeouts } from "../lib/cloudfront.ts";
import { matchReply } from "../lib/expect.ts";
import { fail, pass } from "../lib/runner.ts";
import { allOf, manualCheck, parseEcho, type DeployCheck } from "./support.ts";
import { createHash } from "node:crypto";
import { patternBytes } from "../fixture/origin.ts";

const FOUR_MIB = 4 * 1024 * 1024;
const ORIGIN_TIMEOUT_SECONDS = 60;
const RESPONSE_HEAD_DEADLINE_MS = 50_000;

async function sendBody(ctx: Parameters<DeployCheck["run"]>[0], method: string, bytes: number) {
  const body = patternBytes(0, bytes);
  const reply = await ctx.http("/echo", {
    method,
    body,
    headers: { "content-type": "application/octet-stream" },
  });
  return { reply, digest: createHash("sha256").update(body).digest("hex") };
}

export const ingress: DeployCheck[] = [
  {
    id: "ingress.no-secret",
    area: "ingress",
    title: "The bridge rejects a request without the secret header",
    needs: ["bridgeFunctionUrl"],
    async run(ctx) {
      const url = ctx.env.bridgeFunctionUrl!;
      const without = await ctx.raw(url);
      const wrong = await ctx.raw(url, { headers: { "x-tunnel-ingress": "not-the-secret" } });
      return allOf(
        [matchReply(without, { status: 403 }), matchReply(wrong, { status: 403 })],
        "403 with no header and with a wrong one",
      );
    },
  },
  manualCheck({
    id: "ingress.secret-rotation",
    area: "ingress",
    title: "Rotation: both current and previous secrets are accepted",
    steps: `Follow "Ingress secret rotation" in docs/runbooks.md.
Between step 2 (previous := old current, new current deployed) and step 5, confirm a Visitor request still works (the CloudFront header holds the new value, the bridge accepts both).
After dropping the previous key, wait out the bridge's 5 minute secret cache, then confirm the old value is refused: the direct Function URL call with the old secret returns 403.`,
  }),
  {
    id: "ingress.body-4mb",
    area: "ingress",
    title: "4 MB POST and PUT succeed; 4 MB plus one byte gets 413",
    needs: ["sessionCookie"],
    async run(ctx) {
      await ctx.serving();
      const post = await sendBody(ctx, "POST", FOUR_MIB);
      const put = await sendBody(ctx, "PUT", FOUR_MIB);
      const over = await sendBody(ctx, "POST", FOUR_MIB + 1);
      const arrived = (sent: typeof post) => {
        const echo = parseEcho(sent.reply);
        return echo.bytes === FOUR_MIB && echo.sha256 === sent.digest
          ? undefined
          : "body arrived changed or short";
      };
      return allOf(
        [
          matchReply(post.reply, { status: 200 }) ?? arrived(post),
          matchReply(put.reply, { status: 200 }) ?? arrived(put),
          matchReply(over.reply, { status: 413 }),
        ],
        `POST and PUT of ${FOUR_MIB} bytes intact; ${FOUR_MIB + 1} bytes refused with 413`,
      );
    },
  },
  {
    id: "ingress.origin-timeout",
    area: "ingress",
    title: "The 60 s origin timeout is configured on every CloudFront origin",
    needs: ["tunnelDistributionId"],
    async run(ctx) {
      const config = await ctx.awsJson([
        "cloudfront",
        "get-distribution-config",
        "--id",
        ctx.env.tunnelDistributionId!,
      ]);
      const timeouts = originReadTimeouts(config);
      const wrong = timeouts.filter((origin) => origin.seconds !== ORIGIN_TIMEOUT_SECONDS);
      if (timeouts.length === 0) return fail("no custom origin found in the distribution");
      return wrong.length === 0
        ? pass(`${timeouts.length} origin(s) at ${ORIGIN_TIMEOUT_SECONDS} s`)
        : fail(`origin ${wrong[0]!.id} has ${wrong[0]!.seconds} s`);
    },
  },
  {
    id: "ingress.bridge-deadline",
    area: "ingress",
    title: "An Origin silent for 55 s gets the bridge's own 504 at about 50 s",
    needs: ["sessionCookie"],
    async run(ctx) {
      await ctx.serving();
      const reply = await ctx.http("/sleep/55000", { timeoutMs: 90_000 });
      const near = Math.abs(reply.elapsedMs - RESPONSE_HEAD_DEADLINE_MS) < 8_000;
      return allOf(
        [
          matchReply(reply, { status: 504, headers: { "x-tunnel-request-id": /./ } }),
          near ? undefined : `the 504 came after ${reply.elapsedMs} ms, not about 50 s`,
        ],
        `bridge 504 with a request id after ${reply.elapsedMs} ms, before CloudFront's 60 s`,
      );
    },
  },
];
