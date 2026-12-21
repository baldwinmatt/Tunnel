// The KeyValueStore client signs with SigV4A; this pure-JS signer is loaded by it at run time, so the
// bundle must include it (no native module).
import "@aws-sdk/signature-v4a";
import { handleAuthRequest, type AuthEvent, type AuthResponse } from "./auth.ts";
import { createRuntimeDeps } from "./runtime.ts";

const deps = createRuntimeDeps(process.env);

/** Lambda entry point: a buffered Function URL handler (payload format 2.0). */
export function handler(event: AuthEvent): Promise<AuthResponse> {
  return handleAuthRequest(event, deps);
}
