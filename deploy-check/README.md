# Deployed checks and capacity gate

Spec section 10, layer 4, as scripts you run by hand against your own deployed stack. Nothing here runs in CI and nothing in this repository ever calls AWS on its own. The CLI and the checks use your AWS profile and your Owner login.

```
deploy-check/run.sh [--only <area>]... [--fast] [--list]
deploy-check/capacity.sh
node --no-warnings --experimental-transform-types deploy-check/main.ts outputs <outputs.json>
```

## Set up

1. Deploy (see [docs/runbooks.md](../docs/runbooks.md)) and `cargo build --release -p tunnel-cli`.
2. `cp deploy-check/env.example deploy-check/env.local` and fill in your own values. `env.local` is gitignored. `main.ts outputs <file>` prints the values that come from `cdk deploy --outputs-file <file>`; it merges the outputs of all three stacks (`SigningKeyStoreArn`, `BridgeFunctionName`, `BridgeFunctionUrl`, `BridgeLogGroupName`, `AuthLogGroupName`, `TunnelDistributionId`, `AlarmTopicArn`, `UserPoolId`, `CliAppClientId`, `AccessLogBucketName`, among others). Fill in by hand any it does not find.
3. Run `tunnel login`. Nothing else needs a browser: the checks sign their own Sessions and Grants (below).

`run.sh` without `env.local` stops with an explanation before anything else happens, and refuses a file that still holds the template's placeholders.

## Sessions are minted, not pasted

The Session is an HMAC-signed token (`docs/auth-tokens.md`) bound to one host. With `SIGNING_KEY_STORE_ARN` set, the run reads the `current` key once from the CloudFront KeyValueStore (`aws cloudfront-keyvaluestore get-key`, using your AWS profile), and signs with the repository's own encoder (`lambdas/auth/src/tokens.ts`):

- the **Owner's** Session for any Tunnel host a check uses (the Owner's email comes from `OWNER_EMAIL`, else `ownerEmail` in `infra/deploy.config.json`);
- the **Visitor's** Session for a throwaway address on `example.test`, made up for each run unless you set `VISITOR_EMAIL`. The authorization checks add the address to the Allow-list and the Tunnels they need through the CLI, and remove it again afterwards, whatever happens;
- **Grants** for the replay checks.

The key and every minted token are credentials: they never go in a process argument, a log line, the matrix or an error message. They are registered for redaction as soon as they exist. After `tunnel revoke` the run forgets its key and signs again with the new one.

`SESSION_COOKIE` (and `VISITOR_SESSION_COOKIE` with `VISITOR_EMAIL`) still work as overrides for the first Tunnel host, for a run against a store you cannot read. A request for another host with only a pasted cookie fails instead of going out unauthenticated. Sessions and Grants are only ever signed for hosts under `TUNNEL_DOMAIN`. `VISITOR_EMAIL` must be an `@example.test` address, because the checks remove it from the Allow-list when they finish.

Both names, `TUNNEL_NAME` and `SECOND_TUNNEL_NAME`, must be **dedicated to the checks**: they are claimed, and released with `--force`, which deletes a name and its visitor list. A name that already exists makes the run stop (`TUNNEL_NAME`) or the check fail (`SECOND_TUNNEL_NAME`) before anything is claimed. A run also stops at the start if the account behind `SIGNING_KEY_STORE_ARN` is not the account your AWS credentials belong to, and if no Session source is configured.

## How a run works

`run.sh` is unattended and has two phases.

1. **Scripted checks**, all of them, in order, with no prompt and no waiting for a person. This includes the checks that change the stack and restore it (kill switch, ingress secret rotation, `names release --force`, throttling the bridge, `tunnel revoke`): you consent to them by running the script, and each puts things back even when interrupted (a recovery command is printed if even that fails). `--fast` leaves out the ones that take ten minutes or more (the 880 s cut, the streamed 10 MB case, secret rotation, the capacity gate) for a quick iteration.
2. **Manual checks**, only if every scripted check passed: the few that need a human (below), together, at the end. All instructions print first, then you answer each: `y` records PASS, `n` FAIL, Enter leaves it MANUAL. Without a terminal they are recorded as MANUAL, `Manual checks pending` is printed, and the exit status is still 0.

