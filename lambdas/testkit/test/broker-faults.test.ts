import { describe, expect, it } from "vitest";
import {
  FakeBroker,
  SplitMix64,
  millis,
  seconds,
  unlimitedIotLimits,
  type BrokerConfig,
  type Faults,
} from "../src/index.ts";

const TOPIC = "t/v1/demo/s/0102030405060708";

function config(seed: number, faults: Partial<Faults>): BrokerConfig {
  return { seed: BigInt(seed), limits: unlimitedIotLimits(), faults };
}

/** One single-byte publish every 10 ms; returns (due in microseconds, payload byte). */
function run(brokerConfig: BrokerConfig, publishes: number): [number, number][] {
  const broker = new FakeBroker(brokerConfig);
  const subscriber = broker.connect();
  const publisher = broker.connect();
  broker.subscribe(subscriber, TOPIC);
  for (let i = 0; i < publishes; i++) {
    broker.publish(publisher, TOPIC, new Uint8Array([i]), millis(i * 10));
  }
  return broker.takeDue(seconds(3600)).map((d) => [d.due, d.payload[0]!]);
}

const payloads = (deliveries: [number, number][]) => deliveries.map(([, payload]) => payload);
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

describe("SplitMix64", () => {
  it("matches the reference outputs the Rust broker pins", () => {
    const rng = new SplitMix64(1234567n);
    expect(range(5).map(() => rng.nextU64().toString())).toEqual([
      "6457827717110365317",
      "3203168211198807973",
      "9817491932198370423",
      "4593380528125082431",
      "16408922859458223821",
    ]);
  });
});

describe("fault injection", () => {
  it("delivers everything once and in order without faults", () => {
    expect(payloads(run(config(1, {}), 50))).toEqual(range(50));
  });

  it("is deterministic under a seed", () => {
    const faults: Partial<Faults> = {
      dropRate: 0.2,
      duplicateRate: 0.2,
      reorderRate: 0.3,
      reorderDelay: millis(500),
      delayMin: millis(5),
      delayMax: millis(80),
    };
    const first = run(config(42, faults), 100);
    expect(run(config(42, faults), 100)).toEqual(first);
    expect(run(config(43, faults), 100)).not.toEqual(first);
  });

  it("makes the same draws as the Rust broker", () => {
    // Rust pins the identical list in crates/tunnel-testkit/tests/broker_faults.rs.
    const faults: Partial<Faults> = {
      dropRate: 0.2,
      duplicateRate: 0.2,
      reorderRate: 0.3,
      reorderDelay: millis(500),
      delayMin: millis(5),
      delayMax: millis(80),
    };
    expect(run(config(42, faults), 12)).toEqual(CROSS_LANGUAGE_TRACE);
  });

  it("drops everything at rate 1", () => {
    expect(run(config(7, { dropRate: 1 }), 20)).toEqual([]);
  });

  it("counts drops", () => {
    const broker = new FakeBroker(config(9, { dropRate: 0.5 }));
    const subscriber = broker.connect();
    const publisher = broker.connect();
    broker.subscribe(subscriber, TOPIC);
    for (let i = 0; i < 200; i++) {
      expect(broker.publish(publisher, TOPIC, new Uint8Array([i]), 0)).toBe("accepted");
    }
    const delivered = broker.takeDue(seconds(1)).length;
    expect(broker.stats.droppedByFault + delivered).toBe(200);
    expect(broker.stats.droppedByFault).toBeGreaterThan(60);
    expect(broker.stats.droppedByFault).toBeLessThan(140);
  });

  it("delivers duplicates back to back", () => {
    expect(payloads(run(config(3, { duplicateRate: 1 }), 10))).toEqual(
      range(10).flatMap((i) => [i, i]),
    );
  });

  it("lets later messages overtake a reordered one", () => {
    const order = payloads(run(config(11, { reorderRate: 0.3, reorderDelay: millis(500) }), 100));
    expect(order).not.toEqual(range(100));
    expect([...order].sort((a, b) => a - b)).toEqual(range(100));
  });

  it("keeps delay inside its range", () => {
    for (const [due, payload] of run(
      config(5, { delayMin: millis(20), delayMax: millis(40) }),
      30,
    )) {
      const delay = due - payload * 10_000;
      expect(delay).toBeGreaterThanOrEqual(20_000);
      expect(delay).toBeLessThanOrEqual(40_000);
    }
  });

  it("holds deliveries until due", () => {
    const broker = new FakeBroker(config(1, { delayMin: millis(100), delayMax: millis(100) }));
    const subscriber = broker.connect();
    const publisher = broker.connect();
    broker.subscribe(subscriber, TOPIC);
    broker.publish(publisher, TOPIC, new Uint8Array([1]), 0);
    expect(broker.nextDue()).toBe(millis(100));
    expect(broker.takeDue(millis(99))).toEqual([]);
    expect(broker.takeDue(millis(100))).toHaveLength(1);
    expect(broker.nextDue()).toBeUndefined();
  });

  it("lets topic rules override the default faults", () => {
    const broker = new FakeBroker(config(1, {}));
    const subscriber = broker.connect();
    const publisher = broker.connect();
    broker.subscribe(subscriber, "t/v1/demo/#");
    broker.setFaultsFor("t/v1/demo/g/+/req", { dropRate: 1 });
    broker.publish(publisher, "t/v1/demo/g/1/req", new Uint8Array([1]), 0);
    broker.publish(publisher, TOPIC, new Uint8Array([2]), 0);
    const delivered = broker.takeDue(millis(1));
    expect(delivered.map((d) => d.payload[0])).toEqual([2]);
  });

  it("routes only to matching subscriptions", () => {
    const broker = new FakeBroker(config(1, {}));
    const exact = broker.connect();
    const other = broker.connect();
    const publisher = broker.connect();
    broker.subscribe(exact, TOPIC);
    broker.subscribe(other, "t/v1/other/s/+");
    broker.publish(publisher, TOPIC, new Uint8Array([1]), 0);
    const delivered = broker.takeDue(millis(1));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.connection).toBe(exact);
    expect(delivered[0]!.topic).toBe(TOPIC);
  });

  it("delivers nothing due at or after a cut", () => {
    const broker = new FakeBroker(config(1, { delayMin: millis(10), delayMax: millis(10) }));
    const subscriber = broker.connect();
    const publisher = broker.connect();
    broker.subscribe(subscriber, TOPIC);
    broker.cutAt(subscriber, millis(105));
    for (let i = 0; i < 20; i++)
      broker.publish(publisher, TOPIC, new Uint8Array([i]), millis(i * 10));
    expect(broker.takeDue(seconds(10))).toHaveLength(10);
    expect(broker.isConnected(subscriber, millis(104))).toBe(true);
    expect(broker.isConnected(subscriber, millis(105))).toBe(false);
  });
});

const CROSS_LANGUAGE_TRACE: [number, number][] = [
  [45059, 3],
  [117465, 8],
  [119528, 5],
  [119528, 5],
  [137598, 7],
  [555260, 0],
  [555260, 0],
  [576114, 2],
  [638654, 11],
  [677107, 10],
  [677107, 10],
];
