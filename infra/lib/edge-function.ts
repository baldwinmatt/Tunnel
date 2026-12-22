import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DOMAIN_PLACEHOLDER = "__TUNNEL_DOMAIN__";

/** CloudFront refuses Function code above this size. */
export const MAX_FUNCTION_BYTES = 10 * 1024;

const readFunction = (file: string): string =>
  readFileSync(fileURLToPath(new URL(`../functions/${file}`, import.meta.url)), "utf8");

/** The source carries no real value: the Tunnel domain is injected here, from deploy config. */
export function viewerRequestSource(tunnelDomain: string): string {
  return readFunction("viewer-request.js").replace(DOMAIN_PLACEHOLDER, () => tunnelDomain);
}

export const authViewerRequestSource = (): string => readFunction("auth-viewer-request.js");
