import { fileURLToPath } from "node:url";
import { exec } from "../lib/proc.ts";
import { fail, pass } from "../lib/runner.ts";
import { readPresence, type DeployCheck } from "./support.ts";

const probe = fileURLToPath(new URL("../iot-probe.ts", import.meta.url));

export const iotCodecs: DeployCheck[] = [
  {
    id: "iot-codecs.rust-to-node",
    area: "iot-codecs",
    title: "Rust CLI and Node codec exchange a request over the real IoT topics",
    needs: ["iotEndpoint", "registryTable"],
    async run(ctx) {
      await ctx.serving();
      const presence = await readPresence(ctx);
      if (!presence?.generation) return fail("the Tunnel has no presence generation to publish to");

      // The probe takes credentials from the environment only, never from its arguments.
      const credentials = (await ctx.awsJson([
        "configure",
        "export-credentials",
        ...(ctx.env.awsProfile ? ["--profile", ctx.env.awsProfile] : []),
      ])) as {
        AccessKeyId: string;
        SecretAccessKey: string;
        SessionToken?: string;
      };
      const result = await exec(
        "node",
        [
          "--no-warnings",
          "--experimental-transform-types",
          probe,
          "--endpoint",
          ctx.env.iotEndpoint!,
          "--region",
          ctx.env.awsRegion,
          "--name",
          ctx.env.tunnelName,
          "--generation",
          presence.generation,
          "--host",
          ctx.env.tunnelHost,
        ],
        {
          env: {
            AWS_ACCESS_KEY_ID: credentials.AccessKeyId,
            AWS_SECRET_ACCESS_KEY: credentials.SecretAccessKey,
            ...(credentials.SessionToken ? { AWS_SESSION_TOKEN: credentials.SessionToken } : {}),
          },
          timeoutMs: 60_000,
        },
      );
      return result.code === 0
        ? pass(result.stdout.trim())
        : fail(`${result.stdout.trim()} ${result.stderr.trim()}`.trim());
    },
  },
];
