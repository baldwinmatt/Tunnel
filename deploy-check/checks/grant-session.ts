import { headerValues, matchReply } from "../lib/expect.ts";
import { allOf, manualCheck, type DeployCheck } from "./support.ts";

/** 43 base64url characters, the shape of a nonce hash the login route accepts. */
const NONCE_HASH = "A".repeat(43);

export const grantSession: DeployCheck[] = [
  {
    id: "grant-session.invalid-grant",
    area: "grant-session",
    title: "A forged Grant is refused and sets no Session",
    async run(ctx) {
      const reply = await ctx.raw(
        `https://${ctx.env.tunnelHost}/_tunnel/grant?g=forged.forged&to=%2F`,
      );
      const sessions = headerValues(reply, "set-cookie").filter((cookie) =>
        cookie.startsWith("__Host-tunnel-session"),
      );
      return allOf(
        [
          matchReply(reply, { status: 403, headersAbsent: ["location"] }),
          sessions.length === 0 ? undefined : "a Session cookie was set",
        ],
        "403 generic page, no Session cookie, no redirect",
      );
    },
  },
  {
    id: "grant-session.hostile-return-to",
    area: "grant-session",
    title: "Hostile return_to values land on the generic page",
    async run(ctx) {
      const { tunnelDomain, tunnelHost, tunnelName } = ctx.env;
      const hostile = [
        "https://evil.example.test/",
        `https://${tunnelName}.${tunnelDomain}.evil.example.test/`,
        `https://${tunnelName}.${tunnelDomain}@evil.example.test/`,
        `https://www.${tunnelDomain}/`,
        `https://a.b.${tunnelDomain}/`,
        `https://${tunnelHost}//evil.example.test`,
        `https://${tunnelHost}/\\evil.example.test`,
        "//evil.example.test",
        "javascript:alert(1)",
        "",
      ];
      const loginUrl = (returnTo: string) =>
        `https://${ctx.env.loginHost}/login?nh=${NONCE_HASH}&return_to=${encodeURIComponent(returnTo)}`;

      for (const returnTo of hostile) {
        const reply = await ctx.raw(loginUrl(returnTo));
        const problem = matchReply(reply, { status: 403, headersAbsent: ["location"] });
        if (problem)
          return { status: "FAIL", reason: `return_to ${JSON.stringify(returnTo)}: ${problem}` };
      }
      const control = await ctx.raw(loginUrl(`https://${tunnelHost}/`));
      const problem = matchReply(control, {
        status: 302,
        headers: { location: /^https:\/\/(?!evil)/ },
      });
      return problem
        ? { status: "FAIL", reason: `valid return_to control: ${problem}` }
        : {
            status: "PASS",
            reason: `${hostile.length} hostile values refused; a valid one is accepted`,
          };
    },
  },
  manualCheck({
    id: "grant-session.replay-wrong-host-no-nonce",
    area: "grant-session",
    title: "A replayed Grant, a wrong-host Grant and a missing nonce are rejected",
    steps: `Needs a real Grant, which exists only during a browser login.
1. In a private window with developer tools open (Network, Preserve log), open the Tunnel URL and complete login.
2. Find the request to /_tunnel/grant?g=...&to=... on the Tunnel host. Copy it as cURL. Do not paste it anywhere else: the g value is a credential for 60 seconds.
3. Replay it at once with the same nonce cookie: expect 403 (the jti was consumed).
4. Replay it with the nonce cookie removed: expect 403 and no Session cookie.
5. Replay the g value against another Tunnel host (https://<other name>.<TUNNEL_DOMAIN>/_tunnel/grant?g=...&to=/): expect 403.`,
  }),
];
