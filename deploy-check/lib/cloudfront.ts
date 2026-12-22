interface Origin {
  Id: string;
  CustomOriginConfig?: { OriginReadTimeout?: number };
}

/** From `aws cloudfront get-distribution-config`: the response timeout of each custom origin. */
export function originReadTimeouts(document: unknown): { id: string; seconds: number }[] {
  const config = (document as { DistributionConfig?: { Origins?: { Items?: Origin[] } } })
    .DistributionConfig;
  if (!config) throw new Error("no DistributionConfig in the document");
  return (config.Origins?.Items ?? [])
    .filter((origin) => origin.CustomOriginConfig?.OriginReadTimeout !== undefined)
    .map((origin) => ({ id: origin.Id, seconds: origin.CustomOriginConfig!.OriginReadTimeout! }));
}
