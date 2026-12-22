import { describe, expect, it } from "vitest";
import { assertBuildAllowed } from "../lib/guards.ts";
import { isOfflineConfig } from "../lib/offline.ts";

describe("assertBuildAllowed", () => {
  it("allows offline synth without either handler", () => {
    expect(() => assertBuildAllowed({ offline: true, bridgeEntryExists: false })).not.toThrow();
  });

  it("allows a real deploy when the bridge handler exists", () => {
    expect(() => assertBuildAllowed({ offline: false, bridgeEntryExists: true })).not.toThrow();
  });

  it("refuses a real deploy without the bridge handler", () => {
    expect(() => assertBuildAllowed({ offline: false, bridgeEntryExists: false })).toThrow(
      /bridge\/src\/handler\.ts is missing/,
    );
  });
});

describe("isOfflineConfig", () => {
  it("needs both domains under .test", () => {
    expect(isOfflineConfig({ parentDomain: "a.test", parentZoneName: "a.test" })).toBe(true);
    expect(isOfflineConfig({ parentDomain: "a.test", parentZoneName: "a.example" })).toBe(false);
    expect(isOfflineConfig({ parentDomain: "a.example", parentZoneName: "a.test" })).toBe(false);
    expect(isOfflineConfig({ parentDomain: "a.example", parentZoneName: "a.example" })).toBe(false);
  });
});
