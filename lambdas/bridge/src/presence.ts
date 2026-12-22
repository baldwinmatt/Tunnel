import type { TunnelItem } from "./ports.ts";

export type LiveTunnel = TunnelItem & { generation: string };

/** Live presence: a generation, `ready`, and an unexpired lease. Shared by the first read and every re-check. */
export function isLive(tunnel: TunnelItem, nowMs: number): tunnel is LiveTunnel {
  const leaseLive = tunnel.leaseExpiresAt !== undefined && tunnel.leaseExpiresAt * 1000 > nowMs;
  return tunnel.generation !== undefined && tunnel.state === "ready" && leaseLive;
}
