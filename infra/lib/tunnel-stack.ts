import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Annotations,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import type * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as iot from "aws-cdk-lib/aws-iot";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as cr from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import type { DeployConfig } from "./config.ts";
import {
  INGRESS_HEADER,
  REGISTRY_PARTITION_KEY,
  REGISTRY_TTL_ATTRIBUTE,
  SCHEMA_VERSION,
  tunnelDomain,
} from "./constants.ts";

const BRIDGE_ENTRY = fileURLToPath(new URL("../../lambdas/bridge/src/handler.ts", import.meta.url));
const REPO_LOCKFILE = fileURLToPath(new URL("../../package-lock.json", import.meta.url));
const VIEWER_REQUEST_STUB = fileURLToPath(
  new URL("../functions/viewer-request-stub.js", import.meta.url),
);
const PAGES_DIR = fileURLToPath(new URL("../../pages", import.meta.url));

const ASSETS_PATH = "/_tunnel/assets/*";
const BRIDGE_ORIGIN_TIMEOUT = Duration.seconds(60);

/** Statuses whose CloudFront error cache must be off so a transient failure never sticks. */
const UNCACHED_ERROR_STATUSES = [400, 403, 404, 405, 414, 500, 501, 502, 503, 504];

export interface TunnelStackProps extends StackProps {
  config: DeployConfig;
  zone: route53.IHostedZone;
  certificate: acm.ICertificate;
}

export class TunnelStack extends Stack {
  constructor(scope: Construct, id: string, props: TunnelStackProps) {
    super(scope, id, props);
    const { config } = props;
    const domain = tunnelDomain(config.parentDomain);

    const table = this.createRegistryTable();
    const pagesBucket = this.createPagesBucket();
    const ingressSecret = this.createIngressSecret();
    const iotEndpoint = this.lookUpIotEndpoint();
    this.createCliIotPolicy();
    this.createLifecycleRulePlaceholder();

    const bridgeUrl = this.createBridge({
      config,
      table,
      pagesBucket,
      ingressSecret,
      iotEndpoint,
    });

    const bridgeOrigin = new origins.FunctionUrlOrigin(bridgeUrl, {
      readTimeout: BRIDGE_ORIGIN_TIMEOUT,
      customHeaders: {
        // CloudFormation resolves this reference at deploy time; the secret value is never in the template.
        [INGRESS_HEADER]: ingressSecret.secretValueFromJson("current").unsafeUnwrap(),
      },
    });
    const pagesOrigin = origins.S3BucketOrigin.withOriginAccessControl(pagesBucket);

    const viewerRequestStub = new cloudfront.Function(this, "ViewerRequestStub", {
      code: cloudfront.FunctionCode.fromFile({ filePath: VIEWER_REQUEST_STUB }),
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: "INSECURE STUB: cookie presence only, no HMAC check. Replaced by P9.",
    });

    const tunnelDistribution = new cloudfront.Distribution(this, "TunnelDistribution", {
      ...sharedDistributionProps(props.certificate),
      domainNames: [`*.${domain}`, domain],
      defaultBehavior: {
        origin: bridgeOrigin,
        ...sharedBehaviorProps(),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        functionAssociations: [
          {
            function: viewerRequestStub,
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
          },
        ],
      },
      additionalBehaviors: {
        [ASSETS_PATH]: { origin: pagesOrigin, ...sharedBehaviorProps() },
      },
    });

    // Placeholder until P8 adds the Auth Lambda origin; the host serves only static pages.
    const authDistribution = new cloudfront.Distribution(this, "AuthDistribution", {
      ...sharedDistributionProps(props.certificate),
      domainNames: [`auth.${domain}`],
      defaultBehavior: { origin: pagesOrigin, ...sharedBehaviorProps() },
    });

    this.createAliasRecords(props.zone, domain, tunnelDistribution, authDistribution);
    this.deployPages(pagesBucket);

    new CfnOutput(this, "TunnelDomain", { value: domain });
    new CfnOutput(this, "HomeRegion", { value: this.region });
    new CfnOutput(this, "IotDataEndpoint", { value: iotEndpoint });
    new CfnOutput(this, "RegistryTableName", { value: table.tableName });
    new CfnOutput(this, "SchemaVersion", { value: SCHEMA_VERSION });
  }

