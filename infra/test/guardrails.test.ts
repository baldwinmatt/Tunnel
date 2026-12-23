import { readFileSync } from "node:fs";
import { Template, Match } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { ResponseAborted } from "../../lambdas/bridge/src/lambda-sink.ts";
import { TunnelApp } from "../lib/app.ts";
import { parseDeployConfig } from "../lib/config.ts";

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
    tunnel: Template.fromStack(app.tunnelStack),
    logs: Template.fromStack(app.logsStack),
  };
}

type Resources = Record<string, { Type: string; Properties?: Record<string, any> }>;

function resourcesOf(template: Template, type: string): Array<[string, Record<string, any>]> {
  return Object.entries(template.findResources(type)).map(([id, resource]) => [
    id,
    resource.Properties ?? {},
  ]);
}

function logicalIdOf(template: Template, type: string, pattern: RegExp): string {
  const found = resourcesOf(template, type).filter(([id]) => pattern.test(id));
  expect(found).toHaveLength(1);
  return found[0]![0];
}

describe("guardrails: SNS topic and budget", () => {
  const { tunnel } = synth();

  it("has one topic whose only subscription is the configured recipient", () => {
    tunnel.resourceCountIs("AWS::SNS::Topic", 1);
    tunnel.resourceCountIs("AWS::SNS::Subscription", 1);
    tunnel.hasResourceProperties("AWS::SNS::Subscription", {
      Protocol: "email",
      Endpoint: "owner@example.test",
      TopicArn: Match.anyValue(),
    });
  });

  it("takes the subscriber from budgetRecipient, not from ownerEmail", () => {
    const other = synth({ budgetRecipient: "alerts@example.test" }).tunnel;
    other.hasResourceProperties("AWS::SNS::Subscription", { Endpoint: "alerts@example.test" });
  });

  it("budgets 20 USD a month of cost before credits and refunds, notify only", () => {
    tunnel.resourceCountIs("AWS::Budgets::Budget", 1);
    const [, budget] = resourcesOf(tunnel, "AWS::Budgets::Budget")[0]!;
    expect(budget.Budget).toMatchObject({
      BudgetType: "COST",
      TimeUnit: "MONTHLY",
      BudgetLimit: { Amount: 20, Unit: "USD" },
      CostTypes: { IncludeCredit: false, IncludeRefund: false },
    });
    const notifications = budget.NotificationsWithSubscribers.map(
      (entry: any) => entry.Notification,
    );
    expect(notifications).toEqual([
      {
        NotificationType: "ACTUAL",
        ComparisonOperator: "GREATER_THAN",
        Threshold: 50,
        ThresholdType: "PERCENTAGE",
      },
      {
        NotificationType: "ACTUAL",
        ComparisonOperator: "GREATER_THAN",
        Threshold: 100,
        ThresholdType: "PERCENTAGE",
      },
      {
        NotificationType: "FORECASTED",
        ComparisonOperator: "GREATER_THAN",
        Threshold: 100,
        ThresholdType: "PERCENTAGE",
      },
    ]);
  });

  it("publishes every notification to the shared topic", () => {
    const topicId = logicalIdOf(tunnel, "AWS::SNS::Topic", /^Guardrails/);
    const [, budget] = resourcesOf(tunnel, "AWS::Budgets::Budget")[0]!;
    for (const entry of budget.NotificationsWithSubscribers) {
      expect(entry.Subscribers).toEqual([{ SubscriptionType: "SNS", Address: { Ref: topicId } }]);
    }
  });

  it("uses the configured amount", () => {
    const custom = synth({ budgetAmountUsd: 35 }).tunnel;
    custom.hasResourceProperties("AWS::Budgets::Budget", {
      Budget: Match.objectLike({ BudgetLimit: { Amount: 35, Unit: "USD" } }),
    });
  });

  it("takes no automatic action", () => {
    tunnel.resourceCountIs("AWS::Budgets::BudgetsAction", 0);
  });

  it("lets only the Budgets and CloudWatch services publish, from this account", () => {
    const allows = resourcesOf(tunnel, "AWS::SNS::TopicPolicy")
      .flatMap(([, policy]) => policy.PolicyDocument.Statement)
      .filter((statement: any) => statement.Effect === "Allow");
    const principals = allows.map((statement: any) => statement.Principal.Service).sort();
    expect(principals).toEqual(["budgets.amazonaws.com", "cloudwatch.amazonaws.com"]);
    for (const statement of allows) {
      expect(statement.Action).toBe("sns:Publish");
      expect(JSON.stringify(statement.Condition)).toMatch(/aws:SourceAccount|aws:SourceArn/);
    }
  });

  it("refuses non-TLS access to the topic", () => {
    const denies = resourcesOf(tunnel, "AWS::SNS::TopicPolicy")
      .flatMap(([, policy]) => policy.PolicyDocument.Statement)
      .filter((statement: any) => statement.Effect === "Deny");
    expect(JSON.stringify(denies)).toContain('"aws:SecureTransport":"false"');
  });
});

