import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PRE_TOKEN_GENERATION_SOURCE } from "../lib/identity-trigger.ts";

const REPO = fileURLToPath(new URL("../../", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(join(REPO, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|js|mjs)$/.test(entry.name) ? [path] : [];
  });
}

const lambdaSources = readdirSync(join(REPO, "lambdas"))
  .filter((name) => name !== "testkit")
  .flatMap((name) => sourceFiles(`lambdas/${name}/src`));
const edgeSources = sourceFiles("infra/functions");

const SAFE_ARGUMENT = "JSON.stringify(line)";

/** Arguments of every `console.*(...)` call, found by matching parentheses. */
function logCalls(text: string): string[] {
  const calls: string[] = [];
  for (const start of text.matchAll(/\bconsole\.\w+\(/g)) {
    let depth = 1;
    let end = start.index + start[0].length;
    while (depth > 0 && end < text.length) {
      if (text[end] === "(") depth += 1;
      if (text[end] === ")") depth -= 1;
      end += 1;
    }
    calls.push(text.slice(start.index + start[0].length, end - 1).trim());
  }
  return calls;
}

// A tripwire for the common ways of logging a request, not a proof: it cannot see logging through
// an aliased or wrapped logger. The behavioural log tests in each Lambda are the real guard.
describe("log content guard (source scan)", () => {
  it("scans the Lambda sources it is meant to guard", () => {
    for (const lambda of ["auth", "bridge", "lifecycle"]) {
      expect(lambdaSources.some((path) => path.startsWith(`lambdas/${lambda}/`))).toBe(true);
    }
  });

  it("logs only the structured line object, never a request, event, body or header", () => {
    const offenders = lambdaSources.flatMap((path) =>
      logCalls(readFileSync(join(REPO, path), "utf8"))
        .filter((argument) => argument !== SAFE_ARGUMENT)
        .map((argument) => `${path}: console call with ${argument}`),
    );
    expect(offenders).toEqual([]);
  });

  it("writes nothing to stdout or stderr directly and never passes console around", () => {
    const offenders = lambdaSources.flatMap((path) => {
      const text = readFileSync(join(REPO, path), "utf8");
      const direct = [...text.matchAll(/\bprocess\.(?:stdout|stderr)\b/g)].map(
        () => `${path}: direct process stream use`,
      );
      const aliased = [...text.matchAll(/\bconsole\b(?!\.\w+\()/g)].map(
        () => `${path}: console used other than as a direct call`,
      );
      return [...direct, ...aliased];
    });
    expect(offenders).toEqual([]);
  });

  it("keeps CloudFront Functions silent, since their logs are not under the 14-day retention", () => {
    for (const path of edgeSources) {
      expect(logCalls(readFileSync(join(REPO, path), "utf8")), path).toEqual([]);
    }
  });

  it("keeps the pre-token trigger from logging the user's attributes", () => {
    expect(logCalls(PRE_TOKEN_GENERATION_SOURCE)).toEqual([]);
  });
});
