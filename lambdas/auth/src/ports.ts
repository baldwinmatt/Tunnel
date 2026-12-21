/** The seams the Auth Lambda is written against; every AWS- or network-facing implementation lives behind one. */

export interface SigningKeys {
  /** Rejects when the key cannot be read: the caller must fail closed. */
  current(): Promise<Uint8Array>;
  /** `undefined` when no previous key exists. */
  previous(): Promise<Uint8Array | undefined>;
}

export interface Registry {
  isAllowed(email: string): Promise<boolean>;
  /** Conditional write: `true` the first time `jti` is seen, `false` on reuse. `expiresAt` is epoch seconds. */
  consumeJti(jti: string, expiresAt: number): Promise<boolean>;
  ownerEmail: string;
}

export interface AuthorizeParams {
  state: string;
  codeChallenge: string;
  redirectUri: string;
}

export interface ExchangeParams {
  code: string;
  codeVerifier: string;
  redirectUri: string;
}

export interface IdentityProvider {
  authorizeUrl(params: AuthorizeParams): string;
  /** The Google-verified email claim, or `undefined` when the exchange fails or the email is unverified. */
  exchange(params: ExchangeParams): Promise<string | undefined>;
}

export interface Clock {
  nowSeconds(): number;
}

export interface Random {
  bytes(length: number): Uint8Array;
}

export interface IngressSecrets {
  current: string;
  previous?: string;
}

export interface AuthDeps {
  parentDomain: string;
  loginHost: string;
  secretHeader: string;
  loadSecrets: () => Promise<IngressSecrets>;
  keys: SigningKeys;
  registry: Registry;
  identity: IdentityProvider;
  clock: Clock;
  random: Random;
  /** One JSON-serialisable line; never given a token, cookie, query string, code or key. */
  log: (line: Record<string, string | number>) => void;
}
