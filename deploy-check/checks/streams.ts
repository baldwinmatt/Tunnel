import type { Fixture } from "../fixture/origin.ts";
import type { Ctx } from "../lib/ctx.ts";
import { fail, pass } from "../lib/runner.ts";
import { drain, patternDigest } from "../lib/streams.ts";
import { allOf, poll, untilSlotsFree, type DeployCheck } from "./support.ts";

const MIB = 1024 * 1024;
const SSE = { accept: "text/event-stream" };
/** A Visitor may see a truncated transfer as complete (a platform limit), so it is only printed. */
const SIZE_CAP_BYTES = 10 * MIB;
const UNDER_CAP_BYTES = 9_500_000;
const OVER_CAP_BYTES = 12 * MIB;
/** The Bridge's idle ceiling (120 s) plus 30 s for the CLI and the edge to notice. */
const ABANDONED_STREAM_ENDS_WITHIN_MS = 150_000;
/** The CLI's 45 s lease on a stream the Bridge stopped refreshing, plus margin. */
const SLOT_RELEASE_MS = 60_000;
const WINDOW_SECONDS = ABANDONED_STREAM_ENDS_WITHIN_MS / 1000;

/** The `path` request the fixture saw end after `before` requests had ended, so another check's leftovers do not count. */
const endedSince = (fixture: Fixture, before: number, path: string) =>
  fixture.state.ended.slice(before).find((entry) => entry.path === path);

/**
 * A stream whose Origin keeps sending is not stopped by the 120 s idle ceiling, because only `DATA`
 * resets it and Lambda reports no disconnect; it runs to the 880 s cut. Printed, not waited for.
 */
const CHATTY_STREAM_NOTE = "a chatty abandoned stream is bounded only by the 880 s cut";

const UNDER_CAP_ATTEMPTS = 3;

/** The broker drops about one delivery per tens of MB, so a transfer cut short is tried again. */
export async function downloadUnderCap(ctx: Ctx) {
  let intact: Awaited<ReturnType<typeof drain>> | undefined;
  for (let attempts = 1; attempts <= UNDER_CAP_ATTEMPTS; attempts++) {
    const live = await ctx.stream(`/bytes-chunked/${UNDER_CAP_BYTES}`, { timeoutMs: 600_000 });
    intact = await drain(live.stream, live.startedAt);
    if (
      intact.completed &&
      intact.bytes === UNDER_CAP_BYTES &&
      intact.sha256 === patternDigest(UNDER_CAP_BYTES)
    )
      return { intact, attempts };
  }
  return { intact: intact!, attempts: UNDER_CAP_ATTEMPTS };
}

