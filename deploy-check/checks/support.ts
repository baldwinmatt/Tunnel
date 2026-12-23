import { parseTunnelItem, tunnelKey, type TunnelPresence } from "../lib/registry.ts";
import type { Ctx } from "../lib/ctx.ts";
import type { DeployEnv } from "../lib/envfile.ts";
import type { Reply } from "../lib/expect.ts";
import { headerValues } from "../lib/expect.ts";
import { pass, fail, type Check, type Outcome } from "../lib/runner.ts";

export type DeployCheck = Check<Ctx, DeployEnv>;

/** Outcome for a check that is a list of assertions: the first miss fails it. */
export function allOf(problems: readonly (string | undefined)[], success: string): Outcome {
  const first = problems.find((problem) => problem !== undefined);
  return first === undefined ? pass(success) : fail(first);
}

/** What the fixture Origin saw, from its `/echo` JSON. */
export interface Echo {
  fixture: string;
  method: string;
  headers: [string, string][];
  bytes: number;
  sha256: string;
}

export function parseEcho(reply: Reply): Echo {
  try {
    return JSON.parse(reply.body) as Echo;
  } catch {
    throw new Error(`status ${reply.status} and not the fixture's JSON; is the Tunnel online?`);
  }
}

export function echoedHeader(echo: Echo, name: string): string | undefined {
  return echo.headers.find(([key]) => key.toLowerCase() === name)?.[1];
}

/** The Tunnel under `SECOND_TUNNEL_NAME`, claimed once per run and shared by every check that needs a second host. */
export function secondServing(ctx: Ctx) {
  return once(ctx, "second-name", () => ctx.serveNamed(ctx.env.secondTunnelName, "S"));
}

export const secondHost = (ctx: Ctx) => `${ctx.env.secondTunnelName}.${ctx.env.tunnelDomain}`;

export const setCookies = (reply: Reply) => headerValues(reply, "set-cookie");

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `step` until it returns a value, or gives up after `timeoutMs`. */
export async function poll<T>(
  step: () => Promise<T | undefined>,
  timeoutMs: number,
  everyMs = 1_000,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await step();
    if (value !== undefined) return value;
    await sleep(everyMs);
  }
  return undefined;
}

/**
 * `ctx.serving()` returns once the CLI prints that it is online; the edge may still answer the Not
 * Active page for a moment after earlier checks changed the Tunnel's presence. Resolves to
 * `undefined` once `/echo` answers 200, else to what the last attempt saw, so a caller can tell
 * "never became reachable" from its own assertions.
 */
export async function untilReachable(
  ctx: Ctx,
  timeoutMs = 60_000,
  options: { rereadKeys?: boolean } = {},
): Promise<string | undefined> {
  let lastSeen = "was never tried";
  const answered = await poll(
    async () => {
      // A Session signed with a key that `revoke` has since replaced is refused however long it waits.
      if (options.rereadKeys) ctx.forgetSessions();
      try {
        const { status } = await ctx.http("/echo");
        lastSeen = `answered ${status}`;
        return status === 200 ? true : undefined;
      } catch (error) {
        lastSeen = `failed: ${(error as Error).message}`;
        return undefined;
      }
    },
    timeoutMs,
    2_000,
  );
  return answered ? undefined : lastSeen;
}

/** The CLI's concurrent-stream cap (`MAX_STREAMS` in `tunnel-proto`). */
export const CLI_STREAM_SLOTS = 8;

/**
 * Sends `CLI_STREAM_SLOTS` overlapping short requests; a 503 among them means a slot is still held by
 * a stream someone abandoned. Resolves to `undefined` once a whole burst is served, else to what the
 * last burst saw, so a caller can bound how long an abandoned stream keeps its slot.
 */
