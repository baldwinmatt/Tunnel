import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const FUNCTIONS_DIR = join(import.meta.dirname, "../../functions");

const edgeFunctionFiles = readdirSync(FUNCTIONS_DIR).filter((name) => name.endsWith(".js"));

// The cloudfront-js-2.0 parser rejects `await` anywhere inside call arguments
// ("await in arguments not supported"), which Node accepts; so only a static check catches it.
function awaitsInArguments(source: string): string[] {
  const file = ts.createSourceFile("function.js", source, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];

  function findAwait(node: ts.Node) {
    if (ts.isAwaitExpression(node)) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
      found.push(`line ${line + 1}: ${node.getText(file)}`);
    }
    ts.forEachChild(node, findAwait);
  }

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      node.arguments?.forEach(findAwait);
    }
    ts.forEachChild(node, visit);
  }

  visit(file);
  return found;
}

describe("CloudFront Function runtime restrictions", () => {
  it("finds an await inside call arguments", () => {
    const source = "async function f() { return decode(await read()); }";
    expect(awaitsInArguments(source)).toEqual(["line 1: await read()"]);
  });

  it("accepts an await bound before the call", () => {
    const source = "async function f() { const value = await read(); return decode(value); }";
    expect(awaitsInArguments(source)).toEqual([]);
  });

  it.each(edgeFunctionFiles)("%s has no await inside call arguments", (name) => {
    const source = readFileSync(join(FUNCTIONS_DIR, name), "utf8");
    expect(awaitsInArguments(source)).toEqual([]);
  });
});
