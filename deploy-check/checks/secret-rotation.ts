import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TUNNEL_STACK_NAME } from "../../infra/lib/constants.ts";
import type { Ctx } from "../lib/ctx.ts";
import { fail, pass, skip } from "../lib/runner.ts";
import { parsePair, rotatedPair, withoutPrevious, type SecretPair } from "../lib/secret-pair.ts";
import { allOf, poll, sleep, type DeployCheck } from "./support.ts";

const INGRESS_HEADER = "x-tunnel-ingress";
/** Any address: the bridge only needs an identity to get past its 403, and no host so it answers offline. */
const PLACEHOLDER_VISITOR = "owner@example.test";
/** A trusted request without a Tunnel host gets the offline page; an untrusted one gets the plain 403. */
const ACCEPTED_STATUS = 404;
const REFUSED_STATUS = 403;
/** The bridge's `CACHE_MS` (lambdas/bridge/src/secrets-manager.ts); the Auth Lambda's `CACHE_SECONDS` is the same. */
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

/** Redeploys so the CloudFront header re-resolves its secret reference to `versionId`. */
async function redeploy(ctx: Ctx, versionId: string): Promise<number | null> {
  return ctx.cdk(["deploy", TUNNEL_STACK_NAME, "-c", `ingressSecretVersion=${versionId}`]);
}

interface StoredSecret {
  SecretString: string;
  VersionId?: string;
  /** Epoch seconds, as `aws secretsmanager get-secret-value --output json` prints it. */
  CreatedDate?: number;
}

function finishByHand(stage: Stage, versionId: string | undefined): string {
  const minutes = BRIDGE_SECRET_CACHE_MS / 60_000;
  const dropPrevious = `Wait ${minutes} minutes, then drop \`previous\` as in step 4 of "Ingress secret rotation" in docs/runbooks.md.`;
  const steps =
    versionId === undefined
      ? [
          "Read the secret: if it has a `previous` key the write succeeded, so take its latest VersionId (`aws secretsmanager list-secret-version-ids`) and continue from the next step; if not, rerun the check.",
          `Wait ${minutes} minutes, then run \`cd infra && npx cdk deploy ${TUNNEL_STACK_NAME} -c ingressSecretVersion=<VersionId>\`.`,
          dropPrevious,
        ]
      : stage === "pair-written"
        ? [
            `Wait ${minutes} minutes after the write, then, unless the Tunnel stack already finished updating, run \`cd infra && npx cdk deploy ${TUNNEL_STACK_NAME} -c ingressSecretVersion=${versionId}\`.`,
            dropPrevious,
          ]
        : [dropPrevious];
  return [
    "SECRET ROTATION NOT FINISHED. Do not drop `previous` before the redeploy has finished: until then CloudFront may still send the old value.",
    ...steps.map((step, index) => `  ${index + 1}. ${step}`),
    "  Never write an empty `previous`; remove the key.",
  ].join("\n");
}

export const secretRotation: DeployCheck[] = [
  {
    id: "ingress.secret-rotation",
    area: "ingress",
    title: "Rotation: the previous secret works until dropped, then is refused",
    needs: ["ownerSession", "bridgeFunctionName", "bridgeFunctionUrl", "deployConfigPath"],
    slowMinutes: 15,
    async run(ctx) {
      const url = ctx.env.bridgeFunctionUrl!;
      const direct = (secret: string) =>
        ctx.raw(url, {
          headers: { [INGRESS_HEADER]: secret, "x-tunnel-user": PLACEHOLDER_VISITOR },
        });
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
        const readSecret = async () =>
          (await ctx.awsJson([
            "secretsmanager",
            "get-secret-value",
            "--secret-id",
            secretArn,
          ])) as StoredSecret;
        let stored = await readSecret();
        let old = parsePair(stored.SecretString);
        if (old.previous !== undefined) {
          // A run that died mid-rotation: CloudFront may still send `previous`, which must stay valid
          // until a deploy has finished with `current`.
          ctx.secrets.push(old.current, old.previous);
          if (stored.VersionId === undefined)
            return fail(
              "the secret holds both `current` and `previous` from an interrupted rotation, but its version id could not be read; finish it by hand as in docs/runbooks.md 'Ingress secret rotation'",
            );
          stage = "pair-written";
          versionId = stored.VersionId;
          ctx.say(`finishing an interrupted rotation first (secret version ${versionId})`);
          const writtenAt =
            stored.CreatedDate === undefined ? Date.now() : stored.CreatedDate * 1000;
          const cacheAgeMs = Math.max(0, Date.now() - writtenAt);
          const cacheLeftMs = BRIDGE_SECRET_CACHE_MS + CACHE_MARGIN_MS - cacheAgeMs;
          if (cacheLeftMs > 0)
            await wait(ctx, cacheLeftMs, "until every warm bridge has read the stored pair");
          const finishing = await redeploy(ctx, versionId);
          if (finishing !== 0)
            return fail(
              `cdk deploy exited ${finishing} while finishing an interrupted rotation; the secret still holds both values`,
            );
          stage = "redeployed";
          await writePair(ctx, secretArn, withoutPrevious(old));
          stage = "previous-dropped";
          ctx.say("previous secret of the interrupted rotation dropped");
          await wait(
            ctx,
            BRIDGE_SECRET_CACHE_MS + CACHE_MARGIN_MS,
            "until every warm bridge has forgotten it",
          );
          stored = await readSecret();
          old = parsePair(stored.SecretString);
        }
        const rotated = rotatedPair(old);
        ctx.secrets.push(
          ...[old.current, old.previous, rotated.current].filter(
            (value): value is string => value !== undefined,
          ),
        );

        stage = "pair-written";
        versionId = await writePair(ctx, secretArn, rotated);
        ctx.say(`secret pair written (version ${versionId})`);
        // A warm bridge holding the old pair would refuse the new header value CloudFront is about to send.
        await wait(
          ctx,
          BRIDGE_SECRET_CACHE_MS + CACHE_MARGIN_MS,
          "until every warm bridge has read the new pair",
        );

        ctx.say("redeploying so CloudFront sends the new value");
        const code = await redeploy(ctx, versionId);
        if (code !== 0)
          return fail(`cdk deploy exited ${code}; the secret still holds both values`);
        stage = "redeployed";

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
          oldDirect.status === ACCEPTED_STATUS
            ? undefined
            : `the previous secret got ${oldDirect.status} before it was dropped, not ${ACCEPTED_STATUS}`,
          wrongDirect.status === REFUSED_STATUS
            ? undefined
            : `a wrong secret got ${wrongDirect.status}, not ${REFUSED_STATUS}`,
        ].find((problem) => problem !== undefined);
        if (whileBoth) return fail(`with both secrets: ${whileBoth}`);

        await writePair(ctx, secretArn, withoutPrevious(rotated));
        stage = "previous-dropped";
        ctx.say("previous secret dropped");
        await wait(
          ctx,
          BRIDGE_SECRET_CACHE_MS + CACHE_MARGIN_MS,
          "until every warm bridge has forgotten the previous secret",
        );

        const [oldAfter, newAfter, visitorAfter] = [
          await direct(old.current),
          await direct(rotated.current),
          await ctx.http("/echo"),
        ];
        return allOf(
          [
            oldAfter.status === REFUSED_STATUS
              ? undefined
              : `the old secret got ${oldAfter.status} after it was dropped, not ${REFUSED_STATUS}`,
            newAfter.status === ACCEPTED_STATUS
              ? undefined
              : `the new secret got ${newAfter.status}, not ${ACCEPTED_STATUS}`,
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
