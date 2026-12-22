import { describe, expect, it, vi } from "vitest";
import { runPhases, type Answer, type ManualItem } from "../lib/phases.ts";
import type { Check } from "../lib/runner.ts";

type Ctx = Record<string, never>;
const ctx: Ctx = {};
const env = {};

const scripted = (
  id: string,
  status: "PASS" | "FAIL" | "SKIP",
  reason = id,
): Check<Ctx, typeof env> => ({
  id,
  area: "ingress",
  title: id,
  run: async () => ({ status, reason }),
});

const item = (id: string, serve = false): ManualItem => ({
  id,
  area: "manual",
  title: id,
  steps: `steps of ${id}`,
  serve,
});

function setup(options: {
  checks: Check<Ctx, typeof env>[];
  manual?: ManualItem[];
  interactive?: boolean;
  answers?: Answer[];
}) {
  const said: string[] = [];
  const asked: string[] = [];
  const streamed: string[] = [];
  const answers = [...(options.answers ?? [])];
  const startServing = vi.fn(async () => undefined);
  const run = () =>
    runPhases({
      scripted: options.checks,
      manual: options.manual ?? [item("manual.one"), item("manual.two", true)],
      run: { env, ctx, fast: false, secrets: [], onResult: (result) => streamed.push(result.id) },
      interactive: options.interactive ?? true,
      startServing,
      ask: async (entry) => {
        asked.push(entry.id);
        return answers.shift() ?? "skip";
      },
      say: (text) => said.push(text),
    });
  return { run, said, asked, streamed, startServing };
}

describe("runPhases", () => {
  it("never reaches the manual checks, or serves anything, after a scripted FAIL", async () => {
    const t = setup({ checks: [scripted("ingress.a", "PASS"), scripted("ingress.b", "FAIL")] });
    const results = await t.run();
    expect(results.map((r) => r.id)).toEqual(["ingress.a", "ingress.b"]);
    expect(t.asked).toEqual([]);
    expect(t.startServing).not.toHaveBeenCalled();
    expect(t.said.join("\n")).toMatch(/manual checks were not started/);
  });

  it("keeps running every scripted check after a FAIL, so one run shows them all", async () => {
    const t = setup({ checks: [scripted("ingress.a", "FAIL"), scripted("ingress.b", "PASS")] });
    expect((await t.run()).map((r) => r.status)).toEqual(["FAIL", "PASS"]);
  });

  it("prints every manual instruction before asking about the first", async () => {
    const t = setup({ checks: [scripted("ingress.a", "PASS")], answers: ["yes", "yes"] });
    await t.run();
    const block = t.said.join("\n");
    expect(block.indexOf("steps of manual.one")).toBeGreaterThan(-1);
    expect(block.indexOf("steps of manual.two")).toBeGreaterThan(-1);
    expect(t.asked).toEqual(["manual.one", "manual.two"]);
  });

  it("records y as PASS, n as FAIL, Enter as MANUAL, and serves once when an item needs it", async () => {
    const t = setup({
      checks: [scripted("ingress.a", "PASS")],
      manual: [item("manual.one"), item("manual.two", true), item("manual.three")],
      answers: ["yes", "no", "skip"],
    });
    const results = await t.run();
    expect(results.slice(1).map((r) => r.status)).toEqual(["PASS", "FAIL", "MANUAL"]);
    expect(t.startServing).toHaveBeenCalledTimes(1);
    expect(t.streamed).toEqual(["ingress.a", "manual.one", "manual.two", "manual.three"]);
  });

  it("without a terminal leaves every manual check MANUAL, says so, and asks nobody", async () => {
    const t = setup({ checks: [scripted("ingress.a", "PASS")], interactive: false });
    const results = await t.run();
    expect(results.slice(1).map((r) => r.status)).toEqual(["MANUAL", "MANUAL"]);
    expect(t.asked).toEqual([]);
    expect(t.startServing).not.toHaveBeenCalled();
    expect(t.said.join("\n")).toMatch(/Manual checks pending/);
  });

  it("treats a SKIP as incomplete: it is listed first and no manual check starts", async () => {
    const t = setup({ checks: [scripted("ingress.a", "SKIP", "needs X")], interactive: true });
    expect((await t.run()).map((r) => r.status)).toEqual(["SKIP"]);
    expect(t.asked).toEqual([]);
    expect(t.said.join("\n")).toMatch(
      /incomplete: 1 scripted checks were skipped[\s\S]*ingress\.a: needs X/,
    );
  });

  it("lets a SKIP caused by --fast through to the manual phase", async () => {
    const fastSkip: Check<Ctx, typeof env> = {
      ...scripted("ingress.a", "SKIP"),
      run: async () => ({ status: "SKIP", reason: "left out by --fast", byFast: true }),
    };
    const t = setup({ checks: [fastSkip], interactive: false });
    expect((await t.run()).map((r) => r.status)).toEqual(["SKIP", "MANUAL", "MANUAL"]);
  });

  it("ends after the scripted phase when there are no manual items", async () => {
    const t = setup({ checks: [scripted("ingress.a", "PASS")], manual: [] });
    expect(await t.run()).toHaveLength(1);
    expect(t.said).toEqual([]);
  });
});
