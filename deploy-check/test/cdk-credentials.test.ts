import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { cdkEnvironment } from "../lib/cdk-credentials.ts";
import { redact } from "../lib/redact.ts";

const KEY_ID = "ASIAEXAMPLEEXAMPLE12";
const SECRET_KEY = "example-secret-access-key-0123456789";
const TOKEN = "example-session-token-0123456789-abcdefghij";
const exported = JSON.stringify({
  Version: 1,
  AccessKeyId: KEY_ID,
  SecretAccessKey: SECRET_KEY,
  SessionToken: TOKEN,
  Expiration: "2030-01-01T00:00:00Z",
});
const ambient = { AWS_REGION: "example-region-1", AWS_PROFILE: "example-profile" };

describe("cdkEnvironment", () => {
  it("puts the exported credentials in the CDK environment and drops the profile", async () => {
    const result = await cdkEnvironment(ambient, async () => ({ code: 0, stdout: exported }));
    expect(result.env).toMatchObject({
      AWS_REGION: "example-region-1",
      AWS_ACCESS_KEY_ID: KEY_ID,
      AWS_SECRET_ACCESS_KEY: SECRET_KEY,
      AWS_SESSION_TOKEN: TOKEN,
    });
    expect(result.env["AWS_PROFILE"]).toBeUndefined();
    expect(result.notice).toBeUndefined();
  });

  it("leaves the ambient environment, which every other child uses, without credentials", async () => {
    await cdkEnvironment(ambient, async () => ({ code: 0, stdout: exported }));
    expect(ambient).toEqual({ AWS_REGION: "example-region-1", AWS_PROFILE: "example-profile" });
  });

  it("does not hand the dropped profile to the child through the inherited environment", async () => {
    const { env } = await cdkEnvironment(ambient, async () => ({ code: 0, stdout: exported }));
    const child = spawnSync("node", ["-p", "String(process.env.AWS_PROFILE)"], {
      env: { ...process.env, AWS_PROFILE: "inherited-profile", ...env },
      encoding: "utf8",
    });
    expect(child.stdout.trim()).toBe("undefined");
  });

  it("lists every exported value for redaction, so no logged line can carry one", async () => {
    const { secrets } = await cdkEnvironment(ambient, async () => ({ code: 0, stdout: exported }));
    const line = `failed with ${KEY_ID} ${SECRET_KEY} ${TOKEN}`;
    const shown = redact(line, secrets);
    for (const value of [KEY_ID, SECRET_KEY, TOKEN]) expect(shown).not.toContain(value);
  });

  it("works without a session token", async () => {
    const { env, secrets } = await cdkEnvironment(ambient, async () => ({
      code: 0,
      stdout: JSON.stringify({ AccessKeyId: KEY_ID, SecretAccessKey: SECRET_KEY }),
    }));
    expect(env["AWS_SESSION_TOKEN"]).toBeUndefined();
    expect(secrets).toEqual([KEY_ID, SECRET_KEY]);
  });

  it("does not export when no profile is set", async () => {
    let asked = false;
    const result = await cdkEnvironment({ AWS_REGION: "example-region-1" }, async () => {
      asked = true;
      return { code: 0, stdout: exported };
    });
    expect(asked).toBe(false);
    expect(result).toEqual({ env: { AWS_REGION: "example-region-1" }, secrets: [] });
  });

  it.each([
    ["the export fails", { code: 255, stdout: "" }],
    ["the output is not JSON", { code: 0, stdout: `oops ${SECRET_KEY}` }],
    ["the output has no key", { code: 0, stdout: "{}" }],
  ])("falls back to the ambient environment and prints no value when %s", async (_name, reply) => {
    const result = await cdkEnvironment(ambient, async () => reply);
    expect(result.env).toBe(ambient);
    expect(result.secrets).toEqual([]);
    expect(result.notice).toMatch(/cdk uses the profile directly/);
    expect(result.notice).not.toContain(SECRET_KEY);
  });
});
