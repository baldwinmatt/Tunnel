# Release checklist

Run by hand before each release against your own deployed stack (spec section 10, layer 4). v1 does not ship with a deployed check failed and unresolved. Procedures are in [runbooks.md](runbooks.md); the scripted checks and capacity gate are in [deploy-check/README.md](../deploy-check/README.md).

Fill the tables in a copy of this file kept outside the repository (or in the release report) rather than committing results that name your domain.

## 1. Scripted checks

1. `deploy-check/run.sh`. It runs every scripted check unattended (add `--fast` to leave out the 880 s cut, the streamed over-cap case, the 15 minute ingress secret rotation and the capacity gate). Run without `--fast` for a release. Checks that change the stack (kill switch, rotation, `names release --force`, throttling, `tunnel revoke`) run without asking and restore what they changed.
2. If any check FAILs the run stops before the manual checks. Fix it and run again. Attach `deploy-check/results/<timestamp>.md`: every FAIL is resolved or recorded as a docs limit and every SKIP has a reason you accept (a SKIP means a prerequisite such as `SIGNING_KEY_STORE_ARN` was missing, so that part was not covered).
3. The capacity gate runs as the last scripted check and writes `deploy-check/results/capacity-<timestamp>.md`; a failed scenario sends you down the on-failure ladder it prints. `deploy-check/capacity.sh` runs it alone.
4. Only when all of that passed, `run.sh` asks the manual checks (sections 2 and 3) together at the end. Without a terminal they are left MANUAL and the script says so.

## 2. Browser fidelity

With the CLI serving the fixture (`deploy-check/run.sh --only manual` starts it, or run `node --no-warnings --experimental-transform-types deploy-check/fixture/origin.ts 18080 A` and `tunnel 18080 --name <TUNNEL_NAME>`), open `https://<TUNNEL_NAME>.<TUNNEL_DOMAIN>/` signed in and work down the page. Duplicate and ordered headers and multiple `Set-Cookie` are recorded as observed, not pass/fail; add any limit to the docs.

| Row | Expect | Observed | Pass |
|---|---|---|---|
| Form post | JSON naming POST and 13 bytes | | |
| Multipart upload, small file | JSON, bytes slightly over the file size | | |
| Multipart upload, 4 MB | 200 | | |
| Multipart upload, over 4 MB | 413 | | |
| Redirect | address bar ends on `/echo?redirected=1` | | |
| Multiple `Set-Cookie` | `plain` and `second` stored; `scoped` and `__Host-tunnel-evil` absent | | |
| Duplicate response header `x-dup` | one, two (as one comma-joined value or two lines) | | |
| Header order `x-order-a/b/c` | a, b, c | | |
| `Content-Encoding: gzip` | text `gzip-ok` rendered | | |
| SSE, five events | one a second, then the page ends | | |
| Offline | stop the CLI: the Not Active page, the same for an unclaimed name | | |

## 3. Manual steps no script can do

`run.sh` prints these together after the scripted checks pass (`deploy-check/checks/manual.ts`). Everything else that was here, the replayed, wrong-host and missing-nonce Grants, cookie tossing against a sibling host, throttling, and an interrupted `allow rm`, is scripted now.

| Step | Result |
|---|---|
| Google login from a private window reaches the Tunnel; `tunnel login` completes in the browser | |
| An unlisted Google account sees only the generic page, and `tunnel login` with it is refused | |
| Keyring on headless Ubuntu: with no secret service, `tunnel login` warns once and writes `~/.config/tunnel/credentials.json` with mode 600 | |
| Real 23 h refresh: a CLI left running 24 hours reconnects between 23 h and 23.5 h at an idle moment and a Visitor request works afterwards | |

## 4. First-deploy items

These cannot be checked offline. `deploy-check/run.sh` asserts the ones marked Scripted; tick those from its matrix, and the rest by hand, on the first deploy and again after any change to the area. A Google login in the browser stays manual (section 3).

