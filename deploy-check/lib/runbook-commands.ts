export type AwsCommand = string[];

interface KillTarget {
  functionName: string;
  table: string;
}

const KILL_KEY = '{"pk":{"S":"KILL"}}';

/** The kill switch as `docs/runbooks.md` documents it; the check and the runbook share this text. */
export function killCommands({ functionName, table }: KillTarget): AwsCommand[] {
  return [
    [
      "lambda",
      "put-function-concurrency",
      "--function-name",
      functionName,
      "--reserved-concurrent-executions",
      "0",
    ],
    ["dynamodb", "put-item", "--table-name", table, "--item", KILL_KEY],
  ];
}

export function resumeCommands({
  functionName,
  table,
  concurrency,
}: KillTarget & { concurrency: number }): AwsCommand[] {
  return [
    ["dynamodb", "delete-item", "--table-name", table, "--key", KILL_KEY],
    [
      "lambda",
      "put-function-concurrency",
      "--function-name",
      functionName,
      "--reserved-concurrent-executions",
      String(concurrency),
    ],
  ];
}

/** The command as it is written in a runbook: one line, JSON arguments in single quotes. */
export function renderShell(command: AwsCommand): string {
  return ["aws", ...command.map((part) => (part.startsWith("{") ? `'${part}'` : part))].join(" ");
}

/** Sets the function's reserved concurrency, or removes the reservation when there was none. */
export function reservedConcurrencyCommand(
  functionName: string,
  concurrency: number | undefined,
): AwsCommand {
  return concurrency === undefined
    ? ["lambda", "delete-function-concurrency", "--function-name", functionName]
    : [
        "lambda",
        "put-function-concurrency",
        "--function-name",
        functionName,
        "--reserved-concurrent-executions",
        String(concurrency),
      ];
}

/** `aws lambda get-function-concurrency` omits the field when nothing is reserved. */
export function parseReservedConcurrency(result: unknown): number | undefined {
  return (result as { ReservedConcurrentExecutions?: number }).ReservedConcurrentExecutions;
}
