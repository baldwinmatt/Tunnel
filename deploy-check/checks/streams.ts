import { fail, pass } from "../lib/runner.ts";
import { drain, patternDigest } from "../lib/streams.ts";
import { allOf, poll, untilSlotsFree, type DeployCheck } from "./support.ts";

const MIB = 1024 * 1024;
const SSE = { accept: "text/event-stream" };
/**
 * The Bridge's response cap is 50 MB. A Visitor that abandons a stream, or whose transfer is cut,
 * may see a truncated body as complete: that is a platform limit, so these checks assert the
 * Origin side stops and the Bridge slot is released, and only print what the Visitor saw.
 */
const SIZE_CAP_BYTES = 50 * MIB;
const UNDER_CAP_BYTES = 49_000_000;
const OVER_CAP_BYTES = 60 * MIB;
/** The Bridge's idle ceiling (120 s) plus 30 s for the CLI and the edge to notice. */
const ABANDONED_STREAM_ENDS_WITHIN_MS = 150_000;
const SLOT_RELEASE_MS = 30_000;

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
    title: "Closing the tab cancels the Origin request and frees the slot within 150 s",
    needs: ["ownerSession"],
    async run(ctx) {
      const { fixture } = await ctx.serving();
      const before = fixture.state.closedEarly.length;
      const live = await ctx.stream("/sse?count=0&interval=1000", { headers: SSE });
      await new Promise((resolve) => live.stream.once("data", resolve));
      const closedAt = Date.now();
      live.request.destroy();
      const seen = await poll(
        async () => (fixture.state.closedEarly.length > before ? Date.now() : undefined),
        ABANDONED_STREAM_ENDS_WITHIN_MS,
        500,
      );
      if (!seen)
        return fail(
          `the Origin request was still open ${ABANDONED_STREAM_ENDS_WITHIN_MS / 1000} s after the Visitor left`,
        );
      const held = await untilSlotsFree(ctx, SLOT_RELEASE_MS);
      return held
        ? fail(`the stream's slot was not released: ${held}`)
        : pass(
            `the Origin request was cancelled ${Math.round((seen - closedAt) / 1000)} s after the tab closed and the slot is free`,
          );
    },
  },
  {
    id: "streams.mid-body-interruption",
    area: "streams",
    title: "An Origin dying mid-body ends its request and frees the slot",
    needs: ["ownerSession"],
    async run(ctx) {
      const { fixture } = await ctx.serving();
      const before = fixture.state.closedEarly.length;
      const live = await ctx.stream("/cut");
      const result = await drain(live.stream, live.startedAt);
      const originStopped = fixture.state.closedEarly
        .slice(before)
        .some((entry) => entry.path === "/cut");
      const held = await untilSlotsFree(ctx, SLOT_RELEASE_MS);
      return allOf(
        [
          originStopped ? undefined : "the Origin did not end the /cut response early",
          held ? `the stream's slot was not released: ${held}` : undefined,
        ],
        `the Origin stopped and the slot is free; the Visitor saw ${result.completed ? "a transfer that looked complete" : `a failed transfer (${result.error ?? "closed early"})`} after ${result.bytes} of 5242880 bytes`,
      );
    },
  },
  {
    id: "streams.slow-viewer",
    area: "streams",
    title: "A viewer that stops reading has its Origin request cancelled within 150 s",
    needs: ["ownerSession"],
    async run(ctx) {
      const { fixture } = await ctx.serving();
      const before = fixture.state.closedEarly.length;
      const live = await ctx.stream(`/bytes/${40 * MIB}`);
      await new Promise((resolve) => live.stream.once("data", resolve));
      live.stream.pause();
      const pausedAt = Date.now();
      const cancelled = await poll(
        async () => (fixture.state.closedEarly.length > before ? Date.now() : undefined),
        ABANDONED_STREAM_ENDS_WITHIN_MS,
        1_000,
      );
      live.stream.resume();
      const result = await drain(live.stream, live.startedAt);
      if (!cancelled)
        return fail(
          `the Origin request was not cancelled ${ABANDONED_STREAM_ENDS_WITHIN_MS / 1000} s after the viewer stopped reading`,
        );
      const held = await untilSlotsFree(ctx, SLOT_RELEASE_MS);
      return held
        ? fail(`the stream's slot was not released: ${held}`)
        : pass(
            `the Origin request was cancelled ${Math.round((cancelled - pausedAt) / 1000)} s after the viewer stopped reading and the slot is free; the Visitor saw ${result.completed ? "a transfer that looked complete" : "a failed transfer"} after ${result.bytes} bytes`,
          );
    },
  },
  {
    id: "streams.size-declared",
    area: "streams",
    title: "A declared length over 50 MB is refused before headers",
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
    title: "A streamed response just under 50 MB arrives intact and one over it is cut",
    needs: ["ownerSession"],
    slowMinutes: 3,
    async run(ctx) {
      await ctx.serving();
      const under = await ctx.stream(`/bytes-chunked/${UNDER_CAP_BYTES}`, {
        timeoutMs: 600_000,
      });
      const intact = await drain(under.stream, under.startedAt);
      const over = await ctx.stream(`/bytes-chunked/${OVER_CAP_BYTES}`, { timeoutMs: 600_000 });
      const cutResult = await drain(over.stream, over.startedAt);
      return allOf(
        [
          intact.completed &&
          intact.bytes === UNDER_CAP_BYTES &&
          intact.sha256 === patternDigest(UNDER_CAP_BYTES)
            ? undefined
            : `a response under the cap did not arrive intact: ${intact.bytes} bytes, ${intact.completed ? "digest or length differs" : (intact.error ?? "closed early")}`,
          cutResult.bytes <= SIZE_CAP_BYTES + MIB
            ? undefined
            : `${cutResult.bytes} bytes of a ${OVER_CAP_BYTES}-byte response arrived, past the cap`,
          cutResult.completed && cutResult.bytes >= OVER_CAP_BYTES
            ? "all of a response over the cap arrived; the cap is not enforced"
            : undefined,
        ],
        `${intact.bytes} bytes under the cap arrived intact; the response over it stopped after ${cutResult.bytes} bytes (the Visitor saw ${cutResult.completed ? "a clean end" : "an error"})`,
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
