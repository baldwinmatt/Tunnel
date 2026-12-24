import { join } from "node:path";
import { startFixture, type Fixture } from "../fixture/origin.ts";
import { parseClaimedNames } from "./names.ts";
import { cdkEnvironment } from "./cdk-credentials.ts";
import { redact } from "./redact.ts";
import type { DeployEnv } from "./envfile.ts";
import type { Reply } from "./expect.ts";
import { open, send, type HttpOptions, type LiveResponse } from "./http.ts";
import { exec, spawnLogged, type ExecResult, type RunningProcess } from "./proc.ts";
import {
  NONCE_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  decodeSigningKey,
  mintGrant,
  mintSession,
  type MintedGrant,
} from "./session-mint.ts";

export type Identity = "owner" | "visitor" | "stranger";
export interface Serving {
  fixture: Fixture;
  cli: RunningProcess;
}

export type AsIdentity = HttpOptions & {
  as?: Identity;
  /** Another Tunnel host; the Session sent is minted for it. */
  host?: string;
};

export interface Ctx {
  env: DeployEnv;
  /** Every credential this run has minted or read; grows, and must never reach the terminal or a file. */
  readonly secrets: string[];
  /** Request to the Tunnel host as `as` (default the Owner). */
  http(path: string, options?: AsIdentity): Promise<Reply>;
  stream(path: string, options?: AsIdentity): Promise<LiveResponse>;
  /** The `__Host-tunnel-session` value for `host`, or undefined when no Session source is configured. */
  session(identity: Identity, host?: string): Promise<string | undefined>;
  /** A Grant for `host` signed like the Auth Lambda's, with the nonce cookie value it is bound to. */
  grant(host: string, identity?: Identity): Promise<MintedGrant>;
  /** Drops minted Sessions and the cached key; the next request signs with the key then in the store. */
  forgetSessions(): void;
  /** A request to any absolute URL, with no Session. */
  raw(url: string, options?: HttpOptions): Promise<Reply>;
  aws(args: readonly string[]): Promise<ExecResult>;
  awsJson(args: readonly string[]): Promise<unknown>;
  /** The CLI as a running process, stopped when the run ends; for commands a check interrupts. */
  spawnCli(args: readonly string[]): RunningProcess;
  cli(args: readonly string[], options?: { timeoutMs?: number }): Promise<ExecResult>;
  /** `cdk <args>` from `infra/`, progress lines forwarded as they arrive. Resolves with the exit code. */
  cdk(args: readonly string[]): Promise<number | null>;
  /** The Tunnel's CLI serving the fixture Origin; started once and kept for later checks. */
  serving(): Promise<Serving>;
  stopServing(): Promise<void>;
  /** A second CLI on the same name serving its own fixture, for takeover scenarios. */
  startSecondServing(id: string, extraArgs: readonly string[]): Promise<Serving>;
  /** Stops every CLI and fixture started by `startSecondServing`, so a scenario leaves a clean slate. */
  stopSecondServings(): Promise<void>;
  /** A fixture served under another name; the name is released when the run ends. */
  serveNamed(name: string, fixtureId: string): Promise<Serving>;
  /** Runs `cleanup` when the run ends or is interrupted; used for steps that must be undone. */
  onDispose(cleanup: () => Promise<void>): void;
  say(line: string): void;
  dispose(): Promise<void>;
}

const ONLINE_LINE = /state: online/;
const ONLINE_TIMEOUT_MS = 90_000;
const NAME_HELD_LINE = /already online elsewhere/;
const CDK_TIMEOUT_MS = 40 * 60_000;
const CDK_PROGRESS_POLL_MS = 1_000;
const SESSION_LIFETIME_SECONDS = 2 * 3600;
const SESSION_REFRESH_MARGIN_SECONDS = 600;
const repoRoot = join(import.meta.dirname, "..", "..");
const infraDirectory = join(repoRoot, "infra");
/** Spawned directly, not through `npx`, so stopping the process stops cdk and not just a wrapper. */
const cdkBinary = join(repoRoot, "node_modules", ".bin", "cdk");

