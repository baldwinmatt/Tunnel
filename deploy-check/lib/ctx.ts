import { createInterface } from "node:readline/promises";
import { startFixture, type Fixture } from "../fixture/origin.ts";
import type { DeployEnv } from "./envfile.ts";
import type { Reply } from "./expect.ts";
import { open, send, type HttpOptions, type LiveResponse } from "./http.ts";
import { exec, spawnLogged, type ExecResult, type RunningProcess } from "./proc.ts";

export type Identity = "owner" | "visitor" | "stranger";
export type Answer = "yes" | "no" | "skip";

export interface Serving {
  fixture: Fixture;
  cli: RunningProcess;
}

export interface Ctx {
  env: DeployEnv;
  /** Request to the Tunnel host as `as` (default the Owner). */
  http(path: string, options?: HttpOptions & { as?: Identity }): Promise<Reply>;
  stream(path: string, options?: HttpOptions & { as?: Identity }): Promise<LiveResponse>;
  /** A request to any absolute URL, with no Session. */
  raw(url: string, options?: HttpOptions): Promise<Reply>;
  aws(args: readonly string[]): Promise<ExecResult>;
  awsJson(args: readonly string[]): Promise<unknown>;
  cli(args: readonly string[]): Promise<ExecResult>;
  /** The Tunnel's CLI serving the fixture Origin; started once and kept for later checks. */
  serving(): Promise<Serving>;
  stopServing(): Promise<void>;
  /** A second CLI on the same name serving its own fixture, for takeover scenarios. */
  startSecondServing(id: string, extraArgs: readonly string[]): Promise<Serving>;
  /** Asks before a step that changes the deployed stack; `--yes` answers for you. */
  confirm(question: string): Promise<boolean>;
  ask(instructions: string): Promise<Answer>;
  say(line: string): void;
  dispose(): Promise<void>;
}

const ONLINE_LINE = /state: online/;
const ONLINE_TIMEOUT_MS = 90_000;

export function createCtx(env: DeployEnv, options: { yes: boolean }): Ctx {
  const awsEnv: NodeJS.ProcessEnv = {
    AWS_REGION: env.awsRegion,
    AWS_DEFAULT_REGION: env.awsRegion,
    AWS_PAGER: "",
    ...(env.awsProfile ? { AWS_PROFILE: env.awsProfile } : {}),
  };
  const cleanups: (() => Promise<void>)[] = [];
  let primary: Serving | undefined;

  const cookieHeader = (identity: Identity): Record<string, string> => {
    const value =
      identity === "owner"
        ? env.sessionCookie
        : identity === "visitor"
          ? env.visitorSessionCookie
          : undefined;
    return value ? { cookie: `__Host-tunnel-session=${value}` } : {};
  };
  const tunnelOptions = (extra: HttpOptions & { as?: Identity } = {}): HttpOptions => {
    const session = cookieHeader(extra.as ?? "owner").cookie;
    const cookie = [session, extra.headers?.["cookie"]].filter(Boolean).join("; ");
    return { ...extra, headers: { ...extra.headers, ...(cookie ? { cookie } : {}) } };
  };
  const tunnelUrl = (path: string) => `https://${env.tunnelHost}${path}`;

  async function startServing(
    fixtureId: string,
    port: number,
    cliArgs: readonly string[],
  ): Promise<Serving> {
    const fixture = await startFixture({ id: fixtureId, port });
    const cli = spawnLogged(
      env.tunnelBin,
      [String(fixture.port), "--name", env.tunnelName, ...cliArgs],
      {},
    );
    const serving = { fixture, cli };
    cleanups.push(async () => {
      await cli.stop();
      await fixture.stop();
    });
    try {
      await cli.waitForLine(ONLINE_LINE, ONLINE_TIMEOUT_MS);
    } catch (error) {
      const tail = cli.lines.slice(-5).join(" | ");
      throw new Error(
        `the CLI did not come online: ${(error as Error).message}; last output: ${tail}`,
      );
    }
    return serving;
  }

  async function prompt(text: string): Promise<string | undefined> {
    if (!process.stdin.isTTY) return undefined;
    const lines = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await lines.question(text)).trim().toLowerCase();
    } finally {
      lines.close();
    }
  }

  return {
    env,
    http: (path, extra) => send(tunnelUrl(path), tunnelOptions(extra)),
    stream: (path, extra) => open(tunnelUrl(path), tunnelOptions(extra)),
    raw: (url, extra) => send(url, extra),
    aws: (args) => exec("aws", [...args, "--output", "json"], { env: awsEnv }),
    async awsJson(args) {
      const result = await exec("aws", [...args, "--output", "json"], { env: awsEnv });
      if (result.code !== 0)
        throw new Error(`aws ${args.slice(0, 2).join(" ")} failed: ${result.stderr.trim()}`);
      return result.stdout.trim() === "" ? {} : JSON.parse(result.stdout);
    },
    cli: (args) => exec(env.tunnelBin, args, { env: awsEnv }),
    async serving() {
      if (primary?.cli.hasExited()) await primary.fixture.stop();
      if (!primary || primary.cli.hasExited())
        primary = await startServing("A", env.fixturePort, []);
      return primary;
    },
    async stopServing() {
      if (!primary) return;
      await primary.cli.stop();
      await primary.fixture.stop();
      primary = undefined;
    },
    startSecondServing: (id, extraArgs) => startServing(id, 0, extraArgs),
    async confirm(question) {
      if (options.yes) return true;
      return (await prompt(`${question} [y/N] `)) === "y";
    },
    async ask(instructions) {
      console.log(`\nMANUAL CHECK\n${instructions}\n`);
      const answer = await prompt("Result: [y]es it passed / [n]o it failed / Enter to skip: ");
      if (answer === "y" || answer === "yes") return "yes";
      if (answer === "n" || answer === "no") return "no";
      return "skip";
    },
    say: (line) => console.log(line),
    async dispose() {
      for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
    },
  };
}
