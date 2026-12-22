import { authzChanges } from "./authz-changes.ts";
import { baseline } from "./baseline.ts";
import { browserFidelity } from "./browser-fidelity.ts";
import { edgeErrors } from "./edge-errors.ts";
import { grantSession } from "./grant-session.ts";
import { hostileOrigins } from "./hostile-origins.ts";
import { ingress } from "./ingress.ts";
import { iotCodecs } from "./iot-codecs.ts";
import { killSwitch } from "./kill-switch.ts";
import { logs } from "./logs.ts";
import { secretRotation } from "./secret-rotation.ts";
import { streams } from "./streams.ts";
import type { DeployCheck } from "./support.ts";
import { takeoverChecks } from "./takeover.ts";

/** In run order: later areas change the Tunnel's claim or the stack, so they come last. */
export const ALL_CHECKS: DeployCheck[] = [
  ...baseline,
  ...ingress,
  ...edgeErrors,
  ...grantSession,
  ...hostileOrigins,
  ...streams,
  ...logs,
  ...iotCodecs,
  ...authzChanges,
  ...takeoverChecks,
  ...secretRotation,
  ...killSwitch,
  ...browserFidelity,
];
