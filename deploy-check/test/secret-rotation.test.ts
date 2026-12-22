import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { secretRotation } from "../checks/secret-rotation.ts";
import type { Ctx } from "../lib/ctx.ts";
import type { Reply } from "../lib/expect.ts";
import { parsePair, rotatedPair, withoutPrevious } from "../lib/secret-pair.ts";

const OLD = "old-secret-value-0123456789";
const [check] = secretRotation;

const reply = (status: number): Reply => ({
  status,
  headers: [],
  body: "",
  bytes: 0,
  elapsedMs: 1,
});

/** Stands in for the deployed stack: the bridge accepts whatever the stored pair holds. */
function fakeStack(
  options: {
    confirmed?: boolean;
    deployCode?: number;
    deployThrows?: boolean;
    putThrows?: boolean;
  } = {},
) {
  let stored: { current: string; previous?: string } = { current: OLD };
  const events: string[] = [];
  const said: string[] = [];
  const argv: string[] = [];
  const cleanups: (() => Promise<void>)[] = [];
  const clock: Record<string, number> = {};
  const secretFiles: string[] = [];
  let versions = 0;

  const ctx = {
    env: { bridgeFunctionName: "bridge-fn", bridgeFunctionUrl: "https://bridge.example.test/" },
    confirm: async () => options.confirmed ?? true,
    serving: async () => ({}),
    say: (line: string) => said.push(line),
    onDispose: (cleanup: () => Promise<void>) => cleanups.push(cleanup),
    awsJson: async (args: string[]) => {
      argv.push(...args);
      if (args[0] === "lambda") return "arn:aws:secretsmanager:example-region-1:secret";
      if (args[1] === "get-secret-value") return { SecretString: JSON.stringify(stored) };
      if (options.putThrows) throw new Error("aws secretsmanager put-secret-value failed: timeout");
      const file = args[args.indexOf("--secret-string") + 1]!.replace("file://", "");
      secretFiles.push(file);
      stored = JSON.parse(readFileSync(file, "utf8"));
      const event = stored.previous === undefined ? "drop-previous" : "write-pair";
      events.push(event);
      clock[event] = Date.now();
      return { VersionId: `version-${++versions}` };
    },
    cdk: async (args: string[]) => {
      argv.push(...args);
      events.push("deploy");
      clock["deploy"] = Date.now();
      if (options.deployThrows) throw new Error("cdk could not start");
      return options.deployCode ?? 0;
    },
    // The bridge: 403 for an untrusted request or one with no identity; with no Tunnel host, 404 offline.
    raw: async (_url: string, request: { headers: Record<string, string> }) => {
      const secret = request.headers["x-tunnel-ingress"];
      const trusted = secret === stored.current || secret === stored.previous;
      return reply(trusted && request.headers["x-tunnel-user"] ? 404 : 403);
    },
    http: async () => reply(200),
  };
  return {
    ctx: ctx as unknown as Ctx,
    events,
    said,
    argv,
    cleanups,
    clock,
    secretFiles,
    stored: () => stored,
  };
}

async function runWithClock(ctx: Ctx) {
  const outcome = check!.run(ctx);
  await vi.runAllTimersAsync();
  return outcome;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("secret pair", () => {
  it("never produces an empty previous", () => {
    expect(() => rotatedPair(parsePair('{"current":""}'))).toThrow();
    const rotated = rotatedPair({ current: OLD });
    expect(rotated.previous).toBe(OLD);
    expect(rotated.current).toMatch(/^[0-9a-f]{64}$/);
  });

  it("fails with fixed text that cannot quote the secret", () => {
    expect(() => parsePair(`{"current": "${OLD}" oops`)).toThrow(
      new Error("the secret is not JSON"),
    );
  });

  it("drops previous by removing the key", () => {
    expect(withoutPrevious({ current: "a", previous: "b" })).toEqual({ current: "a" });
  });
});

describe("ingress.secret-rotation", () => {
  it("is opt-in: it declares itself slow and does nothing unconfirmed", async () => {
    expect(check!.slowMinutes).toBeGreaterThan(0);
    const stack = fakeStack({ confirmed: false });
    expect((await check!.run(stack.ctx)).status).toBe("SKIP");
    expect(stack.events).toEqual([]);
  });

  it("writes the pair, redeploys, then drops previous, and leaves no empty previous", async () => {
    const stack = fakeStack();
    const outcome = await runWithClock(stack.ctx);

    expect(outcome).toMatchObject({ status: "PASS" });
    expect(stack.events).toEqual(["write-pair", "deploy", "drop-previous"]);
    expect(stack.argv).toContain("ingressSecretVersion=version-1");
    expect(stack.stored()).not.toHaveProperty("previous");
    expect(stack.stored().current).not.toBe(OLD);
  });

  it("never lets a secret reach argv, say or the outcome", async () => {
    const stack = fakeStack();
    const outcome = await runWithClock(stack.ctx);
    const everything = [...stack.argv, ...stack.said, outcome.reason].join("\n");

    expect(everything).not.toContain(OLD);
    expect(everything).not.toContain(stack.stored().current);
  });

  it("keeps the previous secret and says how to finish when the redeploy fails", async () => {
    const stack = fakeStack({ deployCode: 1 });
    const outcome = await runWithClock(stack.ctx);

    expect(outcome.status).toBe("FAIL");
    expect(stack.events).toEqual(["write-pair", "deploy"]);
    expect(stack.stored().previous).toBe(OLD);
    expect(stack.said.join("\n")).toContain("cdk deploy Tunnel -c ingressSecretVersion=version-1");
  });

  it("explains an interrupted run once", async () => {
    const stack = fakeStack({ deployCode: 1 });
    await runWithClock(stack.ctx);
    for (const cleanup of stack.cleanups) await cleanup();

    expect(stack.said.filter((line) => line.includes("NOT FINISHED"))).toHaveLength(1);
  });

  it("waits out the bridge cache after writing the pair and before redeploying", async () => {
    const stack = fakeStack();
    await runWithClock(stack.ctx);

    expect(stack.clock["deploy"]! - stack.clock["write-pair"]!).toBeGreaterThanOrEqual(5 * 60_000);
    expect(stack.clock["drop-previous"]! - stack.clock["deploy"]!).toBeGreaterThanOrEqual(0);
  });

  it("removes the temporary secret file", async () => {
    const stack = fakeStack();
    await runWithClock(stack.ctx);

    expect(stack.secretFiles).toHaveLength(2);
    for (const file of stack.secretFiles) expect(existsSync(file)).toBe(false);
  });

  it("prints how to finish when the redeploy throws", async () => {
    const stack = fakeStack({ deployThrows: true });
    const outcome = check!.run(stack.ctx);
    const settled = expect(outcome).rejects.toThrow("cdk could not start");
    await vi.runAllTimersAsync();
    await settled;

    expect(stack.events).toEqual(["write-pair", "deploy"]);
    expect(stack.said.join("\n")).toContain("ingressSecretVersion=version-1");
  });

  it("prints how to find the secret's state when the first write times out", async () => {
    const stack = fakeStack({ putThrows: true });
    await expect(check!.run(stack.ctx)).rejects.toThrow("timeout");

    expect(stack.said.join("\n")).toContain("list-secret-version-ids");
  });
});
