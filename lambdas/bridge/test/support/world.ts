import {
  FrameType,
  decodeFrame,
  encodeAck,
  encodeErrorPayload,
  encodeFrame,
  encodeResponseHead,
  receiveFrame,
  type Frame,
  type HeaderPair,
} from "@tunnel/codec";
import {
  FakeBroker,
  topicMatches,
  type BrokerConfig,
  type ConnectionId,
  type Faults,
} from "@tunnel/testkit";
import type {
  BridgeDeps,
  BridgeTransport,
  LogLine,
  MessageListener,
  TunnelItem,
} from "../../src/ports.ts";
import { createPageStore } from "../../src/pages.ts";
import type { FunctionUrlEvent } from "../../src/request.ts";
import { handleVisitorRequest } from "../../src/bridge.ts";
import { CURRENT_SECRET, SECRET_HEADER, VISITOR } from "./events.ts";
import { ManualScheduler } from "./scheduler.ts";
import { RecordingSink } from "./sink.ts";

export const GENERATION = "gen-1";
export const REQ_TOPIC = `t/v1/demo/g/${GENERATION}/req`;
export const OWNER = "owner@example.test";

const MICROS_PER_MS = 1_000;

export function readyTunnel(overrides: Partial<TunnelItem> = {}): TunnelItem {
  return {
    visitors: new Set([VISITOR]),
    generation: GENERATION,
    state: "ready",
    leaseExpiresAt: 1_800_000_000 + 90,
    protocolVersion: 1,
    ...overrides,
  };
}

class BrokerTransport implements BridgeTransport {
  constructor(
    private readonly world: World,
    private readonly connection: ConnectionId,
  ) {}

  async publish(topic: string, payload: Uint8Array): Promise<void> {
    await this.world.sleep(this.world.publishDelayMs);
    this.world.publishAttempts.push(payload);
    if (this.world.publishFailures > 0) {
      this.world.publishFailures -= 1;
      return Promise.reject(new Error("publish failed"));
    }
    this.world.transportEvents.push(`publish ${topic}`);
    const outcome = this.world.broker.publish(
      this.connection,
      topic,
      payload,
      this.world.scheduler.now() * MICROS_PER_MS,
    );
    if (outcome === "too_large" || outcome === "not_connected") {
      throw new Error(outcome);
    }
  }

  async subscribe(topic: string, listener: MessageListener): Promise<() => Promise<void>> {
    await this.world.sleep(this.world.subscribeDelayMs);
    if (this.world.subscribeFailures > 0) {
      this.world.subscribeFailures -= 1;
      return Promise.reject(new Error("subscribe failed"));
    }
    this.world.transportEvents.push(`subscribe ${topic}`);
    const activate = (): (() => Promise<void>) => {
      this.world.broker.subscribe(this.connection, topic);
      const entry = { topic, listener };
      this.world.bridgeListeners.push(entry);
      return () => {
        this.world.bridgeListeners = this.world.bridgeListeners.filter((e) => e !== entry);
        return Promise.resolve();
      };
    };
    if (this.world.subscribeHangs > 0) {
      this.world.subscribeHangs -= 1;
      return new Promise((resolve) => this.world.hungSubscribes.push(() => resolve(activate())));
    }
    return Promise.resolve(activate());
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  isConnected(): boolean {
    return this.world.transportConnected;
  }
}

/** A CLI that behaves like the real one's wire side: answers REQ_HEAD, ACKs uploads, sends a window of frames. */
export class ScriptedCli {
  readonly received: Frame[] = [];
  /** Cumulative ACK values the CLI has sent to the bridge. */
  readonly sentAcks: number[] = [];
  streamHex = "";
  private streamId = new Uint8Array(8);
  private nextSeq = 0;
  private highestAckedByBridge = -1;
  private outgoing: Frame[] = [];
  autoAck = true;
  private readonly connection: ConnectionId;

  constructor(private readonly world: World) {
    this.connection = world.broker.connect();
    world.broker.subscribe(this.connection, "t/v1/+/g/+/req");
  }

  receive(bytes: Uint8Array): void {
    const frame = receiveFrame(bytes, "cli");
    if (!frame) return;
    const copy = { ...frame, streamId: frame.streamId.slice(), payload: frame.payload.slice() };
    this.received.push(copy);
    if (frame.type === FrameType.REQ_HEAD) {
      this.streamId = copy.streamId;
      this.streamHex = Buffer.from(copy.streamId).toString("hex");
    }
    if (frame.type === FrameType.ACK) {
      this.highestAckedByBridge = Math.max(
        this.highestAckedByBridge,
        new DataView(copy.payload.buffer).getUint32(0),
      );
    }
    const isContent = ([FrameType.REQ_HEAD, FrameType.DATA, FrameType.END] as number[]).includes(
      frame.type,
    );
    if (this.autoAck && isContent && (frame.seq === 0 || frame.seq % 4 === 3)) {
      this.send(FrameType.ACK, 0, encodeAck(frame.seq));
      this.sentAcks.push(frame.seq);
    }
  }

