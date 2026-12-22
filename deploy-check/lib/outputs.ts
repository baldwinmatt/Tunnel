/** Accepts `cdk deploy --outputs-file` (`{Tunnel: {...}}`) or `aws cloudformation describe-stacks` output. */
export function parseStackOutputs(document: unknown): Record<string, string> {
  if (typeof document === "object" && document !== null) {
    const { Stacks: stacks, Tunnel: tunnel } = document as Record<string, unknown>;
    if (Array.isArray(stacks)) {
      const outputs = (stacks[0] as { Outputs?: { OutputKey: string; OutputValue: string }[] })
        ?.Outputs;
      if (outputs) return Object.fromEntries(outputs.map((o) => [o.OutputKey, o.OutputValue]));
    }
    if (typeof tunnel === "object" && tunnel !== null) return tunnel as Record<string, string>;
  }
  throw new Error("no Tunnel stack outputs found in that document");
}

/**
 * Only the values the checks need. The bridge, log and distribution outputs are not defined by the stack
 * yet; a name that is absent is simply left for the Owner to fill in by hand.
 */
const OUTPUT_TO_ENV: Record<string, string> = {
  TunnelDomain: "TUNNEL_DOMAIN",
  HomeRegion: "AWS_REGION",
  RegistryTableName: "REGISTRY_TABLE",
  IotDataEndpoint: "IOT_ENDPOINT",
  BridgeFunctionName: "BRIDGE_FUNCTION_NAME",
  BridgeFunctionUrl: "BRIDGE_FUNCTION_URL",
  BridgeLogGroupName: "BRIDGE_LOG_GROUP",
  AuthLogGroupName: "AUTH_LOG_GROUP",
  AccessLogBucketName: "CLOUDFRONT_LOG_BUCKET",
  TunnelDistributionId: "TUNNEL_DISTRIBUTION_ID",
};

export function outputsToEnvLines(outputs: Record<string, string>): string[] {
  const lines = Object.entries(OUTPUT_TO_ENV)
    .filter(([output]) => outputs[output] !== undefined)
    .map(([output, key]) => `${key}=${outputs[output]}`);
  const domain = outputs["TunnelDomain"];
  if (domain !== undefined) lines.push(`LOGIN_HOST=auth.${domain}`);
  return lines;
}
