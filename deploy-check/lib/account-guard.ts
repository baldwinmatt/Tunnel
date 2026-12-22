const ARN_ACCOUNT = /^arn:[^:]*:[^:]*:[^:]*:(\d{12}):/;

export function accountOfArn(arn: string | undefined): string | undefined {
  return arn === undefined ? undefined : ARN_ACCOUNT.exec(arn)?.[1];
}

/** Stops a run whose credentials belong to a different account than the stack the env file names. */
export function assertSameAccount(
  stackArns: readonly (string | undefined)[],
  callerAccount: string,
): void {
  for (const arn of stackArns) {
    const account = accountOfArn(arn);
    if (account !== undefined && account !== callerAccount) {
      throw new Error(
        "the AWS credentials in use belong to a different account than the stack in env.local; check AWS_PROFILE",
      );
    }
  }
}
