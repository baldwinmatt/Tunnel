import { existsSync } from "node:fs";
import { App, Tags } from "aws-cdk-lib";
import type { DeployConfig } from "./config.ts";
import {
  BRIDGE_ENTRY,
  EDGE_REGION,
  EDGE_STACK_NAME,
  LOGS_STACK_NAME,
  TUNNEL_STACK_NAME,
} from "./constants.ts";
import { TunnelEdgeCertStack } from "./edge-cert-stack.ts";
import { TunnelEdgeLogsStack } from "./edge-logs-stack.ts";
import { assertBuildAllowed } from "./guards.ts";
import { OFFLINE_ACCOUNT, seedParentZoneLookup } from "./offline.ts";
import { TunnelStack } from "./tunnel-stack.ts";

export interface BuildOptions {
  /** Synthesize without credentials: dummy account and a pre-seeded parent zone lookup. Never deploy this. */
  offline: boolean;
  /** Skip esbuild bundling of Lambda code (tests). */
  skipBundling?: boolean;
}

export class TunnelApp extends App {
  readonly edgeStack: TunnelEdgeCertStack;
  readonly tunnelStack: TunnelStack;
  readonly logsStack: TunnelEdgeLogsStack;

  constructor(config: DeployConfig, options: BuildOptions) {
    assertBuildAllowed({
      offline: options.offline,
      bridgeEntryExists: existsSync(BRIDGE_ENTRY),
    });
    super(options.skipBundling ? { context: { "aws:cdk:bundling-stacks": [] } } : {});

    const account = options.offline ? OFFLINE_ACCOUNT : process.env.CDK_DEFAULT_ACCOUNT;
    if (options.offline) {
      seedParentZoneLookup(this, { region: EDGE_REGION, zoneName: config.parentZoneName });
    }

    this.edgeStack = new TunnelEdgeCertStack(this, EDGE_STACK_NAME, {
      stackName: EDGE_STACK_NAME,
      env: { account, region: EDGE_REGION },
      crossRegionReferences: true,
      terminationProtection: true,
      config,
    });
    this.tunnelStack = new TunnelStack(this, TUNNEL_STACK_NAME, {
      stackName: TUNNEL_STACK_NAME,
      env: { account, region: config.homeRegion },
      crossRegionReferences: true,
      terminationProtection: true,
      config,
      zone: this.edgeStack.zone,
      certificate: this.edgeStack.certificate,
    });
    this.logsStack = new TunnelEdgeLogsStack(this, LOGS_STACK_NAME, {
      stackName: LOGS_STACK_NAME,
      env: { account, region: EDGE_REGION },
      crossRegionReferences: true,
      terminationProtection: true,
      distributionArns: {
        Tunnel: this.tunnelStack.distributions.tunnel.distributionArn,
        Auth: this.tunnelStack.distributions.auth.distributionArn,
      },
    });
    Tags.of(this).add("app", "tunnel");
  }
}
