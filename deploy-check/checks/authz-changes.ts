import { drain } from "../lib/streams.ts";
import type { Ctx } from "../lib/ctx.ts";
import { matchReply } from "../lib/expect.ts";
import { measureCancellation } from "../lib/cancellation.ts";
import { allOf, sleep, type DeployCheck } from "./support.ts";

const CANCEL_LIMIT_MS = 45_000;
const NEEDS = ["sessionCookie", "visitorSessionCookie", "visitorEmail"] as const;

/** A Visitor stream opened before the change; `endedAt` is a `performance.now()` value once it ends. */
async function watchVisitorStream(ctx: Ctx) {
  const live = await ctx.stream("/sse?count=0&interval=2000", {
    as: "visitor",
    headers: { accept: "text/event-stream" },
    timeoutMs: 120_000,
  });
  const watch = {
    status: live.status,
    endedAt: undefined as number | undefined,
    request: live.request,
  };
  const ended = drain(live.stream, live.startedAt).then(() => {
    watch.endedAt = performance.now();
  });
  return { watch, ended };
}

/** Runs `change`, then checks the new-request and open-stream effects spec section 10 asks for. */
async function authorizationChange(
  ctx: Ctx,
  change: () => Promise<string | undefined>,
): Promise<(string | undefined)[]> {
  const email = ctx.env.visitorEmail!;
  const added = await ctx.cli(["visitors", "add", email, "--name", ctx.env.tunnelName]);
  if (added.code !== 0) return [`visitors add failed (${added.code}): ${added.stderr.trim()}`];

  const before = await ctx.http("/echo", { as: "visitor" });
  const { watch, ended } = await watchVisitorStream(ctx);
  const problems: (string | undefined)[] = [
    matchReply(before, { status: 200 })?.replace(/^/, "before the change: "),
    watch.status === 200 ? undefined : `the Visitor stream opened with ${watch.status}`,
  ];

  problems.push(await change());
  const changedAt = performance.now();
  const after = await ctx.http("/echo", { as: "visitor" });
  problems.push(matchReply(after, { status: 404 })?.replace(/^/, "new request after the change: "));

  await Promise.race([ended, sleep(CANCEL_LIMIT_MS)]);
  watch.request.destroy();
  const cancellation = measureCancellation({
    changedAt,
    endedAt: watch.endedAt,
    limitMs: CANCEL_LIMIT_MS,
  });
  problems.push(cancellation.ok ? undefined : cancellation.reason);
  return problems;
}

export const authzChanges: DeployCheck[] = [
  {
    id: "authz-changes.visitors-rm",
    area: "authz-changes",
    title: "visitors rm stops new requests at once and cancels open streams",
    needs: [...NEEDS],
    async run(ctx) {
      await ctx.serving();
      try {
        const problems = await authorizationChange(ctx, async () => {
          const removed = await ctx.cli([
            "visitors",
            "rm",
            ctx.env.visitorEmail!,
            "--name",
            ctx.env.tunnelName,
          ]);
          return removed.code === 0 ? undefined : `visitors rm failed: ${removed.stderr.trim()}`;
        });
        return allOf(problems, "404 for new requests; the open stream ended within the limit");
      } finally {
        await ctx.cli(["allow", "rm", ctx.env.visitorEmail!]);
      }
    },
  },
  {
    id: "authz-changes.allow-rm",
    area: "authz-changes",
    title: "allow rm does the same, and running it again succeeds",
    needs: [...NEEDS],
    async run(ctx) {
      await ctx.serving();
      let rerun: string | undefined;
      const problems = await authorizationChange(ctx, async () => {
        const removed = await ctx.cli(["allow", "rm", ctx.env.visitorEmail!]);
        return removed.code === 0 ? undefined : `allow rm failed: ${removed.stderr.trim()}`;
      });
      const again = await ctx.cli(["allow", "rm", ctx.env.visitorEmail!]);
      if (again.code !== 0) rerun = `a second allow rm exited ${again.code}`;
      return allOf(
        [...problems, rerun],
        "404 for new requests, stream cancelled, second allow rm exits 0",
      );
    },
  },
  {
    id: "authz-changes.names-release",
    area: "authz-changes",
    title: "names release --force stops requests and cancels open streams",
    needs: [...NEEDS],
    async run(ctx) {
      const serving = await ctx.serving();
      if (
        !(await ctx.confirm(
          `This deletes the claim on ${ctx.env.tunnelName}, including its visitor list. Go ahead?`,
        ))
      ) {
        return { status: "SKIP", reason: "not confirmed" };
      }
      try {
        const problems = await authorizationChange(ctx, async () => {
          const released = await ctx.cli(["names", "release", ctx.env.tunnelName, "--force"]);
          return released.code === 0
            ? undefined
            : `names release failed: ${released.stderr.trim()}`;
        });
        const exitCode = await Promise.race([
          serving.cli.exited,
          new Promise<"running">((resolve) => setTimeout(() => resolve("running"), 60_000)),
        ]);
        problems.push(exitCode === "running" ? "the released CLI kept running" : undefined);
        problems.push(
          serving.cli.lines.some((line) => /was released/.test(line))
            ? undefined
            : "the CLI did not say the name was released",
        );
        return allOf(
          problems,
          "404 for new requests, stream cancelled, the CLI exited as released",
        );
      } finally {
        await ctx.cli(["allow", "rm", ctx.env.visitorEmail!]);
      }
    },
  },
];
