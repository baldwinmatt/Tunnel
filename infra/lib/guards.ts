export interface BuildGuardInput {
  offline: boolean;
  allowInsecureStub: boolean;
  bridgeEntryExists: boolean;
}

/** Refuses builds that could deploy the insecure auth stub or a placeholder bridge by accident. */
export function assertBuildAllowed(input: BuildGuardInput): void {
  if (input.offline) return;
  if (!input.allowInsecureStub) {
    throw new Error(
      "Refusing to synth for a real deploy: auth is an INSECURE STUB that trusts any cookie of the right shape until P9 replaces it. Pass -c allowInsecureStub=true to accept that.",
    );
  }
  if (!input.bridgeEntryExists) {
    throw new Error(
      "Refusing to synth for a real deploy: lambdas/bridge/src/handler.ts is missing, so only a placeholder bridge could deploy. Merge P6 first.",
    );
  }
}
