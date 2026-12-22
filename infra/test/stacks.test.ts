import { existsSync, readFileSync } from "node:fs";
import { Template, Match } from "aws-cdk-lib/assertions";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { TunnelApp } from "../lib/app.ts";
import { parseDeployConfig } from "../lib/config.ts";
import { AUTH_ENTRY, SEED_ENTRY } from "../lib/constants.ts";
import { MAX_FUNCTION_BYTES } from "../lib/edge-function.ts";
import { BUNDLED_AWS_SDK } from "../lib/edge-signing-keys.ts";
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
      expect(JSON.stringify(bridgeStatements())).not.toMatch(/dynamodb:(Scan|Query|PutItem|\*)/);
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

    it("sets origin response timeout to 60 s on every custom origin", () => {
      const customOrigins = distributions()
        .flatMap((config) => config.Origins)
        .filter((origin: { CustomOriginConfig?: unknown }) => origin.CustomOriginConfig);
      expect(customOrigins.length).toBeGreaterThan(0);
      for (const origin of customOrigins) {
        expect(origin.CustomOriginConfig.OriginReadTimeout).toBe(60);
        expect(origin.CustomOriginConfig.OriginProtocolPolicy).toBe("https-only");
      }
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

    it("serves shared assets from the pages bucket under /_tunnel/assets/*", () => {
      const tunnelDistribution = distributions().find((config) =>
        config.Aliases.includes("t.example.test"),
      );
      const paths = tunnelDistribution.CacheBehaviors.map(
        (b: { PathPattern: string }) => b.PathPattern,
      );
      expect(paths).toContain("/_tunnel/assets/*");
    });
  });

  describe("Tunnel stack: edge hardening", () => {
    const distributions = () =>
      Object.values(tunnel.findResources("AWS::CloudFront::Distribution")).map(
        (resource) => resource.Properties.DistributionConfig,
      );

    it("has no default root object on the Auth distribution, so / reaches the Auth Lambda", () => {
      const auth = distributions().find((config) => config.Aliases.includes("auth.t.example.test"));
      expect(auth.DefaultRootObject).toBeUndefined();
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

  describe("Tunnel stack: edge Function, signing keys and Auth routing", () => {
    const distribution = (alias: string) =>
      Object.values(tunnel.findResources("AWS::CloudFront::Distribution"))
        .map((resource) => resource.Properties.DistributionConfig)
        .find((config) => config.Aliases.includes(alias));
    const tunnelDistribution = () => distribution("t.example.test");
    const behaviours = (config: { DefaultCacheBehavior: object; CacheBehaviors?: object[] }) =>
      [config.DefaultCacheBehavior, ...(config.CacheBehaviors ?? [])] as Array<{
        PathPattern?: string;
        TargetOriginId: string;
        AllowedMethods: string[];
        FunctionAssociations?: Array<{ EventType: string; FunctionARN: unknown }>;
      }>;
    const originFor = (
      config: { Origins: Array<{ Id: string }> },
      behaviour: { TargetOriginId: string },
    ) =>
      config.Origins.find((origin) => origin.Id === behaviour.TargetOriginId) as {
        DomainName?: unknown;
        OriginCustomHeaders?: Array<{ HeaderName: string; HeaderValue: unknown }>;
        S3OriginConfig?: unknown;
      };
    const functions = () => Object.values(tunnel.findResources("AWS::CloudFront::Function"));
    const functionCode = () =>
      functions()
        .map((fn) => fn.Properties.FunctionCode as string)
        .find((code) => code.includes("tunnel-session-v1"))!;

    it("associates one viewer-request Function with the default and every behaviour", () => {
      tunnel.resourceCountIs("AWS::CloudFront::Function", 2);
      const all = behaviours(tunnelDistribution());
      expect(all.map((b) => b.PathPattern).sort()).toEqual(
        [undefined, "/_tunnel/assets/*", "/_tunnel/grant", "/_tunnel/logout"].sort(),
      );
      const arns = new Set<string>();
      for (const behaviour of all) {
        expect(behaviour.FunctionAssociations).toHaveLength(1);
        expect(behaviour.FunctionAssociations?.[0]?.EventType).toBe("viewer-request");
        arns.add(JSON.stringify(behaviour.FunctionAssociations?.[0]?.FunctionARN));
      }
      expect(arns.size).toBe(1);
    });

    it("creates the Session Function only after the signing keys are seeded", () => {
      const resources = tunnel.toJSON().Resources as Record<
        string,
        { Type: string; DependsOn?: string[] }
      >;
      const idOf = (type: string, pattern: RegExp) =>
        Object.keys(resources).filter((id) => resources[id]?.Type === type && pattern.test(id));
      const [viewerRequest] = idOf("AWS::CloudFront::Function", /^ViewerRequest/);
      const [store] = idOf("AWS::CloudFront::KeyValueStore", /^SigningKeysStore/);
      const [seed] = idOf("AWS::CloudFormation::CustomResource", /^SigningKeysSeed/);
      const dependsOn = resources[viewerRequest!]?.DependsOn ?? [];
      expect(dependsOn).toContain(seed);
      expect(JSON.stringify(resources[seed!])).toContain(store!);
    });

    it("gives the Auth distribution its own header-scrubbing Function without the key store", () => {
      const sessionArn = JSON.stringify(
        behaviours(tunnelDistribution())[0]?.FunctionAssociations?.[0]?.FunctionARN,
      );
      const authBehaviours = behaviours(distribution("auth.t.example.test"));
      expect(authBehaviours).toHaveLength(2);
      for (const behaviour of authBehaviours) {
        expect(behaviour.FunctionAssociations).toHaveLength(1);
        expect(behaviour.FunctionAssociations?.[0]?.EventType).toBe("viewer-request");
        expect(JSON.stringify(behaviour.FunctionAssociations?.[0]?.FunctionARN)).not.toBe(
          sessionArn,
        );
      }
      const scrubber = functions().find(
        (fn) => !fn.Properties.FunctionConfig.KeyValueStoreAssociations,
      );
      expect(scrubber?.Properties.FunctionCode).toContain("not_found");
      expect(functions()).toHaveLength(2);
    });

    it("keeps the public assets path on the pages bucket as its only origin", () => {
      const config = tunnelDistribution();
      const assets = behaviours(config).find((b) => b.PathPattern === "/_tunnel/assets/*")!;
      const origin = originFor(config, assets);
      expect(origin.S3OriginConfig).toBeDefined();
      expect(origin.OriginCustomHeaders).toBeUndefined();
    });

    it.each([
      ["seeding", SEED_ENTRY],
      ["Auth", AUTH_ENTRY],
    ])("bundles the AWS SDK client and SigV4A signer into the %s Lambda", async (_name, entry) => {
      expect(BUNDLED_AWS_SDK.externalModules).toEqual([]);
      const result = await build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        platform: "node",
        target: "node22",
        format: "cjs",
        external: BUNDLED_AWS_SDK.externalModules,
      });
      const output = result.outputFiles[0]?.text ?? "";
      expect(output).not.toMatch(/[=(]\s*require\("@aws-sdk\//);
      expect(output).toContain("AWS4-ECDSA-P256-SHA256");
    });

    it("deploys the real Auth handler with no placeholder and the Cognito values wired", () => {
      const [, fn] = authFunction();
      expect(fn.Properties.Handler).toBe("index.handler");
      expect(JSON.stringify(tunnel.toJSON())).not.toContain("auth not built");
      expect(Object.keys(fn.Properties.Environment.Variables)).toEqual(
        expect.arrayContaining(["COGNITO_DOMAIN", "COGNITO_CLIENT_ID", "COGNITO_ISSUER"]),
      );
    });

    it("exposes the key store ARN for the CLI", () => {
      expect(tunnel.toJSON().Outputs).toHaveProperty("SigningKeyStoreArn");
    });

    const authFunction = () =>
      Object.entries(tunnel.findResources("AWS::Lambda::Function")).find(([, fn]) =>
        Boolean(fn.Properties.Environment?.Variables?.KVS_ARN),
      )!;

    it("runs the Auth Lambda with its environment and a NONE-auth Function URL", () => {
      const [, fn] = authFunction();
      expect(Object.keys(fn.Properties.Environment.Variables)).toEqual(
        expect.arrayContaining([
          "PARENT_DOMAIN",
          "LOGIN_HOST",
          "OWNER_EMAIL",
          "TABLE_NAME",
          "INGRESS_SECRET_ARN",
          "KVS_ARN",
        ]),
      );
      expect(fn.Properties.Environment.Variables.PARENT_DOMAIN).toBe("example.test");
      expect(fn.Properties.Environment.Variables.LOGIN_HOST).toBe("auth.t.example.test");
      expect(fn.Properties.ReservedConcurrentExecutions).toBeUndefined();
      tunnel.resourceCountIs("AWS::Lambda::Url", 2);
    });

    it("lets the Auth Lambda read keys but never write them", () => {
      const [id] = authFunction();
      const roleId = id.replace(/^(\w+?)[A-F0-9]{8}$/, "$1");
      const policies = Object.values(tunnel.findResources("AWS::IAM::Policy")).filter((policy) =>
        JSON.stringify(policy).includes(`${roleId}ServiceRole`),
      );
      const actions = policies.flatMap((policy) =>
        (
          policy.Properties.PolicyDocument.Statement as Array<{ Action: string | string[] }>
        ).flatMap((statement) => [statement.Action].flat()),
      );
      expect(actions).toContain("cloudfront-keyvaluestore:GetKey");
      expect(actions.filter((a) => a.startsWith("cloudfront-keyvaluestore:"))).toEqual([
        "cloudfront-keyvaluestore:GetKey",
      ]);
      expect(actions).toEqual(expect.arrayContaining(["dynamodb:GetItem", "dynamodb:PutItem"]));
      expect(actions.filter((a) => /dynamodb:(Scan|Query|Delete|Update|\*)/.test(a))).toEqual([]);
      expect(actions).toContain("secretsmanager:GetSecretValue");
    });

    it("routes only grant and logout to the Auth Lambda on the Tunnel distribution", () => {
      const config = tunnelDistribution();
      for (const behaviour of behaviours(config)) {
        const origin = originFor(config, behaviour);
        const toAuth = JSON.stringify(origin.DomainName ?? "").includes("AuthFunctionUrl");
        expect(toAuth).toBe(
          behaviour.PathPattern === "/_tunnel/grant" || behaviour.PathPattern === "/_tunnel/logout",
        );
        if (toAuth) expect(behaviour.AllowedMethods).toEqual(["GET", "HEAD"]);
      }
    });

    it("makes the Auth Lambda the default origin of the Auth distribution", () => {
      const config = distribution("auth.t.example.test");
      const [defaultBehaviour] = behaviours(config);
      const origin = originFor(config, defaultBehaviour!);
      expect(JSON.stringify(origin.DomainName)).toContain("AuthFunctionUrl");
      const assets = behaviours(config).find((b) => b.PathPattern === "/_tunnel/assets/*");
      expect(originFor(config, assets!).S3OriginConfig).toBeDefined();
    });

    it("sends the ingress secret header to every Auth Lambda origin", () => {
      for (const alias of ["t.example.test", "auth.t.example.test"]) {
        const config = distribution(alias);
        const authOrigins = config.Origins.filter((origin: { DomainName: unknown }) =>
          JSON.stringify(origin.DomainName).includes("AuthFunctionUrl"),
        );
        expect(authOrigins.length).toBeGreaterThan(0);
        for (const origin of authOrigins) {
          const header = origin.OriginCustomHeaders.find(
            (entry: { HeaderName: string }) => entry.HeaderName === "x-tunnel-ingress",
          );
          expect(JSON.stringify(header.HeaderValue)).toContain("{{resolve:secretsmanager:");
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

    describe("lifecycle rule", () => {
      const lifecycleFunction = () => {
        const found = Object.entries(tunnel.findResources("AWS::Lambda::Function")).filter(([id]) =>
          id.startsWith("Lifecycle"),
        );
        expect(found).toHaveLength(1);
        return found[0]!;
      };
      const rule = () => Object.values(tunnel.findResources("AWS::IoT::TopicRule"))[0]!;

      it("invokes the lifecycle function for client disconnects, and only those", () => {
        tunnel.resourceCountIs("AWS::IoT::TopicRule", 1);
        const payload = rule().Properties.TopicRulePayload;
        expect(payload.Sql).toBe("SELECT * FROM '$aws/events/presence/disconnected/+'");
        expect(payload.RuleDisabled).toBeFalsy();
        const [logicalId] = lifecycleFunction();
        expect(payload.Actions).toEqual([
          { Lambda: { FunctionArn: { "Fn::GetAtt": [logicalId, "Arn"] } } },
        ]);
      });

      it("lets only the IoT service and only this rule invoke it", () => {
        const [logicalId] = lifecycleFunction();
        const permissions = Object.values(tunnel.findResources("AWS::Lambda::Permission")).filter(
          (permission) => JSON.stringify(permission.Properties.FunctionName).includes(logicalId),
        );
        expect(permissions).toHaveLength(1);
        const { Action, Principal, SourceArn, SourceAccount } = permissions[0]!.Properties;
        expect(Action).toBe("lambda:InvokeFunction");
        expect(Principal).toBe("iot.amazonaws.com");
        expect(JSON.stringify(SourceArn)).toMatch(/LifecycleRule/);
        expect(SourceAccount).toBeDefined();
      });

      it("may only UpdateItem on the registry table", () => {
        const roleId = Object.keys(tunnel.findResources("AWS::IAM::Role")).find((id) =>
          id.startsWith("LifecycleServiceRole"),
        );
        expect(roleId).toBeDefined();
        const policies = Object.values(tunnel.findResources("AWS::IAM::Policy")).filter((policy) =>
          JSON.stringify(policy.Properties.Roles).includes(roleId!),
        );
        const statements = policies.flatMap((policy) => policy.Properties.PolicyDocument.Statement);
        expect(statements).toEqual([
          {
            Action: "dynamodb:UpdateItem",
            Effect: "Allow",
            Resource: { "Fn::GetAtt": [expect.stringMatching(/^Registry/), "Arn"] },
          },
        ]);
      });

      it("gets only the table name, has a short timeout and modest reserved concurrency", () => {
        const [, resource] = lifecycleFunction();
        const properties = resource.Properties;
        expect(Object.keys(properties.Environment.Variables)).toEqual(["TABLE_NAME"]);
        expect(properties.Timeout).toBeLessThanOrEqual(10);
        expect(properties.ReservedConcurrentExecutions).toBeGreaterThanOrEqual(1);
        expect(properties.ReservedConcurrentExecutions).toBeLessThanOrEqual(10);
      });

      it("has no dead-letter queue: the lease expiry is the backstop", () => {
        const [, resource] = lifecycleFunction();
        expect(resource.Properties.DeadLetterConfig).toBeUndefined();
        tunnel.resourceCountIs("AWS::SQS::Queue", 0);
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
