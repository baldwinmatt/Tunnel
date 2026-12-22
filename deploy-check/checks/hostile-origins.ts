import { matchReply } from "../lib/expect.ts";
import { evaluateSetCookies } from "../lib/cookies.ts";
import { CookieJar } from "../lib/cookie-jar.ts";
import {
  allOf,
  echoedHeader,
  parseEcho,
  secondHost,
  secondServing,
  setCookies,
  type DeployCheck,
} from "./support.ts";

const TOSSED_NAMES = ["plain", "second", "scoped", "__Host-tunnel-evil"];

export const hostileOrigins: DeployCheck[] = [
  {
    id: "hostile-origins.set-cookie",
    area: "hostile-origins",
    title: "Origin Set-Cookie with Domain or a __Host-tunnel name is dropped",
    needs: ["ownerSession"],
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
    needs: ["ownerSession"],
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
    needs: ["ownerSession"],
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
    needs: ["ownerSession"],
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
  {
    id: "hostile-origins.sibling-tossing",
    area: "hostile-origins",
    title: "Cookie tossing against a sibling host has no effect",
    needs: ["signingKeyStoreArn", "ownerEmail"],
    async run(ctx) {
      await ctx.serving();
      await secondServing(ctx);
      const sibling = secondHost(ctx);
      const jar = new CookieJar();
      const tossed = await ctx.http("/cookies");
      for (const cookie of setCookies(tossed)) jar.store(ctx.env.tunnelHost, cookie);

      const fromSibling = await ctx.http("/echo", {
        host: sibling,
        headers: { cookie: jar.headerFor(sibling) },
      });
      const fromOrigin = await ctx.http("/echo", {
        headers: { cookie: jar.headerFor(ctx.env.tunnelHost) },
      });
      const seenBySibling = echoedHeader(parseEcho(fromSibling), "cookie") ?? "";
      const seenByOrigin = echoedHeader(parseEcho(fromOrigin), "cookie") ?? "";
      return allOf(
        [
          matchReply(tossed, { status: 200 })?.replace(/^/, "/cookies: "),
          matchReply(fromSibling, { status: 200 })?.replace(/^/, "sibling's own Session: "),
          jar.headerFor(sibling) === ""
            ? undefined
            : "a cookie set by the first host would be sent to its sibling",
          TOSSED_NAMES.some((name) => seenBySibling.includes(`${name}=`))
            ? "the sibling's Origin received a cookie the first host set"
            : undefined,
          seenByOrigin.includes("plain=1") && seenByOrigin.includes("second=2")
            ? undefined
            : "the first host's own ordinary cookies were lost",
          seenByOrigin.includes("scoped=")
            ? "the Domain cookie came back to its own host"
            : undefined,
        ],
        "the sibling's Session works and sees nothing the first host set; ordinary cookies stay host-only",
      );
    },
  },
];
