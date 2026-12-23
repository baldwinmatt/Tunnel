/** The seams the bridge core is written against; every AWS-facing implementation lives behind one. */

export interface MessageListener {
  onMessage(payload: Uint8Array): void;
  /** The broker connection dropped; the subscription will deliver nothing more. */
  onLost(): void;
}

export interface BridgeTransport {
  /** Resolves once the broker has accepted the message (QoS 1 PUBACK). */
  publish(topic: string, payload: Uint8Array): Promise<void>;
  /** Resolves once the subscription is active, so a publish that follows cannot race its reply. */
  subscribe(topic: string, listener: MessageListener): Promise<Unsubscribe>;
  close(): Promise<void>;
  /** False once the connection has dropped, including drops nobody has noticed yet. */
  isConnected(): boolean;
}

export type Unsubscribe = () => Promise<void>;

/** Presence and access fields of a Tunnel item, as in `docs/registry-schema.md`. */
export interface TunnelItem {
  visitors: ReadonlySet<string>;
  generation?: string;
  state?: string;
  /** Epoch seconds. */
  leaseExpiresAt?: number;
  protocolVersion?: number;
}

export interface RegistryRead {
  /** `undefined` when the name is not claimed. */
  tunnel: TunnelItem | undefined;
  /** The `KILL` item exists. */
  killed: boolean;
}

export interface Registry {
  /** One strongly consistent read of the Tunnel item and the kill flag together. */
  read(name: string): Promise<RegistryRead>;
}

export type PageKey = "offline" | "busy" | "timeout" | "update" | "error";

export interface PageStore {
  get(key: PageKey): Promise<string>;
}

export interface ResponseStart {
  status: number;
  /** One value per name; repeated names are already joined. */
  headers: Record<string, string>;
  /** Complete `Set-Cookie` values. */
  cookies: readonly string[];
}

export interface ResponseSink {
  start(head: ResponseStart): void;
  /** Resolves when the chunk has drained to the Visitor's connection. */
  write(chunk: Uint8Array): Promise<void>;
  /** Ends the response cleanly. */
  end(): void;
  /** Aborts the response so the browser sees a failed transfer. */
  destroy(): void;
  /** `listener` runs when the Visitor's connection closes, whatever the cause. */
  onClose(listener: () => void): void;
}

export interface Scheduler {
  /** Epoch milliseconds. */
  now(): number;
  /** Milliseconds on a clock that never steps; for measuring durations, not for comparing with stored times. */
  monotonic(): number;
  /** Returns a function that cancels the timer. */
  after(delayMs: number, callback: () => void): () => void;
}

export type LogLine = Record<string, string | number | boolean | null>;

export interface BridgeDeps {
  /** Header name carrying the CloudFront origin secret. */
  secretHeader: string;
  loadSecrets(): Promise<IngressSecrets>;
  registry: Registry;
  pages: PageStore;
  /** `fresh` discards any cached connection first, for a retry after one proved unusable. */
  connect(fresh?: boolean): Promise<BridgeTransport>;
  /** Closes the connection `connect` cached, so no socket or keepalive timer outlives the invocation. */
  release(): Promise<void>;
  scheduler: Scheduler;
  randomBytes(length: number): Uint8Array;
  log(line: LogLine): void;
  ownerEmail: string;
  /** True for the first invocation of an execution environment only. */
  coldStart(): boolean;
}

export interface IngressSecrets {
  current: string;
  previous?: string;
}
