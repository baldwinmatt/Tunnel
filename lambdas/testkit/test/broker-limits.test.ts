import { describe, expect, it } from "vitest";
import { FakeBroker, defaultIotLimits, millis, seconds } from "../src/index.ts";

const TOPIC = "t/v1/demo/g/1/req";

function brokerWithSubscriber() {
  const broker = new FakeBroker();
  const subscriber = broker.connect();
  broker.subscribe(subscriber, TOPIC);
  return { broker, subscriber };
}

describe("IoT Core limits", () => {
  it("defaults to the IoT Core quotas", () => {
    expect(defaultIotLimits()).toEqual({
      maxPublishBytes: 128 * 1024,
      maxPublishesPerSec: 100,
      maxBytesPerSec: 512 * 1024,
    });
  });

  it("accepts exactly 128 KiB and closes the connection on one byte more", () => {
    const { broker, subscriber } = brokerWithSubscriber();
    const publisher = broker.connect();

    expect(broker.publish(publisher, TOPIC, new Uint8Array(128 * 1024), 0)).toBe("accepted");
    expect(broker.publish(publisher, TOPIC, new Uint8Array(128 * 1024 + 1), millis(1))).toBe(
      "too_large",
    );
    expect(broker.publish(publisher, TOPIC, new Uint8Array(1), millis(2))).toBe("not_connected");

    const delivered = broker.takeDue(millis(10));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.connection).toBe(subscriber);
    expect(broker.stats.tooLarge).toBe(1);
  });

  it("silently drops publishes above 100 per second", () => {
    const { broker } = brokerWithSubscriber();
    const publisher = broker.connect();
    const outcomes = Array.from({ length: 150 }, (_, i) =>
      broker.publish(publisher, TOPIC, new Uint8Array(1), millis(i * 5)),
    );

    expect(outcomes.slice(0, 100).every((outcome) => outcome === "accepted")).toBe(true);
    expect(outcomes.slice(100).every((outcome) => outcome === "dropped_by_rate")).toBe(true);
    expect(broker.stats.droppedByRate).toBe(50);
    expect(broker.takeDue(seconds(5))).toHaveLength(100);
  });

  it("slides the rate window", () => {
    const { broker } = brokerWithSubscriber();
    const publisher = broker.connect();
    for (let i = 0; i < 100; i++) {
      expect(broker.publish(publisher, TOPIC, new Uint8Array(1), millis(i))).toBe("accepted");
    }
    expect(broker.publish(publisher, TOPIC, new Uint8Array(1), millis(999))).toBe(
      "dropped_by_rate",
    );
    expect(broker.publish(publisher, TOPIC, new Uint8Array(1), millis(1000))).toBe("accepted");
  });

  it("silently drops bytes above 512 KiB per second", () => {
    const { broker } = brokerWithSubscriber();
    const publisher = broker.connect();
    const chunk = new Uint8Array(100 * 1024);
    const outcomes = Array.from({ length: 7 }, (_, i) =>
      broker.publish(publisher, TOPIC, chunk, millis(i * 10)),
    );

    expect(outcomes.slice(0, 5).every((outcome) => outcome === "accepted")).toBe(true);
    expect(outcomes.slice(5)).toEqual(["dropped_by_bytes", "dropped_by_bytes"]);
    expect(broker.stats.droppedByBytes).toBe(2);
  });

  it("applies caps per connection", () => {
    const { broker } = brokerWithSubscriber();
    const first = broker.connect();
    const second = broker.connect();
    for (let i = 0; i < 100; i++) broker.publish(first, TOPIC, new Uint8Array(1), 0);
    expect(broker.publish(first, TOPIC, new Uint8Array(1), millis(1))).toBe("dropped_by_rate");
    expect(broker.publish(second, TOPIC, new Uint8Array(1), millis(1))).toBe("accepted");
  });

  it("takes configurable limits", () => {
    const broker = new FakeBroker({
      limits: { maxPublishBytes: 10, maxPublishesPerSec: 2, maxBytesPerSec: 15 },
    });
    const publisher = broker.connect();
    expect(broker.publish(publisher, TOPIC, new Uint8Array(8), 0)).toBe("accepted");
    expect(broker.publish(publisher, TOPIC, new Uint8Array(8), millis(1))).toBe("dropped_by_bytes");
    expect(broker.publish(publisher, TOPIC, new Uint8Array(4), millis(2))).toBe("accepted");
    expect(broker.publish(publisher, TOPIC, new Uint8Array(1), millis(3))).toBe("dropped_by_rate");
  });
});
