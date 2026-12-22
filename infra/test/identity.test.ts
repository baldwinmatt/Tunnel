import { readFileSync } from "node:fs";
import { Template, Match } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { TunnelApp } from "../lib/app.ts";
import { parseDeployConfig } from "../lib/config.ts";
import {
  CLI_CALLBACK_PORT,
  CLI_CLIENT_PARAMETER,
  CLI_IOT_POLICY_NAME,
  GENERATION_LENGTH,
  GOOGLE_OAUTH_SECRET_NAME,
} from "../lib/identity.ts";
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
  const cli = () =>
    clients().find((c) => c.Properties.CallbackURLs[0].startsWith("http://"))?.Properties;
  const web = () =>
    clients().find((c) => c.Properties.CallbackURLs[0].startsWith("https://"))?.Properties;

  it("has exactly two clients, both public: the Auth Lambda sends no client secret", () => {
    expect(clients()).toHaveLength(2);
    for (const client of clients()) {
      expect(client.Properties.GenerateSecret).toBe(false);
    }
    expect(cli()).toBeDefined();
    expect(web()).toBeDefined();
  });

  it("gives the CLI client the code grant only, Google only, and one fixed loopback callback", () => {
    expect(cli()).toMatchObject({
      AllowedOAuthFlows: ["code"],
      AllowedOAuthFlowsUserPoolClient: true,
      SupportedIdentityProviders: ["Google"],
      CallbackURLs: [`http://localhost:${CLI_CALLBACK_PORT}/callback`],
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
  });

  it("sets the `roles` Cognito requires to a role that permits nothing, never the Owner role", () => {
    const [attachment] = Object.values(
      tunnel.findResources("AWS::Cognito::IdentityPoolRoleAttachment"),
    );
    const roles = attachment?.Properties.Roles;
    expect(Object.keys(roles)).toEqual(["authenticated"]);
    const fallbackId = roles.authenticated["Fn::GetAtt"][0] as string;
    expect(fallbackId).toMatch(/^IdentityUnmappedRole/);
    expect(JSON.stringify(roles)).not.toContain("IdentityOwnerRole");
    const policiesOfFallback = Object.values(tunnel.findResources("AWS::IAM::Policy")).filter(
      (policy) => JSON.stringify(policy.Properties.Roles).includes(fallbackId),
    );
    expect(policiesOfFallback).toEqual([]);
    const fallback = tunnel.findResources("AWS::IAM::Role")[fallbackId];
    expect(fallback?.Properties.ManagedPolicyArns).toBeUndefined();
    expect(fallback?.Properties.Policies).toBeUndefined();
  });

  it("lets only this identity pool's authenticated identities assume the Owner role", () => {
    tunnel.hasResourceProperties("AWS::IAM::Role", {
      Description: Match.stringLikeRegexp("^The Owner's CLI"),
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

  it("allows exactly the IoT, registry and signing-key actions the CLI uses, and nothing else", () => {
    const actions = ownerStatements().flatMap(actionsOf).sort();
    expect(actions).toEqual(
      [
        "cloudfront-keyvaluestore:DescribeKeyValueStore",
        "cloudfront-keyvaluestore:GetKey",
        "cloudfront-keyvaluestore:UpdateKeys",
        "dynamodb:DeleteItem",
        "dynamodb:GetItem",
        "dynamodb:PutItem",
        "dynamodb:Scan",
        "dynamodb:UpdateItem",
        "iot:AttachPolicy",
        "iot:Connect",
        "iot:Connect",
        "iot:Publish",
        "iot:Receive",
        "iot:Subscribe",
      ].sort(),
    );
  });

  it("denies connecting as a bridge client id", () => {
    const denies = ownerStatements().filter((statement) => statement.Effect === "Deny");
    expect(denies).toHaveLength(1);
    expect(actionsOf(denies[0]!)).toEqual(["iot:Connect"]);
    expect(resourceText(denies[0])).toContain("client/br_*");
  });

  it("may attach policies (resource `*`, the one such action) but never list or detach", () => {
    expect(byAction("iot:AttachPolicy")).toHaveLength(1);
    expect(byAction("iot:AttachPolicy")[0]?.Resource).toBe("*");
    const iotActions = ownerStatements()
      .flatMap(actionsOf)
      .filter((a) => a.startsWith("iot:"));
    expect(iotActions).not.toContain("iot:DetachPolicy");
    expect(iotActions.filter((a) => /Policy/.test(a))).toEqual(["iot:AttachPolicy"]);
  });

  it("names the CLI IoT policy as the Rust CLI does", () => {
    const rust = readFileSync(
      new URL("../../crates/tunnel-cli/src/credentials.rs", import.meta.url),
      "utf8",
    );
    expect(rust).toContain(`pub const IOT_POLICY_NAME: &str = "${CLI_IOT_POLICY_NAME}";`);
    tunnel.hasResourceProperties("AWS::IoT::Policy", { PolicyName: CLI_IOT_POLICY_NAME });
  });

  it("limits MQTT connect to client ids shaped `{name}-{generation}`", () => {
    const [connect] = byAction("iot:Connect").filter((s) => s.Effect === "Allow");
    expect(resourceText(connect)).toContain(`client/*-${"?".repeat(GENERATION_LENGTH)}`);
  });

  it("limits topics to the Tunnel topic tree", () => {
    expect(resourceText(byAction("iot:Publish")[0])).toContain("topic/t/v1/*/s/*");
    expect(resourceText(byAction("iot:Receive")[0])).toContain("topic/t/v1/*/g/*/req");
    expect(resourceText(byAction("iot:Subscribe")[0])).toContain("topicfilter/t/v1/*/g/*/req");
  });

  it("lets the CLI rotate the signing keys on that one store and no other", () => {
    const keyActions = ownerStatements().filter((statement) =>
      actionsOf(statement).some((action) => action.startsWith("cloudfront-keyvaluestore:")),
    );
    expect(keyActions).toHaveLength(1);
    expect(actionsOf(keyActions[0]!).sort()).toEqual([
      "cloudfront-keyvaluestore:DescribeKeyValueStore",
      "cloudfront-keyvaluestore:GetKey",
      "cloudfront-keyvaluestore:UpdateKeys",
    ]);
    expect(keyActions[0]?.Effect).toBe("Allow");
    expect(keyActions[0]?.Resource).toEqual({
      "Fn::GetAtt": [expect.stringMatching(/^SigningKeys.*Store/), "Arn"],
    });
  });

  it("scopes the registry actions to the one table, with no wildcard resource", () => {
    const [dynamo] = byAction("dynamodb:GetItem");
    expect(resourceText(dynamo)).toContain("Registry");
    expect(resourceText(dynamo)).not.toContain('"*"');
    for (const statement of ownerStatements().filter(
      (s) => !actionsOf(s).includes("iot:AttachPolicy"),
    )) {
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
      "SigningKeyStoreArn",
    ]) {
      expect(outputs).toContain(name);
    }
  });

  it("publishes every output the CLI's config reads", () => {
    const config = readFileSync(
      new URL("../../crates/tunnel-cli/src/config.rs", import.meta.url),
      "utf8",
    );
    const read = [...config.matchAll(/output: Some\("(\w+)"\)/g)].map((match) => match[1]);
    expect(read).toHaveLength(9);
    expect(Object.keys(tunnel.toJSON().Outputs)).toEqual(expect.arrayContaining(read));
  });

  it("holds no personal value beyond the example config", () => {
    const text = JSON.stringify(tunnel.toJSON());
    const emails = new Set(text.match(/[\w.+-]+@[\w.-]+\.[a-z]+/gi));
    expect([...emails]).toEqual(["owner@example.test"]);
    const accountIds = new Set(text.match(/\b\d{12}\b/g));
    expect([...accountIds]).toEqual([OFFLINE_ACCOUNT]);
  });
});

describe("Pre Token Generation trigger", () => {
  const trigger = () =>
    Object.values(tunnel.findResources("AWS::Lambda::Function")).find(
      (fn) => fn.Properties.Environment?.Variables?.CLI_CLIENT_PARAMETER,
    )?.Properties;

  it("is the user pool's V1 trigger, with the Owner email lowercased and no client id in its environment", () => {
    const [pool] = Object.values(tunnel.findResources("AWS::Cognito::UserPool"));
    expect(Object.keys(pool?.Properties.LambdaConfig)).toEqual(["PreTokenGeneration"]);
    expect(trigger()?.Environment.Variables).toEqual({
      OWNER_EMAIL: "owner@example.test",
      CLI_CLIENT_PARAMETER,
    });
  });

  it("reads the CLI client id from SSM, which the stack fills from the client", () => {
    tunnel.hasResourceProperties("AWS::SSM::Parameter", {
      Name: CLI_CLIENT_PARAMETER,
      Value: { Ref: Match.stringLikeRegexp("^IdentityUserPoolCliClient") },
    });
    const policy = Object.values(tunnel.findResources("AWS::IAM::Policy")).find((p) =>
      JSON.stringify(p.Properties.Roles).includes("PreTokenGeneration"),
    );
    const statements = policy?.Properties.PolicyDocument.Statement;
    expect(statements).toHaveLength(1);
    expect(statements[0].Action).toBe("ssm:GetParameter");
    expect(JSON.stringify(statements[0].Resource)).toContain(`parameter${CLI_CLIENT_PARAMETER}`);
  });

  it("may be invoked by the user pool", () => {
    tunnel.hasResourceProperties("AWS::Lambda::Permission", {
      Action: "lambda:InvokeFunction",
      Principal: "cognito-idp.amazonaws.com",
    });
  });
});

describe("what the Auth Lambda is given", () => {
  it("exposes the web client id, issuer and login host", () => {
    const environment = Object.values(tunnel.findResources("AWS::Lambda::Function")).find(
      (fn) => fn.Properties.Environment?.Variables?.KVS_ARN,
    )?.Properties.Environment.Variables;
    expect(JSON.stringify(environment.COGNITO_CLIENT_ID)).toContain("IdentityUserPoolWebClient");
    expect(JSON.stringify(environment.COGNITO_ISSUER)).toContain(
      "https://cognito-idp.example-region-1.amazonaws.com/",
    );
    expect(JSON.stringify(environment.COGNITO_DOMAIN)).toContain(
      ".auth.example-region-1.amazoncognito.com",
    );
    expect(JSON.stringify(environment.COGNITO_DOMAIN)).not.toContain("https://");
  });
});
