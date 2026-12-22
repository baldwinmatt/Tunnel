import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
  return createCtx(env, { yes: true });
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
    const ctx = createCtx(env, { yes: true });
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
