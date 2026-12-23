import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { edgeErrors } from "../checks/edge-errors.ts";
import { firstDeploy } from "../checks/first-deploy.ts";
import { grantSession } from "../checks/grant-session.ts";
import { hostileOrigins } from "../checks/hostile-origins.ts";
import type { DeployCheck } from "../checks/support.ts";
import type { Ctx } from "../lib/ctx.ts";
import type { Reply } from "../lib/expect.ts";
import { grantMatchesRequest, verifyToken } from "../../lambdas/auth/src/tokens.ts";
import { decodeSigningKey, mintGrant } from "../lib/session-mint.ts";

const find = (checks: DeployCheck[], id: string) => checks.find((check) => check.id === id)!;
const reply = (status: number, extra: Partial<Reply> = {}): Reply => ({
  status,
  headers: [],
  body: "",
  bytes: 0,
  elapsedMs: 1,
  ...extra,
});

const key = decodeSigningKey(Buffer.alloc(32, 7).toString("base64"));
const HOST = "demo.t.example.test";

/** The Auth Lambda's grant route as `docs/auth-tokens.md` specifies it, over the repo's own verifier. */
function fakeGrantRoute() {
  const consumed = new Set<string>();
  return (url: string, headers: Record<string, string> = {}): Reply => {
    const parsed = new URL(url);
    const token = parsed.searchParams.get("g") ?? "";
    const nonce = /__Host-tunnel-nonce=([^;]+)/.exec(headers["cookie"] ?? "")?.[1];
    const claims = verifyToken("grant", token, [key], Math.floor(Date.now() / 1000));
    if (!claims || !grantMatchesRequest(claims, parsed.host, nonce) || consumed.has(claims.j)) {
      return reply(403);
    }
    consumed.add(claims.j);
    return reply(302, {
      headers: [
        ["location", "/"],
        ["set-cookie", "__Host-tunnel-session=issued-session-value; Path=/; Secure; HttpOnly"],
      ],
    });
  };
}

