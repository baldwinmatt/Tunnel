import { parseTunnelItem, tunnelKey, type TunnelPresence } from "../lib/registry.ts";
import type { Ctx } from "../lib/ctx.ts";
import type { DeployEnv } from "../lib/envfile.ts";
import type { Reply } from "../lib/expect.ts";
import { headerValues } from "../lib/expect.ts";
import { manual, pass, fail, type Check, type Outcome } from "../lib/runner.ts";
import type { Area } from "../lib/args.ts";

export type DeployCheck = Check<Ctx, DeployEnv>;

export function manualCheck(spec: {
  id: string;
  area: Area;
  title: string;
  steps: string;
  /** Start the CLI and fixture Origin first, so the steps have something to open. */
  serve?: boolean;
}): DeployCheck {
  return {
    id: spec.id,
    area: spec.area,
    title: spec.title,
    async run(ctx) {
      if (spec.serve) await ctx.serving();
      const answer = await ctx.ask(spec.steps);
      if (answer === "yes") return pass("confirmed by the Owner");
      if (answer === "no") return fail("the Owner reported a failure");
      return manual("not answered; steps are in the check's description above");
    },
  };
}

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
