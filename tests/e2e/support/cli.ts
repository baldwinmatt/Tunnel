import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { environment } from "./environment.ts";
import { eventually } from "./waiting.ts";

export interface CliOptions {
  name: string;
  originPort: number;
  speedup: number;
}

export interface CliProcess {
  readonly pid: number;
  /** Every stdout line so far: the CLI's own output plus `REGISTRY ready <generation>`. */
  readonly lines: readonly string[];
  /** The generation the CLI most recently marked ready. */
  generation(): string;
  waitForLine(
    describe: string,
    matches: (line: string) => boolean,
    timeoutMs?: number,
  ): Promise<string>;
  /** SIGINT: the clean shutdown path. Resolves when the process has exited. */
  interrupt(): Promise<void>;
  /** SIGKILL: a crash. Resolves when the process has exited. */
  kill(): Promise<void>;
  stop(): Promise<void>;
}

const running = new Set<ChildProcessWithoutNullStreams>();

// A test run that dies hard must not leave CLIs behind: they would hold broker connections.
process.on("exit", () => {
  for (const child of running) child.kill("SIGKILL");
});

export async function startCli(options: CliOptions): Promise<CliProcess> {
  const child = spawn(
    environment.cliBinary,
    [
      String(environment.brokerWebsocketPort),
      String(options.originPort),
      options.name,
      String(options.speedup),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  running.add(child);

  const lines: string[] = [];
  let pending = "";
  child.stdout.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    const complete = pending.split("\n");
    pending = complete.pop() ?? "";
    lines.push(...complete);
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));

  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      running.delete(child);
      resolve();
    });
  });
  const hasExited = () => !running.has(child);

  const cli: CliProcess = {
    pid: child.pid ?? -1,
    lines,
    generation() {
      const ready = lines.filter((line) => line.startsWith("REGISTRY ready ")).at(-1);
      if (!ready) throw new Error("the CLI has not marked the Tunnel ready");
      return ready.slice("REGISTRY ready ".length);
    },
    waitForLine(describe, matches, timeoutMs) {
      return eventually(describe, () => lines.find(matches), timeoutMs);
    },
    async interrupt() {
      child.kill("SIGINT");
      await exited;
    },
    async kill() {
      child.kill("SIGKILL");
      await exited;
    },
    async stop() {
      if (hasExited()) return;
      child.kill("SIGKILL");
      await exited;
    },
  };

  try {
    await cli.waitForLine("the CLI to come online", (line) => line === "state: online");
    await cli.waitForLine("the CLI to mark the Tunnel ready", (line) =>
      line.startsWith("REGISTRY ready "),
    );
  } catch (error) {
    await cli.stop();
    throw new Error(
      `the CLI did not start: ${String(error)}\nstdout: ${lines.join("\n")}\nstderr: ${stderr}`,
    );
  }
  return cli;
}
