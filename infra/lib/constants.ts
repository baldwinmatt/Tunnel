import { fileURLToPath } from "node:url";

export const EDGE_STACK_NAME = "TunnelEdgeCert";
export const TUNNEL_STACK_NAME = "Tunnel";
export const LOGS_STACK_NAME = "TunnelEdgeLogs";

/** CloudFront only accepts certificates from this region. */
export const EDGE_REGION = "us-east-1";

/** Bumped when stack outputs or contracts change in a way `tunnel init` must refuse. */
export const SCHEMA_VERSION = "1";

/** Origin header CloudFront adds so the bridge can reject requests that skipped the Edge. */
export const INGRESS_HEADER = "x-tunnel-ingress";

export const REGISTRY_PARTITION_KEY = "pk";
export const REGISTRY_TTL_ATTRIBUTE = "ttl";

export const tunnelDomain = (parentDomain: string): string => `t.${parentDomain}`;

export const BRIDGE_ENTRY = fileURLToPath(
  new URL("../../lambdas/bridge/src/handler.ts", import.meta.url),
);

export const AUTH_ENTRY = fileURLToPath(
  new URL("../../lambdas/auth/src/handler.ts", import.meta.url),
);

export const LIFECYCLE_ENTRY = fileURLToPath(
  new URL("../../lambdas/lifecycle/src/handler.ts", import.meta.url),
);

/** Disconnects arrive one per CLI; a handful of concurrent clears is far more than a personal tunnel needs. */
export const LIFECYCLE_RESERVED_CONCURRENCY = 5;

export const SEED_ENTRY = fileURLToPath(
  new URL("../functions/kvs-seed/handler.ts", import.meta.url),
);

/** Bridge MQTT client ids start with this; Tunnel names are [a-z0-9-], so a CLI id can never match. */
export const BRIDGE_CLIENT_PREFIX = "br_";
