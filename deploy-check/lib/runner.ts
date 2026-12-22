import type { Area } from "./args.ts";
import type { CheckResult, Status } from "./matrix.ts";
import { redact } from "./redact.ts";

export interface Outcome {
  status: Status;
  reason: string;
}

export interface Check<Ctx, Env> {
  id: string;
  area: Area;
  title: string;
  /** Settings that must be present, else the check is skipped with a reason. */
  needs?: (keyof Env)[];
  /** Expected duration of a check too long for a default run. */
  slowMinutes?: number;
  run(ctx: Ctx): Promise<Outcome>;
}

export const pass = (reason: string): Outcome => ({ status: "PASS", reason });
export const fail = (reason: string): Outcome => ({ status: "FAIL", reason });
export const skip = (reason: string): Outcome => ({ status: "SKIP", reason });
export const manual = (reason: string): Outcome => ({ status: "MANUAL", reason });

export function selectChecks<Ctx, Env>(
  checks: readonly Check<Ctx, Env>[],
  areas: readonly Area[],
): Check<Ctx, Env>[] {
  return checks.filter((check) => areas.includes(check.area));
}

interface RunOptions<Ctx, Env> {
  env: Env;
  ctx: Ctx;
  slow: boolean;
  /** Values that must never reach the terminal or the results file. */
  secrets: readonly string[];
  onResult?: (result: CheckResult) => void;
}

export async function runChecks<Ctx, Env>(
  checks: readonly Check<Ctx, Env>[],
  options: RunOptions<Ctx, Env>,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const check of checks) {
    const outcome = await runOne(check, options);
    const result: CheckResult = {
      id: check.id,
      area: check.area,
      title: check.title,
      status: outcome.status,
      reason: redact(outcome.reason, options.secrets),
    };
    results.push(result);
    options.onResult?.(result);
  }
  return results;
}

async function runOne<Ctx, Env>(
  check: Check<Ctx, Env>,
  { env, ctx, slow }: RunOptions<Ctx, Env>,
): Promise<Outcome> {
  const missing = (check.needs ?? []).filter((key) => env[key] === undefined);
  if (missing.length > 0) return skip(`needs ${missing.map(String).join(", ")} in env.local`);
  if (check.slowMinutes !== undefined && !slow) {
    return skip(`takes about ${check.slowMinutes} minutes; pass --slow`);
  }
  try {
    return await check.run(ctx);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
