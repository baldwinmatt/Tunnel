import type { App } from "aws-cdk-lib";

/** A well-formed but meaningless account id, used only when synthesizing without credentials. */
export const OFFLINE_ACCOUNT = "111111111111";

const OFFLINE_ZONE_ID = "Z0000000EXAMPLE";

/**
 * Pre-fills the context cache that `HostedZone.fromLookup` reads, so `cdk synth`
 * needs no credentials. Never used for a deploy: the account is not real.
 */
export function seedParentZoneLookup(app: App, lookup: { region: string; zoneName: string }): void {
  const key = `hosted-zone:account=${OFFLINE_ACCOUNT}:domainName=${lookup.zoneName}:region=${lookup.region}`;
  app.node.setContext(key, { Id: `/hostedzone/${OFFLINE_ZONE_ID}`, Name: `${lookup.zoneName}.` });
}
