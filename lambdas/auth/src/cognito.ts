import type { Clock, IdentityProvider } from "./ports.ts";

const REQUEST_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 64 * 1024;
/** Printable ASCII only, checked before any case folding: U+212A lowercases to an ASCII `k`. */
const EMAIL_PATTERN = /^[\x21-\x7e]+$/;

interface CognitoOptions {
  /** Hostname of the Cognito domain, without scheme. */
  domain: string;
  clientId: string;
  /** The expected `iss` claim, e.g. the user pool's issuer URL. */
  issuer: string;
  clock: Clock;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
}

/**
 * The ID token arrives straight from the token endpoint over TLS, so its signature is not re-verified
 * (OpenID Connect Core 3.1.3.7). Its claims are.
 */
export function createCognitoIdentity(options: CognitoOptions): IdentityProvider {
  const { domain, clientId } = options;
  return {
    authorizeUrl({ state, codeChallenge, redirectUri }) {
      const params = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: "openid email",
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        identity_provider: "Google",
      });
      return `https://${domain}/oauth2/authorize?${params}`;
    },

    async exchange({ code, codeVerifier, redirectUri }) {
      const response = await options.fetch(`https://${domain}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code,
          code_verifier: codeVerifier,
          redirect_uri: redirectUri,
        }).toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return undefined;

      const body = await readBounded(response);
      if (body === undefined) return undefined;
      const { id_token: idToken } = JSON.parse(body) as { id_token?: unknown };
      return typeof idToken === "string" ? verifiedEmail(idToken, options) : undefined;
    },
  };
}

function verifiedEmail(idToken: string, options: CognitoOptions): string | undefined {
  const payload = idToken.split(".")[1];
  if (!payload) return undefined;
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  const verified = claims.email_verified === true || claims.email_verified === "true";
  const current = typeof claims.exp === "number" && claims.exp > options.clock.nowSeconds();
  if (
    claims.token_use !== "id" ||
    !verified ||
    !current ||
    claims.aud !== options.clientId ||
    claims.iss !== options.issuer
  ) {
    return undefined;
  }
  return typeof claims.email === "string" && EMAIL_PATTERN.test(claims.email)
    ? claims.email
    : undefined;
}

/** `undefined` once the body passes the size limit; the rest of it is never read. */
async function readBounded(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    total += part.value.length;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
