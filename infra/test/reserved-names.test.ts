import { readFileSync } from "node:fs";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { TunnelApp } from "../lib/app.ts";
import { parseDeployConfig } from "../lib/config.ts";

const reservedNames: string[] = JSON.parse(
  readFileSync(new URL("../../spec/reserved-names.json", import.meta.url), "utf8"),
);

describe("reserved names", () => {
  it("are the nine unique, well-formed labels the spec lists", () => {
    expect(reservedNames).toHaveLength(9);
    expect(new Set(reservedNames).size).toBe(reservedNames.length);
    for (const name of reservedNames) expect(name).toMatch(/^[a-z0-9]([a-z0-9-]{1,30})[a-z0-9]$/);
  });

  it("include the label of every hostname the stack itself serves under the Tunnel domain", () => {
    const config = parseDeployConfig(
      JSON.parse(
        readFileSync(new URL("../../deploy.config.example.json", import.meta.url), "utf8"),
      ),
      {},
    );
    const app = new TunnelApp(config, { offline: true, skipBundling: true });
    const template = Template.fromStack(app.tunnelStack);
    const functions = Object.values(template.findResources("AWS::Lambda::Function"));
    const loginHosts = functions
      .map((resource) => resource.Properties.Environment?.Variables?.LOGIN_HOST)
      .filter((host): host is string => typeof host === "string");
    expect(loginHosts).toHaveLength(1);
    expect(reservedNames).toContain(loginHosts[0]!.split(".")[0]);
  });
});
