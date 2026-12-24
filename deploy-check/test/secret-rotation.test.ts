import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { secretRotation } from "../checks/secret-rotation.ts";
import type { Ctx } from "../lib/ctx.ts";
import type { Reply } from "../lib/expect.ts";
import { parsePair, rotatedPair, withoutPrevious } from "../lib/secret-pair.ts";

const OLD = "old-secret-value-0123456789";
const LEFT_OVER_PREVIOUS = "left-over-previous-0123456789";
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
    deployCode?: number;
    deployThrows?: boolean;
    putThrows?: boolean;
    /** The secret starts with both values, written `leftAgoMs` ago by a run that died. */
    interrupted?: { leftAgoMs: number; withVersionId?: boolean };
  } = {},
) {
  let stored: { current: string; previous?: string } = options.interrupted
    ? { current: OLD, previous: LEFT_OVER_PREVIOUS }
    : { current: OLD };
  let storedVersion = "version-0";
  let storedAt = Date.now() - (options.interrupted?.leftAgoMs ?? 0);
  const events: string[] = [];
  const said: string[] = [];
  const argv: string[] = [];
  const cleanups: (() => Promise<void>)[] = [];
  const clock: Record<string, number> = {};
  const secretFiles: string[] = [];
  let versions = 0;

  const ctx = {
    env: { bridgeFunctionName: "bridge-fn", bridgeFunctionUrl: "https://bridge.example.test/" },
    secrets: [] as string[],
    serving: async () => ({}),
    say: (line: string) => said.push(line),
    onDispose: (cleanup: () => Promise<void>) => cleanups.push(cleanup),
    awsJson: async (args: string[]) => {
      argv.push(...args);
      if (args[0] === "lambda") return "arn:aws:secretsmanager:example-region-1:secret";
      if (args[1] === "get-secret-value")
        return {
          SecretString: JSON.stringify(stored),
          ...(options.interrupted?.withVersionId === false || storedVersion === ""
            ? {}
            : { VersionId: storedVersion }),
          CreatedDate: storedAt / 1000,
        };
      if (options.putThrows) throw new Error("aws secretsmanager put-secret-value failed: timeout");
      const file = args[args.indexOf("--secret-string") + 1]!.replace("file://", "");
      secretFiles.push(file);
      stored = JSON.parse(readFileSync(file, "utf8"));
      const event = stored.previous === undefined ? "drop-previous" : "write-pair";
      events.push(event);
      clock[event] = Date.now();
      storedVersion = `version-${++versions}`;
      storedAt = Date.now();
      return { VersionId: storedVersion };
    },
    cdk: async (args: string[]) => {
      argv.push(...args);
      events.push("deploy");
      clock["first-deploy"] ??= Date.now();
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
  it("declares itself slow, so --fast leaves it out, and needs the deploy config", () => {
    expect(check!.slowMinutes).toBeGreaterThan(0);
    expect(check!.needs).toContain("deployConfigPath");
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

  describe("after a run that died mid-rotation", () => {
    it("redeploys with the stored version before dropping previous, then rotates", async () => {
      const stack = fakeStack({ interrupted: { leftAgoMs: 10 * 60_000 } });
      const outcome = await runWithClock(stack.ctx);

      expect(outcome).toMatchObject({ status: "PASS" });
      expect(stack.events).toEqual([
        "deploy",
        "drop-previous",
        "write-pair",
        "deploy",
        "drop-previous",
      ]);
      expect(stack.argv).toContain("ingressSecretVersion=version-0");
    });

    it("waits out the rest of the bridge cache measured from when the pair was written", async () => {
      const stack = fakeStack({ interrupted: { leftAgoMs: 60_000 } });
      const started = Date.now();
      await runWithClock(stack.ctx);

      const waited = stack.clock["first-deploy"]! - started;
      expect(waited).toBeGreaterThanOrEqual(4 * 60_000 + 30_000 - 1_000);
      expect(waited).toBeLessThan(5 * 60_000);
    });

    it("never drops previous when the redeploy fails, and names the stored version", async () => {
      const stack = fakeStack({ interrupted: { leftAgoMs: 10 * 60_000 }, deployCode: 1 });
      const outcome = await runWithClock(stack.ctx);

      expect(outcome).toMatchObject({ status: "FAIL" });
      expect(outcome.reason).toMatch(/interrupted rotation; the secret still holds both values/);
      expect(stack.events).toEqual(["deploy"]);
      expect(stack.stored().previous).toBe(LEFT_OVER_PREVIOUS);
      expect(stack.said.join("\n")).toContain("ingressSecretVersion=version-0");
    });

    it("fails with a precise message and changes nothing when the version id is unknown", async () => {
      const stack = fakeStack({ interrupted: { leftAgoMs: 0, withVersionId: false } });
      const outcome = await runWithClock(stack.ctx);

      expect(outcome).toMatchObject({ status: "FAIL" });
      expect(outcome.reason).toMatch(/version id could not be read/);
      expect(stack.events).toEqual([]);
      expect(stack.stored().previous).toBe(LEFT_OVER_PREVIOUS);
    });

    it("keeps the left-over values out of say, argv and the outcome", async () => {
      const stack = fakeStack({ interrupted: { leftAgoMs: 10 * 60_000 } });
      const outcome = await runWithClock(stack.ctx);
      const everything = [...stack.argv, ...stack.said, outcome.reason].join("\n");

      expect(everything).not.toContain(LEFT_OVER_PREVIOUS);
      expect(everything).not.toContain(OLD);
    });
  });
});
