const RESERVED_NAME_PREFIX = "__Host-tunnel";

/**
 * An Origin must not set cookies that escape its own host or collide with the Tunnel Session and nonce
 * cookies; everything else stays host-only because the Edge never adds a `Domain`.
 */
export function filterOriginCookies(setCookies: readonly string[]): string[] {
  return setCookies.filter((cookie) => !hasReservedName(cookie) && !hasDomainAttribute(cookie));
}

function hasReservedName(cookie: string): boolean {
  return cookie.trimStart().startsWith(RESERVED_NAME_PREFIX);
}

function hasDomainAttribute(cookie: string): boolean {
  const [, ...attributes] = cookie.split(";");
  return attributes.some((attribute) => {
    const name = attribute.split("=")[0]!.trim().toLowerCase();
    return name === "domain";
  });
}
