import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseDeployConfig } from "../lib/config.ts";

const exampleConfig = JSON.parse(
  readFileSync(new URL("../../deploy.config.example.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

describe("parseDeployConfig", () => {
  it("accepts the committed example config", () => {
    const config = parseDeployConfig(exampleConfig, {});
    expect(config.parentDomain).toBe("example.test");
    expect(config.bridgeReservedConcurrency).toBe(50);
  });

  it.each(["parentDomain", "parentZoneName", "homeRegion", "ownerEmail", "budgetRecipient"])(
    "names the missing key %s",
    (key) => {
      const { [key]: _removed, ...rest } = exampleConfig;
      expect(() => parseDeployConfig(rest, {})).toThrow(new RegExp(`\\b${key}\\b`));
    },
  );

  it("defaults the budget to 20 and reserved concurrency to 50", () => {
    const { budgetAmountUsd: _a, bridgeReservedConcurrency: _b, ...rest } = exampleConfig;
    const config = parseDeployConfig(rest, {});
    expect(config.budgetAmountUsd).toBe(20);
    expect(config.bridgeReservedConcurrency).toBe(50);
  });

  it("lets -c overrides win and parses numbers from strings", () => {
    const config = parseDeployConfig(exampleConfig, {
      homeRegion: "example-region-2",
      bridgeReservedConcurrency: "75",
    });
    expect(config.homeRegion).toBe("example-region-2");
    expect(config.bridgeReservedConcurrency).toBe(75);
  });

  it("rejects a non-positive or fractional reserved concurrency naming the key", () => {
    expect(() => parseDeployConfig(exampleConfig, { bridgeReservedConcurrency: "0" })).toThrow(
      /bridgeReservedConcurrency/,
    );
    expect(() => parseDeployConfig(exampleConfig, { bridgeReservedConcurrency: "1.5" })).toThrow(
      /bridgeReservedConcurrency/,
    );
  });

  it("rejects an empty string value as missing", () => {
    expect(() => parseDeployConfig({ ...exampleConfig, ownerEmail: "" }, {})).toThrow(/ownerEmail/);
  });
});
