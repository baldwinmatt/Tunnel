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

export type SessionSource = "pasted" | "minted";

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
  /** Optional override: the Owner's `__Host-tunnel-session` value for `tunnelHost`, copied from a browser. */
  sessionCookie: string | undefined;
  /** Optional override for the Visitor, paired with `VISITOR_EMAIL`. */
  visitorSessionCookie: string | undefined;
  ownerEmail: string | undefined;
  /** An address on the Allow-list only while a check holds it; a throwaway unless `VISITOR_EMAIL` is set. */
  visitorEmail: string | undefined;
  /** Where a check's Session comes from; `minted` ones are signed with the key in the KeyValueStore. */
  ownerSession: SessionSource | undefined;
  visitorSession: SessionSource | undefined;
  /** A second name the checks may claim and release, for scenarios that need two hosts. */
  secondTunnelName: string;
  /** `infra/deploy.config.json` when it exists: the redeploy in the rotation check reads it. */
  deployConfigPath: string | undefined;
  signingKeyStoreArn: string | undefined;
  alarmTopicArn: string | undefined;
  userPoolId: string | undefined;
  cliAppClientId: string | undefined;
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

export interface EnvDefaults {
  /** From the deploy config, used when `OWNER_EMAIL` is not set. */
  ownerEmail?: string;
  deployConfigPath?: string;
  /** Makes the throwaway Visitor address unique to this run. */
  runId: string;
}

export function loadDeployEnv(raw: Record<string, string>, defaults: EnvDefaults): DeployEnv {
  const missing = REQUIRED.filter((key) => optional(raw, key) === undefined);
  if (missing.length > 0) throw new Error(`env.local is missing ${missing.join(", ")}`);

  const tunnelName = raw["TUNNEL_NAME"]!;
  if (!DNS_LABEL.test(tunnelName)) {
    throw new Error(`TUNNEL_NAME "${tunnelName}" must follow the Tunnel name rules`);
  }
  const tunnelDomain = raw["TUNNEL_DOMAIN"]!;
  const secondTunnelName = optional(raw, "SECOND_TUNNEL_NAME") ?? `${tunnelName}-b`;
  if (!DNS_LABEL.test(secondTunnelName)) {
    throw new Error(`SECOND_TUNNEL_NAME "${secondTunnelName}" must follow the Tunnel name rules`);
  }
  const ownerEmail = optional(raw, "OWNER_EMAIL") ?? defaults.ownerEmail;
  const signingKeyStoreArn = optional(raw, "SIGNING_KEY_STORE_ARN");
  const canMint = signingKeyStoreArn !== undefined && ownerEmail !== undefined;
  const sessionCookie = optional(raw, "SESSION_COOKIE");
  const visitorSessionCookie = optional(raw, "VISITOR_SESSION_COOKIE");
  const namedVisitor = optional(raw, "VISITOR_EMAIL");
  if (namedVisitor !== undefined && !namedVisitor.endsWith("@example.test")) {
    throw new Error(
      "VISITOR_EMAIL must be an @example.test address: the checks remove it from the Allow-list when they finish",
    );
  }
  const visitorEmail =
    namedVisitor ?? (canMint ? `visitor-${defaults.runId}@example.test` : undefined);

  return {
    tunnelDomain,
    loginHost: raw["LOGIN_HOST"]!,
    awsRegion: raw["AWS_REGION"]!,
    awsProfile: optional(raw, "AWS_PROFILE"),
    tunnelName,
    tunnelHost: `${tunnelName}.${tunnelDomain}`,
    tunnelBin: optional(raw, "TUNNEL_BIN") ?? "target/release/tunnel",
    fixturePort: integer(raw, "FIXTURE_PORT", 18080),
    sessionCookie,
    visitorSessionCookie,
    ownerEmail,
    visitorEmail,
    ownerSession: sessionCookie ? "pasted" : canMint ? "minted" : undefined,
    visitorSession: visitorSessionCookie ? "pasted" : canMint ? "minted" : undefined,
    secondTunnelName,
    deployConfigPath: defaults.deployConfigPath,
    signingKeyStoreArn,
    alarmTopicArn: optional(raw, "ALARM_TOPIC_ARN"),
    userPoolId: optional(raw, "USER_POOL_ID"),
    cliAppClientId: optional(raw, "CLI_APP_CLIENT_ID"),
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
