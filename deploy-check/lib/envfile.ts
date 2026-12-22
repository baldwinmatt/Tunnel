export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim().replace(/^export\s+/, "");
    if (line === "" || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator < 1) continue;
    const value = line.slice(separator + 1).trim();
    values[line.slice(0, separator).trim()] = value.replace(/^(["'])(.*)\1$/, "$2");
  }
  return values;
}

export interface DeployEnv {
  tunnelDomain: string;
  loginHost: string;
  awsRegion: string;
  awsProfile: string | undefined;
  tunnelName: string;
  /** `<name>.<tunnelDomain>`: the one host every scripted request goes to. */
  tunnelHost: string;
  tunnelBin: string;
  fixturePort: number;
  /** Value of the Owner's `__Host-tunnel-session` cookie for `tunnelHost`, copied from the browser. */
  sessionCookie: string | undefined;
  visitorEmail: string | undefined;
  visitorSessionCookie: string | undefined;
  bridgeFunctionUrl: string | undefined;
  bridgeFunctionName: string | undefined;
  bridgeReservedConcurrency: number;
  registryTable: string | undefined;
  tunnelDistributionId: string | undefined;
  bridgeLogGroup: string | undefined;
  authLogGroup: string | undefined;
  cloudfrontLogBucket: string | undefined;
  cloudfrontLogPrefix: string;
  iotEndpoint: string | undefined;
}

const REQUIRED = ["TUNNEL_DOMAIN", "LOGIN_HOST", "AWS_REGION", "TUNNEL_NAME"] as const;
const DNS_LABEL = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

function optional(raw: Record<string, string>, key: string): string | undefined {
  const value = raw[key];
  return value === undefined || value === "" ? undefined : value;
}

function integer(raw: Record<string, string>, key: string, fallback: number): number {
  const value = optional(raw, key);
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${key} must be a whole number, got "${value}"`);
  return Number(value);
}

export function loadDeployEnv(raw: Record<string, string>): DeployEnv {
  const missing = REQUIRED.filter((key) => optional(raw, key) === undefined);
  if (missing.length > 0) throw new Error(`env.local is missing ${missing.join(", ")}`);

  const tunnelName = raw["TUNNEL_NAME"]!;
  if (!DNS_LABEL.test(tunnelName)) {
    throw new Error(`TUNNEL_NAME "${tunnelName}" must follow the Tunnel name rules`);
  }
  const tunnelDomain = raw["TUNNEL_DOMAIN"]!;

  return {
    tunnelDomain,
    loginHost: raw["LOGIN_HOST"]!,
    awsRegion: raw["AWS_REGION"]!,
    awsProfile: optional(raw, "AWS_PROFILE"),
    tunnelName,
    tunnelHost: `${tunnelName}.${tunnelDomain}`,
    tunnelBin: optional(raw, "TUNNEL_BIN") ?? "target/release/tunnel",
    fixturePort: integer(raw, "FIXTURE_PORT", 18080),
    sessionCookie: optional(raw, "SESSION_COOKIE"),
    visitorEmail: optional(raw, "VISITOR_EMAIL"),
    visitorSessionCookie: optional(raw, "VISITOR_SESSION_COOKIE"),
    bridgeFunctionUrl: optional(raw, "BRIDGE_FUNCTION_URL"),
    bridgeFunctionName: optional(raw, "BRIDGE_FUNCTION_NAME"),
    bridgeReservedConcurrency: integer(raw, "BRIDGE_RESERVED_CONCURRENCY", 50),
    registryTable: optional(raw, "REGISTRY_TABLE"),
    tunnelDistributionId: optional(raw, "TUNNEL_DISTRIBUTION_ID"),
    bridgeLogGroup: optional(raw, "BRIDGE_LOG_GROUP"),
    authLogGroup: optional(raw, "AUTH_LOG_GROUP"),
    cloudfrontLogBucket: optional(raw, "CLOUDFRONT_LOG_BUCKET"),
    cloudfrontLogPrefix: optional(raw, "CLOUDFRONT_LOG_PREFIX") ?? "",
    iotEndpoint: optional(raw, "IOT_ENDPOINT"),
  };
}

/** Keys still holding the template's placeholder values, which would aim a run at nothing real. */
export function findPlaceholders(raw: Record<string, string>): string[] {
  return Object.entries(raw)
    .filter(([, value]) => /example\.test|(^|[/.@])example-/.test(value))
    .map(([key]) => key);
}
