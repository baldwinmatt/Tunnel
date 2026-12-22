import type { Ctx } from "../lib/ctx.ts";
import { fail, type Outcome } from "../lib/runner.ts";
import { allOf, once, parseEcho, poll, readPresence, sleep, type DeployCheck } from "./support.ts";

const EXIT_LIMIT_MS = 90_000;
/** Long enough for the broker's disconnect event from the displaced CLI to have been delivered and handled. */
const EVENT_SETTLE_MS = 20_000;

interface TakeoverFacts {
  displacedExitCode: number | null | "still running";
  displacedSaidWhy: boolean;
  displacedExitedAfterMs: number;
  requestsReachedDisplacedCli: number;
  /** Fixture ids that answered three requests after the takeover; undefined without a Session. */
  answeredBy: string[] | undefined;
  presenceAfter: Awaited<ReturnType<typeof readPresence>>;
}

async function takeover(ctx: Ctx): Promise<TakeoverFacts> {
  const displaced = await ctx.serving();
  const requestsBefore = displaced.fixture.state.requests;
  const started = Date.now();
  await ctx.startSecondServing("B", ["--takeover"]);

  const exit = await Promise.race([
    displaced.cli.exited,
    sleep(EXIT_LIMIT_MS).then(() => "still running" as const),
  ]);
  const exitedAfterMs = Date.now() - started;
  await sleep(EVENT_SETTLE_MS);

  let answeredBy: string[] | undefined;
  if (ctx.env.sessionCookie) {
    answeredBy = [];
    for (let attempt = 0; attempt < 3; attempt++)
      answeredBy.push(parseEcho(await ctx.http("/echo")).fixture);
  }
  const presenceAfter = ctx.env.registryTable ? await readPresence(ctx) : undefined;
  await ctx.stopSecondServings();
  return {
    displacedExitCode: exit,
    displacedSaidWhy: displaced.cli.lines.some((line) => /another CLI took over/.test(line)),
    displacedExitedAfterMs: exitedAfterMs,
    requestsReachedDisplacedCli: displaced.fixture.state.requests - requestsBefore,
    answeredBy,
    presenceAfter,
  };
}

export const takeoverChecks: DeployCheck[] = [
  {
    id: "takeover.displaced-exit",
    area: "takeover",
    title: "The displaced CLI exits naming the cause",
    async run(ctx) {
      const facts = await once(ctx, "takeover", () => takeover(ctx));
      if (facts.displacedExitCode === "still running")
        return fail(`the displaced CLI was still running after ${EXIT_LIMIT_MS / 1000} s`);
      return allOf(
        [
          facts.displacedExitCode === 0 ? "the displaced CLI exited 0; it should fail" : undefined,
          facts.displacedSaidWhy ? undefined : "its output does not say another CLI took over",
        ],
        `exited ${facts.displacedExitCode} after ${Math.round(facts.displacedExitedAfterMs / 1000)} s: another CLI took over`,
      );
    },
  },
  {
    id: "takeover.no-new-requests",
    area: "takeover",
    title: "The displaced CLI receives no new requests",
    needs: ["sessionCookie"],
    async run(ctx) {
      const facts = await once(ctx, "takeover", () => takeover(ctx));
      return allOf(
        [
          facts.requestsReachedDisplacedCli === 0
            ? undefined
            : `${facts.requestsReachedDisplacedCli} request(s) reached the displaced CLI`,
          facts.answeredBy?.every((id) => id === "B")
            ? undefined
            : `answered by ${facts.answeredBy?.join(", ")}, expected only B`,
        ],
        "three requests after the takeover were all served by the new CLI",
      );
    },
  },
  {
    id: "takeover.late-disconnect",
    area: "takeover",
    title: "The displaced CLI's late disconnect leaves the new presence intact",
    needs: ["registryTable"],
    async run(ctx) {
      const facts = await once(ctx, "takeover", () => takeover(ctx));
      const presence = facts.presenceAfter;
      return allOf(
        [
          presence?.generation
            ? undefined
            : "presence was cleared after the displaced CLI disconnected",
          presence?.state === "ready" ? undefined : `state is ${presence?.state}, expected ready`,
        ],
        `${EVENT_SETTLE_MS / 1000} s after the displaced CLI exited the new generation is still ready`,
      );
    },
  },
  {
    id: "takeover.force-release-reclaim",
    area: "takeover",
    title: "Force-release, reclaim, then the old CLI's delayed disconnect changes nothing",
    needs: ["registryTable"],
    async run(ctx) {
      const confirmed = await ctx.confirm(
        `This force-releases ${ctx.env.tunnelName}, deleting its claim and visitor list. Go ahead?`,
      );
      if (!confirmed) return { status: "SKIP", reason: "not confirmed" };
      try {
        return await forceReleaseAndReclaim(ctx);
      } finally {
        await ctx.stopSecondServings();
      }
    },
  },
];

async function forceReleaseAndReclaim(ctx: Ctx): Promise<Outcome> {
  const current = await ctx.startSecondServing("B2", ["--takeover"]);
  const released = await ctx.cli(["names", "release", ctx.env.tunnelName, "--force"]);
  if (released.code !== 0) {
    return fail(`names release --force exited ${released.code}: ${released.stderr.trim()}`);
  }
  const stopped = await Promise.race([
    current.cli.exited,
    sleep(EXIT_LIMIT_MS).then(() => "running" as const),
  ]);
  if (stopped === "running") return fail("the released CLI kept running");

  const reclaimed = await ctx.startSecondServing("C", []);
  const first = await readPresence(ctx);
  await sleep(EVENT_SETTLE_MS);
  const later = await readPresence(ctx);
  const answeredBy = ctx.env.sessionCookie ? parseEcho(await ctx.http("/echo")).fixture : "C";
  return allOf(
    [
      first?.generation ? undefined : "the reclaim wrote no presence",
      later?.generation === first?.generation && later?.state === "ready"
        ? undefined
        : "the reclaimed presence changed after the old CLI's disconnect",
      answeredBy === "C" ? undefined : `requests were answered by ${answeredBy}, expected C`,
      reclaimed.cli.hasExited() ? "the reclaiming CLI exited" : undefined,
    ],
    "the reclaimed claim kept its generation and stayed ready through the old disconnect",
  );
}
