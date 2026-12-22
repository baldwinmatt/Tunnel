import {
  killCommands,
  parseReservedConcurrency,
  resumeCommands,
  type AwsCommand,
} from "../lib/runbook-commands.ts";
import { drain } from "../lib/streams.ts";
import type { Ctx } from "../lib/ctx.ts";
import { matchReply } from "../lib/expect.ts";
import { fail, pass } from "../lib/runner.ts";
import { poll, type DeployCheck } from "./support.ts";

const STREAM_END_LIMIT_MS = 45_000;
const REJECTED_WITHIN_MS = 60_000;
const RESUMED_WITHIN_MS = 180_000;

async function runAll(ctx: Ctx, commands: AwsCommand[]): Promise<string | undefined> {
  for (const command of commands) {
    const result = await ctx.aws(command);
    if (result.code !== 0)
      return `aws ${command.slice(0, 2).join(" ")} failed: ${result.stderr.trim()}`;
  }
  return undefined;
}

export const killSwitch: DeployCheck[] = [
  {
    id: "kill-switch.apply-and-resume",
    area: "kill-switch",
    title: "Kill switch rejects requests and ends streams; resume restores service",
    needs: ["ownerSession", "bridgeFunctionName", "registryTable"],
    async run(ctx) {
      const target = { functionName: ctx.env.bridgeFunctionName!, table: ctx.env.registryTable! };
      await ctx.serving();
      const original = parseReservedConcurrency(
        await ctx.awsJson([
          "lambda",
          "get-function-concurrency",
          "--function-name",
          target.functionName,
        ]),
      );
      if (original === 0) {
        return fail(
          "the bridge's reserved concurrency is already 0: an earlier run may have left the kill switch engaged; resume it with docs/runbooks.md",
        );
      }
      const problems: string[] = [];
      const open = await ctx.stream("/sse?count=0&interval=2000", {
        headers: { accept: "text/event-stream" },
        timeoutMs: 180_000,
      });
      const opened = performance.now();
      const ended = drain(open.stream, open.startedAt).then(() =>
        Math.round(performance.now() - opened),
      );

      // Registered before the first kill command, so an interrupt at any point still resumes service.
      const resumeAll = () => runAll(ctx, resumeCommands({ ...target, concurrency: original }));
      let resumed = false;
      ctx.onDispose(async () => {
        if (resumed) return;
        const problem = await resumeAll();
        ctx.say(
          problem
            ? `RESUME FAILED, run the resume commands in docs/runbooks.md by hand: ${problem}`
            : "kill switch resumed after an interrupted run",
        );
      });

      try {
        const engage = await runAll(ctx, killCommands(target));
        if (engage) return fail(engage);

        const rejected = await poll(
          async () => {
            const reply = await ctx.http("/echo");
            return reply.status !== 200 ? reply : undefined;
          },
          REJECTED_WITHIN_MS,
          2_000,
        );
        if (!rejected)
          problems.push(`requests still succeeded ${REJECTED_WITHIN_MS / 1000} s after engaging`);

        const stranger = await ctx.raw(`https://${ctx.env.tunnelHost}/`, {
          headers: { accept: "text/html", "sec-fetch-mode": "navigate" },
        });
        const strangerProblem = matchReply(stranger, { status: 302 });
        if (strangerProblem) problems.push(`stranger: ${strangerProblem}`);

        const endedAfter = await Promise.race([
          ended,
          new Promise<number>((resolve) =>
            setTimeout(() => resolve(Infinity), STREAM_END_LIMIT_MS),
          ),
        ]);
        if (endedAfter > STREAM_END_LIMIT_MS)
          problems.push(
            `the open stream was still running ${STREAM_END_LIMIT_MS / 1000} s after engaging`,
          );
      } finally {
        const resumeProblem = await resumeAll();
        resumed = resumeProblem === undefined;
        if (resumeProblem)
          problems.push(
            `RESUME FAILED, run the resume commands in docs/runbooks.md by hand: ${resumeProblem}`,
          );
      }

      const restored = await poll(
        async () => ((await ctx.http("/echo")).status === 200 ? true : undefined),
        RESUMED_WITHIN_MS,
        5_000,
      );
      if (!restored)
        problems.push(`service did not return within ${RESUMED_WITHIN_MS / 1000} s of resuming`);

      return problems.length === 0
        ? pass(
            "requests rejected, stranger still sent to login, open stream ended, service restored",
          )
        : fail(problems.join("; "));
    },
  },
];
