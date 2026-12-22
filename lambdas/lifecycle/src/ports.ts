export interface PresenceStore {
  /**
   * Removes the presence attributes of `TUNNEL#<name>` only while its stored generation is `generation`.
   * Resolves whether or not anything was cleared: a newer generation or a missing item is not an error.
   */
  clearPresence(name: string, generation: string): Promise<void>;
}

export type LogLine = Record<string, string | number | boolean | null>;

export interface LifecycleDeps {
  presence: PresenceStore;
  log(line: LogLine): void;
}
