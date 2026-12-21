import { readFileSync } from "node:fs";
import { Template, Match } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { TunnelApp } from "../lib/app.ts";
import { parseDeployConfig } from "../lib/config.ts";
import { CLI_CALLBACK_PORT, GENERATION_LENGTH, GOOGLE_OAUTH_SECRET_NAME } from "../lib/identity.ts";
import { OFFLINE_ACCOUNT } from "../lib/offline.ts";

const exampleConfig = parseDeployConfig(
  JSON.parse(readFileSync(new URL("../../deploy.config.example.json", import.meta.url), "utf8")),
  {},
);
const app = new TunnelApp(exampleConfig, { offline: true, skipBundling: true });
const tunnel = Template.fromStack(app.tunnelStack);

type Statement = { Effect: string; Action: string | string[]; Resource: unknown };

function ownerStatements(): Statement[] {
  const policies = Object.values(tunnel.findResources("AWS::IAM::Policy")).filter((policy) =>
    JSON.stringify(policy.Properties.Roles).includes("IdentityOwnerRole"),
  );
  expect(policies).toHaveLength(1);
  return policies[0]?.Properties.PolicyDocument.Statement;
}

const actionsOf = (statement: Statement) => [statement.Action].flat();

describe("user pool", () => {
  it("allows no self sign-up and keeps the pool on a retain policy", () => {
    tunnel.hasResource("AWS::Cognito::UserPool", {
      Properties: {
        AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
        DeletionProtection: "ACTIVE",
      },
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
    });
  });

  it("has Google as its only identity provider, mapping the email and its verification", () => {
    tunnel.resourceCountIs("AWS::Cognito::UserPoolIdentityProvider", 1);
    tunnel.hasResourceProperties("AWS::Cognito::UserPoolIdentityProvider", {
      ProviderType: "Google",
      AttributeMapping: { email: "email", email_verified: "email_verified" },
    });
  });

  it("takes the Google client id and secret from Secrets Manager, never as literals", () => {
    const [provider] = Object.values(
      tunnel.findResources("AWS::Cognito::UserPoolIdentityProvider"),
    );
    const details = JSON.stringify(provider?.Properties.ProviderDetails);
    expect(details).toContain(`{{resolve:secretsmanager:`);
    expect(details).toContain(`${GOOGLE_OAUTH_SECRET_NAME}`);
    expect(details).toContain(":SecretString:clientId::");
    expect(details).toContain(":SecretString:clientSecret::");
  });

  it("has a hosted UI domain", () => {
    tunnel.resourceCountIs("AWS::Cognito::UserPoolDomain", 1);
  });
});

describe("app clients", () => {
  const clients = () => Object.values(tunnel.findResources("AWS::Cognito::UserPoolClient"));
  const cli = () => clients().find((c) => c.Properties.GenerateSecret === false)?.Properties;
  const web = () => clients().find((c) => c.Properties.GenerateSecret === true)?.Properties;

  it("has exactly two: a confidential web client and a public CLI client", () => {
    expect(clients()).toHaveLength(2);
    expect(cli()).toBeDefined();
    expect(web()).toBeDefined();
  });

  it("gives the CLI client the code grant only, Google only, and one fixed loopback callback", () => {
    expect(cli()).toMatchObject({
      AllowedOAuthFlows: ["code"],
      AllowedOAuthFlowsUserPoolClient: true,
      SupportedIdentityProviders: ["Google"],
      CallbackURLs: [`http://127.0.0.1:${CLI_CALLBACK_PORT}/callback`],
      EnableTokenRevocation: true,
      RefreshTokenValidity: 30 * 24 * 60,
    });
    expect(cli()?.ExplicitAuthFlows).toEqual(["ALLOW_REFRESH_TOKEN_AUTH"]);
    expect(cli()?.AllowedOAuthFlows).not.toContain("implicit");
  });

  it("keeps the CLI callback port in step with the Rust constant", () => {
    const rust = readFileSync(
      new URL("../../crates/tunnel-cli/src/login.rs", import.meta.url),
      "utf8",
    );
    expect(rust).toContain(`pub const CALLBACK_PORT: u16 = ${CLI_CALLBACK_PORT};`);
  });

  it("gives the web client the Auth Lambda callback on the login host only", () => {
    expect(web()).toMatchObject({
      AllowedOAuthFlows: ["code"],
      SupportedIdentityProviders: ["Google"],
      CallbackURLs: ["https://auth.t.example.test/callback"],
    });
  });

  it("makes both clients wait for the Google provider", () => {
    for (const client of Object.values(tunnel.findResources("AWS::Cognito::UserPoolClient"))) {
      expect(JSON.stringify(client.DependsOn)).toContain("Google");
    }
  });
});

