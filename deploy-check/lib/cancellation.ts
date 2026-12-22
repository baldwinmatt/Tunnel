export type Cancellation = { ok: true; endedAfterMs: number } | { ok: false; reason: string };

/**
 * Times a stream's end from the moment an authorization change committed. A stream that had already ended
 * proves nothing about the change, so it is a failure of the check, not a pass.
 */
export function measureCancellation(input: {
  changedAt: number;
  /** Undefined while the stream is still running when measurement stops. */
  endedAt: number | undefined;
  limitMs: number;
}): Cancellation {
  const { changedAt, endedAt, limitMs } = input;
  if (endedAt === undefined) {
    return {
      ok: false,
      reason: `the open stream was still running ${limitMs / 1000} s after the change`,
    };
  }
  if (endedAt <= changedAt) {
    return {
      ok: false,
      reason:
        "the stream had already ended before the change, so the cancellation was not measured",
    };
  }
  const endedAfterMs = Math.round(endedAt - changedAt);
  return endedAfterMs <= limitMs
    ? { ok: true, endedAfterMs }
    : {
        ok: false,
        reason: `the open stream ended ${endedAfterMs} ms after the change (limit ${limitMs} ms)`,
      };
}
