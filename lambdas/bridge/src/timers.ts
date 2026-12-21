import type { Scheduler } from "./ports.ts";

/** Named one-shot timers, so restarting or clearing one is a single call. */
export class Timers {
  private readonly cancels = new Map<string, () => void>();

  constructor(private readonly scheduler: Scheduler) {}

  start(name: string, delayMs: number, callback: () => void): void {
    this.stop(name);
    this.cancels.set(
      name,
      this.scheduler.after(delayMs, () => {
        this.cancels.delete(name);
        callback();
      }),
    );
  }

  stop(name: string): void {
    this.cancels.get(name)?.();
    this.cancels.delete(name);
  }

  stopAll(): void {
    for (const cancel of this.cancels.values()) cancel();
    this.cancels.clear();
  }
}
