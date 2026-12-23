# Runbooks

Owner procedures for a deployed stack. Nothing here runs in CI. Placeholders in angle brackets (`<RegistryTableName output>`, `<parent-domain>`) are your own values from the stack outputs and `infra/deploy.config.json`; never commit them. The checks that exercise these procedures are in [deploy-check/README.md](../deploy-check/README.md) and [release-checklist.md](release-checklist.md).

Contents: [First deploy](#first-deploy) · [Login](#login) · [Serving, names, visitors, allow](#serving-names-visitors-allow) · [Kill switch](#kill-switch) · [Ingress secret rotation](#ingress-secret-rotation) · [Revoking Sessions](#revoking-sessions) · [Concurrency check](#concurrency-check) · [Logs](#logs) · [Alarms and the SNS confirmation](#alarms-and-the-sns-confirmation) · [Teardown and retained resources](#teardown-and-retained-resources)

## First deploy

Deploys are local and use your own AWS profile. Order matters: the Google secret must exist before the stack is created.

1. **Prerequisites.** `<parent-domain>` is registered in Route 53 in the same account, is not on the public suffix list, and `t.<parent-domain>` has no existing NS records (spec section 5). Node 22 and a Rust toolchain are installed; `npm ci` has run at the repository root.
2. **Configuration.** Copy `deploy.config.example.json` to `infra/deploy.config.json` and fill in `parentDomain`, `parentZoneName`, `homeRegion`, `ownerEmail`, `budgetAmountUsd`, `budgetRecipient` and `bridgeReservedConcurrency`. The file is gitignored; so are `cdk.context.json` and `cdk.out/`, because `HostedZone.fromLookup` writes the domain and zone id there. `-c key=value` overrides one run. Keep every personal value out of tracked files, including commit messages and issue text.
3. **Concurrency.** Run the [concurrency check](#concurrency-check) now, so a quota request does not block the deploy.
4. **Google OAuth client.** In the Google Cloud console create an OAuth client of type "Web application". Leave the redirect URI for after the first deploy.
5. **Google secret.** Put the client in Secrets Manager in the home region under the name `tunnel/google-oauth`, from a file outside the repository so the secret never reaches shell history:

   ```
   aws secretsmanager create-secret --name tunnel/google-oauth --secret-string file://<path outside the repo>/google-oauth.json
   ```

   The file holds `{"clientId": "...", "clientSecret": "..."}`. Delete it afterwards.
6. **Bootstrap** both regions the stacks use (`us-east-1` and the home region):

   ```
   cd infra
   npx cdk bootstrap aws://<account-id>/us-east-1 aws://<account-id>/<home-region>
   ```

7. **Deploy** the three stacks, which CDK orders itself: `TunnelEdgeCert` (`us-east-1`), then `Tunnel` (home region), then `TunnelEdgeLogs` (`us-east-1`, the CloudFront access-log bucket and delivery; it needs the distribution ARNs, so it cannot sit in either other stack). Keep the outputs outside the repository:

   ```
   npx cdk deploy --all --outputs-file <path outside the repo>/outputs.json
   ```

8. **DNS and certificate.** The stack looks up the parent zone, creates the zone for `t.<parent-domain>` and writes the NS delegation record into the parent zone, so a parent zone in the same account needs nothing by hand. ACM validation completes only after that delegation resolves; a deploy that waits on the certificate for more than a few minutes is waiting for delegation. Check it with `dig NS t.<parent-domain>`. If the parent zone is not in this account, copy the four name servers of the new zone (`aws route53 get-hosted-zone --id <zone id>`) into an NS record for `t` at the parent by hand.
9. **Google redirect URI.** Add `https://<CognitoLoginDomain output>/oauth2/idpresponse` to the OAuth client.
10. **Configure the CLI.** Build it (`cargo build --release -p tunnel-cli`), then `tunnel init --outputs <path outside the repo>/outputs.json`. It writes `~/.config/tunnel/config.toml` (mode `0600`, no secrets).
11. **Verify.** Fill `deploy-check/env.local` (`node --no-warnings --experimental-transform-types deploy-check/main.ts outputs <outputs.json>` prints most values), run [login](#login), then `deploy-check/run.sh`: it runs every scripted check unattended and, only if they all pass, asks the few manual ones. See [release-checklist.md](release-checklist.md).

Confirm the SNS subscription email now: until you do, no alarm or budget alert reaches you (see [Alarms](#alarms-and-the-sns-confirmation)).

## Login

`tunnel login` opens the browser, completes Google login against the Cognito user pool with PKCE on `http://localhost:53682/callback`, and stores a refresh token valid for 30 days in the OS keychain (or `~/.config/tunnel/credentials.json`, mode `0600`, with a warning, when no keychain is usable). Only the Owner's verified email receives AWS credentials. `tunnel status` shows the login state, the registry check, the kill switch, the online Tunnels and an HTTPS `HEAD` of the apex.

- Exit code 3 means login is required: no login, or the refresh token expired or was rejected. Run `tunnel login` again.
- "this account is not allowed to use this Tunnel" means a Google account other than the Owner's was refused before any token was issued.
- A port 53682 already in use stops the login with a message; free it and retry.
- A repeating `AccessDeniedException` warning on `iot:AttachPolicy` means the Owner role lacks the attach permission; check the identity stack outputs and the role.

## Serving, names, visitors, allow

- `tunnel <port>` serves `127.0.0.1:<port>` as the directory's name; `--name <n>` or `--random` choose another. A name the Owner already holds is served as it is. A live lease held by another CLI stops the command and prints the seconds left; `--takeover` overwrites that CLI's presence and the old CLI exits naming the cause. Keep this machine's clock in sync: leases compare against it.
- `tunnel names ls`; `tunnel names release <name>` deletes the name and its visitor list (Allow-list entries stay) and refuses a live lease unless `--force`, which also ends the CLI serving it.
- `tunnel allow add|rm|ls <email>` and `tunnel visitors add|rm|ls <email> [--name <n>]`. `visitors add` also adds to the Allow-list. `allow rm` removes the person from the Allow-list and every Tunnel's visitor list in one transaction (above 99 Tunnels, in batches with the Allow-list entry last); if it fails midway, run it again. Removal applies to new requests at once and open streams end within about 30 s; the person's Session cookie stays valid until it expires but opens nothing.

## Kill switch

The CLI cannot clear the kill flag, and there is no CLI command to set it. Engage and resume with the AWS CLI, using the `BridgeFunctionName` and `RegistryTableName` stack outputs. The flag item is `{"pk": {"S": "KILL"}}` (`docs/registry-schema.md`).

Engage:

```
aws lambda put-function-concurrency --function-name <BridgeFunctionName output> --reserved-concurrent-executions 0
aws dynamodb put-item --table-name <RegistryTableName output> --item '{"pk":{"S":"KILL"}}'
```

New requests are throttled at once and strangers are still rejected at the Edge. Open streams see the flag at their next 30 s re-check and end within about 30 s.

Resume (use your configured `bridgeReservedConcurrency` in place of 50):

```
aws dynamodb delete-item --table-name <RegistryTableName output> --key '{"pk":{"S":"KILL"}}'
aws lambda put-function-concurrency --function-name <BridgeFunctionName output> --reserved-concurrent-executions 50
```

Setting concurrency back is what lets requests through; deleting the item is what lets streams stay open. Do both. `deploy-check/run.sh --only kill-switch` exercises this pair and always runs the resume commands afterwards.

## Ingress secret rotation

The bridge Function URL has auth NONE, so the only gate is the `x-tunnel-ingress` header CloudFront adds. The bridge accepts a `current` and a `previous` secret from Secrets Manager. Rotation swaps the pair first, then the CloudFront header, then drops the old one.

`deploy-check/run.sh --only ingress` automates the steps below and verifies them (about 15 minutes; a default run does it without asking, `--fast` leaves it out); use this section as the reference, and to finish by hand when that check is interrupted. Never write an empty `previous`: an empty value would match an empty header. Remove the key instead.

1. Find the secret from the bridge's environment and write the pair without printing either value (needs `jq` and `openssl`):

   ```
   secret_id="$(aws lambda get-function-configuration --function-name <BridgeFunctionName output> --query Environment.Variables.INGRESS_SECRET_ARN --output text)"
   old_current="$(aws secretsmanager get-secret-value --secret-id "$secret_id" --query SecretString --output text | jq -r .current)"
   new_current="$(openssl rand -hex 32)"
   version_id="$(aws secretsmanager put-secret-value --secret-id "$secret_id" --secret-string "$(jq -n --arg c "$new_current" --arg p "$old_current" '{current: $c, previous: $p}')" --query VersionId --output text)"
   ```

2. Wait 5 minutes after writing the pair, so every warm bridge and Auth Lambda has cached it; CloudFront must not send the new value to one that still holds only the old pair. Then redeploy with that version so CloudFormation re-resolves the CloudFront header reference: `npx cdk deploy Tunnel -c ingressSecretVersion="$version_id"` from `infra/`, or set `ingressSecretVersion` in `deploy.config.json`. Until the deploy finishes CloudFront still sends the old value, which is now `previous`, so Visitors see no outage.
3. The bridge caches the secret pair for up to 5 minutes, so a rotated-out secret stays valid for that long after you remove it.
4. Once step 2 has finished and the cache has expired, drop `previous`:

   ```
   aws secretsmanager put-secret-value --secret-id "$secret_id" --secret-string "$(aws secretsmanager get-secret-value --secret-id "$secret_id" --query SecretString --output text | jq -c 'del(.previous)')"
   ```

5. Verify with `deploy-check/run.sh --only ingress` (a direct request to the Function URL without the header is refused) and one Visitor request.

Unverified until the first deploy: whether CloudFormation accepts the Secrets Manager dynamic reference in a CloudFront origin header. The fallback is in [deploy.md](deploy.md#bridge-ingress).

## Revoking Sessions

- `tunnel revoke --rotate` is the routine rotation: `previous := current`, `current := new`. Nobody is logged out.
- `tunnel revoke --all` replaces both signing keys and logs everyone out, Visitors and Owner alike.

Both write the CloudFront KeyValueStore in one `UpdateKeys` call. Propagation is not instant: the edge learns the new keys eventually (measure the delay on your first deploy, see the checklist) and the Auth Lambda caches keys for up to 60 s. Allow a few minutes before treating a revoked cookie as dead, and confirm by replaying an old Session cookie: it should be sent to login. A Session minted just before the change by the old key is refused once the edge catches up. `deploy-check/run.sh` measures this: `first-deploy.revoke-all-propagation` records the seconds between `tunnel revoke --all` returning and the edge refusing an old Session.

## Concurrency check

Reserving 50 for the bridge needs at least 150 unreserved account concurrency (AWS keeps 100 unreserved).

```
aws lambda get-account-settings --query 'AccountLimit.UnreservedConcurrentExecutions'
```

Below 150, request an increase in Service Quotas (Lambda, "Concurrent executions") or lower `bridgeReservedConcurrency`. New accounts can start well below 1000.

## Logs

Bridge logs go to the bridge function's log group (14 days retention): one JSON line per stream with `requestId`, `tunnel`, `visitor`, `status`, `bytes`, `framesLost`, `duplicatesDropped`, `closeReason` and `durationMs`, plus `coldStart` and the setup phases in ms (`secretsMs`, `registryMs`, `connectMs`, `subscribeMs`, `publishMs`, `firstFrameMs`; a phase the request never reached is absent; `secretsMs` runs before `durationMs` starts, and the pages bucket is read once while each new environment initialises, ahead of any request). Save these in CloudWatch Logs Insights against that group:

```
# Slowest and failing streams
fields @timestamp, requestId, tunnel, visitor, status, closeReason, durationMs
| filter event = "stream" and (status >= 500 or framesLost > 0)
| sort @timestamp desc
| limit 50
```

```
# One request by the id on the page or in the CLI line
fields @timestamp, tunnel, visitor, status, bytes, framesLost, closeReason
| filter requestId = "<request id>"
```

```
# Why streams ended, last day
filter event = "stream"
| stats count() by closeReason
| sort count() desc
```

```
# Traffic per Tunnel and Visitor
filter event = "stream"
| stats count() as requests, sum(bytes) as bytes by tunnel, visitor
| sort requests desc
```

CloudFront standard logging v2 goes to the log bucket (30 day lifecycle) with timestamp, host, method, URI stem, status, bytes, edge result type, time taken and the edge request id. It never has a query string, `Referer`, `Cookie` or `User-Agent`, and neither does any Lambda log, because the Grant rides in a query string. The URI stem is logged, so an Origin must not put secrets in paths.

## Alarms and the SNS confirmation

CDK creates alarms for bridge throttles and bridge errors, and the Budget (default $20, alerts at 50% and 100%), all publishing to one SNS topic whose email subscription is the `budgetRecipient`. The subscription does nothing until confirmed:

1. Open the "AWS Notification - Subscription Confirmation" email and follow the link.
2. Check: `aws sns list-subscriptions-by-topic --topic-arn <AlarmTopicArn output>` must show a real `SubscriptionArn`, not `PendingConfirmation`.
3. Alarms and Budgets take no automatic action. A throttle alarm means the reserved concurrency ran out; an error alarm means read the bridge log (an aborted response, such as a CLI error mid-body, does not count; a crash does. The bridge error alarm subtracts a log-derived count of aborts from Lambda's `Errors` over 10 minutes; if the two land in different 10-minute buckets, an abort can still page once, so read the log before assuming a crash. The log pattern for aborts is checked against a real bridge log line only after the first deploy); a budget alert means consider the [kill switch](#kill-switch).

## Teardown and retained resources

All three stacks have termination protection, the registry table has deletion protection, and the table, the user pool and the pages bucket are retained when the stack is deleted.

1. Stop every CLI and run `tunnel names ls` to see what is claimed.
2. Disable protection on each: `aws cloudformation update-termination-protection --no-enable-termination-protection --stack-name <stack>` for `Tunnel` (home region), `TunnelEdgeLogs` and `TunnelEdgeCert` (both `us-east-1`, so add `--region us-east-1`).
3. `npx cdk destroy --all` from `infra/`; CDK removes them in reverse order (`TunnelEdgeLogs`, `Tunnel`, `TunnelEdgeCert`). The NS delegation record leaves the parent zone with the stack.
4. Retained by design, delete by hand when you are sure: the registry table (turn off deletion protection first; point-in-time recovery backups go with it), the Cognito user pool, the pages bucket, the access-log bucket from `TunnelEdgeLogs` (its 30-day lifecycle rule keeps expiring objects, so it empties itself; delete the bucket when it is empty) and the `tunnel/google-oauth` secret. A retained table and user pool cost almost nothing; deleting the table loses every claim and Allow-list entry.
5. Remove the Google OAuth client and `~/.config/tunnel/` if you will not return.
