import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCapacity } from "./capacity.ts";
import { ALL_CHECKS } from "./checks/index.ts";
import { UsageError, parseRunArgs } from "./lib/args.ts";
import { createCtx } from "./lib/ctx.ts";
import { findPlaceholders, loadDeployEnv, parseEnvFile } from "./lib/envfile.ts";
import { exitCode, formatLine, renderMatrix, summarize, type CheckResult } from "./lib/matrix.ts";
import { outputsToEnvLines, parseStackOutputs } from "./lib/outputs.ts";
import { runChecks, selectChecks } from "./lib/runner.ts";
import { renderCapacityReport } from "./lib/stats.ts";

const here = dirname(fileURLToPath(import.meta.url));
const resultsDir = join(here, "results");

function loadEnv() {
  const path = process.env["DEPLOY_CHECK_ENV"] ?? join(here, "env.local");
  const raw = parseEnvFile(readFileSync(path, "utf8"));
  const placeholders = findPlaceholders(raw);
  if (placeholders.length > 0) {
    throw new UsageError(
      `${path} still holds template placeholder values for ${placeholders.join(", ")}`,
    );
  }
  return loadDeployEnv(raw);
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function secretsOf(env: ReturnType<typeof loadEnv>): string[] {
  return [env.sessionCookie, env.visitorSessionCookie].filter(
    (value): value is string => value !== undefined,
  );
}

async function run(argv: string[]): Promise<number> {
  const args = parseRunArgs(argv);
  const checks = selectChecks(ALL_CHECKS, args.only);
  if (args.list) {
    for (const check of checks) console.log(`${check.id}: ${check.title}`);
    return 0;
  }

  const env = loadEnv();
  const ctx = createCtx(env, { yes: args.yes });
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
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void ctx.dispose().finally(() => {
        finish();
        process.exit(130);
      });
    });
  }

  try {
    await runChecks(checks, {
      env,
      ctx,
      slow: args.slow,
      secrets: secretsOf(env),
      onResult: (result) => {
        results.push(result);
        console.log(formatLine(result));
      },
    });
  } finally {
    await ctx.dispose();
    finish();
  }
  return exitCode(results);
}

async function capacity(): Promise<number> {
  const env = loadEnv();
  if (!env.sessionCookie) throw new UsageError("capacity needs SESSION_COOKIE in env.local");
  const ctx = createCtx(env, { yes: true });
  const startedAt = new Date().toISOString();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void ctx.dispose().finally(() => process.exit(130)));
  }
  try {
    const reports = await runCapacity(ctx);
    const text = renderCapacityReport(reports, startedAt);
    mkdirSync(resultsDir, { recursive: true });
    const file = join(resultsDir, `capacity-${timestamp()}.md`);
    writeFileSync(file, text);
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
