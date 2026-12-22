import { matchReply } from "../lib/expect.ts";
import { evaluateSetCookies } from "../lib/cookies.ts";
import {
  allOf,
  echoedHeader,
  manualCheck,
  parseEcho,
  setCookies,
  type DeployCheck,
} from "./support.ts";

export const hostileOrigins: DeployCheck[] = [
  {
    id: "hostile-origins.set-cookie",
    area: "hostile-origins",
    title: "Origin Set-Cookie with Domain or a __Host-tunnel name is dropped",
    needs: ["sessionCookie"],
    async run(ctx) {
      await ctx.serving();
      const reply = await ctx.http("/cookies");
      const problem = matchReply(reply, { status: 200 }) ?? evaluateSetCookies(setCookies(reply));
      return allOf(
        [problem],
        `${setCookies(reply).length} of 4 cookies passed; none with Domain or __Host-tunnel`,
      );
    },
  },
  {
    id: "hostile-origins.session-hidden",
    area: "hostile-origins",
    title: "The Origin never sees the Session or nonce cookie",
    needs: ["sessionCookie"],
    async run(ctx) {
      await ctx.serving();
      const reply = await ctx.http("/echo", {
        headers: { cookie: "ordinary=1; __Host-tunnel-nonce=planted" },
      });
      const seen = echoedHeader(parseEcho(reply), "cookie") ?? "";
      return allOf(
        [
          seen.includes("ordinary=1") ? undefined : "an ordinary cookie did not reach the Origin",
          /__Host-tunnel-(session|nonce)/.test(seen)
            ? "the Origin received a Tunnel cookie"
            : undefined,
        ],
        "ordinary cookies pass; Session and nonce cookies are stripped",
      );
    },
  },
  {
    id: "hostile-origins.forged-identity",
    area: "hostile-origins",
    title: "A forged X-Tunnel-User is overwritten",
    needs: ["sessionCookie"],
    async run(ctx) {
      await ctx.serving();
      const reply = await ctx.http("/echo", {
        headers: { "x-tunnel-user": "attacker@example.test", "x-tunnel-host": "evil.example.test" },
      });
      const echo = parseEcho(reply);
      const user = echoedHeader(echo, "x-tunnel-user");
      return allOf(
        [
          user === undefined ? "the Origin saw no X-Tunnel-User" : undefined,
          user === "attacker@example.test" ? "the forged identity reached the Origin" : undefined,
          echoedHeader(echo, "x-tunnel-host") === "evil.example.test"
            ? "a forged X-Tunnel-Host reached the Origin"
            : undefined,
        ],
        "the Origin saw the real identity, not the forged one",
      );
    },
  },
  {
    id: "hostile-origins.cross-origin",
    area: "hostile-origins",
    title: "Cross-site and same-site POSTs are rejected; same-origin passes",
    needs: ["sessionCookie"],
    async run(ctx) {
      await ctx.serving();
      const post = (headers: Record<string, string>) =>
        ctx.http("/echo", { method: "POST", body: "x", headers });
      const origin = `https://${ctx.env.tunnelHost}`;
      return allOf(
        [
          matchReply(await post({ "sec-fetch-site": "cross-site" }), { status: 403 })?.replace(
            /^/,
            "cross-site: ",
          ),
          matchReply(await post({ "sec-fetch-site": "same-site" }), { status: 403 })?.replace(
            /^/,
            "same-site: ",
          ),
          matchReply(await post({ origin: "https://evil.example.test" }), { status: 403 })?.replace(
            /^/,
            "foreign Origin: ",
          ),
          matchReply(await post({ "sec-fetch-site": "same-origin", origin }), {
            status: 200,
          })?.replace(/^/, "same-origin control: "),
          matchReply(await ctx.http("/echo", { headers: { "sec-fetch-site": "cross-site" } }), {
            status: 200,
          })?.replace(/^/, "cross-site GET: "),
        ],
        "403 for cross-site, same-site and foreign-Origin POSTs; same-origin POST and cross-site GET pass",
      );
    },
  },
  manualCheck({
    id: "hostile-origins.sibling-tossing",
    area: "hostile-origins",
    title: "Cookie tossing against a sibling host has no effect",
    steps: `Needs two names, so it is done by hand.
1. Serve the fixture on name A (tunnel 18080 --name a-name) and a second fixture on name B.
2. Sign in to both hosts in one browser. On A open /cookies. The scoped cookie carries Domain=<parent of A>: the bridge must have dropped it.
3. In developer tools for B, confirm no cookie named scoped or __Host-tunnel-evil exists and B's Session still works (reload /echo on B: it answers 200).
4. On B open /echo and confirm the cookie header shown does not contain any cookie that A set.`,
  }),
];
