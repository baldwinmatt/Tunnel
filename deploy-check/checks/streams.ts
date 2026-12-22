import { drain } from "../lib/streams.ts";
import { fail, pass } from "../lib/runner.ts";
import { allOf, poll, sleep, type DeployCheck } from "./support.ts";

const MIB = 1024 * 1024;
const SSE = { accept: "text/event-stream" };
const MAX_SIZE_BYTES = 180 * MIB;

export const streams: DeployCheck[] = [
  {
    id: "streams.quiet-sse",
    area: "streams",
    title: "A quiet SSE stream survives past 60 s",
    needs: ["sessionCookie"],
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
    title: "Closing the tab cancels the Origin request",
    needs: ["sessionCookie"],
    async run(ctx) {
      const { fixture } = await ctx.serving();
      const before = fixture.state.closedEarly.length;
      const live = await ctx.stream("/sse?count=0&interval=1000", { headers: SSE });
      await new Promise((resolve) => live.stream.once("data", resolve));
      const closedAt = Date.now();
      live.request.destroy();
      const seen = await poll(
        async () => (fixture.state.closedEarly.length > before ? Date.now() : undefined),
        60_000,
        500,
      );
      return seen
        ? pass(
            `the Origin request was cancelled ${Math.round((seen - closedAt) / 1000)} s after the tab closed`,
          )
        : fail("the Origin request was still open 60 s after the Visitor left");
    },
  },
  {
    id: "streams.mid-body-interruption",
    area: "streams",
    title: "An Origin dying mid-body fails the transfer",
    needs: ["sessionCookie"],
    async run(ctx) {
      await ctx.serving();
      const live = await ctx.stream("/cut");
      const result = await drain(live.stream, live.startedAt);
      return result.completed
        ? fail(`the transfer looked complete after ${result.bytes} of 5242880 bytes`)
        : pass(
            `the transfer failed after ${result.bytes} bytes: ${result.error ?? "closed early"}`,
          );
    },
  },
  {
    id: "streams.slow-viewer",
    area: "streams",
    title: "A viewer that stops reading is aborted after 30 s",
    needs: ["sessionCookie"],
    async run(ctx) {
      const { fixture } = await ctx.serving();
      const before = fixture.state.closedEarly.length;
      const live = await ctx.stream(`/bytes/${120 * MIB}`);
      await new Promise((resolve) => live.stream.once("data", resolve));
      live.stream.pause();
      await sleep(50_000);
      const originCancelled = fixture.state.closedEarly.length > before;
      live.stream.resume();
      const result = await drain(live.stream, live.startedAt);
      return allOf(
        [
          result.completed
            ? "the whole 120 MiB was delivered to a viewer that had stopped reading"
            : undefined,
          originCancelled ? undefined : "the Origin request was not cancelled",
        ],
        `aborted; the Origin request was cancelled (${result.bytes} bytes reached the viewer)`,
      );
    },
  },
  {
    id: "streams.size-declared",
    area: "streams",
    title: "A declared length over 180 MB is refused before headers",
    needs: ["sessionCookie"],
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
    title: "A streamed response over 180 MB is aborted, not silently cut",
    needs: ["sessionCookie"],
    slowMinutes: 12,
    async run(ctx) {
      await ctx.serving();
      const live = await ctx.stream(`/bytes-chunked/${200 * MIB}`, { timeoutMs: 1_200_000 });
      const result = await drain(live.stream, live.startedAt);
      if (result.completed && result.bytes < 200 * MIB)
        return fail(`silently truncated: a clean end after ${result.bytes} bytes`);
      if (result.completed) return fail("all 200 MiB arrived; the 180 MB limit is not enforced");
      return result.bytes <= MAX_SIZE_BYTES + MIB
        ? pass(`aborted after ${result.bytes} bytes`)
        : fail(`${result.bytes} bytes arrived before the abort, past the limit`);
    },
  },
  {
    id: "streams.clean-cut-880",
    area: "streams",
    title: "A long SSE stream is cut cleanly at about 880 s",
    needs: ["sessionCookie"],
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
