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

  it("merges the outputs of every stack in the outputs file", () => {
    const outputs = parseStackOutputs({
      TunnelEdgeCert: { Other: "x" },
      Tunnel: { TunnelDomain: "t.example.test" },
      TunnelEdgeLogs: { AccessLogBucketName: "bucket" },
    });
    expect(outputs).toEqual({
      Other: "x",
      TunnelDomain: "t.example.test",
      AccessLogBucketName: "bucket",
    });
  });

  it("merges every stack of a describe-stacks result", () => {
    const outputs = parseStackOutputs({
      Stacks: [
        { Outputs: [{ OutputKey: "A", OutputValue: "1" }] },
        { Outputs: [{ OutputKey: "B", OutputValue: "2" }] },
      ],
    });
    expect(outputs).toEqual({ A: "1", B: "2" });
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
      AccessLogBucketName: "logs",
      TunnelDistributionId: "dist",
      BridgeLogGroupName: "bg",
      AuthLogGroupName: "ag",
      BridgeFunctionUrl: "https://fn.example.test/",
    });
    expect(lines).toContain("CLOUDFRONT_LOG_BUCKET=logs");
    expect(lines).toContain("TUNNEL_DISTRIBUTION_ID=dist");
    expect(lines).toContain("BRIDGE_LOG_GROUP=bg");
    expect(lines).toContain("AUTH_LOG_GROUP=ag");
    expect(lines).toContain("BRIDGE_FUNCTION_URL=https://fn.example.test/");
    expect(lines).toContain("TUNNEL_DOMAIN=t.example.test");
    expect(lines).toContain("LOGIN_HOST=auth.t.example.test");
    expect(lines).toContain("AWS_REGION=example-region-1");
    expect(lines).toContain("REGISTRY_TABLE=table");
    expect(lines).toContain("IOT_ENDPOINT=iot.example.test");
    expect(lines).toContain("BRIDGE_FUNCTION_NAME=fn");
  });

  it("copies the resource ids the minted Sessions and AWS checks need", () => {
    const lines = outputsToEnvLines({
      SigningKeyStoreArn: "arn:x",
      AlarmTopicArn: "arn:topic",
      UserPoolId: "pool",
      CliAppClientId: "client",
    });
    expect(lines).toEqual([
      "SIGNING_KEY_STORE_ARN=arn:x",
      "ALARM_TOPIC_ARN=arn:topic",
      "USER_POOL_ID=pool",
      "CLI_APP_CLIENT_ID=client",
    ]);
  });

  it("never copies unknown outputs", () => {
    expect(outputsToEnvLines({ Mystery: "m" })).toEqual([]);
  });
});
