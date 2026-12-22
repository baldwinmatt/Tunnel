import { matchReply } from "../lib/expect.ts";
import { drain, patternDigest } from "../lib/streams.ts";
import { fail, pass } from "../lib/runner.ts";
import { allOf, echoedHeader, manualCheck, parseEcho, poll, type DeployCheck } from "./support.ts";

const NAVIGATION = { accept: "text/html", "sec-fetch-mode": "navigate" };
const BIG_RESPONSE_BYTES = 5 * 1024 * 1024;

export const baseline: DeployCheck[] = [
  {
    id: "baseline.claim",
    area: "baseline",
    title: "Claim a name and come online",
    async run(ctx) {
      await ctx.serving();
      const names = await ctx.cli(["names", "ls"]);
      if (names.code !== 0) return fail(`tunnel names ls exited ${names.code}`);
      return names.stdout.includes(ctx.env.tunnelName)
        ? pass(`${ctx.env.tunnelName} is claimed and online`)
        : fail(`${ctx.env.tunnelName} is not in tunnel names ls`);
    },
  },
  {
    id: "baseline.allowed-200",
    area: "baseline",
    title: "An allowed Visitor gets 200 and the Origin sees the identity",
    needs: ["sessionCookie"],
    async run(ctx) {
      await ctx.serving();
      const reply = await ctx.http("/echo");
      const echo = parseEcho(reply);
      return allOf(
        [
          matchReply(reply, { status: 200 }),
          echo.fixture === "A" ? undefined : `answered by fixture ${echo.fixture}`,
          echoedHeader(echo, "x-tunnel-user") ? undefined : "the Origin saw no X-Tunnel-User",
        ],
        `200 in ${reply.elapsedMs} ms with X-Tunnel-User set`,
      );
    },
  },
  {
    id: "baseline.stranger",
    area: "baseline",
    title: "A stranger is sent to login, never to the Origin",
    async run(ctx) {
      const url = `https://${ctx.env.tunnelHost}/`;
      const navigation = await ctx.raw(url, { headers: NAVIGATION });
      const fetchCall = await ctx.raw(url, { headers: { accept: "application/json" } });
      return allOf(
        [
          matchReply(navigation, {
            status: 302,
            headers: { location: new RegExp(`^https://${ctx.env.loginHost}/`) },
          }),
          matchReply(fetchCall, { status: 401 }),
        ],
        "navigation redirects to the login host; a script gets 401",
      );
    },
  },
  {
    id: "baseline.sse",
    area: "baseline",
    title: "An SSE stream delivers its events",
    needs: ["sessionCookie"],
    async run(ctx) {
      await ctx.serving();
      const reply = await ctx.http("/sse?count=3&interval=300", {
        headers: { accept: "text/event-stream" },
      });
      return allOf(
        [
          matchReply(reply, { status: 200, headers: { "content-type": /text\/event-stream/ } }),
          reply.body.includes("id: 3") ? undefined : "the third event never arrived",
        ],
        `3 events in ${reply.elapsedMs} ms`,
      );
    },
  },
  {
    id: "baseline.multi-mb",
    area: "baseline",
    title: "A 5 MB response arrives intact",
    needs: ["sessionCookie"],
    async run(ctx) {
      await ctx.serving();
      const live = await ctx.stream(`/bytes/${BIG_RESPONSE_BYTES}`);
      const result = await drain(live.stream, live.startedAt);
      if (!result.completed)
        return fail(`transfer failed after ${result.bytes} bytes: ${result.error}`);
      const intact =
        result.bytes === BIG_RESPONSE_BYTES && result.sha256 === patternDigest(BIG_RESPONSE_BYTES);
      return intact
        ? pass(`${result.bytes} bytes, digest matches, ${result.endedAtMs} ms`)
        : fail("length or digest differs");
    },
  },
  {
    id: "baseline.offline",
    area: "baseline",
    title: "A stopped CLI gives the Not Active page",
    needs: ["sessionCookie"],
    async run(ctx) {
      await ctx.serving();
      await ctx.stopServing();
      // The lease is 90 s and a clean Ctrl-C may not clear presence, so allow it to run out.
      const started = Date.now();
      const seen = await poll(
        async () => {
          const reply = await ctx.http("/echo");
          return reply.status === 404 ? reply : undefined;
        },
        150_000,
        5_000,
      );
      return seen
        ? pass(
            `404 Not Active ${Math.round((Date.now() - started) / 1000)} s after the CLI stopped`,
          )
        : fail("still not 404 two and a half minutes after the CLI stopped");
    },
  },
  manualCheck({
    id: "baseline.google-login",
    area: "baseline",
    title: "Browser sign-in with Google reaches the Tunnel",
    steps: `1. In a private window open the Tunnel URL (https://<TUNNEL_NAME>.<TUNNEL_DOMAIN>/) while the CLI serves it.
2. Expect a redirect to the login host, Google sign-in, then the fixture page. Confirm the address bar returns to the Tunnel host.
3. Sign in with a Google account that is not on the Allow-list: expect a generic page and no Tunnel content.
4. Copy the value of the __Host-tunnel-session cookie (browser developer tools, Application, Cookies) into SESSION_COOKIE in env.local to enable the scripted checks.`,
  }),
];
