import type { Scheduler } from "../../src/ports.ts";

interface Timer {
  at: number;
  order: number;
  callback: () => void;
}

/** A hand-advanced clock whose timers fire in due order; nothing here sleeps. */
export class ManualScheduler implements Scheduler {
  /** Makes every timer fire this many ms before its deadline, as a real event loop sometimes does. */
  earlyByMs = 0;
  private current = 1_800_000_000_000;
  private timers: Timer[] = [];
  private nextOrder = 0;

  now(): number {
    return this.current;
  }

  monotonic(): number {
    return this.current;
  }

  after(delayMs: number, callback: () => void): () => void {
    const timer: Timer = {
      at: this.current + Math.max(0, delayMs - this.earlyByMs),
      order: this.nextOrder++,
      callback,
    };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((candidate) => candidate !== timer);
    };
  }

  pendingTimers(): number {
    return this.timers.length;
  }

  nextTimerAt(): number | undefined {
    return this.timers.length === 0 ? undefined : Math.min(...this.timers.map((t) => t.at));
  }

  advanceTo(at: number): void {
    this.current = Math.max(this.current, at);
  }

  /** Runs the timers due now, earliest first; timers they schedule for now run too. */
  runDue(): boolean {
    let ran = false;
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= this.current)
        .sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (!due) return ran;
      this.timers = this.timers.filter((timer) => timer !== due);
      due.callback();
      ran = true;
    }
  }
}