describe("guardrails: alarms", () => {
  const { tunnel } = synth();
  const topicId = logicalIdOf(tunnel, "AWS::SNS::Topic", /^Guardrails/);
  const functionId = (pattern: RegExp) => logicalIdOf(tunnel, "AWS::Lambda::Function", pattern);

  const alarmFor = (metricName: string, id: string) =>
    resourcesOf(tunnel, "AWS::CloudWatch::Alarm")
      .map(([, alarm]) => alarm)
      .filter(
        (alarm) =>
          alarm.MetricName === metricName &&
          JSON.stringify(alarm.Dimensions) ===
            JSON.stringify([{ Name: "FunctionName", Value: { Ref: id } }]),
      );

  it.each([
    ["bridge throttles", "Throttles", /^Bridge[0-9A-F]{8}$/],
    ["Auth errors", "Errors", /^Auth[0-9A-F]{8}$/],
    ["lifecycle errors", "Errors", /^Lifecycle[0-9A-F]{8}$/],
  ])("alarms on %s, at one or more over 5 minutes", (_label, metricName, pattern) => {
    const alarms = alarmFor(metricName, functionId(pattern));
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toMatchObject({
      Namespace: "AWS/Lambda",
      Statistic: "Sum",
      Period: 300,
      EvaluationPeriods: 1,
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      TreatMissingData: "notBreaching",
    });
  });

  describe("bridge errors", () => {
    const bridgeId = functionId(/^Bridge[0-9A-F]{8}$/);
    const alarm = resourcesOf(tunnel, "AWS::CloudWatch::Alarm")
      .map(([, properties]) => properties)
      .find(
        (properties) =>
          JSON.stringify(properties.Metrics ?? []).includes(
            `"FunctionName","Value":{"Ref":"${bridgeId}"}`,
          ) && JSON.stringify(properties.Metrics).includes("errors - FILL(aborts, 0)"),
      );

    it("alarms on Lambda errors minus the responses the bridge aborted on purpose", () => {
      expect(alarm).toMatchObject({
        EvaluationPeriods: 1,
        Threshold: 1,
        ComparisonOperator: "GreaterThanOrEqualToThreshold",
        TreatMissingData: "notBreaching",
      });
      const used = JSON.stringify(alarm!.Metrics);
      expect(used).toContain('"Period":600');
      expect(used).not.toContain('"Period":300');
      expect(used).toContain('"MetricName":"Errors"');
      expect(used).toContain('"MetricName":"AbortedResponses"');
      expect(used).toContain('"Namespace":"AWS/Lambda"');
      expect(used).toContain('"Namespace":"Tunnel/Bridge"');
    });

    it("counts only the bridge's own abort, as the runtime logs it", () => {
      const [, filter] = resourcesOf(tunnel, "AWS::Logs::MetricFilter")[0]!;
      expect(resourcesOf(tunnel, "AWS::Logs::MetricFilter")).toHaveLength(1);
      expect(filter.FilterPattern).toBe(`"Invoke Error" "${new ResponseAborted().name}"`);
      expect(filter.LogGroupName).toBeDefined();
    });
  });

  it("has exactly those four alarms, each acting only on the shared topic", () => {
    const alarms = resourcesOf(tunnel, "AWS::CloudWatch::Alarm");
    expect(alarms).toHaveLength(4);
    for (const [, alarm] of alarms) {
      expect(alarm.AlarmActions).toEqual([{ Ref: topicId }]);
      expect(alarm.OKActions).toBeUndefined();
      expect(alarm.InsufficientDataActions).toBeUndefined();
    }
  });
});