  framesOfType(type: number): Frame[] {
    return this.received.filter((frame) => frame.type === type);
  }

  /** Sends one frame now, whatever the window. */
  send(type: number, seq: number, payload: Uint8Array = new Uint8Array()): void {
    const frame = encodeFrame({
      type,
      direction: "to_bridge",
      streamId: this.streamId,
      seq,
      payload,
    });
    this.world.broker.publish(
      this.connection,
      `t/v1/demo/s/${this.streamHex}`,
      frame,
      this.world.scheduler.now() * MICROS_PER_MS,
    );
  }

  sendRaw(bytes: Uint8Array): void {
    this.world.broker.publish(
      this.connection,
      `t/v1/demo/s/${this.streamHex}`,
      bytes,
      this.world.scheduler.now() * MICROS_PER_MS,
    );
  }

  head(status: number, headers: HeaderPair[] = [], seq = 0): void {
    this.send(FrameType.RES_HEAD, seq, encodeResponseHead({ status, headers }));
  }

  error(code: string): void {
    this.send(FrameType.ERROR, 0, encodeErrorPayload({ code }));
  }

  /**
   * Queues a whole response (head, one DATA per chunk, END) to go out as the bridge's ACKs open the
   * window of 4, as the real sender does.
   */
  serve(status: number, headers: HeaderPair[], chunks: Uint8Array[]): void {
    this.nextSeq = 0;
    const queue: Frame[] = [];
    const make = (type: number, payload: Uint8Array): void => {
      queue.push({
        type,
        direction: "to_bridge",
        streamId: this.streamId,
        seq: queue.length,
        payload,
      });
    };
    make(FrameType.RES_HEAD, encodeResponseHead({ status, headers }));
    chunks.forEach((chunk) => make(FrameType.DATA, chunk));
    make(FrameType.END, new Uint8Array());
    this.outgoing = queue;
  }

  /** Sends every queued frame the window allows. */
  tick(): void {
    while (
      this.nextSeq < this.outgoing.length &&
      this.nextSeq - (this.highestAckedByBridge + 1) < 4
    ) {
      const frame = this.outgoing[this.nextSeq]!;
      this.send(frame.type, frame.seq, frame.payload);
      this.nextSeq += 1;
    }
  }

  hasPendingResponse(): boolean {
    return this.nextSeq < this.outgoing.length;
  }
}

export interface WorldOptions {
  broker?: BrokerConfig;
  registry?: Map<string, TunnelItem>;
  manualDrain?: boolean;
  /** The broker connection the bridge's frames travel on, to cut it. */
}

export class World {
  readonly scheduler = new ManualScheduler();
  readonly broker: FakeBroker;
  readonly cli: ScriptedCli;
  readonly logs: LogLine[] = [];
  readonly registry = new Map<string, TunnelItem>([["demo", readyTunnel()]]);
  readonly bridgeConnection: ConnectionId;
  bridgeListeners: { topic: string; listener: MessageListener }[] = [];
  readonly transportEvents: string[] = [];
  registryReads: string[] = [];
  /** The `KILL` item exists. */
  killed = false;
  /** Registry reads that fail before reads succeed again. */
  registryFailures = 0;
  /** Registry reads that do not answer until `hungReads` are released. */
  registryHangs = 0;
  readonly hungReads: (() => void)[] = [];
  connects = 0;
  releases = 0;
  /** One entry per `connect` call: whether a fresh connection was demanded. */
  readonly connectCalls: boolean[] = [];
  connectDelayMs = 0;
  connectFailures = 0;
  registryDelayMs = 0;
  subscribeDelayMs = 0;
  publishDelayMs = 0;
  subscribeFailures = 0;
  /** Subscribes that never answer until `releaseHungSubscribes`. */
  subscribeHangs = 0;
  readonly hungSubscribes: (() => void)[] = [];
  publishFailures = 0;
  readonly publishAttempts: Uint8Array[] = [];
  transportConnected = true;
  pageReads: string[] = [];
  coldStart = false;
  secretLoads = 0;
  private idCounter = 0;

  constructor(options: WorldOptions = {}) {
    this.broker = new FakeBroker(options.broker);
    this.bridgeConnection = this.broker.connect();
    this.cli = new ScriptedCli(this);
  }

  setFaultsFor(filter: string, faults: Partial<Faults>): void {
    this.broker.setFaultsFor(filter, faults);
  }

  /** The CLI's heartbeat, as the registry would show it: a live lease is renewed, a lapsed one stays lapsed. */
  private renewLiveLease(name: string): void {
    const tunnel = this.registry.get(name);
    const nowSeconds = this.scheduler.now() / 1000;
    if (tunnel?.leaseExpiresAt !== undefined && tunnel.leaseExpiresAt > nowSeconds) {
      this.registry.set(name, { ...tunnel, leaseExpiresAt: nowSeconds + 90 });
    }
  }

