export interface PresenceStore {
  /**
   * Removes the presence attributes of `TUNNEL#<name>` only while its stored generation is `generation`.
   * Resolves whether it cleared anything: a newer generation or a missing item is `false`, not an error.
   */
  clearPresence(name: string, generation: string): Promise<boolean>;
}

export type LogLine = Record<string, string | number | boolean | null>;

export interface LifecycleDeps {
  presence: PresenceStore;
  log(line: LogLine): void;
}
