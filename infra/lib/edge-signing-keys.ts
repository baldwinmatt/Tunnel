import { CustomResource, Duration } from "aws-cdk-lib";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import * as cr from "aws-cdk-lib/custom-resources";
import { Construct } from "constructs";
import { SEED_ENTRY } from "./constants.ts";
import { createLogGroup } from "./log-group.ts";

const KVS_ACTIONS_FOR_SEEDING = [
  "cloudfront-keyvaluestore:DescribeKeyValueStore",
  "cloudfront-keyvaluestore:GetKey",
  "cloudfront-keyvaluestore:PutKey",
];

/** The default externalizes `@aws-sdk/*`, but the Lambda runtime has neither the KeyValueStore client nor SigV4A. Used by every Lambda that talks to the store. */
export const BUNDLED_AWS_SDK = { externalModules: [] as string[] };

export interface SigningKeyStoreProps {
  depsLockFilePath: string;
}

/**
 * The HMAC signing keys (`current`, `previous`) live only in this store. A custom
 * resource creates both once; the values are generated inside the Lambda, so they
 * are never in the template, the repository or the Lambda environment.
 */
export class SigningKeyStore extends Construct {
  readonly store: cloudfront.KeyValueStore;
  /**
   * Complete only once both slots are written, which the store accepts only when it is fully
   * provisioned. A CloudFront Function must depend on this, not on the store's ARN: CloudFormation
   * exposes the ARN while the store is still being created, and the association is then refused.
   */
  readonly seed: CustomResource;

  constructor(scope: Construct, id: string, props: SigningKeyStoreProps) {
    super(scope, id);
    this.store = new cloudfront.KeyValueStore(this, "Store", {
      comment: "HMAC signing keys for Sessions and Grants",
    });

    const seeder = new NodejsFunction(this, "SeedFunction", {
      entry: SEED_ENTRY,
      handler: "handler",
      depsLockFilePath: props.depsLockFilePath,
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      timeout: Duration.minutes(1),
      logGroup: createLogGroup(this, "SeedFunctionLogs"),
      bundling: BUNDLED_AWS_SDK,
    });
    seeder.addToRolePolicy(
      new iam.PolicyStatement({
        actions: KVS_ACTIONS_FOR_SEEDING,
        resources: [this.store.keyValueStoreArn],
      }),
    );

    const provider = new cr.Provider(this, "SeedProvider", {
      onEventHandler: seeder,
      logGroup: createLogGroup(this, "SeedProviderLogs"),
    });
    this.seed = new CustomResource(this, "Seed", {
      serviceToken: provider.serviceToken,
      properties: { KvsArn: this.store.keyValueStoreArn },
    });
  }

  grantRead(grantee: iam.IGrantable): void {
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["cloudfront-keyvaluestore:GetKey"],
        resources: [this.store.keyValueStoreArn],
      }),
    );
  }
}
