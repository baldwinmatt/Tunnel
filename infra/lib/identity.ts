import { CfnOutput, Duration, Fn, RemovalPolicy, Stack } from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import type * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import { BRIDGE_CLIENT_PREFIX } from "./constants.ts";
import { SigningKeyStore } from "./edge-signing-keys.ts";
import { PRE_TOKEN_GENERATION_SOURCE } from "./identity-trigger.ts";
import { createLogGroup } from "./log-group.ts";

/** The Owner creates this secret once, as JSON `{"clientId": "...", "clientSecret": "..."}`. */
export const GOOGLE_OAUTH_SECRET_NAME = "tunnel/google-oauth";

/** Must equal `IOT_POLICY_NAME` in `crates/tunnel-cli/src/credentials.rs`. */
export const CLI_IOT_POLICY_NAME = "TunnelCliPolicy";

/** Where the Pre Token Generation trigger finds the CLI client id (see `identity-trigger.ts`). */
export const CLI_CLIENT_PARAMETER = "/tunnel/cli-client-id";

/** Must equal `CALLBACK_PORT` in `crates/tunnel-cli/src/login.rs`. */
export const CLI_CALLBACK_PORT = 53682;

/** Hex characters in a generation (`new_generation` in `crates/tunnel-cli/src/supervisor.rs`). */
export const GENERATION_LENGTH = 32;

const WEB_CALLBACK_PATH = "/callback";
const CLI_REFRESH_TOKEN_VALIDITY = Duration.days(30);
const TOKEN_VALIDITY = Duration.hours(1);

export interface IdentityProps {
  /** Owner email: the only identity that is mapped to a role, and the Auth Lambda's always-allowed email. */
  ownerEmail: string;
  /** `t.<parent-domain>`; the Auth Lambda's login host is `auth.<tunnelDomain>`. */
  tunnelDomain: string;
  table: dynamodb.ITable;
  /** The Owner role may rotate the keys in its store. */
  signingKeys: SigningKeyStore;
}

/**
 * Cognito user pool with Google as the only identity provider, and an identity
 * pool that gives AWS credentials to the Owner's verified email and to nobody
 * else. Any Google account can obtain a user-pool profile, so the identity
 * pool's role mapping is the gate for the CLI; the Auth Lambda's Allow-list is
 * the gate for Visitors.
 */
export class Identity extends Construct {
  readonly userPool: cognito.UserPool;
  readonly webClient: cognito.UserPoolClient;
  /** What the Auth Lambda needs: `COGNITO_CLIENT_ID`, `COGNITO_ISSUER`, `COGNITO_DOMAIN`. */
  readonly webClientId: string;
  readonly issuer: string;
  /** Hosted UI host name, without scheme. */
  readonly loginDomain: string;
  readonly cliClient: cognito.UserPoolClient;
  readonly identityPool: cognito.CfnIdentityPool;
  readonly ownerRole: iam.Role;

