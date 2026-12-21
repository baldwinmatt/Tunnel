export interface DeployConfig {
  parentDomain: string;
  parentZoneName: string;
  homeRegion: string;
  ownerEmail: string;
  budgetAmountUsd: number;
  budgetRecipient: string;
  bridgeReservedConcurrency: number;
  /** Changing it makes CloudFormation re-resolve the ingress secret reference. */
  ingressSecretVersion?: string;
}

const REQUIRED_TEXT_KEYS = [
  "parentDomain",
  "parentZoneName",
  "homeRegion",
  "ownerEmail",
  "budgetRecipient",
] as const;

export const DEPLOY_CONFIG_KEYS = [
  ...REQUIRED_TEXT_KEYS,
  "budgetAmountUsd",
  "bridgeReservedConcurrency",
  "ingressSecretVersion",
] as const;

const DEFAULT_BUDGET_AMOUNT_USD = 20;
const DEFAULT_BRIDGE_RESERVED_CONCURRENCY = 50;

/**
 * Merges `deploy.config.json` with `-c key=value` overrides and validates the
 * result. Every failure names the offending key so the Owner can fix the file.
 */
export function parseDeployConfig(
  fileValues: Record<string, unknown>,
  overrides: Record<string, unknown>,
): DeployConfig {
  const merged = { ...fileValues, ...definedOnly(overrides) };

  const text = Object.fromEntries(
    REQUIRED_TEXT_KEYS.map((key) => [key, requireText(merged, key)]),
  ) as Record<(typeof REQUIRED_TEXT_KEYS)[number], string>;

  const parentDomain = normalizeDomain(text.parentDomain, "parentDomain");
  const parentZoneName = normalizeDomain(text.parentZoneName, "parentZoneName");
  if (parentDomain !== parentZoneName && !parentDomain.endsWith(`.${parentZoneName}`)) {
    throw new Error('deploy config: "parentDomain" must equal or be under "parentZoneName"');
  }

  return {
    ...text,
    parentDomain,
    parentZoneName,
    ingressSecretVersion: optionalText(merged, "ingressSecretVersion"),
    budgetAmountUsd: positiveNumber(merged, "budgetAmountUsd", DEFAULT_BUDGET_AMOUNT_USD, false),
    bridgeReservedConcurrency: positiveNumber(
      merged,
      "bridgeReservedConcurrency",
      DEFAULT_BRIDGE_RESERVED_CONCURRENCY,
      true,
    ),
  };
}

function definedOnly(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

function requireText(values: Record<string, unknown>, key: string): string {
  const value = values[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`deploy config: "${key}" is missing or empty`);
  }
  return value.trim();
}

function positiveNumber(
  values: Record<string, unknown>,
  key: string,
  fallback: number,
  integerOnly: boolean,
): number {
  const raw = values[key];
  if (raw === undefined) return fallback;
  const parsed = typeof raw === "string" ? Number(raw) : raw;
  const valid =
    typeof parsed === "number" &&
    Number.isFinite(parsed) &&
    parsed > 0 &&
    (!integerOnly || Number.isInteger(parsed));
  if (!valid) {
    throw new Error(
      `deploy config: "${key}" must be a positive ${integerOnly ? "integer" : "number"}`,
    );
  }
  return parsed;
}

function normalizeDomain(value: string, key: string): string {
  const domain = value.toLowerCase();
  if (domain.endsWith(".")) {
    throw new Error(`deploy config: "${key}" must not end with a dot`);
  }
  return domain;
}

function optionalText(values: Record<string, unknown>, key: string): string | undefined {
  const value = values[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(value)) {
    throw new Error(`deploy config: "${key}" must be 1-64 letters, digits or hyphens`);
  }
  return value;
}