describe("guardrails: log retention", () => {
  const { tunnel } = synth();

  // CDK's own cross-region export reader is a singleton the app cannot give a log group.
  const ownLambdas = () =>
    resourcesOf(tunnel, "AWS::Lambda::Function").filter(
      ([id]) => !id.startsWith("CustomCrossRegionExport"),
    );

  it("gives every Lambda an explicit log group kept 14 days", () => {
    const groups = Object.fromEntries(resourcesOf(tunnel, "AWS::Logs::LogGroup"));
    expect(ownLambdas().length).toBeGreaterThanOrEqual(7);
    for (const [id, properties] of ownLambdas()) {
      const ref = properties.LoggingConfig?.LogGroup?.Ref;
      expect(ref, `${id} has no managed log group`).toBeDefined();
      expect(groups[ref]?.RetentionInDays, `${id} log group retention`).toBe(14);
    }
  });

  it("leaves only CDK's own cross-region export functions without a managed log group", () => {
    const { app } = synth();
    const unmanaged = [app.edgeStack, app.tunnelStack, app.logsStack].flatMap((stack) =>
      resourcesOf(Template.fromStack(stack), "AWS::Lambda::Function")
        .filter(([, properties]) => properties.LoggingConfig?.LogGroup === undefined)
        .map(([id]) => id),
    );
    expect(unmanaged.length).toBeGreaterThan(0);
    for (const id of unmanaged) expect(id).toMatch(/^CustomCrossRegionExport/);
  });

  it("keeps log groups of the signing-key seeder and its provider among them", () => {
    const names = ownLambdas().map(([id]) => id);
    expect(names.some((id) => id.startsWith("SigningKeysSeedFunction"))).toBe(true);
    expect(names.some((id) => id.startsWith("SigningKeysSeedProvider"))).toBe(true);
  });
});

describe("guardrails: kill-switch inputs", () => {
  const { tunnel } = synth();

  it("outputs the bridge function name and the registry table name", () => {
    const outputs = tunnel.toJSON().Outputs as Record<string, { Value: unknown; Export?: unknown }>;
    const bridgeId = logicalIdOf(tunnel, "AWS::Lambda::Function", /^Bridge[0-9A-F]{8}$/);
    expect(outputs.BridgeFunctionName?.Value).toEqual({ Ref: bridgeId });
    expect(outputs.BridgeFunctionName?.Export).toBeUndefined();
    expect(outputs).toHaveProperty("RegistryTableName");
  });
});

describe("guardrails: outputs read by the deployed checks", () => {
  const { tunnel, logs } = synth();
  type Outputs = Record<string, { Value: unknown; Export?: unknown }>;

  it("adds the bridge URL, both log groups, the distribution id and the alarm topic to Tunnel", () => {
    const outputs = tunnel.toJSON().Outputs as Outputs;
    for (const name of [
      "BridgeFunctionUrl",
      "BridgeLogGroupName",
      "AuthLogGroupName",
      "TunnelDistributionId",
      "AlarmTopicArn",
    ]) {
      expect(outputs, name).toHaveProperty(name);
      expect(outputs[name]?.Export, name).toBeUndefined();
    }
  });

  it("outputs only the Function URL itself, never the ingress secret", () => {
    const outputs = tunnel.toJSON().Outputs as Outputs;
    expect(JSON.stringify(outputs.BridgeFunctionUrl?.Value)).not.toMatch(/secret|resolve/i);
  });

  it("names the access log bucket in TunnelEdgeLogs", () => {
    const outputs = logs.toJSON().Outputs as Outputs;
    expect(outputs.AccessLogBucketName?.Export).toBeUndefined();
    expect(outputs.AccessLogBucketName?.Value).toHaveProperty("Ref");
  });
});

