import { describe, expect, it } from "vitest";
import { killCommands, resumeCommands } from "../lib/runbook-commands.ts";

describe("kill switch commands", () => {
  it("sets reserved concurrency to 0 and writes the KILL item", () => {
    expect(killCommands({ functionName: "fn-name", table: "tbl" })).toEqual([
      [
        "lambda",
        "put-function-concurrency",
        "--function-name",
        "fn-name",
        "--reserved-concurrent-executions",
        "0",
      ],
      ["dynamodb", "put-item", "--table-name", "tbl", "--item", '{"pk":{"S":"KILL"}}'],
    ]);
  });

  it("reverses both", () => {
    expect(resumeCommands({ functionName: "fn-name", table: "tbl", concurrency: 50 })).toEqual([
      ["dynamodb", "delete-item", "--table-name", "tbl", "--key", '{"pk":{"S":"KILL"}}'],
      [
        "lambda",
        "put-function-concurrency",
        "--function-name",
        "fn-name",
        "--reserved-concurrent-executions",
        "50",
      ],
    ]);
  });
});