| Item | How to confirm | Result |
|---|---|---|
| Cognito Pre Token Generation V1_0 trigger works on the user pool's feature plan | Scripted: `first-deploy.pre-token-trigger` (attached, refuses a non-Owner and `email_verified=false`, admits the Owner, with synthetic events). By hand: `aws cognito-idp describe-user-pool --user-pool-id <UserPoolId output> --query UserPool.LambdaConfig` lists it; Owner `tunnel login` works; another Google account gets "this account is not allowed" and no token | |
| Cognito accepts `http://localhost:53682/callback` | `tunnel login` completes in the browser | |
| `iot:AttachPolicy` with Resource `*` works | Scripted: `first-deploy.iot-policy-attached`. By hand: after login `tunnel <port>` attaches `TunnelCliPolicy` (`aws iot list-targets-for-policy --policy-name TunnelCliPolicy`) and IoT connects; no repeating `AccessDeniedException` warning | |
| Secrets Manager dynamic references resolve (CloudFront origin headers for the bridge and Auth origins, Google provider details) | the stack deploys; `deploy-check` baseline and `ingress.no-secret` pass. Do not print the distribution config: it contains the header value | |
| `cf.kvs()` binding and `require("crypto"/"cloudfront"/"buffer")` in cloudfront-js 2.0 | a request with a valid Session returns 200 (a broken Function answers 503, fail closed); optionally run `aws cloudfront test-function` with a stub event | |
| Query string encoding in the redirect | Scripted: `first-deploy.redirect-query-encoding`. Otherwise: the [deploy.md](deploy.md#edge-function-and-signing-keys) check on `/?a=%26&b=%23&c=%3D&d=%2B&e=%20&f=+&debug` | |
| KeyValueStore propagation delay | Scripted: `first-deploy.revoke-all-propagation` records the seconds; note them with the Auth Lambda's 60 s key cache. Otherwise: `tunnel revoke --all`, then replay an old Session cookie every 5 s until it is sent to login; record the seconds and the Auth Lambda's 60 s key cache | |
| `signature-v4a` bundled into the seeding Lambda | the first deploy's custom resource succeeds; `tunnel revoke --rotate` succeeds | |
| `UpdateKeys` over SigV4A with the Owner role's credentials; a stale `IfMatch` is answered with a `ValidationException` ("Pre-Condition failed") that the CLI treats as a conflict; the ETag from `DescribeKeyValueStore` is accepted | Scripted: `first-deploy.revoke-rotate-concurrent`. Otherwise: run `tunnel revoke --rotate` in two terminals at once; one succeeds and the other retries or reports the conflict | |
| `TransactWriteItems`: 100-item limit and IAM | Scripted: `authz-changes.allow-rm-several-tunnels`. Otherwise: `tunnel allow rm` of an email on several Tunnels works with the login credentials, not an admin profile | |
| Keyring on headless Ubuntu | Manual (section 3): with no secret service, `tunnel login` warns once and writes `~/.config/tunnel/credentials.json` with mode 600 | |
| Identity-pool negative tests | a non-Owner Google account gets no CLI-client token; a web-client ID token is refused by the identity pool; the Owner's refresh still works; `email_verified=false` is refused; an SSM read failure fails closed | |
| Real IoT CONNECT | the CLI comes online; the `iot-codecs` check passes; a client id outside the policy is refused | |
| Lambda concurrency at least 150 unreserved before the bridge's reservation | Scripted: `first-deploy.account-concurrency` (unreserved now plus `BRIDGE_RESERVED_CONCURRENCY`, since a deployed stack has the reservation deducted already). Otherwise: `aws lambda get-account-settings --query 'AccountLimit.UnreservedConcurrentExecutions'` and add the bridge's reservation | |
| CloudFront standard logging v2 delivers | Scripted: `first-deploy.access-logs-delivered` (waits up to 15 minutes for the first object, then checks the field list and the URI stem). Otherwise: log objects appear in the log bucket within about 15 minutes with only the listed fields; `logs.cloudfront` passes | |
| SNS email confirmation | Scripted: `first-deploy.alarm-subscription`. Otherwise: the confirmation link was followed; `aws sns list-subscriptions-by-topic --topic-arn <AlarmTopicArn output>` shows no `PendingConfirmation` | |
| Budgets | Scripted: `first-deploy.budget-alerts`. Otherwise: `aws budgets describe-budgets --account-id <account-id>` shows the monthly budget with 50% and 100% alerts | |
| IoT presence event shape | Scripted: `first-deploy.lifecycle-rule-enabled`. By hand: after `kill -9` of a CLI the lifecycle rule clears presence within the lease; the rule is enabled (`aws iot get-topic-rule`); a stale disconnect leaves a newer generation | |
| Real 23 h refresh | Manual (section 3): leave a CLI running 24 hours; it reconnects between 23 h and 23.5 h at an idle moment and a Visitor request works afterwards | |
| Function URL streaming: write drains, keepalive passes through unbuffered, a departing Visitor may fire `close` (best effort: the Origin request stops and the slot frees within the 120 s idle ceiling plus margin either way) | Scripted: `baseline.sse`, `streams.quiet-sse`, `streams.tab-close` and `streams.slow-viewer` pass | |
| `HEAD https://<TUNNEL_DOMAIN>/` result that `tunnel status` expects | Scripted: `first-deploy.cli-status`. Otherwise: `tunnel status` shows the stack reachable | |
| CloudFront normalisation of `//` and `..` before behaviour match | Scripted: `first-deploy.path-normalisation` (odd paths without a Session never reach the Origin). Otherwise: `curl -s -o /dev/null -w '%{http_code}\n' --path-as-is 'https://<TUNNEL_DOMAIN>//_tunnel/grant'` and a `..` variant never reach the bridge | |

## 5. Sign-off

Release is ready when: section 1 has no unresolved FAIL, the capacity gate passes at the launch cap, every row of sections 2 to 4 is ticked or its limit is written into the docs, and the kill switch was engaged and resumed on this build.