  deps(): BridgeDeps {
    const transport = new BrokerTransport(this, this.bridgeConnection);
    return {
      secretHeader: SECRET_HEADER,
      loadSecrets: () => {
        this.secretLoads += 1;
        return Promise.resolve({
          current: CURRENT_SECRET,
          previous: "previous-secret-0123456789-abcdefghi",
        });
      },
      registry: {
        read: async (name) => {
          await this.sleep(this.registryDelayMs);
          this.registryReads.push(name);
          this.renewLiveLease(name);
          if (this.registryHangs > 0) {
            this.registryHangs -= 1;
            return new Promise((resolve) =>
              this.hungReads.push(() =>
                resolve({ tunnel: this.registry.get(name), killed: this.killed }),
              ),
            );
          }
          if (this.registryFailures > 0) {
            this.registryFailures -= 1;
            return Promise.reject(new Error("registry read failed"));
          }
          return Promise.resolve({ tunnel: this.registry.get(name), killed: this.killed });
        },
      },
      pages: createPageStore(() => {
        this.pageReads.push("load");
        return Promise.resolve({
          offline: "PAGE:offline",
          busy: "PAGE:busy",
          timeout: "PAGE:timeout",
          update: "PAGE:update",
          error: "PAGE:error",
        });
      }, this.scheduler),
      connect: async (fresh = false) => {
        this.connects += 1;
        this.connectCalls.push(fresh);
        if (this.connectDelayMs > 0) {
          await this.sleep(this.connectDelayMs);
        }
        if (this.connectFailures > 0) {
          this.connectFailures -= 1;
          throw new Error("connect failed");
        }
        return transport;
      },
      release: () => {
        this.releases += 1;
        return Promise.resolve();
      },
      scheduler: this.scheduler,
      randomBytes: (length) => {
        this.idCounter += 1;
        return new Uint8Array(length).fill(this.idCounter);
      },
      log: (line) => this.logs.push(line),
      ownerEmail: OWNER,
      coldStart: () => {
        const cold = this.coldStart;
        this.coldStart = false;
        return cold;
      },
    };
  }

  sleep(delayMs: number): Promise<void> {
    if (delayMs <= 0) return Promise.resolve();
    return new Promise((resolve) => this.scheduler.after(delayMs, resolve));
  }

  /** Starts a request; drive it with `settle` or `advance`. */
  request(
    event: FunctionUrlEvent,
    sink = new RecordingSink(),
  ): { sink: RecordingSink; done: Promise<void> } {
    const done = handleVisitorRequest(event, sink, this.deps());
    return { sink, done };
  }

  /** Lets promise continuations and the deliveries due now run until nothing more is runnable at this instant. */
  async settle(): Promise<void> {
    for (let round = 0; round < 50; round++) {
      await flushMicrotasks();
      const delivered = this.deliverDue();
      const fired = this.scheduler.runDue();
      this.cli.tick();
      if (!delivered && !fired) {
        await flushMicrotasks();
        if (!this.deliverDue() && !this.scheduler.runDue()) return;
      }
    }
  }

  private deliverDue(): boolean {
    const deliveries = this.broker.takeDue(this.scheduler.now() * MICROS_PER_MS);
    for (const delivery of deliveries) {
      if (delivery.connection === this.bridgeConnection) {
        for (const { topic, listener } of [...this.bridgeListeners]) {
          if (topicMatches(topic, delivery.topic)) listener.onMessage(delivery.payload);
        }
      } else {
        this.cli.receive(delivery.payload);
      }
    }
    return deliveries.length > 0;
  }

  /** Moves the clock forward `ms`, running everything that falls due on the way. */
  async advance(ms: number): Promise<void> {
    const end = this.scheduler.now() + ms;
    await this.settle();
    for (;;) {
      const next = this.nextEventAt();
      if (next === undefined || next > end) break;
      this.scheduler.advanceTo(next);
      await this.settle();
    }
    this.scheduler.advanceTo(end);
    await this.settle();
  }

  /** Advances until `done` settles; fails the test if that takes more than `limitMs` of fake time. */
  async advanceUntilDone(done: Promise<void>, limitMs = 1_000_000): Promise<void> {
    let finished = false;
    void done.then(() => (finished = true));
    const end = this.scheduler.now() + limitMs;
    await this.settle();
    while (!finished) {
      const next = this.nextEventAt();
      if (next === undefined || next > end) throw new Error("request did not finish");
      this.scheduler.advanceTo(next);
      await this.settle();
    }
  }

  private nextEventAt(): number | undefined {
    const brokerDue = this.broker.nextDue();
    const timer = this.scheduler.nextTimerAt();
    const candidates = [
      timer,
      brokerDue === undefined ? undefined : Math.ceil(brokerDue / MICROS_PER_MS),
    ];
    const present = candidates.filter((value): value is number => value !== undefined);
    return present.length === 0 ? undefined : Math.min(...present);
  }

  releaseHungSubscribes(): void {
    this.hungSubscribes.splice(0).forEach((release) => release());
  }

  lostConnection(): void {
    for (const { listener } of [...this.bridgeListeners]) listener.onLost();
  }
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function decodeAll(deliveries: Uint8Array[]): Frame[] {
  return deliveries.map((bytes) => decodeFrame(bytes));
}
