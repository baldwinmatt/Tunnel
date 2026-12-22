import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCESS_LOG_FIELDS } from "../../infra/lib/edge-logs-stack.ts";
import { CLI_IOT_POLICY_NAME } from "../../infra/lib/identity.ts";
import { checkAccessLog } from "../lib/access-log.ts";
import type { Ctx } from "../lib/ctx.ts";
import { matchReply } from "../lib/expect.ts";
import { redact } from "../lib/redact.ts";
import { secondsUntilRefused } from "../lib/propagation.ts";
import { fail, pass } from "../lib/runner.ts";
import { readLogObject } from "./logs.ts";
import { allOf, poll, type DeployCheck } from "./support.ts";

/** `docs/runbooks.md`: the edge learns new keys "eventually"; a few minutes is the allowance. */
const PROPAGATION_BOUND_MS = 5 * 60_000;
const PROPAGATION_PROBE_MS = 5_000;
/** The log delivery SLO in the release checklist: objects appear within about 15 minutes. */
const LOG_DELIVERY_BOUND_MS = 15 * 60_000;
const REVOKE_HARD_TIMEOUT_MS = 120_000;
const MIN_ACCOUNT_CONCURRENCY = 150;
const BUDGET_THRESHOLDS = [50, 100];
/** `KeysError::Conflict` and `KeyStoreError::Conflict` in `crates/tunnel-cli/src/signing_keys.rs`. */
const ROTATE_CONFLICT = /the key store changed/;

// The CloudFront Function receives `request.querystring` as an object, which
// carries no parameter order, so the redirect cannot preserve it.
function splitQuery(url: string): [string, string[]] {
  const at = url.indexOf("?");
  if (at === -1) return [url, []];
  return [
    url.slice(0, at),
    url
      .slice(at + 1)
      .split("&")
      .sort(),
  ];
}

interface TriggerOutcome {
  accepted: boolean;
}

