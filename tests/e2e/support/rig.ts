import { randomBytes } from "node:crypto";
import { afterEach } from "vitest";
import { startBridge, type Bridge } from "./bridge.ts";
import { startCli, type CliProcess } from "./cli.ts";
import { closedPort, startOrigin, type Origin, type OriginHandler } from "./origin.ts";
import { visit, type VisitorRequest, type VisitorResponse } from "./visitor.ts";

export interface Rig {
  readonly name: string;
  readonly speedup: number;
  readonly origin: Origin;
  readonly cli: CliProcess;
  readonly bridge: Bridge;
  visit(options?: VisitorRequest): Promise<VisitorResponse>;
}

export interface RigOptions {
  /** Defaults to an Origin that answers 200 "ok". */
  origin?: OriginHandler;
  /** Point the CLI at a port nothing listens on. */
  originRefuses?: boolean;
  /**
   * How many times faster than the wall clock protocol time runs in both peers. Real time unless a
   * scenario waits out a long protocol deadline: the bridge's 3 s wait for a first `ACK` shrinks with it.
   */
  speedup?: number;
}

const started: { stop(): Promise<void> }[] = [];

/** Stops everything a test started, whether it passed or not. */
export function stopRigsAfterEachTest(): void {
  afterEach(async () => {
    const stopping = started.splice(0).reverse();
    for (const resource of stopping) await resource.stop().catch(() => undefined);
  });
}

/**
 * One Tunnel end to end: a real Origin, the real Rust CLI on its own process, the real bridge code
 * behind an HTTP front, all talking through the shared local broker.
 */
export async function startRig(options: RigOptions = {}): Promise<Rig> {
  const speedup = options.speedup ?? 1;
  const name = `e2e-${randomBytes(4).toString("hex")}`;

  const origin = await startOrigin(
    options.origin ??
      ((_request, response) => {
        response.writeHead(200, { "content-type": "text/plain" }).end("ok");
      }),
  );
  started.push(origin);
  const originPort = options.originRefuses ? await closedPort() : origin.port;

  const bridge = await startBridge({ name, speedup });
  started.push(bridge);
  const cli = await startCli({ name, originPort, speedup });
  started.push(cli);
  bridge.setPresence(cli.generation());

  return {
    name,
    speedup,
    origin,
    cli,
    bridge,
    visit: (visitorRequest) => visit(bridge.url, visitorRequest),
  };
}
