import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Ctx } from "../lib/ctx.ts";
import { classifyLogSearch, type LogVerdict } from "../lib/logs.ts";
import { fail, manual, pass, type Outcome } from "../lib/runner.ts";
import { echoedHeader, once, parseEcho, poll, sleep, type DeployCheck } from "./support.ts";

/** The Auth Lambda logs `{"route":"grant",...}` for every Grant request. */
const AUTH_ROUTE = '"grant"';
const LOG_WAIT_MS = 90_000;
const CLOUDFRONT_WAIT_MS = 8 * 60_000;

interface Probe {
  startedAt: number;
  stem: string;
  query: string;
  requestId: string | undefined;
  /** Count of Auth Lambda grant log lines before the probe, so only a line the probe added counts. */
  authBaseline: number;
}

/** One visitor request with a marker in the path and another only in the query, then one bad Grant. */
async function sendProbeRequests(ctx: Ctx): Promise<Probe> {
  const marker = randomBytes(6).toString("hex");
  const probe: Probe = {
    startedAt: Date.now(),
    stem: `lc-${marker}`,
    query: `qs-${marker}`,
    requestId: undefined,
    authBaseline: 0,
  };
  await ctx.serving();
  // The Origin's own response never carries the request id; the Origin sees it as a request header.
  const reply = await ctx.http(`/echo/${probe.stem}?q=${probe.query}`);
  probe.requestId = echoedHeader(parseEcho(reply), "x-tunnel-request-id");
  if (ctx.env.authLogGroup) {
    const existing = await groupText(ctx, ctx.env.authLogGroup, probe.startedAt);
    probe.authBaseline = existing.split(AUTH_ROUTE).length - 1;
  }
  await ctx.raw(`https://${ctx.env.tunnelHost}/_tunnel/grant?g=${probe.query}&to=%2F`);
  return probe;
}

async function groupText(ctx: Ctx, group: string, since: number): Promise<string> {
  const result = (await ctx.awsJson([
    "logs",
    "filter-log-events",
    "--log-group-name",
    group,
    "--start-time",
    String(since),
  ])) as {
    events?: { message: string }[];
  };
  return (result.events ?? []).map((event) => event.message).join("\n");
}

async function awaitVerdict(read: () => Promise<LogVerdict>, timeoutMs: number): Promise<Outcome> {
  const verdict = await poll(
    async () => {
      const current = await read();
      return current.status === "FAIL" ? current : current.status === "PASS" ? current : undefined;
    },
    timeoutMs,
    10_000,
  );
  if (!verdict)
    return manual(
      `the request had not reached the log after ${Math.round(timeoutMs / 60_000)} min; rerun with --only logs`,
    );
  return verdict.status === "PASS" ? pass(verdict.reason) : fail(verdict.reason);
}

/** The object's text, gunzipped when it is compressed. */
export async function readLogObject(ctx: Ctx, bucket: string, key: string): Promise<string> {
  const scratch = mkdtempSync(join(tmpdir(), "deploy-check-"));
  try {
    const file = join(scratch, "object");
    const download = await ctx.aws(["s3", "cp", `s3://${bucket}/${key}`, file]);
    if (download.code !== 0)
      throw new Error(`could not read a CloudFront log object: ${download.stderr.trim()}`);
    const bytes = readFileSync(file);
    return (bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function cloudfrontLogText(ctx: Ctx, since: number): Promise<string> {
  const { cloudfrontLogBucket: bucket, cloudfrontLogPrefix: prefix } = ctx.env;
  const listing = (await ctx.awsJson([
    "s3api",
    "list-objects-v2",
    "--bucket",
    bucket!,
    "--prefix",
    prefix,
  ])) as {
    Contents?: { Key: string; LastModified: string }[];
  };
  const recent = (listing.Contents ?? []).filter(
    (object) => Date.parse(object.LastModified) >= since - 60_000,
  );
  const texts: string[] = [];
  for (const object of recent) texts.push(await readLogObject(ctx, bucket!, object.Key));
  return texts.join("\n");
}

export const logs: DeployCheck[] = [
  {
    id: "logs.bridge",
    area: "logs",
    title: "The bridge log line has the request id and no query string",
    needs: ["ownerSession", "bridgeLogGroup"],
    async run(ctx) {
      const probe = await once(ctx, "logs-probe", () => sendProbeRequests(ctx));
      if (!probe.requestId)
        return fail("the response carried no X-Tunnel-Request-Id to find in the log");
      return awaitVerdict(
        async () =>
          classifyLogSearch([await groupText(ctx, ctx.env.bridgeLogGroup!, probe.startedAt)], {
            stem: probe.requestId!,
            query: probe.query,
          }),
        LOG_WAIT_MS,
      );
    },
  },
  {
    id: "logs.auth",
    area: "logs",
    title: "The Auth Lambda log has no Grant query string",
    needs: ["authLogGroup"],
    async run(ctx) {
      const probe = await once(ctx, "logs-probe", () => sendProbeRequests(ctx));
      return awaitVerdict(
        async () =>
          classifyLogSearch([await groupText(ctx, ctx.env.authLogGroup!, probe.startedAt)], {
            stem: AUTH_ROUTE,
            query: probe.query,
            stemCountAbove: probe.authBaseline,
          }),
        LOG_WAIT_MS,
      );
    },
  },
  {
    id: "logs.cloudfront",
    area: "logs",
    title: "The CloudFront log has the URI stem and no query string",
    needs: ["ownerSession", "cloudfrontLogBucket"],
    async run(ctx) {
      const probe = await once(ctx, "logs-probe", () => sendProbeRequests(ctx));
      await sleep(30_000);
      return awaitVerdict(
        async () =>
          classifyLogSearch([await cloudfrontLogText(ctx, probe.startedAt)], {
            stem: probe.stem,
            query: probe.query,
          }),
        CLOUDFRONT_WAIT_MS,
      );
    },
  },
];
