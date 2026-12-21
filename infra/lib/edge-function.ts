import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const VIEWER_REQUEST_FILE = fileURLToPath(
  new URL("../functions/viewer-request.js", import.meta.url),
);
const DOMAIN_PLACEHOLDER = "__TUNNEL_DOMAIN__";

/** CloudFront refuses Function code above this size. */
export const MAX_FUNCTION_BYTES = 10 * 1024;

/** The source carries no real value: the Tunnel domain is injected here, from deploy config. */
export function viewerRequestSource(tunnelDomain: string): string {
  return readFileSync(VIEWER_REQUEST_FILE, "utf8").replace(DOMAIN_PLACEHOLDER, tunnelDomain);
}
