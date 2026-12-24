/** What the CDK child process runs with, and the values that must never reach a log line. */
export interface CdkEnvironment {
  env: NodeJS.ProcessEnv;
  /** The exported credential values, for the redaction layer; empty when the ambient environment is used. */
  secrets: string[];
  /** A line that is safe to print when the exported credentials could not be used. */
  notice?: string;
}

interface ProcessCredentials {
  AccessKeyId?: unknown;
  SecretAccessKey?: unknown;
  SessionToken?: unknown;
}

/**
 * CDK's own SDK can reject an SSO token that the AWS CLI still refreshes, so the CDK child gets
 * short-lived credentials exported by the CLI (`aws configure export-credentials --format process`)
 * in its environment, and nothing else does. Without a profile, or when the export fails, the child
 * runs with `ambient` as before. Failures print fixed text only: the export's output holds secrets.
 */
export async function cdkEnvironment(
  ambient: NodeJS.ProcessEnv,
  exportCredentials: () => Promise<{ code: number; stdout: string }>,
): Promise<CdkEnvironment> {
  if (!ambient["AWS_PROFILE"]) return { env: ambient, secrets: [] };
  const fallback = (reason: string): CdkEnvironment => ({
    env: ambient,
    secrets: [],
    notice: `could not export credentials for cdk (${reason}); cdk uses the profile directly`,
  });

  const exported = await exportCredentials();
  if (exported.code !== 0) return fallback("aws configure export-credentials failed");
  let parsed: ProcessCredentials;
  try {
    parsed = JSON.parse(exported.stdout) as ProcessCredentials;
  } catch {
    return fallback("its output was not JSON");
  }
  const { AccessKeyId: keyId, SecretAccessKey: secretKey, SessionToken: token } = parsed;
  if (
    typeof keyId !== "string" ||
    typeof secretKey !== "string" ||
    keyId === "" ||
    secretKey === ""
  )
    return fallback("its output had no access key");
  const sessionToken = typeof token === "string" && token !== "" ? token : undefined;

  return {
    // The profile is dropped so CDK uses these credentials and not its own reading of the profile.
    env: {
      ...ambient,
      AWS_PROFILE: undefined,
      AWS_ACCESS_KEY_ID: keyId,
      AWS_SECRET_ACCESS_KEY: secretKey,
      AWS_SESSION_TOKEN: sessionToken,
    },
    secrets: [keyId, secretKey, ...(sessionToken ? [sessionToken] : [])],
  };
}