describe("grant-session.replay-wrong-host-no-nonce", () => {
  const check = find(grantSession, "grant-session.replay-wrong-host-no-nonce");

  function ctxWith(
    route: (url: string, headers?: Record<string, string>) => Reply,
    echoStatus = 200,
  ) {
    const secrets: string[] = [];
    return {
      secrets,
      ctx: {
        env: { tunnelHost: HOST, tunnelDomain: "t.example.test", secondTunnelName: "other" },
        secrets,
        serving: async () => ({}),
        http: async () => reply(echoStatus),
        grant: async (host: string) =>
          mintGrant(key, {
            email: "visitor@example.test",
            host,
            nowSeconds: Math.floor(Date.now() / 1000),
            loginLifetimeSeconds: 3600,
          }),
        raw: async (url: string, options?: { headers?: Record<string, string> }) =>
          url.includes("/echo")
            ? reply(options?.headers?.["cookie"]?.includes("issued-session-value") ? 200 : 403)
            : route(url, options?.headers),
      } as unknown as Ctx,
    };
  }

  it("passes against a route that honours the spec, and remembers the issued Session as a secret", async () => {
    const { ctx, secrets } = ctxWith(fakeGrantRoute());
    expect(await check.run(ctx)).toMatchObject({ status: "PASS" });
    expect(secrets).toContain("issued-session-value");
  });

  it("fails before presenting a Grant when the Tunnel never answers", async () => {
    vi.useFakeTimers();
    try {
      const { ctx } = ctxWith(fakeGrantRoute(), 404);
      const outcome = check.run(ctx);
      await vi.advanceTimersByTimeAsync(70_000);
      expect(await outcome).toMatchObject({ status: "FAIL", reason: expect.stringMatching(/404/) });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails when a replay is accepted", async () => {
    const accepting = (url: string, headers?: Record<string, string>) => {
      const issued = fakeGrantRoute()(url, headers);
      return issued;
    };
    const { ctx } = ctxWith(accepting);
    expect(await check.run(ctx)).toMatchObject({
      status: "FAIL",
      reason: expect.stringMatching(/replay/),
    });
  });

  it("fails when the nonce is not required", async () => {
    const ignoringNonce = (url: string) => {
      const claims = verifyToken(
        "grant",
        new URL(url).searchParams.get("g") ?? "",
        [key],
        Math.floor(Date.now() / 1000),
      );
      return claims
        ? reply(302, {
            headers: [
              ["location", "/"],
              ["set-cookie", "__Host-tunnel-session=issued-session-value"],
            ],
          })
        : reply(403);
    };
    const { ctx } = ctxWith(ignoringNonce);
    expect(await check.run(ctx)).toMatchObject({ status: "FAIL" });
  });
});

describe("edge-errors.throttling", () => {
  const check = find(edgeErrors, "edge-errors.throttling");

  function fakeLambda(options: {
    restoreFails?: boolean;
    throttledStatus?: number;
    streamThrows?: boolean;
  }) {
    const calls: string[][] = [];
    const said: string[] = [];
    const disposers: (() => Promise<void>)[] = [];
    let held = false;
    const destroyed = vi.fn();
    const ctx = {
      env: { bridgeFunctionName: "bridge-fn" },
      secrets: [] as string[],
      serving: async () => ({}),
      say: (line: string) => said.push(line),
      onDispose: (cleanup: () => Promise<void>) => disposers.push(cleanup),
      awsJson: async () => ({ ReservedConcurrentExecutions: 50 }),
      aws: async (args: string[]) => {
        calls.push(args);
        const restoring = args.includes("50") || args.includes("delete-function-concurrency");
        if (restoring) held = false;
        return { code: restoring && options.restoreFails ? 1 : 0, stdout: "", stderr: "denied" };
      },
      stream: async () => {
        if (options.streamThrows) throw new Error("socket hang up");
        held = true;
        return { status: 200, request: { destroy: destroyed } };
      },
      http: async () =>
        held ? reply(options.throttledStatus ?? 429, { body: "Rate Exceeded." }) : reply(200),
    } as unknown as Ctx;
    return { ctx, calls, said, disposers, destroyed };
  }

  const concurrencyOf = (call: string[]) =>
    call[call.indexOf("--reserved-concurrent-executions") + 1];

  it("limits to 1, sees the native 429, and restores the original reservation", async () => {
    const lambda = fakeLambda({});
    const outcome = await check.run(lambda.ctx);
    expect(outcome).toMatchObject({ status: "PASS", reason: expect.stringContaining("429") });
    expect(lambda.calls.map(concurrencyOf)).toEqual(["1", "50"]);
    expect(lambda.destroyed).toHaveBeenCalled();
  });

  it("retries a first request that is throttled by invocations still ending", async () => {
    const lambda = fakeLambda({});
    const granted = lambda.ctx.stream.bind(lambda.ctx);
    const statuses = [429, 429];
    const attempts = vi.fn(async (...args: Parameters<Ctx["stream"]>) =>
      statuses.length > 0
        ? ({ status: statuses.shift()!, request: { destroy: vi.fn() } } as never)
        : granted(...args),
    );
    lambda.ctx.stream = attempts as Ctx["stream"];
    vi.useFakeTimers();
    try {
      const outcome = check.run(lambda.ctx);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await outcome).toMatchObject({ status: "PASS" });
      expect(attempts).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores even when the scenario throws, and the dispose hook then does nothing", async () => {
    const lambda = fakeLambda({ streamThrows: true });
    await expect(check.run(lambda.ctx)).rejects.toThrow("socket hang up");
    expect(lambda.calls.map(concurrencyOf)).toEqual(["1", "50"]);
    await lambda.disposers[0]!();
    expect(lambda.calls).toHaveLength(2);
  });

  it("restores from the dispose hook alone when the run is interrupted before the finally", async () => {
    const lambda = fakeLambda({});
    void check.run(lambda.ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await lambda.disposers[0]!();
    expect(lambda.calls.map(concurrencyOf)).toContain("50");
  });

  it("fails and prints the recovery command when the restore is refused", async () => {
    const lambda = fakeLambda({ restoreFails: true });
    await expect(check.run(lambda.ctx)).rejects.toThrow(
      /NOT RESTORED, run: aws lambda put-function-concurrency .* 50/,
    );
  });

  it("removes the reservation when there was none", async () => {
    const lambda = fakeLambda({});
    lambda.ctx.awsJson = async () => ({});
    await check.run(lambda.ctx);
    expect(lambda.calls.at(-1)!.slice(0, 2)).toEqual(["lambda", "delete-function-concurrency"]);
  });

  it.each([503, 502, 504])(
    "does not take a %s, such as the bridge's busy page or an origin failure, for throttling",
    async (status) => {
      vi.useFakeTimers();
      try {
        const lambda = fakeLambda({ throttledStatus: status });
        const running = check.run(lambda.ctx);
        await vi.advanceTimersByTimeAsync(400_000);
        expect(await running).toMatchObject({
          status: "FAIL",
          reason: expect.stringContaining(`last other response was ${status}`),
        });
        expect(lambda.calls.map(concurrencyOf)).toEqual(["1", "50"]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("refuses to start from a reservation of 0, which an earlier crashed run may have left", async () => {
    const lambda = fakeLambda({});
    lambda.ctx.awsJson = async () => ({ ReservedConcurrentExecutions: 0 });
    expect(await check.run(lambda.ctx)).toMatchObject({
      status: "FAIL",
      reason: expect.stringMatching(/already 0/),
    });
    expect(lambda.calls).toEqual([]);
  });
});

describe("hostile-origins.sibling-tossing", () => {
  const check = find(hostileOrigins, "hostile-origins.sibling-tossing");

  function bridge(options: { passesDomainCookie: boolean }) {
    const sent: { host: string; cookie: string | undefined }[] = [];
    const ctx = {
      env: {
        tunnelHost: "a.t.example.test",
        tunnelDomain: "t.example.test",
        secondTunnelName: "b",
      },
      serving: async () => ({}),
      serveNamed: async () => ({}),
      http: async (path: string, init?: { host?: string; headers?: Record<string, string> }) => {
        const host = init?.host ?? "a.t.example.test";
        if (path === "/cookies") {
          const cookies = ["plain=1; Path=/", "second=2; Path=/"];
          if (options.passesDomainCookie) cookies.push("scoped=1; Path=/; Domain=t.example.test");
          return reply(200, { headers: cookies.map((cookie) => ["set-cookie", cookie]) });
        }
        sent.push({ host, cookie: init?.headers?.["cookie"] });
        return reply(200, {
          body: JSON.stringify({ headers: [["cookie", init?.headers?.["cookie"] ?? ""]] }),
        });
      },
    } as unknown as Ctx;
    return { ctx, sent };
  }

  it("passes when only host-only cookies come through", async () => {
    expect(await check.run(bridge({ passesDomainCookie: false }).ctx)).toMatchObject({
      status: "PASS",
    });
  });

  it("fails when a Domain cookie reaches the browser and so the sibling", async () => {
    expect(await check.run(bridge({ passesDomainCookie: true }).ctx)).toMatchObject({
      status: "FAIL",
      reason: expect.stringMatching(/sibling/),
    });
  });
});

describe("first-deploy.pre-token-trigger", () => {
  const check = find(firstDeploy, "first-deploy.pre-token-trigger");

  function pool(
    accepts: (event: { email: string; verified: string; clientId: string }) => boolean,
  ) {
    const ctx = {
      env: { userPoolId: "pool", cliAppClientId: "cli-client", ownerEmail: "owner@example.test" },
      awsJson: async (args: string[]) => {
        if (args[0] === "cognito-idp") {
          return { PreTokenGenerationConfig: { LambdaArn: "arn:fn", LambdaVersion: "V1_0" } };
        }
        const payload = JSON.parse(
          readFileSync(args[args.indexOf("--payload") + 1]!.replace("fileb://", ""), "utf8"),
        );
        const attributes = payload.request.userAttributes;
        return accepts({
          email: attributes.email,
          verified: attributes.email_verified,
          clientId: payload.callerContext.clientId,
        })
          ? {}
          : { FunctionError: "Unhandled" };
      },
    } as unknown as Ctx;
    return ctx;
  }

  const faithful = ({
    email,
    verified,
    clientId,
  }: {
    email: string;
    verified: string;
    clientId: string;
  }) => clientId !== "cli-client" || (verified === "true" && email === "owner@example.test");

  it("passes against a trigger that behaves as infra/lib/identity-trigger.ts does", async () => {
    expect(await check.run(pool(faithful))).toMatchObject({ status: "PASS" });
  });

  it("fails when an unverified Owner email is admitted", async () => {
    const lax = (event: { email: string; verified: string; clientId: string }) =>
      faithful({ ...event, verified: "true" });
    expect(await check.run(pool(lax))).toMatchObject({
      status: "FAIL",
      reason: expect.stringMatching(/email_verified/),
    });
  });

  it("fails when a non-Owner is admitted", async () => {
    expect(await check.run(pool(() => true))).toMatchObject({ status: "FAIL" });
  });
});

describe("first-deploy.revoke-rotate-concurrent", () => {
  const check = find(firstDeploy, "first-deploy.revoke-rotate-concurrent");
  const ctxWith = (runs: { code: number; stderr: string }[]) =>
    ({
      secrets: [] as string[],
      serving: async () => ({}),
      forgetSessions: vi.fn(),
      cli: async () => ({ stdout: "", ...runs.shift()! }),
      http: async () => reply(200),
    }) as unknown as Ctx;

  it("passes with one success and one reported conflict", async () => {
    const outcome = await check.run(
      ctxWith([
        { code: 0, stderr: "" },
        { code: 1, stderr: "the key store changed twice while it was being updated" },
      ]),
    );
    expect(outcome.status).toBe("PASS");
  });

  it("fails when both fail, or one fails without naming a conflict", async () => {
    const conflict =
      "the key store changed twice while it was being updated; run the command again";
    const bothFail = [
      { code: 1, stderr: conflict },
      { code: 1, stderr: conflict },
    ];
    expect((await check.run(ctxWith(bothFail))).status).toBe("FAIL");
    const mystery = [
      { code: 0, stderr: "" },
      { code: 1, stderr: "access denied" },
    ];
    expect((await check.run(ctxWith(mystery))).status).toBe("FAIL");
  });
});
