/**
 * The bridge's rule for Origin cookies (docs/spec.md section 3.3): ordinary cookies pass through
 * host-only; any with a `Domain` attribute or a `__Host-tunnel` name is dropped. Returns what broke it.
 */
export function evaluateSetCookies(setCookies: readonly string[]): string | undefined {
  if (setCookies.length === 0)
    return "no Set-Cookie header arrived, so ordinary cookies were lost too";
  for (const cookie of setCookies) {
    if (/;\s*domain=/i.test(cookie))
      return `a cookie with a Domain attribute passed: ${cookie.split("=")[0]}`;
    if (cookie.startsWith("__Host-tunnel")) return "a __Host-tunnel cookie passed";
  }
  return undefined;
}
