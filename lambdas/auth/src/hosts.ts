/** Host and path validation shared by every route; name rules are spec section 3.5. */

const LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]{1,30})[a-z0-9]$/;
const MAX_LOCAL_PATH = 2048;

/** Held here until the registry package ships `reserved-names.json`, the one constant meant to be shared. */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([
  "auth",
  "www",
  "api",
  "admin",
  "mail",
  "static",
  "tunnel",
  "login",
  "logout",
]);

/** `host` itself when it is exactly one valid, unreserved label under `t.<parentDomain>`. */
export function tunnelHostFrom(host: string, parentDomain: string): string | undefined {
  const suffix = `.t.${parentDomain}`;
  if (!host.endsWith(suffix)) return undefined;
  const label = host.slice(0, -suffix.length);
  if (!LABEL_PATTERN.test(label) || label.startsWith("xn--") || RESERVED_NAMES.has(label)) {
    return undefined;
  }
  return host;
}

/**
 * Printable ASCII only: control characters and backslashes are what browsers silently rewrite, and a
 * leading `//` or `/\` would turn a local path into another host.
 */
export function isLocalPath(path: string): boolean {
  if (path.length > MAX_LOCAL_PATH || !path.startsWith("/")) return false;
  if (path.startsWith("//")) return false;
  return /^[\x21-\x7e]+$/.test(path) && !path.includes("\\") && !path.includes("#");
}

export interface ReturnTarget {
  host: string;
  pathAndQuery: string;
}

/** `https://<tunnel host><path+query>` and nothing else: no userinfo, port or fragment. */
export function parseReturnTo(value: string, parentDomain: string): ReturnTarget | undefined {
  const prefix = "https://";
  if (!value.startsWith(prefix)) return undefined;
  const rest = value.slice(prefix.length);
  const pathStart = rest.indexOf("/");
  if (pathStart === -1) return undefined;

  const host = tunnelHostFrom(rest.slice(0, pathStart), parentDomain);
  const pathAndQuery = rest.slice(pathStart);
  if (!host || !isLocalPath(pathAndQuery)) return undefined;
  return { host, pathAndQuery };
}
