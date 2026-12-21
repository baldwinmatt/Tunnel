import { createHash } from "node:crypto";
import type {
  AuthDeps,
  AuthorizeParams,
  ExchangeParams,
  IdentityProvider,
} from "../../src/ports.ts";
import { handleAuthRequest, type AuthEvent, type AuthResponse } from "../../src/auth.ts";
import { nonceHash } from "../../src/tokens.ts";
import { testKeys } from "./vectors.ts";

export const PARENT = "example.test";
export const LOGIN_HOST = "auth.t.example.test";
export const TUNNEL_HOST = "demo.t.example.test";
export const OWNER = "owner@example.test";
export const INGRESS_SECRET = "ingress-secret-0123456789-abcdefghij";
export const NOW = 1_800_000_000;
export const NONCE_COOKIE = Buffer.alloc(32, 7).toString("base64url");
export const NONCE_HASH = nonceHash(NONCE_COOKIE);

export class FakeIdentity implements IdentityProvider {
  emailToReturn: string | undefined = "visitor@example.test";
  authorizeCalls: AuthorizeParams[] = [];
  exchangeCalls: ExchangeParams[] = [];

  authorizeUrl(params: AuthorizeParams): string {
    this.authorizeCalls.push(params);
    return `https://idp.example.test/authorize?state=${params.state}`;
  }

  async exchange(params: ExchangeParams): Promise<string | undefined> {
    this.exchangeCalls.push(params);
    return this.emailToReturn;
  }
}

export class World {
  now = NOW;
  allowed = new Set<string>(["visitor@example.test"]);
  consumed = new Set<string>();
  consumeCalls: { jti: string; expiresAt: number }[] = [];
  registryReads = 0;
  keyReads = 0;
  secretLoads = 0;
  keysFail = false;
  secretsFail = false;
  identity = new FakeIdentity();
  logs: Record<string, string | number>[] = [];
  private counter = 0;

  deps: AuthDeps = {
    parentDomain: PARENT,
    loginHost: LOGIN_HOST,
    secretHeader: "x-tunnel-ingress",
    loadSecrets: async () => {
      this.secretLoads++;
      if (this.secretsFail) throw new Error("secrets unavailable");
      return { current: INGRESS_SECRET };
    },
    keys: {
      current: async () => {
        this.keyReads++;
        if (this.keysFail) throw new Error("kvs unavailable");
        return testKeys.current;
      },
      previous: async () => testKeys.previous,
    },
    registry: {
      ownerEmail: OWNER,
      isAllowed: async (email) => {
        this.registryReads++;
        return this.allowed.has(email);
      },
      consumeJti: async (jti, expiresAt) => {
        this.registryReads++;
        this.consumeCalls.push({ jti, expiresAt });
        if (this.consumed.has(jti)) return false;
        this.consumed.add(jti);
        return true;
      },
    },
    identity: this.identity,
    clock: { nowSeconds: () => this.now },
    random: {
      bytes: (length) => {
        this.counter++;
        return createHash("sha512").update(`random-${this.counter}`).digest().subarray(0, length);
      },
    },
    log: (line) => this.logs.push(line),
  };

  handle(event: RequestSpec): Promise<AuthResponse> {
    return handleAuthRequest(request(event), this.deps);
  }

  get untouched(): boolean {
    return (
      this.keyReads === 0 && this.registryReads === 0 && this.identity.exchangeCalls.length === 0
    );
  }
}

export interface RequestSpec {
  path: string;
  rawQueryString?: string;
  query?: Record<string, string>;
  method?: string;
  headers?: Record<string, string | undefined>;
  cookies?: string[];
  trusted?: boolean;
}

export function request(spec: RequestSpec): AuthEvent {
  const query = new URLSearchParams(spec.query).toString();
  const headers: Record<string, string | undefined> = {
    "x-tunnel-ingress": spec.trusted === false ? undefined : INGRESS_SECRET,
    ...spec.headers,
  };
  return {
    rawPath: spec.path,
    rawQueryString: spec.rawQueryString ?? query,
    headers,
    cookies: spec.cookies,
    requestContext: { http: { method: spec.method ?? "GET" } },
  };
}

export function cookiePair(response: AuthResponse, name: string): string | undefined {
  const cookie = response.cookies.find((candidate) => candidate.startsWith(`${name}=`));
  return cookie?.split(";")[0];
}

export function cookieValue(response: AuthResponse, name: string): string {
  return cookiePair(response, name)!.slice(name.length + 1);
}

export function sha256Base64Url(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

/** Logs the Visitor must never find in output: asserted against the whole captured log. */
export function logText(world: World): string {
  return JSON.stringify(world.logs);
}
