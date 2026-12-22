import type { ResponseStart } from "./ports.ts";

const EVENT_STREAM = "text/event-stream";
const CARRIAGE_RETURN = 0x0d;
const LINE_FEED = 0x0a;

export const KEEPALIVE_COMMENT = new TextEncoder().encode(": keepalive\n\n");

/** Only the media type counts: parameters are ignored and `text/event-stream-x` is a different type. */
export function isEventStream(headers: ResponseStart["headers"]): boolean {
  const mediaType = headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  return mediaType === EVENT_STREAM;
}

/**
 * Tracks whether the body written so far ends between SSE events. A comment line written anywhere else
 * would become part of the Origin's event, so the keepalive may only go out at a boundary: nothing sent
 * yet, or the last two line terminators (`\n`, `\r\n` or `\r`, in any mix) are consecutive.
 */
export class EventBoundary {
  private trailingTerminators = 2;
  private afterCarriageReturn = false;

  observe(chunk: Uint8Array): void {
    for (const byte of chunk) {
      if (byte === LINE_FEED && this.afterCarriageReturn) {
        this.afterCarriageReturn = false;
        continue;
      }
      this.afterCarriageReturn = byte === CARRIAGE_RETURN;
      const isTerminator = byte === CARRIAGE_RETURN || byte === LINE_FEED;
      this.trailingTerminators = isTerminator ? this.trailingTerminators + 1 : 0;
    }
  }

  atBlankLine(): boolean {
    return this.trailingTerminators >= 2;
  }
}
