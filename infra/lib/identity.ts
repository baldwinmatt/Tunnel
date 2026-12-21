import { CfnOutput, Duration, Fn, RemovalPolicy, Stack } from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import type * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";

/** The Owner creates this secret once, as JSON `{"clientId": "...", "clientSecret": "..."}`. */
export const GOOGLE_OAUTH_SECRET_NAME = "tunnel/google-oauth";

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

    const google = this.addGoogleProvider();
    const domain = this.userPool.addDomain("LoginDomain", {
      cognitoDomain: { domainPrefix: uniqueDomainPrefix(stack) },
    });

    this.webClient = this.userPool.addClient("WebClient", {
      generateSecret: true,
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
        callbackUrls: [`http://127.0.0.1:${CLI_CALLBACK_PORT}${WEB_CALLBACK_PATH}`],
      },
      refreshTokenValidity: CLI_REFRESH_TOKEN_VALIDITY,
      idTokenValidity: TOKEN_VALIDITY,
      accessTokenValidity: TOKEN_VALIDITY,
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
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
    new cognito.CfnIdentityPoolRoleAttachment(this, "RoleMapping", {
      identityPoolId: this.identityPool.ref,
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
      value: `${domain.domainName}.auth.${stack.region}.amazoncognito.com`,
    });
    new CfnOutput(stack, "IdentityPoolId", { value: this.identityPool.ref });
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

  private createOwnerRole(table: dynamodb.ITable): iam.Role {
    const stack = Stack.of(this);
    const role = new iam.Role(this, "OwnerRole", {
      assumedBy: new iam.FederatedPrincipal(
        "cognito-identity.amazonaws.com",
        {
          StringEquals: { "cognito-identity.amazonaws.com:aud": this.identityPool.ref },
          "ForAnyValue:StringLike": { "cognito-identity.amazonaws.com:amr": "authenticated" },
        },
        "sts:AssumeRoleWithWebIdentity",
      ),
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
