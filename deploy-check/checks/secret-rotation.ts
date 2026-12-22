import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "../lib/ctx.ts";
import { fail, pass, skip } from "../lib/runner.ts";
import { parsePair, rotatedPair, withoutPrevious, type SecretPair } from "../lib/secret-pair.ts";
import { allOf, poll, sleep, type DeployCheck } from "./support.ts";

const INGRESS_HEADER = "x-tunnel-ingress";
/** The bridge's `CACHE_MS` in lambdas/bridge/src/secrets-manager.ts. */
const BRIDGE_SECRET_CACHE_MS = 5 * 60_000;
const CACHE_MARGIN_MS = 30_000;
const COUNTDOWN_STEP_MS = 30_000;
const VISITOR_REQUEST_WITHIN_MS = 120_000;

type Stage = "pair-written" | "redeployed" | "previous-dropped";

async function wait(ctx: Ctx, ms: number, reason: string): Promise<void> {
  for (let left = ms; left > 0; left -= COUNTDOWN_STEP_MS) {
    ctx.say(`  waiting ${Math.ceil(left / 1000)} s ${reason}`);
    await sleep(Math.min(left, COUNTDOWN_STEP_MS));
  }
}

/** The value goes through a private file, so it never appears in a process argument list. */
async function writePair(ctx: Ctx, secretArn: string, pair: SecretPair): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), "tunnel-rotation-"));
  try {
    const file = join(directory, "secret.json");
    writeFileSync(file, JSON.stringify(pair), { mode: 0o600 });
    const written = (await ctx.awsJson([
      "secretsmanager",
      "put-secret-value",
      "--secret-id",
      secretArn,
      "--secret-string",
      `file://${file}`,
    ])) as { VersionId: string };
    return written.VersionId;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function finishByHand(stage: Stage, versionId: string | undefined): string {
  const redeploy = `cd infra && npx cdk deploy Tunnel -c ingressSecretVersion=${versionId}`;
  const steps =
    stage === "pair-written"
      ? [
          `Wait until the Tunnel stack is not mid-update, then run \`${redeploy}\` (skip it if that deploy already finished).`,
          `Wait ${BRIDGE_SECRET_CACHE_MS / 60_000} minutes, then drop \`previous\` as in step 4 of "Ingress secret rotation" in docs/runbooks.md.`,
        ]
      : [
          `Wait ${BRIDGE_SECRET_CACHE_MS / 60_000} minutes, then drop \`previous\` as in step 4 of "Ingress secret rotation" in docs/runbooks.md.`,
        ];
  return [
    "SECRET ROTATION NOT FINISHED. The secret holds both the new and the old value, so CloudFront and the bridge still agree; nothing is broken.",
    ...steps.map((step, index) => `  ${index + 1}. ${step}`),
    "  Never write an empty `previous`; remove the key.",
  ].join("\n");
}

export const secretRotation: DeployCheck[] = [
  {
    id: "ingress.secret-rotation",
    area: "ingress",
    title: "Rotation: the previous secret works until dropped, then is refused",
    needs: ["sessionCookie", "bridgeFunctionName", "bridgeFunctionUrl"],
    slowMinutes: 15,
    async run(ctx) {
      if (
        !(await ctx.confirm(
          "This rotates the ingress secret and redeploys the Tunnel stack, about 15 minutes. Go ahead?",
        ))
      ) {
        return skip("not confirmed");
      }
      const url = ctx.env.bridgeFunctionUrl!;
      const direct = (secret: string) => ctx.raw(url, { headers: { [INGRESS_HEADER]: secret } });
      const secretArn = (await ctx.awsJson([
        "lambda",
        "get-function-configuration",
        "--function-name",
        ctx.env.bridgeFunctionName!,
        "--query",
        "Environment.Variables.INGRESS_SECRET_ARN",
      ])) as string;
      await ctx.serving();

      let stage: Stage | undefined;
      let versionId: string | undefined;
      let explained = false;
      const explain = () => {
        if (stage === undefined || stage === "previous-dropped" || explained) return;
        explained = true;
        ctx.say(finishByHand(stage, versionId));
      };
      ctx.onDispose(async () => explain());

      try {
        const stored = (await ctx.awsJson([
          "secretsmanager",
          "get-secret-value",
          "--secret-id",
          secretArn,
        ])) as { SecretString: string };
        const old = parsePair(stored.SecretString);
        const rotated = rotatedPair(old);

        versionId = await writePair(ctx, secretArn, rotated);
        const pairWrittenAt = Date.now();
        stage = "pair-written";
        ctx.say(
          `secret pair written (version ${versionId}); redeploying so CloudFront sends the new value`,
        );

        const code = await ctx.cdk(["deploy", "Tunnel", "-c", `ingressSecretVersion=${versionId}`]);
        if (code !== 0)
          return fail(`cdk deploy exited ${code}; the secret still holds both values`);
        stage = "redeployed";

        const cacheExpiry = pairWrittenAt + BRIDGE_SECRET_CACHE_MS + CACHE_MARGIN_MS;
        await wait(ctx, cacheExpiry - Date.now(), "until every warm bridge has read the new pair");

        const visitor = await poll(
          async () => {
            const reply = await ctx.http("/echo");
            return reply.status === 200 ? reply : undefined;
          },
          VISITOR_REQUEST_WITHIN_MS,
          5_000,
        );
        const [oldDirect, wrongDirect] = [
          await direct(old.current),
          await direct("not-the-secret"),
        ];
        const whileBoth = [
          visitor ? undefined : "a Visitor request did not succeed after the redeploy",
          oldDirect.status === 403
            ? "the previous secret was refused before it was dropped"
            : undefined,
          wrongDirect.status === 403
            ? undefined
            : `a wrong secret got ${wrongDirect.status}, not 403`,
        ].find((problem) => problem !== undefined);
        if (whileBoth) return fail(`with both secrets: ${whileBoth}`);

        await writePair(ctx, secretArn, withoutPrevious(rotated));
        const droppedAt = Date.now();
        stage = "previous-dropped";
        ctx.say("previous secret dropped");
        await wait(
          ctx,
          droppedAt + BRIDGE_SECRET_CACHE_MS + CACHE_MARGIN_MS - Date.now(),
          "until every warm bridge has forgotten the previous secret",
        );

        const [oldAfter, newAfter, visitorAfter] = [
          await direct(old.current),
          await direct(rotated.current),
          await ctx.http("/echo"),
        ];
        return allOf(
          [
            oldAfter.status === 403
              ? undefined
              : `the old secret got ${oldAfter.status} after it was dropped, not 403`,
            newAfter.status === 403 ? "the new secret was refused" : undefined,
            visitorAfter.status === 200
              ? undefined
              : `a Visitor request got ${visitorAfter.status} after the drop`,
          ],
          "previous accepted until dropped, refused after the cache expired; Visitor requests worked throughout",
        );
      } finally {
        explain();
      }
    },
  },
];
