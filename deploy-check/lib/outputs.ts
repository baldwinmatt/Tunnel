/**
 * Accepts `cdk deploy --outputs-file` (one object per stack) or `aws cloudformation describe-stacks`
 * output, and merges the outputs of every stack: output names do not repeat across the three stacks.
 */
export function parseStackOutputs(document: unknown): Record<string, string> {
  if (typeof document === "object" && document !== null) {
    const { Stacks: stacks } = document as { Stacks?: unknown };
    if (Array.isArray(stacks)) {
      return Object.fromEntries(
        stacks.flatMap(
          (stack: { Outputs?: { OutputKey: string; OutputValue: string }[] }) =>
            stack.Outputs?.map((output) => [output.OutputKey, output.OutputValue]) ?? [],
        ),
      );
    }
    const perStack = Object.values(document).filter(
      (value): value is Record<string, string> => typeof value === "object" && value !== null,
    );
    if (perStack.length > 0) return Object.assign({}, ...perStack);
  }
  throw new Error("no stack outputs found in that document");
}

/**
 * Only the values the checks need. An output the stack does not define is left for the Owner to fill in by hand.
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
  SigningKeyStoreArn: "SIGNING_KEY_STORE_ARN",
  AlarmTopicArn: "ALARM_TOPIC_ARN",
  UserPoolId: "USER_POOL_ID",
  CliAppClientId: "CLI_APP_CLIENT_ID",
};

export function outputsToEnvLines(outputs: Record<string, string>): string[] {
  const lines = Object.entries(OUTPUT_TO_ENV)
    .filter(([output]) => outputs[output] !== undefined)
    .map(([output, key]) => `${key}=${outputs[output]}`);
  const domain = outputs["TunnelDomain"];
  if (domain !== undefined) lines.push(`LOGIN_HOST=auth.${domain}`);
  return lines;
}
