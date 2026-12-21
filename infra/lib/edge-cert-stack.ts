import { Stack, type StackProps } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as route53 from "aws-cdk-lib/aws-route53";
import type { Construct } from "constructs";
import type { DeployConfig } from "./config.ts";
import { tunnelDomain } from "./constants.ts";

/**
 * Hosted zone for `t.<parent-domain>`, its delegation from the parent zone, and
 * the wildcard certificate. Lives in us-east-1 because CloudFront requires it.
 */
export class TunnelEdgeCertStack extends Stack {
  readonly zone: route53.HostedZone;
  readonly certificate: acm.Certificate;

  constructor(scope: Construct, id: string, props: StackProps & { config: DeployConfig }) {
    super(scope, id, props);
    const domain = tunnelDomain(props.config.parentDomain);

    const parentZone = route53.HostedZone.fromLookup(this, "ParentZone", {
      domainName: props.config.parentZoneName,
    });

    this.zone = new route53.HostedZone(this, "TunnelZone", { zoneName: domain });

    const delegation = new route53.NsRecord(this, "Delegation", {
      zone: parentZone,
      recordName: domain,
      values: this.zone.hostedZoneNameServers!,
    });

    new route53.CaaAmazonRecord(this, "Caa", { zone: this.zone });

    this.certificate = new acm.Certificate(this, "Certificate", {
      domainName: `*.${domain}`,
      subjectAlternativeNames: [domain],
      validation: acm.CertificateValidation.fromDns(this.zone),
    });
    // DNS validation can only succeed once the parent zone delegates to the new zone.
    this.certificate.node.addDependency(delegation);
  }
}
