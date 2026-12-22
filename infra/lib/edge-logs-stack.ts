import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import type { Construct } from "constructs";

/**
 * CloudFront standard logging v2 field names, in delivery order. This is an allow-list: the query
 * string, `Referer`, `Cookie` and `User-Agent` fields are never selected, and neither is the viewer IP.
 * `x-host-header` is the Tunnel host the Visitor asked for; `cs(Host)` would only name the distribution.
 */
export const ACCESS_LOG_FIELDS = [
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

const LOG_RETENTION = Duration.days(30);

export interface EdgeLogsStackProps extends StackProps {
  /** Keyed by a short label that names the delivery resources. */
  distributionArns: Record<string, string>;
}

/**
 * Access logs of both distributions, in one private bucket. CloudFront publishes vended logs only
 * through CloudWatch Logs delivery resources in us-east-1, and the delivery source must sit in the
 * region of the distribution's log feed, so this cannot live in the home-region Tunnel stack. It is a
 * separate stack, not part of TunnelEdgeCert, because it needs the distribution ARNs and that stack is
 * already a dependency of the distributions (a cycle).
 */
export class TunnelEdgeLogsStack extends Stack {
  constructor(scope: Construct, id: string, props: EdgeLogsStackProps) {
    super(scope, id, props);

    // Retained, not auto-deleted: autoDelete needs a custom resource Lambda with delete rights, and
    // the 30-day lifecycle rule already bounds what a retained bucket holds.
    const bucket = new s3.Bucket(this, "AccessLogs", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ expiration: LOG_RETENTION }],
    });
    const deliveryService = new iam.ServicePrincipal("delivery.logs.amazonaws.com");
    const fromThisAccount = {
      "aws:SourceAccount": this.account,
    };
    const fromDeliverySources = {
      "aws:SourceArn": `arn:${this.partition}:logs:${this.region}:${this.account}:delivery-source:*`,
    };
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [deliveryService],
        actions: ["s3:PutObject"],
        resources: [bucket.arnForObjects(`AWSLogs/${this.account}/*`)],
        conditions: {
          StringEquals: { ...fromThisAccount, "s3:x-amz-acl": "bucket-owner-full-control" },
          ArnLike: fromDeliverySources,
        },
      }),
    );
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [deliveryService],
        actions: ["s3:GetBucketAcl"],
        resources: [bucket.bucketArn],
        conditions: { StringEquals: fromThisAccount, ArnLike: fromDeliverySources },
      }),
    );

    new CfnOutput(this, "AccessLogBucketName", { value: bucket.bucketName });

    for (const [label, distributionArn] of Object.entries(props.distributionArns)) {
      this.deliverAccessLogs(label, distributionArn, bucket);
    }
  }

  private deliverAccessLogs(label: string, distributionArn: string, bucket: s3.Bucket): void {
    const source = new logs.CfnDeliverySource(this, `${label}Source`, {
      name: `tunnel-${label}-access`,
      logType: "ACCESS_LOGS",
      resourceArn: distributionArn,
    });
    const destination = new logs.CfnDeliveryDestination(this, `${label}Destination`, {
      name: `tunnel-${label}-access`,
      deliveryDestinationType: "S3",
      destinationResourceArn: bucket.bucketArn,
      outputFormat: "json",
    });
    const delivery = new logs.CfnDelivery(this, `${label}Delivery`, {
      deliverySourceName: source.name,
      deliveryDestinationArn: destination.attrArn,
      recordFields: ACCESS_LOG_FIELDS,
    });
    // The destination must not exist before the bucket policy lets the delivery service write to it.
    delivery.node.addDependency(bucket);
    // The source is named by a literal string, so CloudFormation sees no reference to order on.
    delivery.node.addDependency(source);
  }
}
