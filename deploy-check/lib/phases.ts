import type { Area } from "./args.ts";
import { incompleteSkips, renderSkips, type CheckResult } from "./matrix.ts";
import { runChecks, type Check, type RunOptions } from "./runner.ts";

export type Answer = "yes" | "no" | "skip";

/** A step only a human can do. Manual items run together, after every scripted check has passed. */
export interface ManualItem {
  id: string;
  area: Area;
  title: string;
  steps: string;
  /** Needs the CLI and fixture Origin running behind the Tunnel while the human works. */
  serve?: boolean;
}

interface PhaseOptions<Ctx, Env> {
  scripted: readonly Check<Ctx, Env>[];
  manual: readonly ManualItem[];
  run: RunOptions<Ctx, Env>;
  /** False without a terminal: manual items then stay pending instead of waiting for a human. */
  interactive: boolean;
  startServing(): Promise<void>;
  ask(item: ManualItem): Promise<Answer>;
  say(text: string): void;
}

const answerResult = {
  yes: { status: "PASS", reason: "confirmed by the Owner" },
  no: { status: "FAIL", reason: "the Owner reported a failure" },
  skip: { status: "MANUAL", reason: "not answered; the steps were printed above" },
} as const;

/**
 * Scripted checks first, unattended. Any FAIL ends the run before a human is asked for anything;
 * so does a SKIP other than `--fast`, which means a prerequisite is missing and coverage is short.
 */
export async function runPhases<Ctx, Env>(options: PhaseOptions<Ctx, Env>): Promise<CheckResult[]> {
  const results = await runChecks(options.scripted, options.run);
  for (const line of renderSkips(results)) options.say(line);
  if (results.some((result) => result.status === "FAIL")) {
    options.say("\nScripted checks failed: the manual checks were not started.");
    return results;
  }
  if (incompleteSkips(results).length > 0) {
    options.say("\nThe scripted checks are incomplete: the manual checks were not started.");
    return results;
  }
  if (options.manual.length === 0) return results;

  const record = (item: ManualItem, answer: Answer): CheckResult => {
    const result = manualResult(item, answer);
    options.run.onResult?.(result);
    return result;
  };

  options.say(`\nMANUAL CHECKS (${options.manual.length}): everything scripted has passed.\n`);
  for (const [index, item] of options.manual.entries()) {
    options.say(`${index + 1}. ${item.title}\n${item.steps}\n`);
  }
  if (!options.interactive) {
    options.say("Manual checks pending: no terminal to ask on, so they are recorded as MANUAL.");
    return [...results, ...options.manual.map((item) => record(item, "skip"))];
  }

  if (options.manual.some((item) => item.serve)) await options.startServing();
  const answered = [...results];
  for (const item of options.manual) answered.push(record(item, await options.ask(item)));
  return answered;
}

function manualResult(item: ManualItem, answer: Answer): CheckResult {
  return { id: item.id, area: item.area, title: item.title, ...answerResult[answer] };
}
