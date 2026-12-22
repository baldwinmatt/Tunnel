interface StoredCookie {
  name: string;
  value: string;
  /** The host that set it when host-only, else the `Domain` it names. */
  domain: string;
  hostOnly: boolean;
}

/**
 * What a browser keeps between Tunnel hosts, for https only and with the `Domain` rules that make
 * cookie tossing between sibling hosts possible. The parent of the Tunnel hosts is assumed not to
 * be on the public suffix list, which is the worst case.
 */
export class CookieJar {
  private readonly cookies: StoredCookie[] = [];

  /** Applies one `Set-Cookie` received from `host`; returns whether the browser would keep it. */
  store(host: string, setCookie: string): boolean {
    const [pair = "", ...attributes] = setCookie.split(";").map((part) => part.trim());
    const separator = pair.indexOf("=");
    if (separator < 1) return false;
    const name = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    const attribute = (wanted: string) =>
      attributes.find((entry) => entry.toLowerCase().split("=")[0] === wanted);
    const domainAttribute = attribute("domain")?.split("=")[1]?.replace(/^\./, "").toLowerCase();
    const path = attribute("path")?.split("=")[1];
    const secure = attribute("secure") !== undefined;

    if (name.startsWith("__Secure-") && !secure) return false;
    if (name.startsWith("__Host-") && (!secure || path !== "/" || domainAttribute !== undefined)) {
      return false;
    }
    if (domainAttribute !== undefined && !domainMatches(host, domainAttribute)) return false;

    const domain = domainAttribute ?? host;
    const hostOnly = domainAttribute === undefined;
    const existing = this.cookies.findIndex(
      (cookie) => cookie.name === name && cookie.domain === domain && cookie.hostOnly === hostOnly,
    );
    if (existing >= 0) this.cookies.splice(existing, 1);
    if (expires(attributes)) return false;
    this.cookies.push({ name, value, domain, hostOnly });
    return true;
  }

  /** The `Cookie` header a request to `host` carries, empty when nothing applies. */
  headerFor(host: string): string {
    return this.cookies
      .filter((cookie) =>
        cookie.hostOnly ? cookie.domain === host : domainMatches(host, cookie.domain),
      )
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
  }
}

function domainMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** A cookie set already expired deletes the stored one. */
function expires(attributes: readonly string[]): boolean {
  const maxAge = attributes.find((entry) => entry.toLowerCase().startsWith("max-age="));
  return maxAge !== undefined && Number(maxAge.split("=")[1]) <= 0;
}
