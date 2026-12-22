import { describe, expect, it } from "vitest";
import { originReadTimeouts } from "../lib/cloudfront.ts";

describe("originReadTimeouts", () => {
  it("lists every origin's response timeout", () => {
    const timeouts = originReadTimeouts({
      DistributionConfig: {
        Origins: {
          Items: [
            { Id: "bridge", CustomOriginConfig: { OriginReadTimeout: 60 } },
            { Id: "pages", S3OriginConfig: {} },
          ],
        },
      },
    });
    expect(timeouts).toEqual([{ id: "bridge", seconds: 60 }]);
  });

  it("refuses a document that is not a distribution config", () => {
    expect(() => originReadTimeouts({})).toThrow(/DistributionConfig/);
  });
});
