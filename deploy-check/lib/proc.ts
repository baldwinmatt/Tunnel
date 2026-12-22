import { execFile, spawn } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function exec(
  file: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        env: { ...process.env, ...options.env },
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({
          code,
          stdout,
          stderr: error !== null && code === 1 && !stderr ? error.message : stderr,
        });
      },
    );
  });
}

export interface RunningProcess {
  readonly lines: string[];
  /** Resolves with the exit code once the process ends. */
  readonly exited: Promise<number | null>;
  hasExited(): boolean;
  waitForLine(pattern: RegExp, timeoutMs: number): Promise<string>;
  stop(): Promise<void>;
}

/** A child this run started, which this run alone stops. */
export function spawnLogged(
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
): RunningProcess {
  const child = spawn(file, [...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines: string[] = [];
  let exitedCode: number | null | undefined;
  let buffered = "";
  const collect = (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    const parts = buffered.split("\n");
    buffered = parts.pop() ?? "";
    lines.push(...parts);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);

  const exited = new Promise<number | null>((resolve) => {
    child.on("error", (error) => {
      lines.push(error.message);
      exitedCode = null;
      resolve(null);
    });
    child.on("exit", (code) => {
      exitedCode = code;
      resolve(code);
    });
  });

  return {
    lines,
    exited,
    hasExited: () => exitedCode !== undefined,
    async waitForLine(pattern, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = lines.find((line) => pattern.test(line));
        if (found !== undefined) return found;
        if (exitedCode !== undefined)
          throw new Error(`process exited (${exitedCode}) before ${pattern}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`no line matching ${pattern} within ${timeoutMs} ms`);
    },
    async stop() {
      if (exitedCode !== undefined) return;
      child.kill("SIGINT");
      const killer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await exited;
      clearTimeout(killer);
    },
  };
}
