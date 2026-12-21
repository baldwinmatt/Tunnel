import type { Micros } from "./clock.ts";
import { SplitMix64 } from "./rng.ts";

/**
 * In-memory MQTT broker for protocol scenarios, mirroring `FakeBroker` in
 * `crates/tunnel-testkit`: per-connection IoT Core caps, `+`/`#` topic routing and
 * a seeded fault layer. No QoS, session or retained-message model. Deliveries are held
 * until the caller asks for those due by a given time.
 *
 * Randomness is drawn in a fixed order, four draws per delivery whatever the
 * configured rates, so one seed reproduces one run.
 */

const RATE_WINDOW: Micros = 1_000_000;

/** AWS IoT Core's per-connection quotas. */
export interface IotLimits {
  /** A larger publish makes IoT Core close the connection. */
  maxPublishBytes: number;
  /** Publishes above this rate in any sliding second are silently dropped. */
  maxPublishesPerSec: number;
  /** Bytes above this rate in any sliding second are silently dropped. */
  maxBytesPerSec: number;
}

export const defaultIotLimits = (): IotLimits => ({
  maxPublishBytes: 128 * 1024,
  maxPublishesPerSec: 100,
  maxBytesPerSec: 512 * 1024,
});

/** For tests of the fault layer alone. */
export const unlimitedIotLimits = (): IotLimits => ({
  maxPublishBytes: Infinity,
  maxPublishesPerSec: Infinity,
  maxBytesPerSec: Infinity,
});

/** Faults applied independently to each delivery. Rates are probabilities in 0 to 1. */
export interface Faults {
  dropRate: number;
  /** The copy is delivered right after the original. */
  duplicateRate: number;
  /** A reordered delivery is held back by `reorderDelay` on top of its normal delay. */
  reorderRate: number;
  reorderDelay: Micros;
  /** Every delivery is delayed by a uniform draw from this range. */
  delayMin: Micros;
  delayMax: Micros;
}

const noFaults = (): Faults => ({
  dropRate: 0,
  duplicateRate: 0,
  reorderRate: 0,
  reorderDelay: 0,
  delayMin: 0,
  delayMax: 0,
});

export interface BrokerConfig {
  seed?: bigint;
  limits?: Partial<IotLimits>;
  /** Applies to every topic that no rule from `setFaultsFor` matches. */
  faults?: Partial<Faults>;
}

export type ConnectionId = number;

/**
 * What the broker did with a publish. A real publisher sees `accepted` for the two
 * silent drops too; the distinction is for test assertions.
 */
export type PublishOutcome =
  "accepted" | "dropped_by_rate" | "dropped_by_bytes" | "too_large" | "not_connected";

export interface Delivery {
  connection: ConnectionId;
  topic: string;
  payload: Uint8Array;
  due: Micros;
}

export interface BrokerStats {
  published: number;
  delivered: number;
  droppedByRate: number;
  droppedByBytes: number;
  tooLarge: number;
  droppedByFault: number;
  duplicated: number;
  reordered: number;
  /** Deliveries that fell due after their connection was cut. */
  droppedByCut: number;
}

interface Connection {
  subscriptions: string[];
  cutAt: Micros | undefined;
  /** Accepted publishes inside the sliding second. */
  window: { at: Micros; bytes: number }[];
}

interface Pending {
  order: number;
  delivery: Delivery;
}

export class FakeBroker {
  readonly stats: BrokerStats = {
    published: 0,
    delivered: 0,
    droppedByRate: 0,
    droppedByBytes: 0,
    tooLarge: 0,
    droppedByFault: 0,
    duplicated: 0,
    reordered: 0,
    droppedByCut: 0,
  };

  private readonly limits: IotLimits;
  private readonly defaultFaults: Faults;
  private readonly faultRules: { filter: string; faults: Faults }[] = [];
  private readonly rng: SplitMix64;
  private readonly connections: Connection[] = [];
  private pending: Pending[] = [];
  private nextOrder = 0;

  constructor(config: BrokerConfig = {}) {
    this.limits = { ...defaultIotLimits(), ...config.limits };
    this.defaultFaults = { ...noFaults(), ...config.faults };
    this.rng = new SplitMix64(config.seed ?? 0n);
  }

  connect(): ConnectionId {
    this.connections.push({ subscriptions: [], cutAt: undefined, window: [] });
    return this.connections.length - 1;
  }

  subscribe(connection: ConnectionId, filter: string): void {
    this.connectionAt(connection).subscriptions.push(filter);
  }

  /** Faults for topics matching `filter`, overriding the default. The first matching rule wins. */
  setFaultsFor(filter: string, faults: Partial<Faults>): void {
    this.faultRules.push({ filter, faults: { ...noFaults(), ...faults } });
  }

  /** Closes the connection at `at`: it publishes nothing and receives nothing due from then on. */
  cutAt(connection: ConnectionId, at: Micros): void {
    this.connectionAt(connection).cutAt = at;
  }

