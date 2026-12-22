# Release checklist

Run by hand before each release against your own deployed stack (spec section 10, layer 4). v1 does not ship with a deployed check failed and unresolved. Procedures are in [runbooks.md](runbooks.md); the scripted checks and capacity gate are in [deploy-check/README.md](../deploy-check/README.md).

Fill the tables in a copy of this file kept outside the repository (or in the release report) rather than committing results that name your domain.

## 1. Scripted checks

1. `deploy-check/run.sh` (add `--slow` for the 880 s cut, the 180 MB stream and the 15 minute ingress secret rotation, which redeploys the stack and asks first). Answer each MANUAL prompt.
2. Attach `deploy-check/results/<timestamp>.md`. Every FAIL is resolved or recorded as a docs limit; every SKIP has a reason you accept; every MANUAL is answered.
3. `deploy-check/capacity.sh`. Attach `deploy-check/results/capacity-<timestamp>.md`. A failed scenario sends you down the on-failure ladder it prints.

## 2. Browser fidelity

With the CLI serving the fixture (`deploy-check/run.sh --only browser-fidelity` starts it, or run `node --no-warnings --experimental-transform-types deploy-check/fixture/origin.ts 18080 A` and `tunnel 18080 --name <TUNNEL_NAME>`), open `https://<TUNNEL_NAME>.<TUNNEL_DOMAIN>/` signed in and work down the page. Duplicate and ordered headers and multiple `Set-Cookie` are recorded as observed, not pass/fail; add any limit to the docs.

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

| Step | Result |
|---|---|
| Google login from a private window reaches the Tunnel; an unlisted Google account sees only the generic page | |
| Replayed Grant, wrong-host Grant and missing nonce are rejected (`deploy-check` prints the steps) | |
| Cookie tossing against a sibling host has no effect | |
| Throttling: the Visitor sees AWS's native error; record its status and body | |
| An interrupted `allow rm` (stop it midway, run it again) completes | |

## 4. First-deploy items

These cannot be checked offline. Tick each on the first deploy and again after any change to the area.

| Item | How to confirm | Result |
|---|---|---|
| Cognito Pre Token Generation V1_0 trigger works on the user pool's feature plan | `aws cognito-idp describe-user-pool --user-pool-id <UserPoolId output> --query UserPool.LambdaConfig` lists it; Owner `tunnel login` works; another Google account gets "this account is not allowed" and no token | |
| Cognito accepts `http://localhost:53682/callback` | `tunnel login` completes in the browser | |
| `iot:AttachPolicy` with Resource `*` works | after login `tunnel <port>` attaches `TunnelCliPolicy` (`aws iot list-targets-for-policy --policy-name TunnelCliPolicy`) and IoT connects; no repeating `AccessDeniedException` warning | |
| Secrets Manager dynamic references resolve (CloudFront origin headers for the bridge and Auth origins, Google provider details) | the stack deploys; `deploy-check` baseline and `ingress.no-secret` pass. Do not print the distribution config: it contains the header value | |
| `cf.kvs()` binding and `require("crypto"/"cloudfront"/"buffer")` in cloudfront-js 2.0 | a request with a valid Session returns 200 (a broken Function answers 503, fail closed); optionally run `aws cloudfront test-function` with a stub event | |
| Query string encoding in the redirect | the README "Edge Function and signing keys" check on `/?a=%26&b=%23&c=%3D&d=%2B&e=%20&f=+&debug` | |
| KeyValueStore propagation delay | `tunnel revoke --all`, then replay an old Session cookie every 5 s until it is sent to login; record the seconds and the Auth Lambda's 60 s key cache | |
| `signature-v4a` bundled into the seeding Lambda | the first deploy's custom resource succeeds; `tunnel revoke --rotate` succeeds | |
| `UpdateKeys` over SigV4A with the Owner role's credentials; a stale `IfMatch` surfaces as a conflict; the ETag from `DescribeKeyValueStore` is accepted | run `tunnel revoke --rotate` in two terminals at once; one succeeds and the other retries or reports the conflict | |
| `TransactWriteItems`: 100-item limit and IAM | `tunnel allow rm` of an email on several Tunnels works with the login credentials, not an admin profile | |
| Keyring on headless Ubuntu | with no secret service, `tunnel login` warns once and writes `~/.config/tunnel/credentials.json` with mode 600 | |
| Identity-pool negative tests | a non-Owner Google account gets no CLI-client token; a web-client ID token is refused by the identity pool; the Owner's refresh still works; `email_verified=false` is refused; an SSM read failure fails closed | |
| Real IoT CONNECT | the CLI comes online; the `iot-codecs` check passes; a client id outside the policy is refused | |
| Lambda concurrency at least 150 unreserved | `aws lambda get-account-settings --query 'AccountLimit.UnreservedConcurrentExecutions'` | |
| CloudFront standard logging v2 delivers | log objects appear in the log bucket within about 15 minutes with only the listed fields; `logs.cloudfront` passes | |
| SNS email confirmation | the confirmation link was followed; `aws sns list-subscriptions-by-topic --topic-arn <AlarmTopicArn output>` shows no `PendingConfirmation` | |
| Budgets | `aws budgets describe-budgets --account-id <account-id>` shows the monthly budget with 50% and 100% alerts | |
| IoT presence event shape | after `kill -9` of a CLI the lifecycle rule clears presence within the lease; the rule is enabled (`aws iot get-topic-rule`); a stale disconnect leaves a newer generation | |
| Real 23 h refresh | leave a CLI running 24 hours; it reconnects between 23 h and 23.5 h at an idle moment and a Visitor request works afterwards | |
| Function URL streaming: write drains, keepalive passes through unbuffered, a departing Visitor fires `close` | `baseline.sse`, `streams.quiet-sse`, `streams.tab-close` and `streams.slow-viewer` pass | |
| `HEAD https://<TUNNEL_DOMAIN>/` result that `tunnel status` expects | `tunnel status` shows the stack reachable | |
| CloudFront normalisation of `//` and `..` before behaviour match | `curl -s -o /dev/null -w '%{http_code}\n' --path-as-is 'https://<TUNNEL_DOMAIN>//_tunnel/grant'` and a `..` variant never reach the bridge | |

## 5. Sign-off

Release is ready when: section 1 has no unresolved FAIL, the capacity gate passes at the launch cap, every row of sections 2 to 4 is ticked or its limit is written into the docs, and the kill switch was engaged and resumed on this build.