describe("guardrails: edge errors", () => {
  const { tunnel } = synth();

  it("has no custom error pages, only uncached error responses", () => {
    for (const [, resource] of resourcesOf(tunnel, "AWS::CloudFront::Distribution")) {
      const responses = resource.DistributionConfig.CustomErrorResponses as Array<
        Record<string, unknown>
      >;
      expect(responses.length).toBeGreaterThan(0);
      for (const response of responses) {
        expect(response.ResponsePagePath).toBeUndefined();
        expect(response.ResponseCode).toBeUndefined();
        expect(response.ErrorCachingMinTTL).toBe(0);
      }
    }
  });
});

describe("guardrails: CloudFront access logs", () => {
  const { app, tunnel, logs } = synth();

  it("lives in us-east-1, where CloudFront delivers its logs", () => {
    expect(app.logsStack.region).toBe("us-east-1");
    expect(app.logsStack.terminationProtection).toBe(true);
    expect(app.tunnelStack.region).not.toBe("us-east-1");
    for (const type of [
      "AWS::Logs::DeliverySource",
      "AWS::Logs::DeliveryDestination",
      "AWS::Logs::Delivery",
      "AWS::S3::Bucket",
    ]) {
      tunnel.resourceCountIs(type, type === "AWS::S3::Bucket" ? 1 : 0);
    }
  });

  it("makes the log bucket private, TLS-only, SSE-S3 and expiring after 30 days", () => {
    logs.resourceCountIs("AWS::S3::Bucket", 1);
    logs.hasResource("AWS::S3::Bucket", {
      Properties: {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            { ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } },
          ],
        },
        LifecycleConfiguration: {
          Rules: [Match.objectLike({ ExpirationInDays: 30, Status: "Enabled" })],
        },
      },
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
    });
    logs.resourceCountIs("Custom::S3AutoDeleteObjects", 0);
  });

  it("allows only the log delivery service to write, from this account, and denies plain HTTP", () => {
    const statements = resourcesOf(logs, "AWS::S3::BucketPolicy").flatMap(
      ([, policy]) => policy.PolicyDocument.Statement,
    );
    const allows = statements.filter((statement: any) => statement.Effect === "Allow");
    expect(allows.map((statement: any) => statement.Action).sort()).toEqual([
      "s3:GetBucketAcl",
      "s3:PutObject",
    ]);
    for (const statement of allows) {
      expect(statement.Principal).toEqual({ Service: "delivery.logs.amazonaws.com" });
      const condition = JSON.stringify(statement.Condition);
      expect(condition).toContain("aws:SourceAccount");
      expect(condition).toContain("delivery-source:*");
    }
    const put = allows.find((statement: any) => statement.Action === "s3:PutObject");
    expect(JSON.stringify(put.Condition)).toContain("bucket-owner-full-control");
    expect(JSON.stringify(put.Resource)).toMatch(/\/AWSLogs\/.*\/\*/);
    const getAcl = allows.find((statement: any) => statement.Action === "s3:GetBucketAcl");
    expect(JSON.stringify(getAcl.Resource)).not.toContain("AWSLogs");
    expect(JSON.stringify(statements.filter((s: any) => s.Effect === "Deny"))).toContain(
      '"aws:SecureTransport":"false"',
    );
  });

  it("delivers both distributions' access logs to the bucket", () => {
    logs.resourceCountIs("AWS::Logs::DeliverySource", 2);
    logs.resourceCountIs("AWS::Logs::DeliveryDestination", 2);
    logs.resourceCountIs("AWS::Logs::Delivery", 2);
    for (const [, source] of resourcesOf(logs, "AWS::Logs::DeliverySource")) {
      expect(source.LogType).toBe("ACCESS_LOGS");
      expect(JSON.stringify(source.ResourceArn)).toContain("distribution/");
    }
    for (const [, destination] of resourcesOf(logs, "AWS::Logs::DeliveryDestination")) {
      expect(destination.DeliveryDestinationType).toBe("S3");
    }
  });

  it("creates each delivery only after its source, which it names by a literal string", () => {
    const resources = logs.toJSON().Resources as Record<
      string,
      { Type: string; DependsOn?: string[]; Properties?: Record<string, any> }
    >;
    const deliveries = Object.values(resources).filter((r) => r.Type === "AWS::Logs::Delivery");
    expect(deliveries).toHaveLength(2);
    for (const delivery of deliveries) {
      const [sourceId] = Object.entries(resources).find(
        ([, r]) =>
          r.Type === "AWS::Logs::DeliverySource" &&
          r.Properties?.Name === delivery.Properties?.DeliverySourceName,
      )!;
      expect(delivery.DependsOn).toContain(sourceId);
    }
  });

  it("selects exactly the nine allowed fields and none that carry query, cookie, referer or agent", () => {
    const allowed = [
      "timestamp",
      "x-host-header",
      "cs-method",
      "cs-uri-stem",
      "sc-status",
      "sc-bytes",
      "x-edge-result-type",
      "time-taken",
      "x-edge-request-id",
    ];
    const deliveries = resourcesOf(logs, "AWS::Logs::Delivery");
    expect(deliveries).toHaveLength(2);
    for (const [, delivery] of deliveries) {
      expect(delivery.RecordFields).toEqual(allowed);
      for (const field of delivery.RecordFields as string[]) {
        expect(field).not.toMatch(/cs-uri-query|cs\(Cookie\)|cs\(Referer\)|cs\(User-Agent\)/i);
        expect(field).not.toMatch(/c-ip|x-forwarded-for/i);
      }
    }
  });

  it("holds no personal values", () => {
    const text = JSON.stringify(logs.toJSON());
    expect(text).not.toMatch(/@/);
  });
});

