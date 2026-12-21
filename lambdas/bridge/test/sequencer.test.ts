import { describe, expect, it } from "vitest";
import { SequenceError, Sequencer } from "../src/sequencer.ts";

describe("Sequencer", () => {
  it("delivers in-order items immediately, starting at seq 0", () => {
    const sequencer = new Sequencer<string>();
    expect(sequencer.accept(0, "head", 0)).toEqual({ kind: "delivered", items: ["head"] });
    expect(sequencer.accept(1, "data", 0)).toEqual({ kind: "delivered", items: ["data"] });
  });

  it("holds an early item until the gap fills, then delivers both in order", () => {
    const sequencer = new Sequencer<string>();
    sequencer.accept(0, "a", 0);
    expect(sequencer.accept(2, "c", 0)).toEqual({ kind: "buffered" });
    expect(sequencer.accept(1, "b", 10)).toEqual({ kind: "delivered", items: ["b", "c"] });
  });

  it("drops a repeated seq whether it was delivered or is still buffered", () => {
    const sequencer = new Sequencer<string>();
    sequencer.accept(0, "a", 0);
    expect(sequencer.accept(0, "a", 0)).toEqual({ kind: "duplicate" });
    sequencer.accept(2, "c", 0);
    expect(sequencer.accept(2, "c", 0)).toEqual({ kind: "duplicate" });
  });

  it("fails once a seq has been missing for the gap timeout", () => {
    const sequencer = new Sequencer<string>();
    sequencer.accept(0, "a", 0);
    sequencer.accept(2, "c", 100);
    expect(() => sequencer.checkGap(2_099)).not.toThrow();
    expect(() => sequencer.checkGap(2_100)).toThrow(SequenceError);
  });

  it("reports how many seqs the hole is missing", () => {
    const sequencer = new Sequencer<string>();
    sequencer.accept(0, "a", 0);
    sequencer.accept(4, "e", 0);
    expect(sequencer.missingCount()).toBe(3);
  });

  it("fails a late arrival that comes after the gap timeout", () => {
    const sequencer = new Sequencer<string>();
    sequencer.accept(0, "a", 0);
    sequencer.accept(2, "c", 0);
    expect(() => sequencer.accept(1, "b", 2_000)).toThrow(SequenceError);
  });

  it("stops the gap timer when the gap fills and restarts it for a new gap", () => {
    const sequencer = new Sequencer<string>();
    sequencer.accept(1, "b", 0);
    sequencer.accept(3, "d", 100);
    sequencer.accept(0, "a", 1_500);
    expect(() => sequencer.checkGap(3_000)).not.toThrow();
    expect(() => sequencer.checkGap(3_500)).toThrow(SequenceError);
  });

  it("does not restart the gap timer on a duplicate", () => {
    const sequencer = new Sequencer<string>();
    sequencer.accept(1, "b", 0);
    sequencer.accept(1, "b", 1_900);
    expect(() => sequencer.checkGap(2_000)).toThrow(SequenceError);
  });

  it("exposes when the open gap times out", () => {
    const sequencer = new Sequencer<string>();
    expect(sequencer.gapDeadline()).toBeUndefined();
    sequencer.accept(1, "b", 700);
    expect(sequencer.gapDeadline()).toBe(2_700);
  });

  it("fails an item beyond the receive buffer at once", () => {
    const sequencer = new Sequencer<string>();
    expect(() => sequencer.accept(16, "x", 0)).toThrow(SequenceError);
    expect(sequencer.accept(15, "x", 0)).toEqual({ kind: "buffered" });
  });
});
