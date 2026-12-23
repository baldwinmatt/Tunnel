import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { parseEnvFile } from "../lib/envfile.ts";
import { killCommands, renderShell, resumeCommands } from "../lib/runbook-commands.ts";

const repo = join(import.meta.dirname, "..", "..");
const deployCheck = join(repo, "deploy-check");

function filesUnder(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (entry === "results" || entry === "env.local" || entry === "node_modules") return [];
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

const authored = [
  ...filesUnder(deployCheck),
  join(repo, "docs", "runbooks.md"),
  join(repo, "docs", "release-checklist.md"),
  join(repo, "docs", "deploy.md"),
  join(repo, "docs", "cli.md"),
  join(repo, "docs", "known-limits.md"),
  join(repo, "README.md"),
].filter((path) => existsSync(path) && !path.includes(`${join("deploy-check", "test")}`));

describe("scripts", () => {
  it("parse under bash -n", () => {
    const scripts = filesUnder(deployCheck).filter((path) => path.endsWith(".sh"));
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const script of scripts) {
      expect(() => execFileSync("bash", ["-n", script]), script).not.toThrow();
    }
  });

  it("use strict mode in every entry script", () => {
    for (const name of ["run.sh", "capacity.sh"]) {
      expect(readFileSync(join(deployCheck, name), "utf8")).toContain("set -euo pipefail");
    }
  });
});

describe("no personal values", () => {
  const allowedHosts = /(^|\.)(amazonaws|amazon|google|github|claude|anthropic)\.com$/;

  it.each(authored.map((path) => [relative(repo, path), path]))("%s", (_name, path) => {
    const text = readFileSync(path!, "utf8");

    const accounts = (text.match(/\b\d{12}\b/g) ?? []).filter((id) => id !== "123456789012");
    expect(accounts, "account ids").toEqual([]);

    const emails = (text.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? []).filter(
      (email) => !email.endsWith("@example.test"),
    );
    expect(emails, "emails").toEqual([]);

    const regions = (text.match(/\b(?:us|eu|ap|sa|ca|me|af|il)-[a-z]+-\d\b/g) ?? []).filter(
      (region) => region !== "us-east-1",
    );
    expect(regions, "regions").toEqual([]);

    const hosts = (
      text.match(
        /\b(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|app|me|co|uk|de|fr|nl|info|biz|xyz|cloud)\b/gi,
      ) ?? []
    ).filter((host) => !allowedHosts.test(host.toLowerCase()));
    expect(hosts, "domains").toEqual([]);
  });
});

describe("env.example", () => {
  const values = parseEnvFile(readFileSync(join(deployCheck, "env.example"), "utf8"));
  const neutralDefaults = new Set([
    "TUNNEL_NAME",
    "TUNNEL_BIN",
    "FIXTURE_PORT",
    "BRIDGE_RESERVED_CONCURRENCY",
  ]);

  it("holds placeholders or blanks only", () => {
    for (const [key, value] of Object.entries(values)) {
      if (value === "" || neutralDefaults.has(key)) continue;
      expect(value, key).toMatch(/example/);
    }
  });

  it("declares every key the loader reads", () => {
    const source = readFileSync(join(deployCheck, "lib", "envfile.ts"), "utf8");
    const read = [...source.matchAll(/(?:optional|integer)\(raw, "([A-Z_]+)"/g)].map(
      (match) => match[1]!,
    );
    for (const key of read) expect(values, key).toHaveProperty(key);
  });
});

describe("run.sh without a configured environment", () => {
  function runWith(envFile: string) {
    const bin = mkdtempSync(join(tmpdir(), "deploy-check-bin-"));
    const marker = join(bin, "aws-was-called");
    writeFileSync(join(bin, "aws"), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
    chmodSync(join(bin, "aws"), 0o755);
    const result = spawnSync("bash", [join(deployCheck, "run.sh")], {
      env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}`, DEPLOY_CHECK_ENV: envFile },
      encoding: "utf8",
    });
    return { result, awsCalled: existsSync(marker) };
  }

  it("fails with a clear message and makes no AWS call when env.local is missing", () => {
    const { result, awsCalled } = runWith(join(tmpdir(), "deploy-check-no-such-file"));
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/not found[\s\S]*env\.example/);
    expect(awsCalled).toBe(false);
  });

  it("refuses the untouched template and makes no AWS call", () => {
    const copy = join(mkdtempSync(join(tmpdir(), "deploy-check-env-")), "env.local");
    copyFileSync(join(deployCheck, "env.example"), copy);
    const { result, awsCalled } = runWith(copy);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/placeholder/);
    expect(awsCalled).toBe(false);
  });
});

describe("kill switch runbook", () => {
  const runbook = existsSync(join(repo, "docs", "runbooks.md"))
    ? readFileSync(join(repo, "docs", "runbooks.md"), "utf8")
    : "";
  const schema = readFileSync(join(repo, "docs", "registry-schema.md"), "utf8");
  const target = {
    functionName: "<BridgeFunctionName output>",
    table: "<RegistryTableName output>",
  };

  it("uses the kill flag key the registry schema defines", () => {
    expect(schema).toMatch(/\| Kill flag \| `KILL` \|/);
  });

  it.each([
    ["engage", killCommands(target)],
    ["resume", resumeCommands({ ...target, concurrency: 50 })],
  ])("documents the %s commands exactly as the check runs them", (_name, commands) => {
    for (const command of commands) expect(runbook).toContain(renderShell(command));
  });

  it("says the CLI cannot clear the flag", () => {
    expect(runbook).toMatch(/CLI cannot clear/i);
  });
});
