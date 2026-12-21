import { existsSync, readFileSync } from "node:fs";
import { Template, Match } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { TunnelApp } from "../lib/app.ts";
import { parseDeployConfig } from "../lib/config.ts";
import { OFFLINE_ACCOUNT } from "../lib/offline.ts";

const exampleConfig = parseDeployConfig(
  JSON.parse(readFileSync(new URL("../../deploy.config.example.json", import.meta.url), "utf8")),
  {},
);

function synth(overrides: Partial<typeof exampleConfig> = {}) {
  const app = new TunnelApp(
    { ...exampleConfig, ...overrides },
    { offline: true, skipBundling: true },
  );
  return {
    app,
    edge: Template.fromStack(app.edgeStack),
    tunnel: Template.fromStack(app.tunnelStack),
  };
}

describe("stack skeleton", () => {
  const { app, edge, tunnel } = synth();

  it("refuses a non-offline build without allowInsecureStub", () => {
    expect(
      () =>
        new TunnelApp(
          { ...exampleConfig, parentDomain: "example.invalid", parentZoneName: "example.invalid" },
          { offline: false, skipBundling: true },
        ),
    ).toThrow(/INSECURE STUB/);
  });

  it("has the two named stacks with termination protection", () => {
    expect(app.edgeStack.stackName).toBe("TunnelEdgeCert");
    expect(app.tunnelStack.stackName).toBe("Tunnel");
    expect(app.edgeStack.terminationProtection).toBe(true);
    expect(app.tunnelStack.terminationProtection).toBe(true);
  });

  it("places the certificate stack in us-east-1 and Tunnel in the home region", () => {
    expect(app.edgeStack.region).toBe("us-east-1");
    expect(app.tunnelStack.region).toBe(exampleConfig.homeRegion);
  });

  describe("edge certificate stack", () => {
    it("creates the hosted zone for t.<parent-domain>", () => {
      edge.hasResourceProperties("AWS::Route53::HostedZone", { Name: "t.example.test." });
    });

    it("delegates the zone from the parent zone with an NS record", () => {
      edge.hasResourceProperties("AWS::Route53::RecordSet", {
        Type: "NS",
        Name: "t.example.test.",
        HostedZoneId: Match.anyValue(),
      });
    });

    it("allows only Amazon to issue via a CAA record", () => {
      edge.hasResourceProperties("AWS::Route53::RecordSet", {
        Type: "CAA",
        Name: "t.example.test.",
        ResourceRecords: Match.arrayWith(['0 issue "amazon.com"']),
      });
    });

    it("issues one DNS-validated certificate for the wildcard and the apex", () => {
      edge.resourceCountIs("AWS::CertificateManager::Certificate", 1);
      edge.hasResourceProperties("AWS::CertificateManager::Certificate", {
        DomainName: "*.t.example.test",
        SubjectAlternativeNames: ["t.example.test"],
        ValidationMethod: "DNS",
      });
    });

    it("validates only after the delegation record exists", () => {
      const certificates = edge.findResources("AWS::CertificateManager::Certificate");
      const delegationIds = Object.keys(edge.findResources("AWS::Route53::RecordSet")).filter(
        (id) => edge.toJSON().Resources[id].Properties.Type === "NS",
      );
      const dependsOn = Object.values(certificates)[0]?.DependsOn ?? [];
      expect(delegationIds.some((id) => dependsOn.includes(id))).toBe(true);
    });
  });

  describe("Tunnel stack: registry", () => {
    it("is on-demand, point-in-time recoverable, retained, with a TTL attribute", () => {
      tunnel.hasResource("AWS::DynamoDB::Table", {
        Properties: {
          BillingMode: "PAY_PER_REQUEST",
          KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
          AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }],
          PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
          TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
        },
        DeletionPolicy: "Retain",
        UpdateReplacePolicy: "Retain",
      });
      tunnel.hasResourceProperties("AWS::DynamoDB::Table", { DeletionProtectionEnabled: true });
    });
  });

  describe("Tunnel stack: bridge", () => {
    it("has a public Function URL that streams responses", () => {
      tunnel.hasResourceProperties("AWS::Lambda::Url", {
        AuthType: "NONE",
        InvokeMode: "RESPONSE_STREAM",
      });
    });

    it("reserves the configured concurrency", () => {
      tunnel.hasResourceProperties("AWS::Lambda::Function", {
        ReservedConcurrentExecutions: 50,
      });
      const custom = synth({ bridgeReservedConcurrency: 77 }).tunnel;
      custom.hasResourceProperties("AWS::Lambda::Function", {
        ReservedConcurrentExecutions: 77,
      });
    });

    it("retains logs for 14 days", () => {
      tunnel.hasResourceProperties("AWS::Logs::LogGroup", { RetentionInDays: 14 });
    });

    function bridgeStatements(): Array<{ Action: string | string[]; Resource: unknown }> {
      const roles = tunnel.findResources("AWS::IAM::Policy");
      return Object.values(roles)
        .filter((policy) => JSON.stringify(policy).includes("BridgeServiceRole"))
        .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
    }
    const actionsOf = (statement: { Action: string | string[] }) => [statement.Action].flat();

    it("keeps the ingress secret in Secrets Manager, never in the template", () => {
      tunnel.resourceCountIs("AWS::SecretsManager::Secret", 1);
      expect(JSON.stringify(tunnel.toJSON())).toContain("{{resolve:secretsmanager:");
    });

    it("seeds the secret with only `current`, never an empty `previous`", () => {
      const secret = Object.values(tunnel.findResources("AWS::SecretsManager::Secret"))[0];
      const generate = secret?.Properties.GenerateSecretString;
      expect(generate.GenerateStringKey).toBe("current");
      expect(JSON.parse(generate.SecretStringTemplate)).not.toHaveProperty("previous");
    });

    it("pins the dynamic reference to ingressSecretVersion when configured", () => {
      const pinned = synth({ ingressSecretVersion: "v2" }).tunnel;
      expect(JSON.stringify(pinned.toJSON())).toContain(":SecretString:current::v2}}");
      expect(JSON.stringify(tunnel.toJSON())).toContain(":SecretString:current::}}");
    });

    it("gives the bridge GetItem and BatchGetItem on the table and nothing broader", () => {
      const dynamo = bridgeStatements().filter((s) =>
        actionsOf(s).some((a) => a.startsWith("dynamodb:")),
      );
      const actions = dynamo.flatMap(actionsOf).sort();
      expect(actions).toEqual(["dynamodb:BatchGetItem", "dynamodb:GetItem"]);
      expect(JSON.stringify(tunnel.toJSON())).not.toMatch(/dynamodb:(Scan|Query|PutItem|\*)/);
    });

    it("passes OWNER_EMAIL to the bridge", () => {
      tunnel.hasResourceProperties("AWS::Lambda::Function", {
        Environment: { Variables: Match.objectLike({ OWNER_EMAIL: "owner@example.test" }) },
      });
    });

    it("generates a `current` secret of at least 32 characters", () => {
      const secret = Object.values(tunnel.findResources("AWS::SecretsManager::Secret"))[0];
      expect(secret?.Properties.GenerateSecretString.PasswordLength).toBeGreaterThanOrEqual(32);
    });

    it("lets the bridge read the ingress secret value", () => {
      expect(bridgeStatements().flatMap(actionsOf)).toContain("secretsmanager:GetSecretValue");
    });

    it("ships every page object the bridge reads, at the bucket root", () => {
      for (const name of [
        "nothing-serving.html",
        "no-access.html",
        "busy.html",
        "timeout.html",
        "update-cli.html",
        "error.html",
      ]) {
        expect(existsSync(new URL(`../../pages/${name}`, import.meta.url))).toBe(true);
      }
    });

    it("gives the bridge s3:GetObject only on the pages bucket", () => {
      const s3Actions = bridgeStatements()
        .flatMap(actionsOf)
        .filter((a) => a.startsWith("s3:"));
      expect(s3Actions).toEqual(["s3:GetObject"]);
    });

    it("lets the bridge publish requests and read responses, the inverse of the CLI", () => {
      const iotStatements = bridgeStatements().filter((s) =>
        actionsOf(s).some((a) => a.startsWith("iot:")),
      );
      const text = JSON.stringify(iotStatements);
      expect(text).toContain("client/br_*");
      const byAction = (action: string) =>
        JSON.stringify(iotStatements.filter((s) => actionsOf(s).includes(action)));
      expect(byAction("iot:Publish")).toContain("topic/t/v1/*/g/*/req");
      expect(byAction("iot:Subscribe")).toContain("topicfilter/t/v1/*/s/*");
      expect(byAction("iot:Receive")).toContain("topic/t/v1/*/s/*");
      expect(byAction("iot:Publish")).not.toContain("/s/*");
    });
  });

  describe("Tunnel stack: distributions", () => {
    const distributions = () =>
      Object.values(tunnel.findResources("AWS::CloudFront::Distribution")).map(
        (resource) => resource.Properties.DistributionConfig,
      );

    it("has a Tunnel distribution and an Auth distribution with the right alternate names", () => {
      const aliases = distributions().map((config) => [...config.Aliases].sort());
      expect(aliases).toContainEqual(["*.t.example.test", "t.example.test"]);
      expect(aliases).toContainEqual(["auth.t.example.test"]);
      expect(aliases).toHaveLength(2);
    });

    it("redirects to HTTPS, requires TLS 1.2 and enables HTTP/3", () => {
      for (const config of distributions()) {
        expect(config.HttpVersion).toBe("http2and3");
        expect(config.ViewerCertificate.MinimumProtocolVersion).toMatch(/^TLSv1\.2_/);
        expect(config.DefaultCacheBehavior.ViewerProtocolPolicy).toBe("redirect-to-https");
      }
    });

    it("disables caching with the managed CachingDisabled policy on every behaviour", () => {
      const cachingDisabled = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
      for (const config of distributions()) {
        const behaviours = [config.DefaultCacheBehavior, ...(config.CacheBehaviors ?? [])];
        for (const behaviour of behaviours) {
          expect(behaviour.CachePolicyId).toBe(cachingDisabled);
        }
      }
    });

    it("sets origin response timeout to 60 s on the bridge origin", () => {
      const tunnelDistribution = distributions().find((config) =>
        config.Aliases.includes("t.example.test"),
      );
      const bridgeOrigin = tunnelDistribution.Origins.find(
        (origin: { CustomOriginConfig?: unknown }) => origin.CustomOriginConfig,
      );
      expect(bridgeOrigin.CustomOriginConfig.OriginReadTimeout).toBe(60);
      expect(bridgeOrigin.CustomOriginConfig.OriginProtocolPolicy).toBe("https-only");
    });

    it("sends the ingress secret as an origin custom header, not as a plaintext value", () => {
      const tunnelDistribution = distributions().find((config) =>
        config.Aliases.includes("t.example.test"),
      );
      const bridgeOrigin = tunnelDistribution.Origins.find(
        (origin: { CustomOriginConfig?: unknown }) => origin.CustomOriginConfig,
      );
      const header = bridgeOrigin.OriginCustomHeaders.find(
        (entry: { HeaderName: string }) => entry.HeaderName === "x-tunnel-ingress",
      );
      expect(JSON.stringify(header.HeaderValue)).toContain("{{resolve:secretsmanager:");
    });

    it("zeroes the error-caching TTL", () => {
      for (const config of distributions()) {
        const rules = config.CustomErrorResponses ?? [];
        expect(rules.length).toBeGreaterThan(0);
        for (const rule of rules) {
          expect(rule.ErrorCachingMinTTL).toBe(0);
          expect(rule.ResponsePagePath).toBeUndefined();
        }
      }
    });

    it("attaches the viewer-request stub to the Tunnel default behaviour only", () => {
      tunnel.hasResourceProperties("AWS::CloudFront::Function", {
        FunctionConfig: { Runtime: "cloudfront-js-2.0" },
      });
      const tunnelDistribution = distributions().find((config) =>
        config.Aliases.includes("t.example.test"),
      );
      expect(tunnelDistribution.DefaultCacheBehavior.FunctionAssociations).toHaveLength(1);
      expect(tunnelDistribution.DefaultCacheBehavior.FunctionAssociations[0].EventType).toBe(
        "viewer-request",
      );
    });

    it("serves shared assets from the pages bucket under /_tunnel/assets/*", () => {
      const tunnelDistribution = distributions().find((config) =>
        config.Aliases.includes("t.example.test"),
      );
      expect(
        tunnelDistribution.CacheBehaviors.map((b: { PathPattern: string }) => b.PathPattern),
      ).toEqual(["/_tunnel/assets/*"]);
    });
  });

  describe("Tunnel stack: edge hardening", () => {
    const distributions = () =>
      Object.values(tunnel.findResources("AWS::CloudFront::Distribution")).map(
        (resource) => resource.Properties.DistributionConfig,
      );

    it("serves index.html at the Auth distribution root", () => {
      const auth = distributions().find((config) => config.Aliases.includes("auth.t.example.test"));
      expect(auth.DefaultRootObject).toBe("index.html");
    });

    it("sends HSTS and nosniff on every behaviour of both distributions", () => {
      tunnel.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
        ResponseHeadersPolicyConfig: Match.objectLike({
          SecurityHeadersConfig: Match.objectLike({
            StrictTransportSecurity: Match.objectLike({ Override: true, IncludeSubdomains: true }),
            ContentTypeOptions: { Override: true },
          }),
        }),
      });
      for (const config of distributions()) {
        for (const behaviour of [config.DefaultCacheBehavior, ...(config.CacheBehaviors ?? [])]) {
          expect(behaviour.ResponseHeadersPolicyId).toBeDefined();
        }
      }
    });

    it("runs the stub on the default behaviour, overwriting identity headers", () => {
      const tunnelDistribution = distributions().find((config) =>
        config.Aliases.includes("t.example.test"),
      );
      const stubRef = tunnelDistribution.DefaultCacheBehavior.FunctionAssociations[0].FunctionARN;
      const [stubId] = Object.entries(tunnel.findResources("AWS::CloudFront::Function")).find(
        ([id]) => JSON.stringify(stubRef).includes(id),
      )!;
      const code = tunnel.toJSON().Resources[stubId].Properties.FunctionCode as string;
      expect(code).toContain('delete request.headers["x-tunnel-user"]');
      expect(code).toContain('delete request.headers["x-tunnel-host"]');
      expect(code).toContain('request.headers["x-tunnel-user"] = ');
      expect(code).toContain('request.headers["x-tunnel-host"] = ');
    });

    it("reads the pages bucket only through OAC and never allows a wildcard principal", () => {
      for (const config of distributions()) {
        const origins = config.Origins.filter(
          (o: { S3OriginConfig?: unknown }) => o.S3OriginConfig,
        );
        expect(origins.length).toBeGreaterThan(0);
        for (const origin of origins) expect(origin.OriginAccessControlId).toBeDefined();
      }
      const policies = Object.values(tunnel.findResources("AWS::S3::BucketPolicy"));
      for (const policy of policies) {
        for (const statement of policy.Properties.PolicyDocument.Statement) {
          if (statement.Effect !== "Allow") continue;
          expect(JSON.stringify(statement.Principal)).not.toMatch(/"\*"/);
        }
      }
    });
  });

  describe("Tunnel stack: pages bucket and DNS", () => {
    it("is private, encrypted and TLS-only", () => {
      tunnel.hasResourceProperties("AWS::S3::Bucket", {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
      });
      tunnel.hasResourceProperties("AWS::S3::BucketPolicy", {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({ Condition: { Bool: { "aws:SecureTransport": "false" } } }),
          ]),
        },
      });
    });

    it("aliases the wildcard, the apex and auth over A and AAAA", () => {
      for (const type of ["A", "AAAA"]) {
        for (const name of ["*.t.example.test.", "t.example.test.", "auth.t.example.test."]) {
          tunnel.hasResourceProperties("AWS::Route53::RecordSet", { Type: type, Name: name });
        }
      }
    });
  });

  describe("Tunnel stack: IoT", () => {
    it("splits CLI permissions by direction", () => {
      tunnel.resourceCountIs("AWS::IoT::Policy", 1);
      const policy = Object.values(tunnel.findResources("AWS::IoT::Policy"))[0];
      const statements = policy?.Properties.PolicyDocument.Statement as Array<{
        Action: string | string[];
        Resource: string;
      }>;
      const resourcesFor = (action: string) =>
        statements
          .filter((statement) => [statement.Action].flat().includes(action))
          .map((statement) => JSON.stringify(statement.Resource));
      expect(resourcesFor("iot:Connect").join()).toContain("client/*-*");
      expect(resourcesFor("iot:Publish").join()).toContain("topic/t/v1/*/s/*");
      expect(resourcesFor("iot:Publish").join()).not.toContain("/req");
      expect(resourcesFor("iot:Receive").join()).toContain("topic/t/v1/*/g/*/req");
      expect(resourcesFor("iot:Subscribe").join()).toContain("topicfilter/t/v1/*/g/*/req");
      expect(JSON.stringify(policy)).not.toMatch(/"iot:\*"/);
    });

    it("scopes the lifecycle rule role trust to this account and its rules", () => {
      tunnel.hasResourceProperties("AWS::IAM::Role", {
        AssumeRolePolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Principal: { Service: "iot.amazonaws.com" },
              Condition: {
                StringEquals: { "aws:SourceAccount": Match.anyValue() },
                ArnLike: { "aws:SourceArn": Match.anyValue() },
              },
            }),
          ]),
        },
      });
    });

    it("has a disabled lifecycle-event rule placeholder", () => {
      tunnel.hasResourceProperties("AWS::IoT::TopicRule", {
        TopicRulePayload: Match.objectLike({ RuleDisabled: true }),
      });
    });
  });

  describe("Tunnel stack: outputs", () => {
    it("exposes what tunnel init reads, with no export names", () => {
      const outputs = tunnel.toJSON().Outputs as Record<string, { Export?: unknown }>;
      for (const name of [
        "TunnelDomain",
        "HomeRegion",
        "IotDataEndpoint",
        "RegistryTableName",
        "SchemaVersion",
      ]) {
        expect(outputs).toHaveProperty(name);
        expect(outputs[name]?.Export).toBeUndefined();
      }
    });
  });

  describe("synthesized output", () => {
    it("contains no personal values beyond the example placeholders", () => {
      const text = JSON.stringify([edge.toJSON(), tunnel.toJSON()]);
      const emails = text.match(/[\w.+-]+@[\w.-]+/g) ?? [];
      expect(emails.filter((email) => !email.endsWith("@example.test"))).toEqual([]);
      const accounts = (text.match(/\b\d{12}\b/g) ?? []).filter((id) => id !== OFFLINE_ACCOUNT);
      expect(accounts).toEqual([]);
    });
  });
});