If any scripted check FAILs, or is SKIPped for any reason but `--fast`, the script prints the summary (skips listed first, as `incomplete: N scripted checks were skipped`), writes the matrix and exits 1 without starting phase 2: a skip means a prerequisite is missing and coverage is short.

Interrupting a run (Ctrl-C) restores what the checks changed; press it once and wait, a second press is ignored while that runs. If a run is killed anyway, the kill switch or the bridge's reserved concurrency may be left changed: `docs/runbooks.md` has the resume commands, and the checks refuse to start from a reservation of 0. Also be aware that `tunnel revoke --all` in `first-deploy` logs the Owner out of real browser Sessions too. The ingress secret rotation does not heal itself after a failed `cdk deploy`: it prints how to finish by hand, and that `cdk deploy` runs with CDK's default approval, so it fails if an IAM change appears in the diff.

Each check prints `PASS`, `FAIL`, `SKIP` or `MANUAL` with a one-line reason. A matrix is written to `deploy-check/results/<timestamp>.md` (gitignored). **SKIP** means a documented prerequisite is missing (the reason names it: an unset `env.local` value, `infra/deploy.config.json`, `--fast`); every SKIP is listed again in the summary because it means that part was not covered. Session cookies, tokens and keys are redacted from everything printed or recorded.

Checks run one at a time and share the CLI's 8 stream slots, so a check must not leave a chatty stream abandoned: the Bridge cannot see a Visitor leave and only `DATA` resets its idle ceiling, so such a stream holds its slot for 880 s and fails every slot check after it (this is how the throttling check once starved `streams.mid-body-interruption` and `streams.slow-viewer`). A stream a check holds open either ends by itself (a finite `/sse?count=N`) or is ended by the change under test; `test/abandoned-streams.test.ts` pins the few endless ones.

The scripts start a local fixture Origin (`fixture/origin.ts`) and the real CLI serving it on `TUNNEL_NAME`, once, and stop both at the end. Scenarios that need two hosts claim `SECOND_TUNNEL_NAME` (default `<TUNNEL_NAME>-b`) and release it when the run ends.

## Areas

