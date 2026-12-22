import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyToken } from "../../lambdas/auth/src/tokens.ts";
import { redact } from "../lib/redact.ts";
import { createCtx } from "../lib/ctx.ts";
import type { DeployEnv } from "../lib/envfile.ts";

const HELD_MESSAGE =
  "tunnel: deploycheck is already online elsewhere (state ready, lease expires in 80 s)";

let dir: string;
let heldCli: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ctx-test-"));
  heldCli = join(dir, "tunnel");
  writeFileSync(heldCli, `#!/bin/sh\necho "${HELD_MESSAGE}" >&2\nexit 1\n`);
  chmodSync(heldCli, 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function ctxFor(tunnelBin: string) {
  const env = { tunnelBin, tunnelName: "deploycheck", fixturePort: 0 } as DeployEnv;
  return createCtx(env);
}

describe("serving", () => {
  it("fails with the CLI's own lease message first, then the remedy", async () => {
    const ctx = ctxFor(heldCli);
    try {
      await expect(ctx.serving()).rejects.toThrow(
        `${HELD_MESSAGE} (stop the other CLI or wait for the lease to expire)`,
      );
    } finally {
      await ctx.dispose();
    }
  });

  it("releases the fixture port after a failed start once the run is disposed", async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const env = { tunnelBin: heldCli, tunnelName: "deploycheck", fixturePort: port } as DeployEnv;
    const ctx = createCtx(env);
    await expect(ctx.serving()).rejects.toThrow();
    await ctx.dispose();

    const again = createServer();
    await new Promise<void>((resolve, reject) => {
      again.once("error", reject);
      again.listen(port, "127.0.0.1", resolve);
    });
    again.close();
  });
});

describe("minted Sessions", () => {
  const KEY = Buffer.alloc(32, 9);
  const keyValue = KEY.toString("base64");
  let bin: string;
  let argvLog: string;

  beforeAll(() => {
    bin = mkdtempSync(join(tmpdir(), "ctx-aws-"));
    argvLog = join(bin, "argv");
    writeFileSync(
      join(bin, "aws"),
      `#!/bin/sh\necho "$@" >> "${argvLog}"\necho '{"Key":"current","Value":"${keyValue}"}'\n`,
    );
    chmodSync(join(bin, "aws"), 0o755);
  });
  afterAll(() => rmSync(bin, { recursive: true, force: true }));

  function mintingCtx() {
    const env = {
      tunnelBin: "tunnel",
      tunnelName: "deploycheck",
      tunnelHost: "deploycheck.t.example.test",
      awsRegion: "example-region-1",
      signingKeyStoreArn: "arn:aws:cloudfront::123456789012:key-value-store/example",
      ownerEmail: "owner@example.test",
      visitorEmail: "visitor@example.test",
      ownerSession: "minted",
      visitorSession: "minted",
    } as unknown as DeployEnv;
    process.env["PATH"] = `${bin}:${process.env["PATH"]}`;
    return createCtx(env);
  }
  const verify = (token: string) =>
    verifyToken("session", token, [KEY], Math.floor(Date.now() / 1000));

  it("signs per identity and host with the store's key, reading the store once", async () => {
    const ctx = mintingCtx();
    const owner = (await ctx.session("owner"))!;
    const visitor = (await ctx.session("visitor"))!;
    const sibling = (await ctx.session("owner", "other.t.example.test"))!;
    expect(verify(owner)).toMatchObject({
      e: "owner@example.test",
      h: "deploycheck.t.example.test",
    });
    expect(verify(visitor)).toMatchObject({ e: "visitor@example.test" });
    expect(verify(sibling)).toMatchObject({ h: "other.t.example.test" });
    expect(await ctx.session("owner")).toBe(owner);
    expect(await ctx.session("stranger")).toBeUndefined();
    expect(readFileSync(argvLog, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("keeps the key and every token out of argv, and registers them all for redaction", async () => {
    const ctx = mintingCtx();
    const session = (await ctx.session("owner"))!;
    const grant = await ctx.grant("deploycheck.t.example.test");
    const argv = readFileSync(argvLog, "utf8");
    for (const secret of [keyValue, session, grant.token, grant.nonce]) {
      expect(argv).not.toContain(secret);
      expect(ctx.secrets).toContain(secret);
    }
    expect(ctx.secrets).toContain(KEY.toString("base64url"));
    const leaked = `failed with ${session} and ${grant.token} nonce ${grant.nonce} key ${keyValue}`;
    expect(redact(leaked, ctx.secrets)).toBe(
      "failed with [redacted] and [redacted] nonce [redacted] key [redacted]",
    );
  });

  it("re-reads the key after forgetSessions, as after a revoke", async () => {
    const ctx = mintingCtx();
    await ctx.session("owner");
    ctx.forgetSessions();
    await ctx.session("owner");
    expect(readFileSync(argvLog, "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(2);
  });

  it("never echoes the store's output in the error when the read fails", async () => {
    const failing = mkdtempSync(join(tmpdir(), "ctx-aws-fail-"));
    writeFileSync(
      join(failing, "aws"),
      `#!/bin/sh\necho 'Value ${keyValue}'\necho 'AccessDenied' >&2\nexit 1\n`,
    );
    chmodSync(join(failing, "aws"), 0o755);
    const ctx = mintingCtx();
    process.env["PATH"] = `${failing}:${process.env["PATH"]}`;
    const failure = await ctx
      .session("owner", "fresh.t.example.test")
      .catch((error: Error) => error);
    rmSync(failing, { recursive: true, force: true });
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/AccessDenied/);
    expect((failure as Error).message).not.toContain(keyValue);
  });
});