export const streams: DeployCheck[] = [
  {
    id: "streams.quiet-sse",
    area: "streams",
    title: "A quiet SSE stream survives past 60 s",
    needs: ["ownerSession"],
    async run(ctx) {
      await ctx.serving();
      const reply = await ctx.http("/sse?count=2&first=0&interval=70000", {
        headers: SSE,
        timeoutMs: 120_000,
      });
      return allOf(
        [
          reply.body.includes("id: 2")
            ? undefined
            : "the second event, 70 s after the first, never arrived",
          reply.body.includes(": keepalive")
            ? undefined
            : "no keepalive comment was seen while quiet",
        ],
        `both events arrived after ${Math.round(reply.elapsedMs / 1000)} s with keepalives between`,
      );
    },
  },
  {
    id: "streams.tab-close",
    area: "streams",
    title: `Closing the tab on a quiet stream ends the Origin request and frees the slot within ${WINDOW_SECONDS} s`,
    needs: ["ownerSession"],
    async run(ctx) {
      const { fixture } = await ctx.serving();
      const before = fixture.state.ended.length;
      const live = await ctx.stream("/sse?count=1&first=0&hold=1", { headers: SSE });
      await new Promise((resolve) => live.stream.once("data", resolve));
      const closedAt = Date.now();
      live.request.destroy();
      const seen = await poll(
        async () => endedSince(fixture, before, "/sse")?.atMs,
        ABANDONED_STREAM_ENDS_WITHIN_MS,
        500,
      );
      if (!seen)
        return fail(`the Origin request was still open ${WINDOW_SECONDS} s after the Visitor left`);
      const held = await untilSlotsFree(ctx, SLOT_RELEASE_MS);
      return held
        ? fail(`the stream's slot was not released: ${held}`)
        : pass(
            `the Origin request ended ${Math.round((seen - closedAt) / 1000)} s after the tab closed and the slot is free (${CHATTY_STREAM_NOTE})`,
          );
    },
  },
  {
    id: "streams.mid-body-interruption",
    area: "streams",
    title: "An Origin dying mid-body leaves no stream holding a Bridge slot",
    needs: ["ownerSession"],
    async run(ctx) {
      await ctx.serving();
      const live = await ctx.stream("/cut");
      const result = await drain(live.stream, live.startedAt);
      const held = await untilSlotsFree(ctx, SLOT_RELEASE_MS);
      return held
        ? fail(`the stream's slot was not released: ${held}`)
        : pass(
            `the slot is free; the Visitor saw ${result.completed ? "a transfer that looked complete" : `a failed transfer (${result.error ?? "closed early"})`} after ${result.bytes} of 5242880 bytes`,
          );
    },
  },
  {
    id: "streams.slow-viewer",
    area: "streams",
    title: `A viewer that stops reading leaves no transfer open on the Origin and no slot held within ${WINDOW_SECONDS} s`,
    needs: ["ownerSession"],
    async run(ctx) {
      const { fixture } = await ctx.serving();
      const before = fixture.state.ended.length;
      const path = `/bytes/${8 * MIB}`;
      // The viewer is idle for the whole window, so the socket's own idle timeout must outlast it.
      const live = await ctx.stream(path, { timeoutMs: ABANDONED_STREAM_ENDS_WITHIN_MS + 60_000 });
      await new Promise((resolve) => live.stream.once("data", resolve));
      live.stream.pause();
      const pausedAt = Date.now();
      // The Bridge reads the whole body once the runtime accepts each chunk, so the Origin normally
      // finishes; it is only required to be over, not cancelled.
      const ended = await poll(
        async () => endedSince(fixture, before, path),
        ABANDONED_STREAM_ENDS_WITHIN_MS,
        1_000,
      );
      live.stream.resume();
      const result = await drain(live.stream, live.startedAt);
      if (!ended)
        return fail(
          `the Origin transfer was still open ${WINDOW_SECONDS} s after the viewer stopped reading`,
        );
      const held = await untilSlotsFree(ctx, SLOT_RELEASE_MS);
      return held
        ? fail(`the stream's slot was not released: ${held}`)
        : pass(
            `the Origin transfer ${ended.early ? "was cancelled" : "completed"} ${Math.round((ended.atMs - pausedAt) / 1000)} s after the viewer stopped reading and the slot is free; the Visitor saw ${result.completed ? "a transfer that looked complete" : "a failed transfer"} after ${result.bytes} bytes`,
          );
    },
  },
  {
    id: "streams.size-declared",
    area: "streams",
    title: "A declared length over 10 MB is refused before headers",
    needs: ["ownerSession"],
    async run(ctx) {
      await ctx.serving();
      const live = await ctx.stream(`/bytes/${200 * MIB}`);
      live.request.destroy();
      return live.status >= 500
        ? pass(`status ${live.status} instead of a body`)
        : fail(`status ${live.status}; an oversize declared length should be refused`);
    },
  },
  {
    id: "streams.size-streamed",
    area: "streams",
    title: "A streamed response just under 10 MB arrives intact and one over it is cut",
    needs: ["ownerSession"],
    slowMinutes: 3,
    async run(ctx) {
      await ctx.serving();
      const { intact, attempts } = await downloadUnderCap(ctx);
      const over = await ctx.stream(`/bytes-chunked/${OVER_CAP_BYTES}`, { timeoutMs: 600_000 });
      const cutResult = await drain(over.stream, over.startedAt);
      return allOf(
        [
          intact.completed &&
          intact.bytes === UNDER_CAP_BYTES &&
          intact.sha256 === patternDigest(UNDER_CAP_BYTES)
            ? undefined
            : `a response under the cap did not arrive intact in ${UNDER_CAP_ATTEMPTS} attempts; the last: ${intact.bytes} bytes, ${intact.completed ? "digest or length differs" : (intact.error ?? "closed early")}`,
          cutResult.bytes >= MIB && cutResult.bytes <= SIZE_CAP_BYTES + MIB
            ? undefined
            : `${cutResult.bytes} bytes of a ${OVER_CAP_BYTES}-byte response arrived, expected between 1 MiB and the cap`,
          cutResult.completed && cutResult.bytes >= OVER_CAP_BYTES
            ? "all of a response over the cap arrived; the cap is not enforced"
            : undefined,
        ],
        `${intact.bytes} bytes under the cap arrived intact (attempt ${attempts} of ${UNDER_CAP_ATTEMPTS}; the broker may drop a delivery, so a cut transfer is retried); the response over it stopped after ${cutResult.bytes} bytes (the Visitor saw ${cutResult.completed ? "a clean end" : "an error"})`,
      );
    },
  },
  {
    id: "streams.clean-cut-880",
    area: "streams",
    title: "A long SSE stream is cut cleanly at about 880 s",
    needs: ["ownerSession"],
    slowMinutes: 16,
    async run(ctx) {
      await ctx.serving();
      const live = await ctx.stream("/sse?count=0&interval=10000", {
        headers: SSE,
        timeoutMs: 1_000_000,
      });
      const result = await drain(live.stream, live.startedAt);
      const seconds = Math.round(result.endedAtMs / 1000);
      return allOf(
        [
          result.completed
            ? undefined
            : `the stream ended with an error after ${seconds} s: ${result.error}`,
          seconds >= 870 && seconds <= 895
            ? undefined
            : `the clean end came after ${seconds} s, expected about 880 s`,
        ],
        `clean end after ${seconds} s`,
      );
    },
  },
];
