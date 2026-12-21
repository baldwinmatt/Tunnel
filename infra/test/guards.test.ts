import { describe, expect, it } from "vitest";
import { assertBuildAllowed } from "../lib/guards.ts";
import { isOfflineConfig } from "../lib/offline.ts";

describe("assertBuildAllowed", () => {
  it("allows offline synth with the stub and without a bridge", () => {
    expect(() =>
      assertBuildAllowed({ offline: true, allowInsecureStub: false, bridgeEntryExists: false }),
    ).not.toThrow();
  });

  it("refuses a real deploy without allowInsecureStub, naming P9", () => {
    expect(() =>
      assertBuildAllowed({ offline: false, allowInsecureStub: false, bridgeEntryExists: true }),
    ).toThrow(/INSECURE STUB.*P9.*allowInsecureStub=true/s);
  });

  it("allows a real deploy that opts in and has a bridge", () => {
    expect(() =>
      assertBuildAllowed({ offline: false, allowInsecureStub: true, bridgeEntryExists: true }),
    ).not.toThrow();
  });

  it("refuses a real deploy without the bridge handler", () => {
    expect(() =>
      assertBuildAllowed({ offline: false, allowInsecureStub: true, bridgeEntryExists: false }),
    ).toThrow(/handler\.ts is missing/);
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