| `--only` | Scripted | Manual |
|---|---|---|
| `baseline` | claim and online, 200 with identity, stranger redirected, SSE, 5 MB intact, offline page | |
| `ingress` | no or wrong secret refused (direct Function URL), 4 MB POST and PUT, 413 above, 60 s origin timeout in the distribution, bridge 504 at about 50 s, secret rotation (below) | |
| `edge-errors` | Origin 429, 502, 503 pass through, busy page with `Retry-After: 2` for the 9th request (the 1 s bound is the warm-path guarantee: a warm-up burst runs first, and the cold busy page's time is reported, not failed), throttling: bridge concurrency limited to 1, the second request must get Lambda's 429, the original reservation restored and service confirmed back (only 429 is accepted; whether CloudFront passes it through unchanged is unverified) | |
| `grant-session` | forged Grant refused, hostile `return_to` values, a minted Grant: first use redirects with a working Session, a replay, a missing nonce and another host get 403 and no Session | |
| `hostile-origins` | `Set-Cookie` with Domain or `__Host-tunnel` dropped, Session hidden from the Origin, forged `X-Tunnel-User` overwritten, cross-site and same-site POSTs rejected, cookie tossing against a second Tunnel (a modelled cookie jar carries what the first host set to the sibling) | |
| `streams` | quiet SSE past 60 s; tab close (on a quiet stream: one event, then silence) and slow viewer assert that the Origin request ends, completed or cancelled, within 150 s (the 120 s idle ceiling plus 30 s), and both, with the mid-body cut, assert that the Bridge slot is free again; they print what the Visitor saw, since a truncated transfer may look complete to them (a platform limit). A chatty abandoned stream is not stopped by the idle ceiling (only `DATA` resets it and Lambda gives no disconnect signal), so it is bounded only by the 880 s cut and is noted, not waited for; declared and streamed 10 MB response cap (the under-cap download is tried up to 3 times and passes when any attempt is intact, because the IoT broker drops about one delivery per tens of MB; the attempt used is printed; the over-cap probe must never arrive intact); the 880 s clean cut | |
| `logs` | request markers searched in the bridge log, the Auth Lambda log and the CloudFront log via `aws logs` and `aws s3` | |
| `iot-codecs` | `iot-probe.ts` publishes a request on the real topics and decodes the Rust CLI's reply with the Node codec | |
| `authz-changes` | `visitors rm`, `allow rm` (run twice), `names release --force`: new requests refused, open streams cancelled within 45 s; `allow rm` across two Tunnels in one go; `allow rm` interrupted midway leaves all or nothing and a second run completes | |
| `takeover` | displaced CLI exits naming the cause, no new requests reach it, late disconnect leaves the presence ready, force-release then reclaim | |
| `kill-switch` | engage, verify, resume (the resume commands always run) | |
| `first-deploy` | the items of [release-checklist.md](../docs/release-checklist.md) section 4 that are an AWS or HTTP assertion: Cognito trigger attached and tested with synthetic events, `TunnelCliPolicy` attached, SNS subscription confirmed, lifecycle IoT rule enabled, budget alerts, account concurrency, `tunnel status`, odd paths, query string encoding in the login redirect, CloudFront log object has exactly `ACCESS_LOG_FIELDS`; then two concurrent `revoke --rotate`, and last `revoke --all` with the seconds until the edge refuses the old Session | |
| `capacity` | the capacity gate below, as the last scripted check; short-request latency is judged on the warm path only (a warm-up burst runs first, and the cold busy page's time is printed, not judged) | |
| `manual` | | Google login in a browser; a non-Owner Google account refused (web and `tunnel login`); the fixture page ([docs/release-checklist.md](../docs/release-checklist.md)); keyring fallback on headless Linux; the 24 hour refresh |

`--only manual` runs the manual block alone. `--list` prints the check ids without needing `env.local`.

`first-deploy.revoke-all-propagation` ends every Session minted before it, including every browser login, so it runs after everything else that needs one; the run re-mints its own afterwards.

### The secret rotation check

`ingress.secret-rotation` runs the whole "Ingress secret rotation" runbook and needs a Session source, `BRIDGE_FUNCTION_NAME`, `BRIDGE_FUNCTION_URL` and `infra/deploy.config.json`. It takes about 15 minutes, is left out by `--fast`, and redeploys the `Tunnel` stack; the AWS profile in `env.local` needs `secretsmanager:PutSecretValue` on the ingress secret and the permissions of `cdk deploy` (CloudFormation and the roles CDK assumes). It does not ask first:

1. writes `{current: <new>, previous: <old current>}` to the ingress secret (through a private temporary file, so no secret is in a process argument or in any output);
2. waits out the bridge's 5 minute secret cache (plus a margin), so every warm bridge holds the new pair before CloudFront sends the new value;
3. runs `cdk deploy Tunnel -c ingressSecretVersion=<VersionId>` from `infra/`, printing CDK's progress, then checks that a Visitor request works, the old secret still reaches the bridge, and a wrong one gets 403;
4. removes `previous`, waits out the cache again, and checks that the old secret now gets 403 while the new one and a Visitor request still work.

If a run died mid-rotation, the secret still holds `current` and `previous`. The check starts by finishing that rotation: it waits out whatever remains of the 5 minute cache (from the secret version's creation time), redeploys with the stored version id, drops `previous`, and then rotates normally. If the redeploy fails, or the version id cannot be read, it fails with a precise message and leaves both values in place.

`cdk deploy` runs with short-lived credentials from `aws configure export-credentials --format process` for the configured `AWS_PROFILE`, passed in the environment of the CDK process only (never in arguments, never to another child). CDK's own SDK can reject an SSO token that the AWS CLI still refreshes. The values are added to the redaction list and appear in no output or results file. When the export fails, or no profile is set, CDK runs with the profile as before and a line says so.

The direct Function URL calls send a placeholder `x-tunnel-user` and no `x-tunnel-host`: an accepted secret gets the bridge's offline page (404) and a refused one the plain 403.

`previous` is dropped only after the redeploy has finished. If the run fails or is interrupted before that, the secret holds both values, so CloudFront and the bridge still agree; the check prints the commands to finish by hand. The manual procedure stays in [docs/runbooks.md](../docs/runbooks.md) as the reference and fallback.

### The IoT codec check

`iot-probe.ts` connects to the IoT endpoint with `br_`-prefixed client id and your AWS credentials (exported from your profile into the child's environment, never argv), subscribes to a fresh `t/v1/<name>/s/<stream id>`, publishes `REQ_HEAD` and `END` for `GET /echo` to `t/v1/<name>/g/<generation>/req` (the generation is read from the registry), and verifies with `@tunnel/codec` that the Rust CLI's reply is `ACK`, `RES_HEAD`, `DATA` and `END` with every sequence number present. Your profile must be allowed `iot:Connect` on `client/br_*` and publish and subscribe on the Tunnel topics; an administrator profile is. To run it alone: `deploy-check/run.sh --only iot-codecs`.

## Capacity gate

`deploy-check/capacity.sh` runs scenarios (a) to (d) at the launch cap and prints PASS or FAIL for each, with the on-failure ladder when one fails; the report goes to `deploy-check/results/capacity-<timestamp>.md`. It takes about 12 minutes and mints its own Session. `run.sh` runs the same scenarios as its last scripted check, `capacity.gate`, unless `--fast`; `capacity.sh` remains for running the gate alone.

| Scenario | What it does |
|---|---|
| (a) | 2 simultaneous 4 MB uploads with a short request every 500 ms |
| (b) | 6 simultaneous 5 MB downloads |
| (c) | 6 SSE streams for 5 minutes (an event every 3 s, so "no stall over 5 s" is measurable) with short-request latency measured |
| (d) | 1 slow viewer (about 50 KB/s, 9 MiB body) and 7 healthy 9 MiB downloads, then a 9th request; starts once a burst of 8 short requests is admitted, because (c)'s streams are ended by the Origin, not abandoned |

Before (a) the gate waits up to 120 s for 20 consecutive 200s from `/echo`: the new key is read from the KeyValueStore's control plane and edge locations it has not reached yet refuse the new Session with 401 for a while, so (a) would otherwise see a mix of 200 and 401; if requests never settle that is the reported reason. Each scenario signs with a freshly read key, because earlier checks (revoke, secret rotation) replace it and a Session minted before them is refused with 401. Scenario (d) warms the Bridge again before its 9th request, so the 1 s bound is judged on the warm path and a cold busy page is printed as information.

Pass: no stall over 5 s between chunks of a healthy stream; zero short, corrupted or failed transfers (and no stream ending early); the 9th request is rejected with busy within 1 s (scenario (d)); short-request p95 under 1 s in (c). This is measured from outside (the report counts it as "seq gaps"): any body that arrives short, corrupted (digest differs) or ends in error, plus any warning the CLI prints under a request. The slow viewer is not held to the stall rule or to a byte count: a write completes when the Lambda runtime accepts the chunk, so a slow viewer is not noticed, and what it received is printed as information. Downloads wait up to 360 s.

## Tests

The logic that decides pass or fail (argument parsing, the two-phase runner, Session and Grant minting against `spec/vectors/auth.json`, the cookie jar model, result rendering, redaction, reply matching, capacity statistics, registry and log parsing, probe frame verification, the kill-switch and concurrency commands, propagation timing) lives in `lib/` and runs offline under `npm test`, as do the fixture Origin and checks that every script parses, nothing here holds a personal value, minted keys and cookies stay out of argv and output, and `run.sh` refuses to start without a real `env.local` and makes no AWS call. The newer check bodies (Grant replay, throttling and its restore, cookie tossing, the Cognito trigger, concurrent rotation) are also run offline against fakes of the stack; the rest of `checks/` runs only against a deployed stack.