  constructor(scope: Construct, id: string, props: IdentityProps) {
    super(scope, id);
    const stack = Stack.of(this);
    const ownerEmail = props.ownerEmail.toLowerCase();

    this.userPool = new cognito.UserPool(this, "UserPool", {
      selfSignUpEnabled: false,
      standardAttributes: { email: { required: true, mutable: true } },
      accountRecovery: cognito.AccountRecovery.NONE,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    this.addOwnerOnlyCliTrigger(ownerEmail);
    const google = this.addGoogleProvider();
    const domain = this.userPool.addDomain("LoginDomain", {
      cognitoDomain: { domainPrefix: uniqueDomainPrefix(stack) },
    });

    // Public: the Auth Lambda sends no client secret and uses PKCE.
    this.webClient = this.userPool.addClient("WebClient", {
      generateSecret: false,
      authFlows: { userSrp: false },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.GOOGLE],
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
        callbackUrls: [`https://auth.${props.tunnelDomain}${WEB_CALLBACK_PATH}`],
      },
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
    });

    this.cliClient = this.userPool.addClient("CliClient", {
      generateSecret: false,
      authFlows: { userSrp: false },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.GOOGLE],
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        // Cognito allows plain-http callbacks for `localhost` only.
        callbackUrls: [`http://localhost:${CLI_CALLBACK_PORT}${WEB_CALLBACK_PATH}`],
      },
      refreshTokenValidity: CLI_REFRESH_TOKEN_VALIDITY,
      idTokenValidity: TOKEN_VALIDITY,
      accessTokenValidity: TOKEN_VALIDITY,
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
    });
    this.webClientId = this.webClient.userPoolClientId;
    this.issuer = `https://cognito-idp.${stack.region}.amazonaws.com/${this.userPool.userPoolId}`;
    this.loginDomain = `${domain.domainName}.auth.${stack.region}.amazoncognito.com`;
    new ssm.StringParameter(this, "CliClientIdParameter", {
      parameterName: CLI_CLIENT_PARAMETER,
      stringValue: this.cliClient.userPoolClientId,
    });
    this.webClient.node.addDependency(google);
    this.cliClient.node.addDependency(google);

    this.identityPool = new cognito.CfnIdentityPool(this, "IdentityPool", {
      allowUnauthenticatedIdentities: false,
      allowClassicFlow: false,
      cognitoIdentityProviders: [
        {
          clientId: this.cliClient.userPoolClientId,
          providerName: this.userPool.userPoolProviderName,
          serverSideTokenCheck: true,
        },
      ],
    });

    this.ownerRole = this.createOwnerRole(props.table);
    this.allowSigningKeyRotation(props.signingKeys);
    new cognito.CfnIdentityPoolRoleAttachment(this, "RoleMapping", {
      identityPoolId: this.identityPool.ref,
      // Cognito requires `roles`. It is the fallback for an identity that no mapping covers, so it
      // must grant nothing: the Owner role is reachable only through the Rules mapping below.
      roles: { authenticated: this.createUnmappedRole().roleArn },
      roleMappings: {
        // The key is only a label: `identityProvider` names the provider.
        CliClient: {
          type: "Rules",
          ambiguousRoleResolution: "Deny",
          identityProvider: `${this.userPool.userPoolProviderName}:${this.cliClient.userPoolClientId}`,
          rulesConfiguration: {
            rules: [
              {
                claim: "email",
                matchType: "Equals",
                value: ownerEmail,
                roleArn: this.ownerRole.roleArn,
              },
            ],
          },
        },
      },
    });

    // Scoped to the stack so the output keys are the plain names `tunnel init` reads.
    new CfnOutput(stack, "UserPoolId", { value: this.userPool.userPoolId });
    new CfnOutput(stack, "CliAppClientId", { value: this.cliClient.userPoolClientId });
    new CfnOutput(stack, "CognitoLoginDomain", {
      value: this.loginDomain,
    });
    new CfnOutput(stack, "IdentityPoolId", { value: this.identityPool.ref });
  }

  /**
   * `tunnel revoke` describes the store, reads `current` (rotation moves it to
   * `previous`) and writes both slots with one `UpdateKeys`.
   */
  private allowSigningKeyRotation(signingKeys: SigningKeyStore): void {
    this.ownerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          "cloudfront-keyvaluestore:DescribeKeyValueStore",
          "cloudfront-keyvaluestore:GetKey",
          "cloudfront-keyvaluestore:UpdateKeys",
        ],
        resources: [signingKeys.store.keyValueStoreArn],
      }),
    );
  }

  private addOwnerOnlyCliTrigger(ownerEmail: string): void {
    const stack = Stack.of(this);
    const trigger = new lambda.Function(this, "PreTokenGeneration", {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: "index.handler",
      code: lambda.Code.fromInline(PRE_TOKEN_GENERATION_SOURCE),
      timeout: Duration.seconds(5),
      logGroup: createLogGroup(this, "PreTokenGenerationLogs"),
      environment: { OWNER_EMAIL: ownerEmail, CLI_CLIENT_PARAMETER },
    });
    // A literal ARN: referencing the parameter resource would make the
    // trigger depend on the client, which depends on the pool, which needs it.
    trigger.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:${stack.partition}:ssm:${stack.region}:${stack.account}:parameter${CLI_CLIENT_PARAMETER}`,
        ],
      }),
    );
    this.userPool.addTrigger(cognito.UserPoolOperation.PRE_TOKEN_GENERATION, trigger);
  }

  private addGoogleProvider(): cognito.UserPoolIdentityProviderGoogle {
    const secret = secretsmanager.Secret.fromSecretNameV2(
      this,
      "GoogleOAuthSecret",
      GOOGLE_OAUTH_SECRET_NAME,
    );
    return new cognito.UserPoolIdentityProviderGoogle(this, "Google", {
      userPool: this.userPool,
      // Both are CloudFormation dynamic references, resolved at deploy time.
      clientId: secret.secretValueFromJson("clientId").unsafeUnwrap(),
      clientSecretValue: secret.secretValueFromJson("clientSecret"),
      scopes: ["openid", "email", "profile"],
      attributeMapping: {
        email: cognito.ProviderAttribute.GOOGLE_EMAIL,
        custom: { email_verified: cognito.ProviderAttribute.other("email_verified") },
      },
    });
  }

  private authenticatedIdentityPrincipal(): iam.FederatedPrincipal {
    return new iam.FederatedPrincipal(
      "cognito-identity.amazonaws.com",
      {
        StringEquals: { "cognito-identity.amazonaws.com:aud": this.identityPool.ref },
        "ForAnyValue:StringLike": { "cognito-identity.amazonaws.com:amr": "authenticated" },
      },
      "sts:AssumeRoleWithWebIdentity",
    );
  }

  private createUnmappedRole(): iam.Role {
    return new iam.Role(this, "UnmappedRole", {
      assumedBy: this.authenticatedIdentityPrincipal(),
      description: "Permits nothing: the identity pool's default for an identity no Rule maps.",
    });
  }

  private createOwnerRole(table: dynamodb.ITable): iam.Role {
    const stack = Stack.of(this);
    const role = new iam.Role(this, "OwnerRole", {
      assumedBy: this.authenticatedIdentityPrincipal(),
      description: "The Owner's CLI: IoT on the Tunnel topics and the registry table.",
    });
    const iotArn = (resource: string) =>
      `arn:${stack.partition}:iot:${stack.region}:${stack.account}:${resource}`;
    const generation = "?".repeat(GENERATION_LENGTH);

    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["iot:Connect"],
        resources: [iotArn(`client/*-${generation}`)],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        actions: ["iot:Connect"],
        resources: [iotArn(`client/${BRIDGE_CLIENT_PREFIX}*`)],
      }),
    );
    // `*` because AWS documents the target of AttachPolicy for a Cognito
    // identity as a non-ARN id and its Cognito examples use `*`; a policy-scoped
    // ARN is expected to be denied. Unverified until the deployed check. The CLI
    // always attaches CLI_IOT_POLICY_NAME, and the role can neither list nor
    // detach policies.
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["iot:AttachPolicy"],
        resources: ["*"],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["iot:Publish"],
        resources: [iotArn("topic/t/v1/*/s/*")],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["iot:Receive"],
        resources: [iotArn("topic/t/v1/*/g/*/req")],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["iot:Subscribe"],
        resources: [iotArn("topicfilter/t/v1/*/g/*/req")],
      }),
    );
    // GetItem: visitors ls, names release. PutItem: allow add. UpdateItem:
    // claim and heartbeat, visitors add and rm. DeleteItem: names release,
    // allow rm. Scan: names ls, allow ls, and allow rm finding Tunnel items.
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:Scan",
        ],
        resources: [table.tableArn],
      }),
    );
    return role;
  }
}

/**
 * Cognito domain prefixes are unique per region and may not contain "aws",
 * "amazon" or "cognito". The first block of the stack's id is stable for the
 * life of the stack and derived from nothing personal.
 */
function uniqueDomainPrefix(stack: Stack): string {
  const stackGuid = Fn.select(2, Fn.split("/", stack.stackId));
  return `tunnel-${Fn.select(0, Fn.split("-", stackGuid))}`;
}
