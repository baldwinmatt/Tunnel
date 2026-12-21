import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { buildApp } from "../lib/app.ts";
import { DEPLOY_CONFIG_KEYS, parseDeployConfig } from "../lib/config.ts";

const configUrl = new URL("../deploy.config.json", import.meta.url);

// `-c key=value` overrides come from the CDK context, which the CLI passes to the app via env.
const probe = new App({ autoSynth: false });
const overrides = Object.fromEntries(
  DEPLOY_CONFIG_KEYS.map((key) => [key, probe.node.tryGetContext(key) as unknown]),
);

const fileValues = JSON.parse(readFileSync(configUrl, "utf8")) as Record<string, unknown>;
const config = parseDeployConfig(fileValues, overrides);

// `.test` is reserved by IANA and can never be deployed, so it marks the credential-free example config.
const offline = config.parentDomain.endsWith(".test");
buildApp(config, { offline }).synth();
