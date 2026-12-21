import {
  GetKeyCommand,
  ResourceNotFoundException,
  type GetKeyCommandOutput,
} from "@aws-sdk/client-cloudfront-keyvaluestore";
import {
  ConditionalCheckFailedException,
  GetItemCommand,
  PutItemCommand,
} from "@aws-sdk/client-dynamodb";
import { GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { describe, expect, it, vi } from "vitest";
import { createCognitoIdentity } from "../src/cognito.ts";
import { createDynamoRegistry } from "../src/dynamo-registry.ts";
import { createKvsSigningKeys } from "../src/kvs-signing-keys.ts";
import { createSecretsLoader } from "../src/secrets-manager.ts";

function clock(start = 1_800_000_000) {
  const state = { now: start };
  return { state, clock: { nowSeconds: () => state.now } };
}

describe("DynamoDB registry", () => {
  it("looks the Allow-list entry up with a strongly consistent GetItem", async () => {
    const send = vi.fn().mockResolvedValueOnce({ Item: { pk: { S: "ALLOW#a@example.test" } } });
    send.mockResolvedValueOnce({});
    const registry = createDynamoRegistry({ send }, "table-x", "owner@example.test");

    expect(await registry.isAllowed("a@example.test")).toBe(true);
    expect(await registry.isAllowed("b@example.test")).toBe(false);
    const command = send.mock.calls[0]![0] as GetItemCommand;
    expect(command.input).toEqual({
      TableName: "table-x",
      Key: { pk: { S: "ALLOW#a@example.test" } },
      ConsistentRead: true,
    });
  });

  it("exposes the Owner email", () => {
    expect(createDynamoRegistry({ send: vi.fn() }, "t", "owner@example.test").ownerEmail).toBe(
      "owner@example.test",
    );
  });

  it("consumes a jti with a conditional put carrying the TTL attribute", async () => {
    const send = vi.fn().mockResolvedValue({});
    const registry = createDynamoRegistry({ send }, "table-x", "owner@example.test");

    expect(await registry.consumeJti("jti-1", 1_800_000_180)).toBe(true);
    const command = send.mock.calls[0]![0] as PutItemCommand;
    expect(command.input).toEqual({
      TableName: "table-x",
      Item: { pk: { S: "JTI#jti-1" }, ttl: { N: "1800000180" } },
      ConditionExpression: "attribute_not_exists(pk)",
    });
  });

  it("reports reuse as false and rethrows every other failure", async () => {
    const reused = vi
      .fn()
      .mockRejectedValue(new ConditionalCheckFailedException({ message: "x", $metadata: {} }));
    expect(
      await createDynamoRegistry({ send: reused }, "t", "o@example.test").consumeJti("j", 1),
    ).toBe(false);

    const broken = vi.fn().mockRejectedValue(new Error("throttled"));
    await expect(
      createDynamoRegistry({ send: broken }, "t", "o@example.test").consumeJti("j", 1),
    ).rejects.toThrow("throttled");
  });
});

describe("KeyValueStore signing keys", () => {
  const CURRENT = Buffer.alloc(32, 1);
  const PREVIOUS = Buffer.alloc(32, 2);

  function store(values: Record<string, string | Error>) {
    return vi.fn(async (command: GetKeyCommand) => {
      const value = values[command.input.Key!];
      if (value === undefined) throw new ResourceNotFoundException({ message: "x", $metadata: {} });
      if (value instanceof Error) throw value;
      return { Value: value } as GetKeyCommandOutput;
    });
  }

  it("reads current and previous with GetKey and decodes the base64", async () => {
    const send = store({
      current: CURRENT.toString("base64"),
      previous: PREVIOUS.toString("base64"),
    });
    const keys = createKvsSigningKeys({ send }, "arn:example", clock().clock);

    expect(Buffer.from(await keys.current())).toEqual(CURRENT);
    expect(Buffer.from((await keys.previous())!)).toEqual(PREVIOUS);
    expect(send.mock.calls.map(([command]) => command.input)).toEqual([
      { KvsARN: "arn:example", Key: "current" },
      { KvsARN: "arn:example", Key: "previous" },
    ]);
  });

  it("caches for 60 seconds, then reads again", async () => {
    const send = store({ current: CURRENT.toString("base64") });
    const { clock: fakeClock, state } = clock();
    const keys = createKvsSigningKeys({ send }, "arn:example", fakeClock);

    await keys.current();
    state.now += 59;
    await keys.current();
    expect(send).toHaveBeenCalledTimes(1);
    state.now += 1;
    await keys.current();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("tolerates a missing previous key", async () => {
    const keys = createKvsSigningKeys(
      { send: store({ current: CURRENT.toString("base64") }) },
      "arn:example",
      clock().clock,
    );
    expect(await keys.previous()).toBeUndefined();
  });

  it("fails closed when current cannot be read, and does not cache the failure", async () => {
    const send = store({ current: new Error("kvs down") });
    const keys = createKvsSigningKeys({ send }, "arn:example", clock().clock);
    await expect(keys.current()).rejects.toThrow("kvs down");
    await expect(keys.current()).rejects.toThrow("kvs down");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("fails closed on a missing or short current key", async () => {
    for (const values of [
      {} as Record<string, string>,
      { current: Buffer.alloc(31, 1).toString("base64") },
    ]) {
      const keys = createKvsSigningKeys({ send: store(values) }, "arn:example", clock().clock);
      await expect(keys.current()).rejects.toThrow();
    }
  });

  it("treats an empty, short or non-canonical previous key as absent", async () => {
    const bad = [
      "",
      Buffer.alloc(31, 2).toString("base64"),
      `${PREVIOUS.toString("base64")}\n`,
      "!!!!".repeat(12),
    ];
    for (const previous of bad) {
      const send = store({ current: CURRENT.toString("base64"), previous });
      const keys = createKvsSigningKeys({ send }, "arn:example", clock().clock);
      expect(await keys.previous()).toBeUndefined();
    }
  });

  it("keeps an empty, short or non-canonical current key fatal", async () => {
    const bad = [
      "",
      Buffer.alloc(31, 1).toString("base64"),
      `${CURRENT.toString("base64")}\n`,
      CURRENT.toString("base64url"),
      "!!!!".repeat(12),
    ];
    for (const current of bad) {
      const keys = createKvsSigningKeys({ send: store({ current }) }, "arn:example", clock().clock);
      await expect(keys.current()).rejects.toThrow(/signing key current/);
    }
  });

  it("never puts key material in an error message", async () => {
    const current = Buffer.alloc(16, 9).toString("base64");
    const keys = createKvsSigningKeys({ send: store({ current }) }, "arn:example", clock().clock);
    await expect(keys.current()).rejects.not.toThrow(current);
  });

  it("does not hide a failure to read previous", async () => {
    const send = store({ current: CURRENT.toString("base64"), previous: new Error("kvs down") });
    const keys = createKvsSigningKeys({ send }, "arn:example", clock().clock);
    await expect(keys.previous()).rejects.toThrow("kvs down");
  });
});

describe("Secrets Manager ingress secrets", () => {
  it("reads the JSON secret and caches it for five minutes", async () => {
    const send = vi.fn().mockResolvedValue({ SecretString: '{"current":"c","previous":"p"}' });
    const { clock: fakeClock, state } = clock();
    const load = createSecretsLoader({ send }, "arn:secret", fakeClock);

    expect(await load()).toEqual({ current: "c", previous: "p" });
    state.now += 299;
    await load();
    expect(send).toHaveBeenCalledTimes(1);
    state.now += 1;
    await load();
    expect(send).toHaveBeenCalledTimes(2);
    expect((send.mock.calls[0]![0] as GetSecretValueCommand).input).toEqual({
      SecretId: "arn:secret",
    });
  });
});

describe("Cognito identity provider", () => {
  const ISSUER = "https://issuer.example.test/pool-1";
  const exp = 1_800_003_600;
  const options = {
    domain: "login.example.test",
    clientId: "client-1",
    issuer: ISSUER,
    clock: clock().clock,
  };

  function idToken(claims: Record<string, unknown>): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${encode({ alg: "RS256" })}.${encode(claims)}.signature`;
  }

  function respondingWith(status: number, body: unknown) {
    return vi.fn(async () => new Response(JSON.stringify(body), { status }));
  }

  it("builds an authorization-code PKCE S256 URL for Google", () => {
    const identity = createCognitoIdentity({ ...options, fetch: vi.fn() });
    const url = new URL(
      identity.authorizeUrl({
        state: "s1",
        codeChallenge: "c1",
        redirectUri: "https://auth.t.example.test/callback",
      }),
    );

    expect(url.origin + url.pathname).toBe("https://login.example.test/oauth2/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "client-1",
      redirect_uri: "https://auth.t.example.test/callback",
      scope: "openid email",
      state: "s1",
      code_challenge: "c1",
      code_challenge_method: "S256",
      identity_provider: "Google",
    });
  });

  it("exchanges the code with the PKCE verifier and returns the verified email", async () => {
    const fetch = respondingWith(200, {
      id_token: idToken({
        email: "a@example.test",
        email_verified: true,
        aud: "client-1",
        iss: ISSUER,
        exp,
        token_use: "id",
      }),
    });
    const email = await createCognitoIdentity({ ...options, fetch }).exchange({
      code: "code-1",
      codeVerifier: "verifier-1",
      redirectUri: "https://auth.t.example.test/callback",
    });

    expect(email).toBe("a@example.test");
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://login.example.test/oauth2/token");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["content-type"]).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(Object.fromEntries(new URLSearchParams(init.body as string))).toEqual({
      grant_type: "authorization_code",
      client_id: "client-1",
      code: "code-1",
      code_verifier: "verifier-1",
      redirect_uri: "https://auth.t.example.test/callback",
    });
  });

  it("accepts Cognito's string form of email_verified", async () => {
    const fetch = respondingWith(200, {
      id_token: idToken({
        email: "a@example.test",
        email_verified: "true",
        aud: "client-1",
        iss: ISSUER,
        exp,
        token_use: "id",
      }),
    });
    expect(await createCognitoIdentity({ ...options, fetch }).exchange(exchangeParams)).toBe(
      "a@example.test",
    );
  });

  const good = {
    email: "a@example.test",
    email_verified: true,
    aud: "client-1",
    iss: ISSUER,
    exp,
    token_use: "id",
  };
  const { token_use: _omitted, ...withoutTokenUse } = good;
  const exchangeParams = {
    code: "c",
    codeVerifier: "v",
    redirectUri: "https://auth.t.example.test/callback",
  };

  it.each([
    [
      "unverified email",
      200,
      {
        email: "a@example.test",
        email_verified: false,
        aud: "client-1",
        iss: ISSUER,
        exp,
        token_use: "id",
      },
    ],
    [
      "no email_verified",
      200,
      { email: "a@example.test", aud: "client-1", iss: ISSUER, exp, token_use: "id" },
    ],
    ["no email", 200, { email_verified: true, aud: "client-1", iss: ISSUER, exp, token_use: "id" }],
    ["wrong audience", 200, { ...good, aud: "other" }],
    ["wrong issuer", 200, { ...good, iss: "https://evil.example.test/pool-1" }],
    [
      "no issuer",
      200,
      { email: "a@example.test", email_verified: true, aud: "client-1", exp, token_use: "id" },
    ],
    ["expired", 200, { ...good, exp: 1_800_000_000 }],
    [
      "no exp",
      200,
      { email: "a@example.test", email_verified: true, aud: "client-1", iss: ISSUER },
    ],
    [
      "non-string email",
      200,
      { email: 7, email_verified: true, aud: "client-1", iss: ISSUER, exp, token_use: "id" },
    ],
  ])("returns nothing for %s", async (_label, status, claims) => {
    const fetch = respondingWith(status, { id_token: idToken(claims) });
    expect(
      await createCognitoIdentity({ ...options, fetch }).exchange(exchangeParams),
    ).toBeUndefined();
  });

  it("bounds the token request in time and the response in size", async () => {
    const fetch = respondingWith(200, {
      id_token: idToken(good),
      padding: "x".repeat(200_000),
    });
    expect(
      await createCognitoIdentity({ ...options, fetch }).exchange(exchangeParams),
    ).toBeUndefined();
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns nothing for a rejected code or a response without an ID token", async () => {
    for (const fetch of [
      respondingWith(400, { error: "invalid_grant" }),
      respondingWith(200, {}),
      respondingWith(200, { id_token: "not-a-jwt" }),
    ]) {
      expect(
        await createCognitoIdentity({ ...options, fetch }).exchange(exchangeParams),
      ).toBeUndefined();
    }
  });
});