  private createRegistryTable(): dynamodb.Table {
    return new dynamodb.Table(this, "Registry", {
      partitionKey: { name: REGISTRY_PARTITION_KEY, type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: REGISTRY_TTL_ATTRIBUTE,
      removalPolicy: RemovalPolicy.RETAIN,
    });
  }

  private createPagesBucket(): s3.Bucket {
    return new s3.Bucket(this, "Pages", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
  }

  /** Holds `{"current": ..., "previous": ...}`; the bridge accepts both, CloudFront sends `current`. */
  private createIngressSecret(): secretsmanager.Secret {
    return new secretsmanager.Secret(this, "IngressSecret", {
      description: "Origin header secrets for the bridge Function URL (current and previous).",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ previous: "" }),
        generateStringKey: "current",
        passwordLength: 48,
        excludePunctuation: true,
      },
    });
  }

  private lookUpIotEndpoint(): string {
    const lookup = new cr.AwsCustomResource(this, "IotDataEndpointLookup", {
      onUpdate: {
        service: "Iot",
        action: "describeEndpoint",
        parameters: { endpointType: "iot:Data-ATS" },
        physicalResourceId: cr.PhysicalResourceId.of("IotDataEndpoint"),
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({
        resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
      installLatestAwsSdk: false,
    });
    return lookup.getResponseField("endpointAddress");
  }

  private iotArn(resource: string): string {
    return `arn:${this.partition}:iot:${this.region}:${this.account}:${resource}`;
  }

  private createCliIotPolicy(): void {
    new iot.CfnPolicy(this, "CliIotPolicy", {
      policyDocument: {
        Version: "2012-10-17",
        Statement: [
          { Effect: "Allow", Action: "iot:Connect", Resource: this.iotArn("client/*") },
          {
            Effect: "Allow",
            Action: ["iot:Publish", "iot:Receive"],
            Resource: this.iotArn("topic/t/v1/*"),
          },
          { Effect: "Allow", Action: "iot:Subscribe", Resource: this.iotArn("topicfilter/t/v1/*") },
        ],
      },
    });
  }

  /** Disabled until P12 replaces the action with the conditional presence cleanup. */
  private createLifecycleRulePlaceholder(): void {
    const sinkTopic = "tunnel-internal/lifecycle";
    const role = new iam.Role(this, "LifecycleRuleRole", {
      assumedBy: new iam.ServicePrincipal("iot.amazonaws.com"),
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["iot:Publish"],
        resources: [this.iotArn(`topic/${sinkTopic}`)],
      }),
    );
    new iot.CfnTopicRule(this, "LifecycleRule", {
      topicRulePayload: {
        sql: "SELECT * FROM '$aws/events/presence/disconnected/+'",
        ruleDisabled: true,
        actions: [{ republish: { roleArn: role.roleArn, topic: sinkTopic } }],
      },
    });
  }

  private createBridge(deps: {
    config: DeployConfig;
    table: dynamodb.Table;
    pagesBucket: s3.Bucket;
    ingressSecret: secretsmanager.Secret;
    iotEndpoint: string;
  }): lambda.FunctionUrl {
    const common = {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.seconds(900),
      reservedConcurrentExecutions: deps.config.bridgeReservedConcurrency,
      logGroup: new logs.LogGroup(this, "BridgeLogs", {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      environment: {
        TABLE_NAME: deps.table.tableName,
        PAGES_BUCKET: deps.pagesBucket.bucketName,
        INGRESS_SECRET_ARN: deps.ingressSecret.secretArn,
        INGRESS_HEADER,
        IOT_ENDPOINT: deps.iotEndpoint,
      },
    };

    let bridge: lambda.Function;
    if (existsSync(BRIDGE_ENTRY)) {
      bridge = new NodejsFunction(this, "Bridge", {
        ...common,
        entry: BRIDGE_ENTRY,
        handler: "handler",
        depsLockFilePath: REPO_LOCKFILE,
      });
    } else {
      Annotations.of(this).addWarning(
        "lambdas/bridge/src/handler.ts is missing: deploying a placeholder that rejects every request. Merge P6 before a real deploy.",
      );
      bridge = new lambda.Function(this, "Bridge", {
        ...common,
        handler: "index.handler",
        code: lambda.Code.fromInline(
          'exports.handler = async () => { throw new Error("bridge not built"); };',
        ),
      });
    }

    deps.table.grantReadData(bridge);
    deps.pagesBucket.grantRead(bridge);
    deps.ingressSecret.grantRead(bridge);
    bridge.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["iot:Connect"],
        resources: [this.iotArn("client/*")],
      }),
    );
    bridge.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["iot:Publish", "iot:Receive"],
        resources: [this.iotArn("topic/t/v1/*")],
      }),
    );
    bridge.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["iot:Subscribe"],
        resources: [this.iotArn("topicfilter/t/v1/*")],
      }),
    );

    // Auth NONE is deliberate: OAC cannot sign request bodies. The secret origin header is the only gate.
    return bridge.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });
  }

  private createAliasRecords(
    zone: route53.IHostedZone,
    domain: string,
    tunnelDistribution: cloudfront.Distribution,
    authDistribution: cloudfront.Distribution,
  ): void {
    const aliases: Array<[string, string, cloudfront.Distribution]> = [
      ["Wildcard", `*.${domain}`, tunnelDistribution],
      ["Apex", domain, tunnelDistribution],
      ["Auth", `auth.${domain}`, authDistribution],
    ];
    for (const [label, recordName, distribution] of aliases) {
      const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution));
      new route53.ARecord(this, `${label}A`, { zone, recordName, target });
      new route53.AaaaRecord(this, `${label}Aaaa`, { zone, recordName, target });
    }
  }

  private deployPages(bucket: s3.Bucket): void {
    new s3deploy.BucketDeployment(this, "PagesDeployment", {
      destinationBucket: bucket,
      sources: [s3deploy.Source.asset(PAGES_DIR)],
    });
  }
}

function sharedDistributionProps(certificate: acm.ICertificate) {
  return {
    certificate,
    minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
    httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
    errorResponses: UNCACHED_ERROR_STATUSES.map((httpStatus) => ({
      httpStatus,
      ttl: Duration.seconds(0),
    })),
  };
}

function sharedBehaviorProps() {
  return {
    viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
    cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
    compress: false,
  };
}
