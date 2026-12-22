import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCapacity, writeCapacityReport } from "./capacity.ts";
import { ALL_CHECKS } from "./checks/index.ts";
import { MANUAL_CHECKS } from "./checks/manual.ts";
import { assertSameAccount } from "./lib/account-guard.ts";
import { UsageError, parseRunArgs } from "./lib/args.ts";
import { createCtx } from "./lib/ctx.ts";
import { findPlaceholders, loadDeployEnv, parseEnvFile, type EnvDefaults } from "./lib/envfile.ts";
import { exitCode, formatLine, renderMatrix, summarize, type CheckResult } from "./lib/matrix.ts";
import { outputsToEnvLines, parseStackOutputs } from "./lib/outputs.ts";
import { runPhases } from "./lib/phases.ts";
import { askResult } from "./lib/prompt.ts";
import { selectChecks } from "./lib/runner.ts";

const here = dirname(fileURLToPath(import.meta.url));
const resultsDir = join(here, "results");
const deployConfig = join(here, "..", "infra", "deploy.config.json");

function deployDefaults(): EnvDefaults {
  const runId = randomBytes(4).toString("hex");
  if (!existsSync(deployConfig)) return { runId };
  const { ownerEmail } = JSON.parse(readFileSync(deployConfig, "utf8")) as { ownerEmail?: string };
  return { runId, ownerEmail, deployConfigPath: deployConfig };
}

function loadEnv() {
  const path = process.env["DEPLOY_CHECK_ENV"] ?? join(here, "env.local");
  const raw = parseEnvFile(readFileSync(path, "utf8"));
  const placeholders = findPlaceholders(raw);
  if (placeholders.length > 0) {
    throw new UsageError(
      `${path} still holds template placeholder values for ${placeholders.join(", ")}`,
    );
  }
  return loadDeployEnv(raw, deployDefaults());
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/** Everything below needs a Session, so without a source for one nearly every check would skip. */
function requireSessionSource(env: ReturnType<typeof loadEnv>, needsSession: boolean): void {
  if (needsSession && !env.ownerSession) {
    throw new UsageError(
      "no way to sign in the checks: set SIGNING_KEY_STORE_ARN in env.local and the Owner's email (OWNER_EMAIL or infra/deploy.config.json), or SESSION_COOKIE",
    );
  }
}

function createRunCtx(env: ReturnType<typeof loadEnv>) {
  const ctx = createCtx(env);
  ctx.secrets.push(
    ...[env.sessionCookie, env.visitorSessionCookie].filter(
      (value): value is string => value !== undefined,
    ),
  );
  return ctx;
}

/** On a second signal the first cleanup is still running: killing it could leave the stack changed. */
function onInterrupt(cleanUp: () => Promise<void>): void {
  let interrupted = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (interrupted) {
        console.log("Cleaning up what the checks changed; wait for it to finish.");
        return;
      }
      interrupted = true;
      void cleanUp().finally(() => process.exit(130));
    });
  }
}

async function guardAccount(ctx: ReturnType<typeof createRunCtx>): Promise<void> {
  const { Account } = (await ctx.awsJson(["sts", "get-caller-identity"])) as { Account: string };
  assertSameAccount([ctx.env.signingKeyStoreArn, ctx.env.alarmTopicArn], Account);
}

async function run(argv: string[]): Promise<number> {
  const args = parseRunArgs(argv);
  const scripted = selectChecks(ALL_CHECKS, args.only);
  const manual = MANUAL_CHECKS.filter((item) => args.only.includes(item.area));
  if (args.list) {
    for (const check of [...scripted, ...manual]) console.log(`${check.id}: ${check.title}`);
    return 0;
  }

  const env = loadEnv();
  requireSessionSource(
    env,
    scripted.some((check) => check.needs?.includes("ownerSession")),
  );
  const ctx = createRunCtx(env);
  await guardAccount(ctx);
  const startedAt = new Date().toISOString();
  const results: CheckResult[] = [];
  const finish = () => {
    mkdirSync(resultsDir, { recursive: true });
    const file = join(resultsDir, `${timestamp()}.md`);
    writeFileSync(file, renderMatrix(results, { startedAt, tunnelDomain: env.tunnelDomain }));
    const counts = summarize(results);
    console.log(
      `\nPASS ${counts.PASS}, FAIL ${counts.FAIL}, SKIP ${counts.SKIP}, MANUAL ${counts.MANUAL}\nResults: ${file}`,
    );
    if (counts.MANUAL > 0) console.log("Manual checks pending: answer them to finish the release.");
  };
  onInterrupt(async () => {
    await ctx.dispose();
    finish();
  });

  const record = (result: CheckResult) => {
    results.push(result);
    console.log(formatLine(result));
  };
  try {
    await runPhases({
      scripted,
      manual,
      run: { env, ctx, fast: args.fast, secrets: ctx.secrets, onResult: record },
      interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      startServing: async () => {
        await ctx.serving();
        console.log(`The CLI is serving the fixture at https://${env.tunnelHost}/\n`);
      },
      ask: (item) => askResult(`${item.id}: ${item.title}`),
      say: (text) => console.log(text),
    });
  } finally {
    await ctx.dispose();
    finish();
  }
  return exitCode(results);
}

async function capacity(): Promise<number> {
  const env = loadEnv();
  if (!env.ownerSession) {
    throw new UsageError("capacity needs SIGNING_KEY_STORE_ARN or SESSION_COOKIE in env.local");
  }
  const ctx = createRunCtx(env);
  await guardAccount(ctx);
  const startedAt = new Date().toISOString();
  onInterrupt(() => ctx.dispose());
  try {
    const reports = await runCapacity(ctx);
    const { file, text } = writeCapacityReport(reports, startedAt);
    console.log(`\n${text}\nResults: ${file}`);
    return reports.every((report) => report.verdict.pass) ? 0 : 1;
  } finally {
    await ctx.dispose();
  }
}
function outputs(file: string | undefined): number {
  if (!file) throw new UsageError("usage: main.ts outputs <outputs.json>");
  const lines = outputsToEnvLines(parseStackOutputs(JSON.parse(readFileSync(file, "utf8"))));
  console.log(lines.join("\n"));
  return 0;
}

async function main(command: string | undefined, rest: string[]): Promise<number> {
  switch (command) {
    case "run":
      return run(rest);
    case "capacity":
      return capacity();
    case "outputs":
      return outputs(rest[0]);
    default:
      throw new UsageError("usage: main.ts run|capacity|outputs");
  }
}

const [command, ...rest] = process.argv.slice(2);
try {
  process.exit(await main(command, rest));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`deploy-check: ${message}`);
  process.exit(error instanceof UsageError ? 2 : 1);
}
