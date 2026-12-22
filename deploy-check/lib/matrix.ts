import type { Area } from "./args.ts";

export type Status = "PASS" | "FAIL" | "SKIP" | "MANUAL";

export interface CheckResult {
  id: string;
  area: Area;
  title: string;
  status: Status;
  reason: string;
  /** Set on a SKIP caused by `--fast`. */
  byFast?: boolean;
}

export interface RunMeta {
  startedAt: string;
  tunnelDomain: string;
}

export function summarize(results: readonly CheckResult[]): Record<Status, number> {
  const counts: Record<Status, number> = { PASS: 0, FAIL: 0, SKIP: 0, MANUAL: 0 };
  for (const result of results) counts[result.status]++;
  return counts;
}

/** Checks skipped for any reason but `--fast` leave the run incomplete. */
export function incompleteSkips(results: readonly CheckResult[]): CheckResult[] {
  return results.filter((result) => result.status === "SKIP" && !result.byFast);
}

export function exitCode(results: readonly CheckResult[]): number {
  const failed = results.some((result) => result.status === "FAIL");
  return failed || incompleteSkips(results).length > 0 ? 1 : 0;
}

/** Skipped checks are listed by themselves: a skip means a prerequisite is missing, so coverage is lower. */
export function renderSkips(results: readonly CheckResult[]): string[] {
  const skipped = incompleteSkips(results);
  if (skipped.length === 0) return [];
  return [
    `incomplete: ${skipped.length} scripted checks were skipped, so this run did not cover them:`,
    ...skipped.map((result) => `  ${result.id}: ${result.reason}`),
  ];
}

export function formatLine(result: CheckResult): string {
  return `${result.status.padEnd(6)} ${result.id}: ${result.reason}`;
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
}

export function renderMatrix(results: readonly CheckResult[], meta: RunMeta): string {
  const counts = summarize(results);
  const rows = results.map(
    (result) =>
      `| ${result.area} | ${cell(result.title)} | ${result.status} | ${cell(result.reason)} |`,
  );
  return [
    `# Deployed checks ${meta.startedAt}`,
    "",
    `Tunnel domain: ${meta.tunnelDomain}`,
    "",
    `PASS ${counts.PASS}, FAIL ${counts.FAIL}, SKIP ${counts.SKIP}, MANUAL ${counts.MANUAL}`,
    "",
    "| Area | Check | Status | Reason |",
    "|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
}