  isConnected(connection: ConnectionId, now: Micros): boolean {
    const { cutAt } = this.connectionAt(connection);
    return cutAt === undefined || now < cutAt;
  }

  publish(
    publisher: ConnectionId,
    topic: string,
    payload: Uint8Array,
    now: Micros,
  ): PublishOutcome {
    if (!this.isConnected(publisher, now)) return "not_connected";
    if (payload.length > this.limits.maxPublishBytes) {
      this.stats.tooLarge += 1;
      this.connectionAt(publisher).cutAt = now;
      return "too_large";
    }
    const refusal = this.chargePublisher(publisher, payload.length, now);
    if (refusal) return refusal;
    this.stats.published += 1;
    this.fanOut(topic, payload, now);
    return "accepted";
  }

  /** Removes and returns every delivery due at or before `now`, earliest first, ties in publish order. */
  takeDue(now: Micros): Delivery[] {
    const due = this.pending.filter((p) => p.delivery.due <= now);
    this.pending = this.pending.filter((p) => p.delivery.due > now);
    due.sort((a, b) => a.delivery.due - b.delivery.due || a.order - b.order);

    const delivered: Delivery[] = [];
    for (const { delivery } of due) {
      const { cutAt } = this.connectionAt(delivery.connection);
      if (cutAt !== undefined && delivery.due >= cutAt) {
        this.stats.droppedByCut += 1;
        continue;
      }
      this.stats.delivered += 1;
      delivered.push(delivery);
    }
    return delivered;
  }

  /** When the next held delivery falls due, for driving a clock forward. */
  nextDue(): Micros | undefined {
    return this.pending.reduce<Micros | undefined>(
      (earliest, { delivery }) =>
        earliest === undefined ? delivery.due : Math.min(earliest, delivery.due),
      undefined,
    );
  }

  private connectionAt(connection: ConnectionId): Connection {
    const found = this.connections[connection];
    if (!found) throw new Error(`unknown connection ${connection}`);
    return found;
  }

  private chargePublisher(
    publisher: ConnectionId,
    bytes: number,
    now: Micros,
  ): PublishOutcome | undefined {
    const { window } = this.connectionAt(publisher);
    while (window.length > 0 && window[0]!.at + RATE_WINDOW <= now) window.shift();
    if (window.length >= this.limits.maxPublishesPerSec) {
      this.stats.droppedByRate += 1;
      return "dropped_by_rate";
    }
    const windowedBytes = window.reduce((sum, entry) => sum + entry.bytes, 0);
    if (windowedBytes + bytes > this.limits.maxBytesPerSec) {
      this.stats.droppedByBytes += 1;
      return "dropped_by_bytes";
    }
    window.push({ at: now, bytes });
    return undefined;
  }

  private fanOut(topic: string, payload: Uint8Array, now: Micros): void {
    const faults = this.faultsFor(topic);
    const subscribers = this.connections.flatMap((connection, index) =>
      connection.subscriptions.some((filter) => topicMatches(filter, topic)) ? [index] : [],
    );

    for (const subscriber of subscribers) {
      const dropDraw = this.rng.nextUnit();
      const duplicateDraw = this.rng.nextUnit();
      const reorderDraw = this.rng.nextUnit();
      const delayDraw = this.rng.nextU64();

      if (dropDraw < faults.dropRate) {
        this.stats.droppedByFault += 1;
        continue;
      }
      let delay = faults.delayMin + jitter(faults, delayDraw);
      if (reorderDraw < faults.reorderRate) {
        this.stats.reordered += 1;
        delay += faults.reorderDelay;
      }
      let copies = 1;
      if (duplicateDraw < faults.duplicateRate) {
        this.stats.duplicated += 1;
        copies = 2;
      }
      for (let copy = 0; copy < copies; copy++) {
        this.pending.push({
          order: this.nextOrder++,
          delivery: { connection: subscriber, topic, payload: payload.slice(), due: now + delay },
        });
      }
    }
  }

  private faultsFor(topic: string): Faults {
    const rule = this.faultRules.find(({ filter }) => topicMatches(filter, topic));
    return rule?.faults ?? this.defaultFaults;
  }
}

function jitter(faults: Faults, draw: bigint): Micros {
  const span = Math.max(0, faults.delayMax - faults.delayMin);
  return Number(draw % BigInt(span + 1));
}

/** MQTT filter matching: `+` is one level, a trailing `#` is any remainder. */
export function topicMatches(filter: string, topic: string): boolean {
  const filterLevels = filter.split("/");
  const topicLevels = topic.split("/");
  for (const [index, wanted] of filterLevels.entries()) {
    if (wanted === "#") return true;
    const actual = topicLevels[index];
    if (actual === undefined) return false;
    if (wanted !== "+" && wanted !== actual) return false;
  }
  return filterLevels.length === topicLevels.length;
}
