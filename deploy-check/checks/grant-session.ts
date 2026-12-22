import type { Ctx } from "../lib/ctx.ts";
import { headerValues, matchReply } from "../lib/expect.ts";
import { NONCE_COOKIE_NAME, SESSION_COOKIE_NAME, type MintedGrant } from "../lib/session-mint.ts";
import { fail } from "../lib/runner.ts";
import { allOf, untilReachable, type DeployCheck } from "./support.ts";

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
  {
    id: "grant-session.replay-wrong-host-no-nonce",
    area: "grant-session",
    title: "A replayed Grant, a wrong-host Grant and a missing nonce are rejected",
    needs: ["signingKeyStoreArn", "ownerEmail", "visitorEmail"],
    async run(ctx) {
      await ctx.serving();
      const reachable = await untilReachable(ctx);
      if (reachable !== 200)
        return fail(`before presenting a Grant, /echo still answered ${reachable}, not 200`);
      const { tunnelHost, tunnelDomain, secondTunnelName } = ctx.env;
      const issued = await presentGrant(ctx, tunnelHost, await ctx.grant(tunnelHost));
      const sessionIssued = sessionCookies(issued);
      const session = sessionValue(sessionIssued[0]);
      if (session) ctx.secrets.push(session);
      const replayed = await presentGrant(ctx, tunnelHost, issued.grant);
      const noNonce = await presentGrant(ctx, tunnelHost, await ctx.grant(tunnelHost), {
        withNonce: false,
      });
      const otherHost = `${secondTunnelName}.${tunnelDomain}`;
      const wrongHost = await presentGrant(ctx, otherHost, await ctx.grant(tunnelHost));
      const refused = (label: string, attempt: GrantAttempt) => [
        matchReply(attempt.reply, { status: 403, headersAbsent: ["location"] })?.replace(
          /^/,
          `${label}: `,
        ),
        sessionCookies(attempt).length === 0 ? undefined : `${label}: a Session cookie was set`,
      ];
      const works = session
        ? await ctx.raw(`https://${tunnelHost}/echo`, {
            headers: { cookie: `${SESSION_COOKIE_NAME}=${session}` },
          })
        : undefined;
      return allOf(
        [
          matchReply(issued.reply, { status: 302, headers: { location: "/" } })?.replace(
            /^/,
            "first use: ",
          ),
          session ? undefined : "first use: no Session cookie was set",
          works
            ? matchReply(works, { status: 200 })?.replace(/^/, "Session from the Grant: ")
            : undefined,
          ...refused("replay", replayed),
          ...refused("no nonce cookie", noNonce),
          ...refused("another host", wrongHost),
        ],
        "first use redirected with a Session that works; a replay, a missing nonce and another host got 403 and no Session",
      );
    },
  },
];

interface GrantAttempt {
  grant: MintedGrant;
  reply: Awaited<ReturnType<Ctx["raw"]>>;
}

/** Sends a Grant to `/_tunnel/grant` the way the login host's redirect would. */
async function presentGrant(
  ctx: Ctx,
  host: string,
  grant: MintedGrant,
  options: { withNonce?: boolean } = {},
): Promise<GrantAttempt> {
  const cookie =
    options.withNonce === false ? undefined : { cookie: `${NONCE_COOKIE_NAME}=${grant.nonce}` };
  const reply = await ctx.raw(`https://${host}/_tunnel/grant?g=${grant.token}&to=%2F`, {
    headers: cookie,
  });
  return { grant, reply };
}

const sessionCookies = (attempt: GrantAttempt) =>
  headerValues(attempt.reply, "set-cookie").filter((cookie) =>
    cookie.startsWith(SESSION_COOKIE_NAME),
  );

const sessionValue = (setCookie: string | undefined) =>
  setCookie?.slice(SESSION_COOKIE_NAME.length + 1).split(";")[0];
