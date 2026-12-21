import type { Clock, IdentityProvider } from "./ports.ts";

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
 * The ID token comes straight from the token endpoint over TLS in exchange for a PKCE-bound code, so its
 * signature is not re-verified (OpenID Connect Core 3.1.3.7); issuer, audience, expiry and `email_verified` are. No nonce is sent, so none is checked.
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
      });
      if (!response.ok) return undefined;

      const { id_token: idToken } = (await response.json()) as { id_token?: unknown };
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
  if (!verified || !current || claims.aud !== options.clientId || claims.iss !== options.issuer) {
    return undefined;
  }
  return typeof claims.email === "string" && claims.email !== "" ? claims.email : undefined;
}