/** Invokes the Pre Token Generation Lambda with a synthetic event and reports whether it let the event through. */
async function invokeTrigger(
  ctx: Ctx,
  functionArn: string,
  event: { clientId: string; email: string; emailVerified: string },
): Promise<TriggerOutcome> {
  const scratch = mkdtempSync(join(tmpdir(), "deploy-check-"));
  try {
    const payload = join(scratch, "event.json");
    writeFileSync(
      payload,
      JSON.stringify({
        callerContext: { clientId: event.clientId },
        request: { userAttributes: { email: event.email, email_verified: event.emailVerified } },
      }),
    );
    const result = (await ctx.awsJson([
      "lambda",
      "invoke",
      "--function-name",
      functionArn,
      "--payload",
      `fileb://${payload}`,
      join(scratch, "response.json"),
    ])) as { FunctionError?: string };
    return { accepted: result.FunctionError === undefined };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function triggerArn(ctx: Ctx): Promise<{ arn?: string; version?: string }> {
  const config = (await ctx.awsJson([
    "cognito-idp",
    "describe-user-pool",
    "--user-pool-id",
    ctx.env.userPoolId!,
    "--query",
    "UserPool.LambdaConfig",
  ])) as {
    PreTokenGeneration?: string;
    PreTokenGenerationConfig?: { LambdaArn?: string; LambdaVersion?: string };
  } | null;
  return {
    arn: config?.PreTokenGenerationConfig?.LambdaArn ?? config?.PreTokenGeneration,
    version: config?.PreTokenGenerationConfig?.LambdaVersion,
  };
}

async function revoke(ctx: Ctx, flag: "--all" | "--rotate") {
  return ctx.cli(["revoke", flag], { timeoutMs: REVOKE_HARD_TIMEOUT_MS });
}

const navigation = { accept: "text/html", "sec-fetch-mode": "navigate" };

export const firstDeploy: DeployCheck[] = [
  {
    id: "first-deploy.pre-token-trigger",
    area: "first-deploy",
    title:
      "The Cognito trigger is attached, refuses non-Owners and unverified email, admits the Owner",
    needs: ["userPoolId", "cliAppClientId", "ownerEmail"],
    async run(ctx) {
      const { arn, version } = await triggerArn(ctx);
      if (!arn) return fail("the user pool has no Pre Token Generation trigger");
      if (version !== undefined && version !== "V1_0") {
        return fail(`the trigger is version ${version}, expected V1_0`);
      }
      const owner = ctx.env.ownerEmail!;
      const clientId = ctx.env.cliAppClientId!;
      const [admitsOwner, refusesStranger, refusesUnverified, leavesWebClient] = await Promise.all([
        invokeTrigger(ctx, arn, { clientId, email: owner, emailVerified: "true" }),
        invokeTrigger(ctx, arn, {
          clientId,
          email: "stranger@example.test",
          emailVerified: "true",
        }),
        invokeTrigger(ctx, arn, { clientId, email: owner, emailVerified: "false" }),
        invokeTrigger(ctx, arn, {
          clientId: "not-the-cli-client",
          email: "stranger@example.test",
          emailVerified: "true",
        }),
      ]);
      return allOf(
        [
          admitsOwner.accepted ? undefined : "the Owner's verified email was refused",
          refusesStranger.accepted ? "a non-Owner was admitted for the CLI client" : undefined,
          refusesUnverified.accepted ? "email_verified=false was admitted" : undefined,
          leavesWebClient.accepted ? undefined : "a client other than the CLI's was refused",
        ],
        "attached as V1_0; admits the verified Owner, refuses a non-Owner and unverified email, ignores other clients",
      );
    },
  },
  {
    id: "first-deploy.iot-policy-attached",
    area: "first-deploy",
    title: "With the CLI online, TunnelCliPolicy has a Cognito identity attached",
    async run(ctx) {
      await ctx.serving();
      const { targets = [] } = (await ctx.awsJson([
        "iot",
        "list-targets-for-policy",
        "--policy-name",
        CLI_IOT_POLICY_NAME,
      ])) as { targets?: string[] };
      const identity = new RegExp(`${ctx.env.awsRegion}:[0-9a-f-]{36}`);
      return targets.some((target) => identity.test(target))
        ? pass(`${targets.length} Cognito identity target(s) on ${CLI_IOT_POLICY_NAME}`)
        : fail(`${CLI_IOT_POLICY_NAME} has no Cognito identity (${targets.length} targets)`);
    },
  },
  {
    id: "first-deploy.alarm-subscription",
    area: "first-deploy",
    title: "The alarm topic's email subscription is confirmed",
    needs: ["alarmTopicArn"],
    async run(ctx) {
      const { Subscriptions: subscriptions = [] } = (await ctx.awsJson([
        "sns",
        "list-subscriptions-by-topic",
        "--topic-arn",
        ctx.env.alarmTopicArn!,
      ])) as { Subscriptions?: { SubscriptionArn: string }[] };
      if (subscriptions.length === 0) return fail("the alarm topic has no subscription");
      const pending = subscriptions.filter(
        (entry) => entry.SubscriptionArn === "PendingConfirmation",
      );
      return pending.length === 0
        ? pass(`${subscriptions.length} subscription(s), none pending confirmation`)
        : fail(`${pending.length} subscription(s) still PendingConfirmation`);
    },
  },
  {
    id: "first-deploy.lifecycle-rule-enabled",
    area: "first-deploy",
    title: "The IoT presence rule is enabled",
    async run(ctx) {
      const { rules = [] } = (await ctx.awsJson(["iot", "list-topic-rules"])) as {
        rules?: { ruleName: string }[];
      };
      for (const { ruleName } of rules) {
        const { rule } = (await ctx.awsJson([
          "iot",
          "get-topic-rule",
          "--rule-name",
          ruleName,
        ])) as {
          rule?: { sql?: string; ruleDisabled?: boolean };
        };
        if (!rule?.sql?.includes("$aws/events/presence/disconnected")) continue;
        return rule.ruleDisabled
          ? fail(`rule ${ruleName} is disabled`)
          : pass(`rule ${ruleName} is enabled`);
      }
      return fail("no IoT rule listens for presence disconnect events");
    },
  },
  {
    id: "first-deploy.budget-alerts",
    area: "first-deploy",
    title: "A monthly budget exists with 50% and 100% alerts",
    async run(ctx) {
      const identity = (await ctx.awsJson(["sts", "get-caller-identity"])) as { Account: string };
      const { Budgets: budgets = [] } = (await ctx.awsJson([
        "budgets",
        "describe-budgets",
        "--account-id",
        identity.Account,
      ])) as { Budgets?: { BudgetName: string; TimeUnit: string }[] };
      const monthly = budgets.find((budget) => budget.TimeUnit === "MONTHLY");
      if (!monthly) return fail("no monthly budget");
      const { Notifications: notifications = [] } = (await ctx.awsJson([
        "budgets",
        "describe-notifications-for-budget",
        "--account-id",
        identity.Account,
        "--budget-name",
        monthly.BudgetName,
      ])) as { Notifications?: { Threshold: number }[] };
      const missing = BUDGET_THRESHOLDS.filter(
        (threshold) => !notifications.some((entry) => entry.Threshold === threshold),
      );
      return missing.length === 0
        ? pass("monthly budget with 50% and 100% notifications")
        : fail(`the budget lacks ${missing.join("% and ")}% notifications`);
    },
  },
  {
    id: "first-deploy.account-concurrency",
    area: "first-deploy",
    title:
      "The account had at least 150 unreserved Lambda executions before the bridge's reservation",
    async run(ctx) {
      const { AccountLimit: limit } = (await ctx.awsJson(["lambda", "get-account-settings"])) as {
        AccountLimit?: { ConcurrentExecutions?: number; UnreservedConcurrentExecutions?: number };
      };
      const unreserved = limit?.UnreservedConcurrentExecutions ?? 0;
      const beforeReserving = unreserved + ctx.env.bridgeReservedConcurrency;
      return beforeReserving >= MIN_ACCOUNT_CONCURRENCY
        ? pass(`${unreserved} unreserved now, ${beforeReserving} before the bridge's reservation`)
        : fail(
            `${unreserved} unreserved plus the bridge's ${ctx.env.bridgeReservedConcurrency} is below ${MIN_ACCOUNT_CONCURRENCY}`,
          );
    },
  },
  {
    id: "first-deploy.cli-status",
    area: "first-deploy",
    title: "tunnel status reaches the registry and the edge",
    async run(ctx) {
      const status = await ctx.cli(["status"]);
      const output = `${status.stdout}\n${status.stderr}`;
      return allOf(
        [
          status.code === 0 ? undefined : `tunnel status exited ${status.code}`,
          /registry: reachable/.test(output) ? undefined : "the registry is not reachable",
          /edge: reachable/.test(output) ? undefined : "the edge is not reachable",
        ],
        "registry and edge reachable",
      );
    },
  },
  {
    id: "first-deploy.path-normalisation",
    area: "first-deploy",
    title: "// and .. in the path never reach the bridge or skip the Session check",
    async run(ctx) {
      await ctx.serving();
      const paths = [
        "//_tunnel/grant?g=x&to=%2F",
        "//echo",
        "/_tunnel/../echo",
        "/_tunnel/assets/../echo",
        "/_tunnel/grant/../../echo",
      ];
      const problems = await Promise.all(
        paths.map(async (rawPath) => {
          const reply = await ctx.raw(`https://${ctx.env.tunnelHost}/`, { rawPath });
          return reply.status === 200 || reply.body.includes('"fixture"')
            ? `${rawPath} reached the Origin (status ${reply.status})`
            : undefined;
        }),
      );
      return allOf(problems, `${paths.length} unauthenticated odd paths got no Origin response`);
    },
  },
  {
    id: "first-deploy.redirect-query-encoding",
    area: "first-deploy",
    title: "The login redirect carries every query parameter, each value encoded verbatim",
    async run(ctx) {
      const query = "a=%26&b=%23&c=%3D&d=%2B&e=%20&f=+&debug";
      const reply = await ctx.raw(`https://${ctx.env.tunnelHost}/?${query}`, {
        headers: navigation,
      });
      const problem = matchReply(reply, { status: 302, headers: { location: /return_to=/ } });
      if (problem) return fail(problem);
      const location = reply.headers.find(([name]) => name.toLowerCase() === "location")![1];
      const returnTo = new URL(location).searchParams.get("return_to") ?? "";
      const [sentBase, sentPairs] = splitQuery(`https://${ctx.env.tunnelHost}/?${query}`);
      const [gotBase, gotPairs] = splitQuery(returnTo);
      return gotBase === sentBase && gotPairs.join("&") === sentPairs.join("&")
        ? pass("return_to equals the original path, with every parameter verbatim")
        : fail(`return_to is "${returnTo}", expected the same parameters as "?${query}"`);
    },
  },
  {
    id: "first-deploy.access-logs-delivered",
    area: "first-deploy",
    title: "CloudFront access logs arrive with only the allow-listed fields",
    needs: ["cloudfrontLogBucket"],
    async run(ctx) {
      const { cloudfrontLogBucket: bucket, cloudfrontLogPrefix: prefix } = ctx.env;
      const latest = await poll(
        async () => {
          const listing = (await ctx.awsJson([
            "s3api",
            "list-objects-v2",
            "--bucket",
            bucket!,
            "--prefix",
            prefix,
          ])) as { Contents?: { Key: string; LastModified: string }[] };
          return (listing.Contents ?? [])
            .filter((object) => object.Key.length > prefix.length)
            .sort((a, b) => b.LastModified.localeCompare(a.LastModified))[0];
        },
        LOG_DELIVERY_BOUND_MS,
        30_000,
      );
      if (!latest)
        return fail(`no log object arrived within ${LOG_DELIVERY_BOUND_MS / 60_000} min`);
      const problem = checkAccessLog(
        await readLogObject(ctx, bucket!, latest.Key),
        ACCESS_LOG_FIELDS,
      );
      return problem
        ? fail(problem)
        : pass("latest log object has exactly the allow-listed fields");
    },
  },
  {
    id: "first-deploy.revoke-rotate-concurrent",
    area: "first-deploy",
    title: "Two concurrent `revoke --rotate` both finish; a conflict is reported, not a hang",
    async run(ctx) {
      await ctx.serving();
      const started = Date.now();
      const runs = await Promise.all([revoke(ctx, "--rotate"), revoke(ctx, "--rotate")]);
      ctx.forgetSessions();
      const elapsed = Date.now() - started;
      const succeeded = runs.filter((run) => run.code === 0).length;
      const unexplained = runs.filter((run) => run.code !== 0 && !ROTATE_CONFLICT.test(run.stderr));
      // The edge learns the new keys eventually, so a Session signed with them is refused until then.
      const answered = await poll(
        async () => ((await ctx.http("/echo")).status === 200 ? true : undefined),
        PROPAGATION_BOUND_MS,
        PROPAGATION_PROBE_MS,
      );
      return allOf(
        [
          elapsed >= REVOKE_HARD_TIMEOUT_MS ? "a run hit the hard timeout" : undefined,
          succeeded === 0 ? "neither run succeeded" : undefined,
          unexplained.length > 0
            ? `a run failed without reporting a conflict: ${redact(unexplained[0]!.stderr, ctx.secrets).trim().slice(0, 120)}`
            : undefined,
          answered
            ? undefined
            : `after the rotations no request succeeded within ${PROPAGATION_BOUND_MS / 1000} s`,
        ],
        `${succeeded} of 2 succeeded, a failure was a reported conflict, in ${Math.round(elapsed / 1000)} s; the Tunnel still answers`,
      );
    },
  },
  {
    id: "first-deploy.revoke-all-propagation",
    area: "first-deploy",
    title: "After `revoke --all` the edge refuses an old Session within the allowance",
    needs: ["signingKeyStoreArn", "ownerEmail"],
    async run(ctx) {
      await ctx.serving();
      const old = await ctx.session("owner");
      const before = await ctx.http("/echo");
      if (before.status !== 200)
        return fail(`before revoking, the old Session got ${before.status}`);

      const revoked = await revoke(ctx, "--all");
      const startedAt = Date.now();
      ctx.forgetSessions();
      if (revoked.code !== 0)
        return fail(`revoke --all exited ${revoked.code}: ${revoked.stderr.trim()}`);

      const seconds = await secondsUntilRefused(
        async () => {
          const reply = await ctx.raw(`https://${ctx.env.tunnelHost}/`, {
            headers: { ...navigation, cookie: `__Host-tunnel-session=${old}` },
          });
          return reply.status === 302;
        },
        { startedAt, everyMs: PROPAGATION_PROBE_MS, timeoutMs: PROPAGATION_BOUND_MS },
      );
      if (seconds === undefined) {
        return fail(
          `the old Session was still accepted ${PROPAGATION_BOUND_MS / 1000} s after revoking`,
        );
      }
      const fresh = await poll(
        async () => ((await ctx.http("/echo")).status === 200 ? true : undefined),
        PROPAGATION_BOUND_MS,
        PROPAGATION_PROBE_MS,
      );
      return fresh
        ? pass(`the old Session was refused ${seconds} s after revoke returned; a new one works`)
        : fail(
            `a Session minted with the new key was refused after ${PROPAGATION_BOUND_MS / 1000} s`,
          );
    },
  },
];