export function createCtx(env: DeployEnv): Ctx {
  const awsEnv: NodeJS.ProcessEnv = {
    AWS_REGION: env.awsRegion,
    AWS_DEFAULT_REGION: env.awsRegion,
    AWS_PAGER: "",
    ...(env.awsProfile ? { AWS_PROFILE: env.awsProfile } : {}),
  };
  const cleanups: (() => Promise<void>)[] = [];
  let primary: Serving | undefined;
  const secondaries: Serving[] = [];
  /** After a takeover or release the old lease may still be live, so the next primary takes over. */
  let primaryMustTakeOver = false;
  let primaryClaimed = false;

  const secrets: string[] = [];
  const remember = (secret: string) => {
    secrets.push(secret);
    return secret;
  };
  let signingKey: Promise<Uint8Array> | undefined;
  const sessions = new Map<string, { value: string; expiresAt: number }>();

  const readSigningKey = async (): Promise<Uint8Array> => {
    const result = await exec(
      "aws",
      [
        "cloudfront-keyvaluestore",
        "get-key",
        "--kvs-arn",
        env.signingKeyStoreArn!,
        "--key",
        "current",
        "--output",
        "json",
      ],
      { env: awsEnv },
    );
    if (result.code !== 0) {
      throw new Error(`could not read the signing key: ${result.stderr.trim()}`);
    }
    const { Value } = JSON.parse(result.stdout) as { Value?: string };
    if (Value) remember(Value);
    const key = decodeSigningKey(Value);
    remember(Buffer.from(key).toString("base64url"));
    return key;
  };
  const key = () =>
    (signingKey ??= readSigningKey().catch((error: unknown) => {
      signingKey = undefined;
      throw error;
    }));

  /** Sessions and Grants are signed only for hosts under the stack's own Tunnel domain. */
  const ownHost = (host: string): string => {
    if (host !== env.tunnelHost && !host.endsWith(`.${env.tunnelDomain}`)) {
      throw new Error(
        `refusing to sign or send a Session for ${host}: not under ${env.tunnelDomain}`,
      );
    }
    return host;
  };

  const sessionFor = async (identity: Identity, host: string): Promise<string | undefined> => {
    if (identity === "stranger") return undefined;
    const source = identity === "owner" ? env.ownerSession : env.visitorSession;
    const pasted = identity === "owner" ? env.sessionCookie : env.visitorSessionCookie;
    ownHost(host);
    if (source === undefined) return undefined;
    if (source === "pasted") {
      if (host !== env.tunnelHost) {
        throw new Error(`a pasted Session is bound to ${env.tunnelHost}, not ${host}`);
      }
      return pasted;
    }

    const cacheKey = `${identity}@${host}`;
    const cached = sessions.get(cacheKey);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (cached && cached.expiresAt - nowSeconds > SESSION_REFRESH_MARGIN_SECONDS) {
      return cached.value;
    }
    const value = remember(
      mintSession(await key(), {
        email: (identity === "owner" ? env.ownerEmail : env.visitorEmail)!,
        host,
        nowSeconds,
        lifetimeSeconds: SESSION_LIFETIME_SECONDS,
      }),
    );
    sessions.set(cacheKey, { value, expiresAt: nowSeconds + SESSION_LIFETIME_SECONDS });
    return value;
  };

  const tunnelOptions = async (extra: AsIdentity = {}): Promise<HttpOptions> => {
    const { as, host, ...request } = extra;
    const session = await sessionFor(as ?? "owner", host ?? env.tunnelHost);
    const cookie = [
      session ? `${SESSION_COOKIE_NAME}=${session}` : undefined,
      request.headers?.["cookie"],
    ]
      .filter(Boolean)
      .join("; ");
    return { ...request, headers: { ...request.headers, ...(cookie ? { cookie } : {}) } };
  };
  const tunnelUrl = (path: string, host: string | undefined) =>
    `https://${ownHost(host ?? env.tunnelHost)}${path}`;

  async function startServing(
    fixtureId: string,
    port: number,
    cliArgs: readonly string[],
    name = env.tunnelName,
  ): Promise<Serving> {
    const fixture = await startFixture({ id: fixtureId, port });
    const cli = spawnLogged(
      env.tunnelBin,
      [String(fixture.port), "--name", name, ...cliArgs],
      awsEnv,
    );
    const serving = { fixture, cli };
    cleanups.push(() => stopServing(serving));
    try {
      await cli.waitForLine(ONLINE_LINE, ONLINE_TIMEOUT_MS);
    } catch (error) {
      const held = cli.lines.find((line) => NAME_HELD_LINE.test(line));
      if (held !== undefined)
        throw new Error(`${held} (stop the other CLI or wait for the lease to expire)`);
      const tail = cli.lines.slice(-5).join(" | ");
      throw new Error(
        `the CLI did not come online: ${(error as Error).message}; last output: ${tail}`,
      );
    }
    return serving;
  }

  /**
   * Names the checks claim are released when the run ends, so one that already exists is never
   * ours to claim: it may be a real Tunnel with a visitor list.
   */
  async function claimOnlyIfUnused(name: string): Promise<void> {
    const listing = await exec(env.tunnelBin, ["names", "ls"], { env: awsEnv });
    if (listing.code !== 0) throw new Error(`could not list names: ${listing.stderr.trim()}`);
    if (parseClaimedNames(listing.stdout).includes(name)) {
      throw new Error(
        `the name ${name} already exists; names used by the checks must be dedicated to them (release it with \`tunnel names release ${name}\` if it is a leftover)`,
      );
    }
    cleanups.push(
      async () =>
        void (await exec(env.tunnelBin, ["names", "release", name, "--force"], { env: awsEnv })),
    );
  }

  async function stopServing(serving: Serving): Promise<void> {
    await serving.cli.stop();
    await serving.fixture.stop();
  }

  return {
    env,
    secrets,
    http: async (path, extra) => send(tunnelUrl(path, extra?.host), await tunnelOptions(extra)),
    stream: async (path, extra) => open(tunnelUrl(path, extra?.host), await tunnelOptions(extra)),
    session: (identity, host) => sessionFor(identity, host ?? env.tunnelHost),
    async grant(host, identity = "visitor") {
      ownHost(host);
      const email = identity === "owner" ? env.ownerEmail : env.visitorEmail;
      const grant = mintGrant(await key(), {
        email: email!,
        host,
        nowSeconds: Math.floor(Date.now() / 1000),
        loginLifetimeSeconds: SESSION_LIFETIME_SECONDS,
      });
      remember(grant.token);
      remember(grant.nonce);
      return grant;
    },
    forgetSessions() {
      signingKey = undefined;
      sessions.clear();
    },
    raw: (url, extra) => send(url, extra),
    aws: (args) => exec("aws", [...args, "--output", "json"], { env: awsEnv }),
    async awsJson(args) {
      const result = await exec("aws", [...args, "--output", "json"], { env: awsEnv });
      if (result.code !== 0)
        throw new Error(`aws ${args.slice(0, 2).join(" ")} failed: ${result.stderr.trim()}`);
      return result.stdout.trim() === "" ? {} : JSON.parse(result.stdout);
    },
    cli: (args, options) => exec(env.tunnelBin, args, { env: awsEnv, ...options }),
    spawnCli(args) {
      const child = spawnLogged(env.tunnelBin, args, awsEnv);
      cleanups.push(() => child.stop());
      return child;
    },
    async cdk(args) {
      const cdk = await cdkEnvironment(awsEnv, () =>
        exec("aws", ["configure", "export-credentials", "--format", "process"], { env: awsEnv }),
      );
      cdk.secrets.forEach(remember);
      if (cdk.notice) console.log(`  cdk: ${cdk.notice}`);
      const child = spawnLogged(cdkBinary, args, cdk.env, infraDirectory);
      cleanups.push(() => child.stop());
      let forwarded = 0;
      const forward = () => {
        for (const line of child.lines.slice(forwarded)) {
          console.log(`  cdk: ${redact(line, secrets)}`);
        }
        forwarded = child.lines.length;
      };
      const progress = setInterval(forward, CDK_PROGRESS_POLL_MS);
      const deadline = setTimeout(() => void child.stop(), CDK_TIMEOUT_MS);
      try {
        return await child.exited;
      } finally {
        clearInterval(progress);
        clearTimeout(deadline);
        forward();
      }
    },
    async serving() {
      if (primary?.cli.hasExited()) {
        await primary.fixture.stop();
        primaryMustTakeOver = true;
      }
      if (!primary || primary.cli.hasExited()) {
        if (!primaryClaimed) {
          await claimOnlyIfUnused(env.tunnelName);
          primaryClaimed = true;
        }
        primary = await startServing(
          "A",
          env.fixturePort,
          primaryMustTakeOver ? ["--takeover"] : [],
        );
      }
      return primary;
    },
    async stopServing() {
      if (!primary) return;
      await stopServing(primary);
      primary = undefined;
      primaryMustTakeOver = true;
    },
    async startSecondServing(id, extraArgs) {
      const serving = await startServing(id, 0, extraArgs);
      secondaries.push(serving);
      return serving;
    },
    async stopSecondServings() {
      for (const serving of secondaries.splice(0)) await stopServing(serving);
      primaryMustTakeOver = true;
    },
    async serveNamed(name, fixtureId) {
      await claimOnlyIfUnused(name);
      return startServing(fixtureId, 0, [], name);
    },
    onDispose: (cleanup) => void cleanups.push(cleanup),
    say: (line) => console.log(redact(line, secrets)),
    async dispose() {
      const pending = cleanups.splice(0).reverse();
      for (const cleanup of pending) await cleanup().catch(() => undefined);
    },
  };
}