describe("guardrails: saved Logs Insights queries", () => {
  const { tunnel } = synth();
  const queries = () => resourcesOf(tunnel, "AWS::Logs::QueryDefinition").map(([, q]) => q);

  it("saves the four operator queries against the bridge log group only", () => {
    const bridgeLogs = Object.entries(tunnel.findResources("AWS::Logs::LogGroup")).find(([id]) =>
      id.startsWith("BridgeLogs"),
    )![0];
    expect(queries().map((query) => query.Name)).toEqual([
      "tunnel/bridge-by-tunnel",
      "tunnel/bridge-by-close-reason",
      "tunnel/bridge-slow-viewers",
      "tunnel/bridge-errors",
    ]);
    for (const query of queries()) {
      expect(query.LogGroupNames).toEqual([{ Ref: bridgeLogs }]);
    }
  });

  it("parses the JSON line out of @message, since Lambda logs are TEXT format", () => {
    for (const query of queries()) {
      expect(query.QueryString).toMatch(
        /^parse @message \/\(\?<line>\\\{\.\*\\\}\)\/ \| fields jsonParse\(line\) as r \| filter r\.event = "stream"/,
      );
    }
  });

  it("queries only fields the per-stream log line has", () => {
    const fields = new Set([
      "event",
      "requestId",
      "tunnel",
      "visitor",
      "status",
      "bytes",
      "framesLost",
      "duplicatesDropped",
      "closeReason",
      "durationMs",
    ]);
    for (const query of queries()) {
      const used = [...(query.QueryString as string).matchAll(/\br\.(\w+)/g)].map((m) => m[1]!);
      expect(used.length).toBeGreaterThan(0);
      for (const name of used) expect(fields.has(name), name).toBe(true);
    }
  });
});
