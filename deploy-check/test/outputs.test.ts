import { describe, expect, it } from "vitest";
import { outputsToEnvLines, parseStackOutputs } from "../lib/outputs.ts";

describe("parseStackOutputs", () => {
  it("reads the cdk --outputs-file shape", () => {
    const outputs = parseStackOutputs({
      Tunnel: { TunnelDomain: "t.example.test", HomeRegion: "r" },
    });
    expect(outputs).toEqual({ TunnelDomain: "t.example.test", HomeRegion: "r" });
  });

  it("reads the describe-stacks shape", () => {
    const outputs = parseStackOutputs({
      Stacks: [{ Outputs: [{ OutputKey: "TunnelDomain", OutputValue: "t.example.test" }] }],
    });
    expect(outputs).toEqual({ TunnelDomain: "t.example.test" });
  });

  it("refuses anything else", () => {
    expect(() => parseStackOutputs({ nope: 1 })).toThrow(/outputs/);
  });
});

describe("outputsToEnvLines", () => {
  it("maps known outputs to env keys and derives the login host", () => {
    const lines = outputsToEnvLines({
      TunnelDomain: "t.example.test",
      HomeRegion: "example-region-1",
      RegistryTableName: "table",
      IotDataEndpoint: "iot.example.test",
      BridgeFunctionName: "fn",
    });
    expect(lines).toContain("TUNNEL_DOMAIN=t.example.test");
    expect(lines).toContain("LOGIN_HOST=auth.t.example.test");
    expect(lines).toContain("AWS_REGION=example-region-1");
    expect(lines).toContain("REGISTRY_TABLE=table");
    expect(lines).toContain("IOT_ENDPOINT=iot.example.test");
    expect(lines).toContain("BRIDGE_FUNCTION_NAME=fn");
  });

  it("never copies the signing key store ARN or unknown outputs", () => {
    const lines = outputsToEnvLines({ SigningKeyStoreArn: "arn:x", Mystery: "m" });
    expect(lines.join("\n")).not.toMatch(/arn:x|Mystery|=m$/);
  });
});
