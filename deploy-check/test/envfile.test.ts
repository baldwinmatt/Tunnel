import { describe, expect, it } from "vitest";
import { findPlaceholders, loadDeployEnv, parseEnvFile } from "../lib/envfile.ts";

describe("parseEnvFile", () => {
  it("reads KEY=VALUE lines, skipping comments and blanks, and strips quotes", () => {
    const env = parseEnvFile(`# comment\n\nA=1\nB="two words"\nC='x'\nD=\nexport E=5\n`);
    expect(env).toEqual({ A: "1", B: "two words", C: "x", D: "", E: "5" });
  });

  it("keeps = inside a value", () => {
    expect(parseEnvFile("K=a=b==")).toEqual({ K: "a=b==" });
  });
});

const complete = {
  TUNNEL_DOMAIN: "t.example.test",
  LOGIN_HOST: "auth.t.example.test",
  AWS_REGION: "example-region-1",
  TUNNEL_NAME: "deploycheck",
};

describe("loadDeployEnv", () => {
  it("names every missing required key at once", () => {
    expect(() => loadDeployEnv({ TUNNEL_DOMAIN: "t.example.test" })).toThrow(
      /LOGIN_HOST.*AWS_REGION.*TUNNEL_NAME/s,
    );
  });

  it("applies defaults and exposes optional keys as undefined when blank", () => {
    const env = loadDeployEnv({ ...complete, SESSION_COOKIE: "" });
    expect(env.tunnelBin).toBe("target/release/tunnel");
    expect(env.fixturePort).toBe(18080);
    expect(env.sessionCookie).toBeUndefined();
    expect(env.tunnelHost).toBe("deploycheck.t.example.test");
    expect(env.bridgeReservedConcurrency).toBe(50);
  });

  it("rejects a non-numeric port", () => {
    expect(() => loadDeployEnv({ ...complete, FIXTURE_PORT: "http" })).toThrow(/FIXTURE_PORT/);
  });

  it("rejects a name that cannot be a DNS label", () => {
    expect(() => loadDeployEnv({ ...complete, TUNNEL_NAME: "Bad_Name" })).toThrow(/TUNNEL_NAME/);
  });
});

describe("findPlaceholders", () => {
  it("flags values still on the example domain", () => {
    expect(findPlaceholders(complete)).toEqual(["TUNNEL_DOMAIN", "LOGIN_HOST", "AWS_REGION"]);
  });

  it("does not mistake a real value that merely contains the word", () => {
    expect(findPlaceholders({ TUNNEL_NAME: "examples", NOTE: "counterexample-run" })).toEqual([]);
  });

  it("flags the example host and region shapes", () => {
    expect(
      findPlaceholders({
        A: "visitor@example.test",
        B: "https://example-function-url.lambda-url.example-region-1.on.aws/",
        C: "example-profile",
      }),
    ).toEqual(["A", "B", "C"]);
  });

  it("is empty once the Owner has filled real values", () => {
    expect(findPlaceholders({ TUNNEL_DOMAIN: "t.mine.invalid", AWS_REGION: "r-1" })).toEqual([]);
  });
});
