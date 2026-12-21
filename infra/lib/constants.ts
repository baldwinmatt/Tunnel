export const EDGE_STACK_NAME = "TunnelEdgeCert";
export const TUNNEL_STACK_NAME = "Tunnel";

/** CloudFront only accepts certificates from this region. */
export const EDGE_REGION = "us-east-1";

/** Bumped when stack outputs or contracts change in a way `tunnel init` must refuse. */
export const SCHEMA_VERSION = "1";

/** Origin header CloudFront adds so the bridge can reject requests that skipped the Edge. */
export const INGRESS_HEADER = "x-tunnel-ingress";

export const REGISTRY_PARTITION_KEY = "pk";
export const REGISTRY_TTL_ATTRIBUTE = "ttl";

export const tunnelDomain = (parentDomain: string): string => `t.${parentDomain}`;