describe("identity pool", () => {
  it("refuses unauthenticated identities and the classic flow", () => {
    tunnel.hasResourceProperties("AWS::Cognito::IdentityPool", {
      AllowUnauthenticatedIdentities: false,
      AllowClassicFlow: false,
    });
  });

  it("trusts only the CLI client of the user pool, with the token checked server side", () => {
    const [pool] = Object.values(tunnel.findResources("AWS::Cognito::IdentityPool"));
    expect(pool?.Properties.CognitoIdentityProviders).toHaveLength(1);
    expect(pool?.Properties.CognitoIdentityProviders[0].ServerSideTokenCheck).toBe(true);
    expect(JSON.stringify(pool?.Properties.CognitoIdentityProviders[0].ClientId)).toContain(
      "IdentityUserPoolCliClient",
    );
    expect(pool?.Properties.SupportedLoginProviders).toBeUndefined();
  });

  it("maps only the Owner's email to the Owner role and denies every other login", () => {
    const [attachment] = Object.values(
      tunnel.findResources("AWS::Cognito::IdentityPoolRoleAttachment"),
    );
    const mappings = Object.values(attachment?.Properties.RoleMappings) as Array<{
      Type: string;
      AmbiguousRoleResolution: string;
      RulesConfiguration: { Rules: Array<Record<string, unknown>> };
    }>;
    expect(mappings).toHaveLength(1);
    expect(mappings[0]?.Type).toBe("Rules");
    expect(mappings[0]?.AmbiguousRoleResolution).toBe("Deny");
    expect(mappings[0]?.RulesConfiguration.Rules).toEqual([
      {
        Claim: "email",
        MatchType: "Equals",
        Value: "owner@example.test",
        RoleARN: { "Fn::GetAtt": [expect.stringMatching(/^IdentityOwnerRole/), "Arn"] },
      },
    ]);
    expect(attachment?.Properties.Roles).toBeUndefined();
  });

  it("lets only this identity pool's authenticated identities assume the Owner role", () => {
    tunnel.hasResourceProperties("AWS::IAM::Role", {
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Action: "sts:AssumeRoleWithWebIdentity",
            Effect: "Allow",
            Principal: { Federated: "cognito-identity.amazonaws.com" },
            Condition: {
              StringEquals: { "cognito-identity.amazonaws.com:aud": Match.anyValue() },
              "ForAnyValue:StringLike": { "cognito-identity.amazonaws.com:amr": "authenticated" },
            },
          },
        ],
      },
    });
  });
});

describe("Owner role policy", () => {
  const byAction = (action: string) =>
    ownerStatements().filter((statement) => actionsOf(statement).includes(action));
  const resourceText = (statement: Statement | undefined) => JSON.stringify(statement?.Resource);

  it("allows exactly the IoT and registry actions the CLI uses, and nothing else", () => {
    const actions = ownerStatements().flatMap(actionsOf).sort();
    expect(actions).toEqual(
      [
        "dynamodb:DeleteItem",
        "dynamodb:GetItem",
        "dynamodb:PutItem",
        "dynamodb:Scan",
        "dynamodb:UpdateItem",
        "iot:Connect",
        "iot:Publish",
        "iot:Receive",
        "iot:Subscribe",
      ].sort(),
    );
    expect(ownerStatements().every((statement) => statement.Effect === "Allow")).toBe(true);
  });

  it("limits MQTT connect to client ids shaped `{name}-{generation}`", () => {
    const [connect] = byAction("iot:Connect");
    expect(resourceText(connect)).toContain(`client/*-${"?".repeat(GENERATION_LENGTH)}`);
  });

  it("limits topics to the Tunnel topic tree", () => {
    expect(resourceText(byAction("iot:Publish")[0])).toContain("topic/t/v1/*/s/*");
    expect(resourceText(byAction("iot:Receive")[0])).toContain("topic/t/v1/*/g/*/req");
    expect(resourceText(byAction("iot:Subscribe")[0])).toContain("topicfilter/t/v1/*/g/*/req");
  });

  it("scopes the registry actions to the one table, with no wildcard resource", () => {
    const [dynamo] = byAction("dynamodb:GetItem");
    expect(resourceText(dynamo)).toContain("Registry");
    expect(resourceText(dynamo)).not.toContain('"*"');
    for (const statement of ownerStatements()) {
      expect(statement.Resource).not.toBe("*");
      expect(resourceText(statement)).not.toMatch(/arn:[^"]*:\*"/);
    }
  });
});

describe("outputs and the example config", () => {
  it("publishes what `tunnel init` reads", () => {
    const outputs = Object.keys(tunnel.toJSON().Outputs);
    for (const name of [
      "UserPoolId",
      "CliAppClientId",
      "CognitoLoginDomain",
      "IdentityPoolId",
      "TunnelDomain",
      "HomeRegion",
      "IotDataEndpoint",
      "RegistryTableName",
      "SchemaVersion",
    ]) {
      expect(outputs).toContain(name);
    }
  });

  it("holds no personal value beyond the example config", () => {
    const text = JSON.stringify(tunnel.toJSON());
    const emails = new Set(text.match(/[\w.+-]+@[\w.-]+\.[a-z]+/gi));
    expect([...emails]).toEqual(["owner@example.test"]);
    const accountIds = new Set(text.match(/\b\d{12}\b/g));
    expect([...accountIds]).toEqual([OFFLINE_ACCOUNT]);
    expect(text).not.toMatch(/\.(com|net|org|io|dev)\//);
  });
});
