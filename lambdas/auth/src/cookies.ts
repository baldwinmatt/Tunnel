const ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Lax";

/** `__Host-` cookies: no `Domain`, so a cookie never reaches a sibling Tunnel host. */
export const SESSION_COOKIE = "__Host-tunnel-session";
export const NONCE_COOKIE = "__Host-tunnel-nonce";
export const LOGIN_STATE_COOKIE = "__Host-tunnel-login";
export const LOGIN_SESSION_COOKIE = "__Host-tunnel-login-session";

export function setCookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; ${ATTRIBUTES}; Max-Age=${maxAgeSeconds}`;
}

export function clearCookie(name: string): string {
  return setCookie(name, "", 0);
}

/** The first occurrence of a name wins; a `__Host-` cookie cannot legitimately repeat. */
export function readCookie(
  cookies: readonly string[] | undefined,
  name: string,
): string | undefined {
  for (const entry of cookies ?? []) {
    for (const pair of entry.split(";")) {
      const separator = pair.indexOf("=");
      if (separator !== -1 && pair.slice(0, separator).trim() === name) {
        return pair.slice(separator + 1).trim();
      }
    }
  }
  return undefined;
}
