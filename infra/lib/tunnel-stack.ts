import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Annotations,
  CfnOutput,
  Duration,
  Fn,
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
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as cr from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import type { DeployConfig } from "./config.ts";
import { authViewerRequestSource, viewerRequestSource } from "./edge-function.ts";
import { BUNDLED_AWS_SDK, SigningKeyStore } from "./edge-signing-keys.ts";
import {
  AUTH_ENTRY,
  BRIDGE_CLIENT_PREFIX,
  BRIDGE_ENTRY,
  INGRESS_HEADER,
  LIFECYCLE_ENTRY,
  LIFECYCLE_RESERVED_CONCURRENCY,
  REGISTRY_PARTITION_KEY,
  REGISTRY_TTL_ATTRIBUTE,
  SCHEMA_VERSION,
  tunnelDomain,
} from "./constants.ts";
import { Guardrails } from "./guardrails.ts";
import { CLI_IOT_POLICY_NAME, Identity } from "./identity.ts";
import { createLogGroup } from "./log-group.ts";

const REPO_LOCKFILE = fileURLToPath(new URL("../../package-lock.json", import.meta.url));
const PAGES_DIR = fileURLToPath(new URL("../../pages", import.meta.url));

const ASSETS_PATH = "/_tunnel/assets/*";
const AUTH_ROUTE_PATHS = ["/_tunnel/grant", "/_tunnel/logout"];
const ORIGIN_READ_TIMEOUT = Duration.seconds(60);

/** Statuses whose CloudFront error cache must be off so a transient failure never sticks. */
const UNCACHED_ERROR_STATUSES = [400, 403, 404, 405, 414, 500, 501, 502, 503, 504];

export interface TunnelStackProps extends StackProps {
  config: DeployConfig;
  zone: route53.IHostedZone;
  certificate: acm.ICertificate;
}

export class TunnelStack extends Stack {
  /** The logs stack in us-east-1 delivers each distribution's access log. */
  readonly distributions: { tunnel: cloudfront.Distribution; auth: cloudfront.Distribution };

