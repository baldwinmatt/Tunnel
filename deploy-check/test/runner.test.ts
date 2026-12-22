import { describe, expect, it } from "vitest";
import { runChecks, selectChecks, type Check } from "../lib/runner.ts";

type Ctx = { name: string };
const ctx: Ctx = { name: "ctx" };
const env = { sessionCookie: undefined as string | undefined, tunnelBin: "tunnel" };

function check(overrides: Partial<Check<Ctx, typeof env>> = {}): Check<Ctx, typeof env> {
  return {
    id: "ingress.a",
    area: "ingress",
    title: "A",
    run: async () => ({ status: "PASS", reason: "ok" }),
    ...overrides,
  };
}

const options = { env, ctx, slow: false, secrets: [] as string[] };

describe("selectChecks", () => {
  it("keeps only the requested areas, in the original order", () => {
    const all = [check(), check({ id: "logs.a", area: "logs" }), check({ id: "ingress.b" })];
    expect(selectChecks(all, ["ingress"]).map((c) => c.id)).toEqual(["ingress.a", "ingress.b"]);
  });
});

describe("runChecks", () => {
  it("records a pass with the check's reason", async () => {
    const [result] = await runChecks([check()], options);
    expect(result).toMatchObject({ id: "ingress.a", status: "PASS", reason: "ok" });
  });

  it("turns a thrown error into a FAIL and keeps going", async () => {
    const boom = check({
      id: "ingress.boom",
      run: async () => Promise.reject(new Error("socket hang up")),
    });
    const results = await runChecks([boom, check()], options);
    expect(results.map((r) => r.status)).toEqual(["FAIL", "PASS"]);
    expect(results[0]!.reason).toBe("socket hang up");
  });

  it("redacts secrets from a failure reason", async () => {
    const leaky = check({ run: async () => Promise.reject(new Error("bad cookie s3cr3t-value")) });
    const [result] = await runChecks([leaky], { ...options, secrets: ["s3cr3t-value"] });
    expect(result!.reason).toBe("bad cookie [redacted]");
  });

  it("skips a check whose required settings are missing, naming them", async () => {
    const needy = check({
      needs: ["sessionCookie"],
      run: () => Promise.reject(new Error("must not run")),
    });
    const [result] = await runChecks([needy], options);
    expect(result).toMatchObject({ status: "SKIP" });
    expect(result!.reason).toMatch(/sessionCookie/);
  });

  it("skips a slow check unless asked", async () => {
    const slow = check({ slowMinutes: 15 });
    expect((await runChecks([slow], options))[0]).toMatchObject({ status: "SKIP" });
    expect((await runChecks([slow], { ...options, slow: true }))[0]).toMatchObject({
      status: "PASS",
    });
  });

  it("reports each result as it completes", async () => {
    const seen: string[] = [];
    await runChecks([check(), check({ id: "ingress.b" })], {
      ...options,
      onResult: (r) => seen.push(r.id),
    });
    expect(seen).toEqual(["ingress.a", "ingress.b"]);
  });
});
