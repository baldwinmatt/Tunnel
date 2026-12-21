import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { TunnelApp } from "../lib/app.ts";
import { DEPLOY_CONFIG_KEYS, parseDeployConfig } from "../lib/config.ts";
import { isOfflineConfig } from "../lib/offline.ts";

const configUrl = new URL("../deploy.config.json", import.meta.url);

// `-c key=value` overrides come from the CDK context, which the CLI passes to the app via env.
const probe = new App({ autoSynth: false });
const overrides = Object.fromEntries(
  DEPLOY_CONFIG_KEYS.map((key) => [key, probe.node.tryGetContext(key) as unknown]),
);

const fileValues = JSON.parse(readFileSync(configUrl, "utf8")) as Record<string, unknown>;
const config = parseDeployConfig(fileValues, overrides);

const allowInsecureStub = String(probe.node.tryGetContext("allowInsecureStub")) === "true";
new TunnelApp(config, { offline: isOfflineConfig(config), allowInsecureStub }).synth();
