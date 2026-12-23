import { beforeEach, describe, expect, it, vi } from "vitest";

const pageLoader = vi.hoisted(() => vi.fn(() => Promise.resolve({})));
vi.mock("../src/s3-pages.ts", () => ({ createBucketPageLoader: () => pageLoader }));

const { createRuntimeDeps } = await import("../src/runtime.ts");

const ENV = {
  AWS_REGION: "eu-west-1",
  AWS_ACCESS_KEY_ID: "test",
  AWS_SECRET_ACCESS_KEY: "test",
  IOT_ENDPOINT: "iot.example.test",
  INGRESS_SECRET_ARN: "arn:secret",
  TABLE_NAME: "table",
  PAGES_BUCKET: "pages",
  OWNER_EMAIL: "owner@example.test",
};

beforeEach(() => pageLoader.mockClear());

describe("the runtime wiring", () => {
  it("reads the pages while the environment initialises, before any request", () => {
    createRuntimeDeps(ENV);

    expect(pageLoader).toHaveBeenCalledTimes(1);
  });

  it("reports a cold start for the first invocation only", () => {
    const deps = createRuntimeDeps(ENV);

    expect([deps.coldStart(), deps.coldStart(), deps.coldStart()]).toEqual([true, false, false]);
  });

  it("times phases on a clock that never steps", () => {
    const { scheduler } = createRuntimeDeps(ENV);

    const first = scheduler.monotonic();

    expect(scheduler.monotonic()).toBeGreaterThanOrEqual(first);
    expect(scheduler.monotonic()).toBeLessThan(scheduler.now());
  });
});