  constructor(scope: Construct, id: string, props: TunnelStackProps) {
    super(scope, id, props);
    const { config } = props;
    const domain = tunnelDomain(config.parentDomain);

    const table = this.createRegistryTable();
    const pagesBucket = this.createPagesBucket();
    const ingressSecret = this.createIngressSecret();
    const iotEndpoint = this.lookUpIotEndpoint();
    this.createCliIotPolicy();
    const signingKeys = new SigningKeyStore(this, "SigningKeys", {
      depsLockFilePath: REPO_LOCKFILE,
    });
    const identity = new Identity(this, "Identity", {
      ownerEmail: config.ownerEmail,
      tunnelDomain: domain,
      table,
      signingKeys,
    });
    const lifecycle = this.createLifecycle(table);

    const bridge = this.createBridge({
      config,
      table,
      pagesBucket,
      ingressSecret,
      iotEndpoint,
    });
    const auth = this.createAuth({
      config,
      table,
      ingressSecret,
      signingKeys,
      domain,
      identity,
    });

    // CloudFormation resolves this reference at deploy time; the secret value is never in the template.
    const ingressHeaders = {
      [INGRESS_HEADER]: ingressHeaderValue(ingressSecret, config.ingressSecretVersion),
    };
    const bridgeOrigin = new origins.FunctionUrlOrigin(bridge.url, {
      readTimeout: ORIGIN_READ_TIMEOUT,
      customHeaders: ingressHeaders,
    });
    const authOrigin = new origins.FunctionUrlOrigin(auth.url, {
      readTimeout: ORIGIN_READ_TIMEOUT,
      customHeaders: ingressHeaders,
    });
    const pagesOrigin = origins.S3BucketOrigin.withOriginAccessControl(pagesBucket);

    const securityHeaders = new cloudfront.ResponseHeadersPolicy(this, "SecurityHeaders", {
      securityHeadersBehavior: {
        strictTransportSecurity: {
          accessControlMaxAge: Duration.days(365),
          includeSubdomains: true,
          override: true,
        },
        contentTypeOptions: { override: true },
      },
    });

    const viewerRequest = new cloudfront.Function(this, "ViewerRequest", {
      code: cloudfront.FunctionCode.fromInline(viewerRequestSource(domain)),
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      keyValueStore: signingKeys.store,
      comment: "Verifies the Session, overwrites identity headers, redirects to login",
    });
    viewerRequest.node.addDependency(signingKeys.seed);
    const authViewerRequest = new cloudfront.Function(this, "AuthViewerRequest", {
      code: cloudfront.FunctionCode.fromInline(authViewerRequestSource()),
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: "Strips proxy identity headers and keeps Tunnel-host routes off the login host",
    });
    const authFunctionAssociations = [
      { function: authViewerRequest, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
    ];
    const functionAssociations = [
      { function: viewerRequest, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
    ];
    const authRoutes = Object.fromEntries(
      AUTH_ROUTE_PATHS.map((path) => [
        path,
        {
          origin: authOrigin,
          ...sharedBehaviorProps(securityHeaders),
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          functionAssociations,
        },
      ]),
    );

    const tunnelDistribution = new cloudfront.Distribution(this, "TunnelDistribution", {
      ...sharedDistributionProps(props.certificate),
      domainNames: [`*.${domain}`, domain],
      defaultBehavior: {
        origin: bridgeOrigin,
        ...sharedBehaviorProps(securityHeaders),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        functionAssociations,
      },
      additionalBehaviors: {
        [ASSETS_PATH]: {
          origin: pagesOrigin,
          ...sharedBehaviorProps(securityHeaders),
          functionAssociations,
        },
        ...authRoutes,
      },
    });

    const authDistribution = new cloudfront.Distribution(this, "AuthDistribution", {
      ...sharedDistributionProps(props.certificate),
      domainNames: [`auth.${domain}`],
      defaultBehavior: {
        origin: authOrigin,
        ...sharedBehaviorProps(securityHeaders),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        functionAssociations: authFunctionAssociations,
      },
      additionalBehaviors: {
        [ASSETS_PATH]: {
          origin: pagesOrigin,
          ...sharedBehaviorProps(securityHeaders),
          functionAssociations: authFunctionAssociations,
        },
      },
    });

    const guardrails = new Guardrails(this, "Guardrails", {
      config,
      bridge: bridge.function,
      auth: auth.function,
      lifecycle,
    });
    this.distributions = { tunnel: tunnelDistribution, auth: authDistribution };

    this.createAliasRecords(props.zone, domain, tunnelDistribution, authDistribution);
    this.deployPages(pagesBucket);

    new CfnOutput(this, "TunnelDomain", { value: domain });
    new CfnOutput(this, "HomeRegion", { value: this.region });
    new CfnOutput(this, "IotDataEndpoint", { value: iotEndpoint });
    new CfnOutput(this, "BridgeFunctionName", { value: bridge.function.functionName });
    // The Function URL is public by design; the ingress secret is a separate Secrets Manager value.
    new CfnOutput(this, "BridgeFunctionUrl", { value: bridge.url.url });
    new CfnOutput(this, "BridgeLogGroupName", { value: bridge.function.logGroup.logGroupName });
    new CfnOutput(this, "AuthLogGroupName", { value: auth.function.logGroup.logGroupName });
    new CfnOutput(this, "TunnelDistributionId", { value: tunnelDistribution.distributionId });
    new CfnOutput(this, "AlarmTopicArn", { value: guardrails.topic.topicArn });
    new CfnOutput(this, "RegistryTableName", { value: table.tableName });
    new CfnOutput(this, "SchemaVersion", { value: SCHEMA_VERSION });
    new CfnOutput(this, "SigningKeyStoreArn", { value: signingKeys.store.keyValueStoreArn });
  }

  private createRegistryTable(): dynamodb.Table {
    return new dynamodb.Table(this, "Registry", {
      partitionKey: { name: REGISTRY_PARTITION_KEY, type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: REGISTRY_TTL_ATTRIBUTE,
      deletionProtection: true,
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

  /**
   * Seeded with `current` only. Rotation writes the old value into `previous`
   * and later deletes that key; it is never blank, so the bridge cannot match "".
   */
  private createIngressSecret(): secretsmanager.Secret {
    return new secretsmanager.Secret(this, "IngressSecret", {
      description: "Origin header secrets for the bridge Function URL (current and previous).",
      generateSecretString: {
        secretStringTemplate: "{}",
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
      logGroup: createLogGroup(this, "IotDataEndpointLookupLogs"),
    });
    return lookup.getResponseField("endpointAddress");
  }

  private iotArn(resource: string): string {
    return `arn:${this.partition}:iot:${this.region}:${this.account}:${resource}`;
  }

  private createCliIotPolicy(): void {
    new iot.CfnPolicy(this, "CliIotPolicy", {
      policyName: CLI_IOT_POLICY_NAME,
      policyDocument: {
        Version: "2012-10-17",
        Statement: [
          { Effect: "Allow", Action: "iot:Connect", Resource: this.iotArn("client/*-*") },
          { Effect: "Allow", Action: "iot:Publish", Resource: this.iotArn("topic/t/v1/*/s/*") },
          {
            Effect: "Allow",
            Action: "iot:Receive",
            Resource: this.iotArn("topic/t/v1/*/g/*/req"),
          },
          {
            Effect: "Allow",
            Action: "iot:Subscribe",
            Resource: this.iotArn("topicfilter/t/v1/*/g/*/req"),
          },
        ],
      },
    });
  }

  /**
   * A disconnect clears presence only for the generation in the client id, so a late event from a
   * displaced CLI changes nothing. Failed or lost events are not retried by a queue: the lease expiry
   * clears the same state within 90 s.
   */
  private createLifecycle(table: dynamodb.Table): lambda.Function {
    const cleanup = new NodejsFunction(this, "Lifecycle", {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 128,
      timeout: Duration.seconds(10),
      reservedConcurrentExecutions: LIFECYCLE_RESERVED_CONCURRENCY,
      logGroup: createLogGroup(this, "LifecycleLogs"),
      environment: { TABLE_NAME: table.tableName },
      entry: LIFECYCLE_ENTRY,
      handler: "handler",
      depsLockFilePath: REPO_LOCKFILE,
      bundling: BUNDLED_AWS_SDK,
    });
    cleanup.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["dynamodb:UpdateItem"], resources: [table.tableArn] }),
    );

    const rule = new iot.CfnTopicRule(this, "LifecycleRule", {
      topicRulePayload: {
        sql: "SELECT * FROM '$aws/events/presence/disconnected/+'",
        actions: [{ lambda: { functionArn: cleanup.functionArn } }],
      },
    });
    cleanup.addPermission("InvokeFromLifecycleRule", {
      principal: new iam.ServicePrincipal("iot.amazonaws.com"),
      sourceArn: rule.attrArn,
      sourceAccount: this.account,
    });
    return cleanup;
  }

  private createBridge(deps: {
    config: DeployConfig;
    table: dynamodb.Table;
    pagesBucket: s3.Bucket;
    ingressSecret: secretsmanager.Secret;
    iotEndpoint: string;
  }): { function: lambda.Function; url: lambda.FunctionUrl } {
    const common = {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.seconds(900),
      reservedConcurrentExecutions: deps.config.bridgeReservedConcurrency,
      logGroup: createLogGroup(this, "BridgeLogs"),
      environment: {
        TABLE_NAME: deps.table.tableName,
        PAGES_BUCKET: deps.pagesBucket.bucketName,
        INGRESS_SECRET_ARN: deps.ingressSecret.secretArn,
        INGRESS_HEADER,
        OWNER_EMAIL: deps.config.ownerEmail,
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

    bridge.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:GetItem", "dynamodb:BatchGetItem"],
        resources: [deps.table.tableArn],
      }),
    );
    bridge.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        resources: [deps.pagesBucket.arnForObjects("*")],
      }),
    );
    deps.ingressSecret.grantRead(bridge);
    bridge.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["iot:Connect"],
        resources: [this.iotArn(`client/${BRIDGE_CLIENT_PREFIX}*`)],
      }),
    );
    bridge.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["iot:Publish"],
        resources: [this.iotArn("topic/t/v1/*/g/*/req")],
      }),
    );
    bridge.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["iot:Subscribe"],
        resources: [this.iotArn("topicfilter/t/v1/*/s/*")],
      }),
    );
    bridge.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["iot:Receive"],
        resources: [this.iotArn("topic/t/v1/*/s/*")],
      }),
    );

    // Auth NONE is deliberate: OAC cannot sign request bodies. The secret origin header is the only gate.
    const url = bridge.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });
    return { function: bridge, url };
  }

  private createAuth(deps: {
    config: DeployConfig;
    table: dynamodb.Table;
    ingressSecret: secretsmanager.Secret;
    signingKeys: SigningKeyStore;
    domain: string;
    identity: Identity;
  }): { function: lambda.Function; url: lambda.FunctionUrl } {
    const common = {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.seconds(10),
      logGroup: createLogGroup(this, "AuthLogs"),
      environment: {
        PARENT_DOMAIN: deps.config.parentDomain,
        LOGIN_HOST: `auth.${deps.domain}`,
        OWNER_EMAIL: deps.config.ownerEmail,
        TABLE_NAME: deps.table.tableName,
        INGRESS_SECRET_ARN: deps.ingressSecret.secretArn,
        INGRESS_HEADER,
        KVS_ARN: deps.signingKeys.store.keyValueStoreArn,
        COGNITO_DOMAIN: deps.identity.loginDomain,
        COGNITO_CLIENT_ID: deps.identity.webClientId,
        COGNITO_ISSUER: deps.identity.issuer,
      },
    };

    const auth = new NodejsFunction(this, "Auth", {
      ...common,
      entry: AUTH_ENTRY,
      handler: "handler",
      depsLockFilePath: REPO_LOCKFILE,
      bundling: BUNDLED_AWS_SDK,
    });

    auth.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:GetItem", "dynamodb:PutItem"],
        resources: [deps.table.tableArn],
      }),
    );
    deps.ingressSecret.grantRead(auth);
    deps.signingKeys.grantRead(auth);

    // Auth NONE for the same reason as the bridge: the secret origin header is the gate.
    const url = auth.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    return { function: auth, url };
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
      logGroup: createLogGroup(this, "PagesDeploymentLogs"),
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

function sharedBehaviorProps(responseHeadersPolicy: cloudfront.IResponseHeadersPolicy) {
  return {
    responseHeadersPolicy,
    viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
    cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
    compress: false,
  };
}

/**
 * The version id is part of the reference text, so changing it changes the
 * template and forces CloudFormation to re-resolve the secret on the next deploy.
 */
function ingressHeaderValue(secret: secretsmanager.ISecret, version: string | undefined): string {
  return Fn.join("", [
    "{{resolve:secretsmanager:",
    secret.secretArn,
    `:SecretString:current::${version ?? ""}}}`,
  ]);
}
