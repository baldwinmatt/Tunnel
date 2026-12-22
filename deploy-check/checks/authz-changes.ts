import { drain } from "../lib/streams.ts";
import type { Ctx } from "../lib/ctx.ts";
import { fail } from "../lib/runner.ts";
import { matchReply } from "../lib/expect.ts";
import { measureCancellation } from "../lib/cancellation.ts";
import { allOf, secondServing, sleep, type DeployCheck } from "./support.ts";

const CANCEL_LIMIT_MS = 45_000;
/** Tried in turn until the command is still running when interrupted. */
const INTERRUPT_AFTER_MS = [250, 100, 30, 0];
const NEEDS = ["ownerSession", "visitorSession", "visitorEmail"] as const;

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

const authzScenarios: DeployCheck[] = [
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

/** Whether `email` appears in the output of a listing command. */
export async function lists(ctx: Ctx, args: readonly string[], email: string): Promise<boolean> {
  const result = await ctx.cli(args);
  if (result.code !== 0)
    throw new Error(`tunnel ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.split("\n").some((line) => line.trim() === email);
}

/** Where the throwaway address is present now: the Allow-list and each Tunnel's visitors. */
async function presence(ctx: Ctx, names: readonly string[], email: string): Promise<boolean[]> {
  return [
    await lists(ctx, ["allow", "ls"], email),
    ...(await Promise.all(
      names.map((name) => lists(ctx, ["visitors", "ls", "--name", name], email)),
    )),
  ];
}

async function addToEveryTunnel(ctx: Ctx, names: readonly string[], email: string) {
  for (const name of names) {
    const added = await ctx.cli(["visitors", "add", email, "--name", name]);
    if (added.code !== 0) throw new Error(`visitors add on ${name} failed: ${added.stderr.trim()}`);
  }
}

const acrossTunnelsScenarios: DeployCheck[] = [
  {
    id: "authz-changes.allow-rm-several-tunnels",
    area: "authz-changes",
    title: "allow rm removes an address from the Allow-list and every Tunnel in one go",
    needs: ["visitorEmail"],
    async run(ctx) {
      await ctx.serving();
      await secondServing(ctx);
      const names = [ctx.env.tunnelName, ctx.env.secondTunnelName];
      const email = ctx.env.visitorEmail!;
      try {
        await addToEveryTunnel(ctx, names, email);
        const before = await presence(ctx, names, email);
        const removed = await ctx.cli(["allow", "rm", email]);
        const after = await presence(ctx, names, email);
        return allOf(
          [
            before.every(Boolean)
              ? undefined
              : "the address was not on the Allow-list and both Tunnels before",
            removed.code === 0 ? undefined : `allow rm failed: ${removed.stderr.trim()}`,
            after.some(Boolean) ? "the address is still on the Allow-list or a Tunnel" : undefined,
          ],
          `removed from the Allow-list and ${names.length} Tunnels in one command`,
        );
      } finally {
        await ctx.cli(["allow", "rm", email]);
      }
    },
  },
  {
    id: "authz-changes.allow-rm-interrupted",
    area: "authz-changes",
    title: "An interrupted allow rm leaves nothing half-removed, and running it again completes",
    needs: ["visitorEmail"],
    async run(ctx) {
      await ctx.serving();
      await secondServing(ctx);
      const names = [ctx.env.tunnelName, ctx.env.secondTunnelName];
      const email = ctx.env.visitorEmail!;
      try {
        let midway: boolean[] | undefined;
        for (const delay of INTERRUPT_AFTER_MS) {
          await addToEveryTunnel(ctx, names, email);
          const interrupted = ctx.spawnCli(["allow", "rm", email]);
          await sleep(delay);
          const stillRunning = !interrupted.hasExited();
          await interrupted.stop();
          if (!stillRunning) continue;
          midway = await presence(ctx, names, email);
          break;
        }
        if (!midway) return fail("allow rm finished before it could be interrupted");
        const rerun = await ctx.cli(["allow", "rm", email]);
        const after = await presence(ctx, names, email);
        return allOf(
          [
            midway.every(Boolean) || !midway.some(Boolean)
              ? undefined
              : `after the interrupt the address was on only some lists (${midway.map(Number).join("")})`,
            rerun.code === 0 ? undefined : `the second allow rm exited ${rerun.code}`,
            after.some(Boolean) ? "the address survived the second allow rm" : undefined,
          ],
          "all or nothing after the interrupt; the second run left the address nowhere",
        );
      } finally {
        await ctx.cli(["allow", "rm", email]);
      }
    },
  },
];

/** A fixed address that is already on the Allow-list is somebody's, and the scenarios remove it when they finish. */
function startingClean(check: DeployCheck): DeployCheck {
  return {
    ...check,
    async run(ctx) {
      const email = ctx.env.visitorEmail!;
      if (await lists(ctx, ["allow", "ls"], email)) {
        return fail(
          `${email} is already on the Allow-list; remove it or use another VISITOR_EMAIL`,
        );
      }
      return check.run(ctx);
    },
  };
}

export const authzChanges = authzScenarios.map(startingClean);
export const allowRmAcrossTunnels = acrossTunnelsScenarios.map(startingClean);
