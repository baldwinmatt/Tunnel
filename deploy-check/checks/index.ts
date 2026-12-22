import { allowRmAcrossTunnels, authzChanges } from "./authz-changes.ts";
import { baseline } from "./baseline.ts";
import { capacityGate } from "./capacity.ts";
import { edgeErrors } from "./edge-errors.ts";
import { firstDeploy } from "./first-deploy.ts";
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

/** In run order: later areas change the Tunnel's claim or the stack, so they come last, and `revoke --all` (in first-deploy) ends the Sessions of everything before it. Manual items are in `manual.ts`. */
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
  ...allowRmAcrossTunnels,
  ...takeoverChecks,
  ...secretRotation,
  ...killSwitch,
  ...firstDeploy,
  ...capacityGate,
];
