export interface BuildGuardInput {
  offline: boolean;
  bridgeEntryExists: boolean;
}

/** Refuses builds that could deploy a placeholder Lambda by accident. */
export function assertBuildAllowed(input: BuildGuardInput): void {
  if (input.offline) return;
  if (!input.bridgeEntryExists) {
    throw new Error(
      "Refusing to synth for a real deploy: lambdas/bridge/src/handler.ts is missing, so only a placeholder bridge could deploy. Merge P6 first.",
    );
  }
}