export async function untilSlotsFree(
  ctx: Ctx,
  timeoutMs: number,
  options: { holdMs?: number; everyMs?: number } = {},
): Promise<string | undefined> {
  const { holdMs = 300, everyMs = 5_000 } = options;
  let lastSeen = "was never tried";
  let bursts = 0;
  let refusedBursts = 0;
  const free = await poll(
    async () => {
      const burst = await Promise.all(
        Array.from({ length: CLI_STREAM_SLOTS }, () =>
          ctx.http(`/sleep/${holdMs}`).catch((error: Error) => error),
        ),
      );
      const statuses = burst.map((reply) =>
        reply instanceof Error ? reply.message : reply.status,
      );
      const served = statuses.every((status) => status === 200);
      bursts++;
      if (!served) refusedBursts++;
      lastSeen = `burst answered ${statuses.join(", ")} (${refusedBursts} of ${bursts} bursts were refused)`;
      return served ? true : undefined;
    },
    timeoutMs,
    everyMs,
  );
  return free ? undefined : lastSeen;
}

/**
 * A Session minted just after the signing key changed can be refused by edge locations the key has not
 * reached, so requests answer a mix of 200 and 401 for a while. Resolves to `undefined` once
 * `consecutive` requests in a row answered 200, else to what the last one saw.
 */
export async function untilStable(
  ctx: Ctx,
  options: { consecutive?: number; timeoutMs?: number; everyMs?: number } = {},
): Promise<string | undefined> {
  const { consecutive = 20, timeoutMs = 120_000, everyMs = 500 } = options;
  let streak = 0;
  let lastSeen = "was never tried";
  const stable = await poll(
    async () => {
      try {
        const { status } = await ctx.http("/echo");
        streak = status === 200 ? streak + 1 : 0;
        lastSeen = `answered ${status}`;
      } catch (error) {
        streak = 0;
        lastSeen = `failed: ${(error as Error).message}`;
      }
      return streak >= consecutive ? true : undefined;
    },
    timeoutMs,
    everyMs,
  );
  return stable ? undefined : `${lastSeen}; never saw ${consecutive} consecutive 200s`;
}

/**
 * Every in-flight request occupies its own Bridge execution environment, so a request that is
 * judged on time must find warm environments. Sends `CLI_STREAM_SLOTS + 1` overlapping requests; the
 * extra one is busy-rejected, which is expected, and is the cold busy-page measurement.
 */
export async function warmUpBridge(
  ctx: Ctx,
  holdMs = 1_500,
): Promise<{ failure?: string; coldBusyMs?: number }> {
  const results = await Promise.all(
    Array.from({ length: CLI_STREAM_SLOTS + 1 }, () =>
      ctx.http(`/sleep/${holdMs}`).catch((error: Error) => error),
    ),
  );
  const failed = results.filter((result) => result instanceof Error);
  if (failed.length === results.length)
    return { failure: `every warm-up request failed: ${failed[0]!.message}` };
  const cold = results[CLI_STREAM_SLOTS];
  return cold && !(cold instanceof Error) && cold.status === 503
    ? { coldBusyMs: cold.elapsedMs }
    : {};
}

const scenarios = new WeakMap<Ctx, Map<string, Promise<unknown>>>();

/** Runs a multi-check scenario once per run; every check that shares it reads the same facts. */
export function once<T>(ctx: Ctx, key: string, build: () => Promise<T>): Promise<T> {
  const byKey = scenarios.get(ctx) ?? new Map<string, Promise<unknown>>();
  scenarios.set(ctx, byKey);
  const existing = byKey.get(key);
  if (existing) return existing as Promise<T>;
  const started = build();
  byKey.set(key, started);
  return started;
}

export async function readPresence(ctx: Ctx): Promise<TunnelPresence | undefined> {
  const result = await ctx.awsJson([
    "dynamodb",
    "get-item",
    "--table-name",
    ctx.env.registryTable!,
    "--key",
    tunnelKey(ctx.env.tunnelName),
    "--consistent-read",
  ]);
  return parseTunnelItem(result);
}
