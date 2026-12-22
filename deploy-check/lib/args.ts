export const AREAS = [
  "baseline",
  "ingress",
  "edge-errors",
  "grant-session",
  "hostile-origins",
  "authz-changes",
  "takeover",
  "streams",
  "kill-switch",
  "logs",
  "iot-codecs",
  "browser-fidelity",
] as const;

export type Area = (typeof AREAS)[number];

export interface RunArgs {
  only: Area[];
  /** Skips the confirmation before steps that change the deployed stack. */
  yes: boolean;
  /** Includes checks that take longer than ten minutes. */
  slow: boolean;
  list: boolean;
}

export class UsageError extends Error {}

function isArea(value: string): value is Area {
  return (AREAS as readonly string[]).includes(value);
}

export function parseRunArgs(argv: readonly string[]): RunArgs {
  const only: Area[] = [];
  const args: RunArgs = { only, yes: false, slow: false, list: false };

  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!;
    if (flag === "--yes") args.yes = true;
    else if (flag === "--slow") args.slow = true;
    else if (flag === "--list") args.list = true;
    else if (flag === "--only" || flag.startsWith("--only=")) {
      const value = flag === "--only" ? argv[++index] : flag.slice("--only=".length);
      if (!value) throw new UsageError("--only needs an area name");
      if (!isArea(value)) {
        throw new UsageError(`unknown area "${value}"; areas are ${AREAS.join(", ")}`);
      }
      only.push(value);
    } else throw new UsageError(`unknown flag ${flag}`);
  }

  if (only.length === 0) only.push(...AREAS);
  return args;
}
