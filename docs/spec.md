# Tunnel: build spec

A personal authenticated tunnel on AWS. A Rust CLI serves a local Origin as a named Tunnel; allow-listed, signed-in Visitors reach it over the internet. Infrastructure is AWS CDK (TypeScript). Vocabulary is in `GLOSSARY.md`.

This spec is self-contained and build-ready. Where a later decision refined an earlier one, only the final answer is stated. The decision tickets and research under `.scratch/tunnel/` are the evidence (see [Appendix](#13-appendix-sources)). Behaviour that only a deployed run can confirm is listed in [section 10](#10-release-gate), and the build is not done until those checks pass.

**Personal values** (parent domain, parent zone name, home region, Owner email, budget recipient) are CDK parameters supplied at deploy time and never committed. This spec and the repo refer to them as `<parent-domain>`, `<home-region>` and so on.

## 1. Goal, scope and non-goals

**Goal.** One Owner runs `tunnel <port>` and an Origin on `127.0.0.1:<port>` becomes reachable at `https://<name>.t.<parent-domain>` for signed-in Visitors only, at near-zero idle cost.

**In v1**
- HTTP and HTTPS to Visitors, plus SSE. Origin side is plain HTTP.
- One Owner, an Allow-list of Visitors, and a per-Tunnel visitor list.
- macOS and Ubuntu CLI, foreground only.
- Request bodies up to 4 MB, enough for forms and JSON. Responses are streamed up to 10 MB, best effort.

**Not in v1** (see [Beyond v1](#12-beyond-v1))
- Visitor-side WebSocket (returns 501).
- Request bodies over 4 MB (large uploads).
- Non-browser callers such as webhooks and token-bearing scripts.
- Optional per-project `tunnel.toml`.
- Per-Visitor session revocation, WAF, request inspector, response caching.

**Out of scope for this product**
- Multi-tenant SaaS (billing, quotas, abuse handling for strangers).
- Raw TCP/UDP tunnelling.
- End-to-end encryption from the Visitor's browser to the laptop; TLS terminates in the Owner's AWS account.
- Windows and other platforms.

**Priorities, in order.** Near-zero idle cost; correctness of the protocol under loss and reorder; simplicity. Stream drops are a degradation, not a failure. A single point of failure is acceptable. Origins on different Names are not trusted with each other.

## 2. Architecture overview

```
Visitor browser
   │ HTTPS  <name>.t.<parent-domain>
   ▼
CloudFront "Tunnel" distribution ── viewer-request Function: verify Session cookie,
   │                                 cross-origin check, set X-Tunnel-User
   │ Function URL, auth NONE + secret origin header
   ▼
Bridge Lambda (Node, response-streaming)
   │ DynamoDB reads (visitor list, connection generation, kill flag), then
   │ MQTT over SigV4 websocket
   ▼
AWS IoT Core ── topics t/v1/{name}/g/{gen}/req, t/v1/{name}/s/{stream_id}
   ▲
   │ MQTT over SigV4 websocket
Tunnel CLI (Rust) ── plain HTTP ──▶ Origin on 127.0.0.1:<port>

Tunnel distribution also routes /_tunnel/grant and /_tunnel/logout to the Auth Lambda and
host-decidable pages to the S3 pages bucket.
CloudFront "Auth" distribution (auth.t.<parent-domain>) ── Auth Lambda ── Cognito + Google
```

**Transport decision.** Serverless-first: the CLI is an MQTT client of IoT Core and each Visitor request runs one bridge Lambda invocation. A small always-on Relay (up to about $10 a month) is the documented fallback if the deployed capacity checks cannot pass at the floor cap even with sharding. Nothing in v1 is shaped around a Relay beyond the transport-independent frame definition and the `Transport` seam.

**Why this shape (measured in the prototype)**
- IoT Core QoS 1 delivers out of order; exceeding about 100 publishes/s per connection silently drops frames. The protocol therefore sequences frames, coalesces, paces and detects loss.
- One Lambda invocation is held open per streaming Visitor request, so Lambda duration is the cost driver: about $0.008 to $0.03 per open-stream hour depending on memory. Idle cost is zero.
- Lambda caps a response at 900 s, so long streams are cut cleanly at about 880 s and clients reconnect. An abandoned or idle stream is freed sooner, by the 120 s idle ceiling.
- Time to first byte is about 1.7 s cold. A warm invocation reuses the execution environment's MQTT connection and so avoids the 0.6 to 0.9 s connect; the prototype measured about 190 to 440 ms, which is not yet measured on the deployed bridge. SSE event latency p50 is about 125 to 180 ms.
- Origin Access Control rejects every POST and PUT body, so the bridge is a Function URL with auth NONE and a secret header from CloudFront (prototype `prototype/browser-http-ingress`).

## 3. Components

### 3.1 CLI (`crates/`)

Cargo workspace of three crates:
- `loopback-pkce`: provider-agnostic loopback PKCE login. Endpoints, client id, fixed callback port and scopes in; tokens out. Takes the HTTP client as a dependency. Unpublished.
- `tunnel-proto`: frame types, CBOR heads, seq and ack logic, the send scheduler with pacing, and the stream and upload caps. No I/O, so it is deterministic to test.
- `tunnel-cli`: the binary. Commands, config, AWS and MQTT glue, Origin client, reconnect and lease logic.

One seam: a `Transport` trait in `tunnel-cli` (publish, subscribe, incoming messages, connection-lost). MQTT is the only v1 implementation; an in-memory fake backs tests. No other abstraction until a second real binding exists.

**Pinned crates** (a wrong choice would break an earlier decision)

| Concern | Choice |
|---|---|
| MQTT | `rumqttc` (MQTT 3.1.1 over websocket), URL presigned by `aws-sigv4` on every connect |
| Origin HTTP client | `hyper` 1.x with `hyper-util` client, plain HTTP only |
| Credential storage | `keyring`, falling back to a `0600` file at `~/.config/tunnel/credentials.json` with a one-time warning |

**Defaults the build may swap:** official AWS SDK crates with a custom Cognito credentials provider (not a named profile); hand-rolled PKCE on `sha2`, `rand` and a minimal `hyper` listener; CBOR via `ciborium` or `minicbor`; `thiserror` in libraries, `anyhow` in the binary; `tracing` for diagnostics, separate from the plain request log on stdout; `clap` derive, `serde` with `toml`, `directories`; the `open` crate to launch the browser (the URL is also printed).

**Concurrency.** Tokio with message passing, no shared locks.
- One connection task owns the MQTT client and the scheduler. It never blocks on a stream.
- One task per stream owns its Origin request, seq counters and timers; incoming frames are routed by `stream_id`.
- A supervisor owns the reconnect state machine (connecting, online, reconnecting), credential refresh, and the proactive reconnect; it cancels all stream tasks on connection loss.
- Queues are bounded: 8 frames per stream and 128 on the shared inbound path. On overflow the CLI fails only the offending stream with `ERROR busy` and `CANCEL`, and warns. Download and request-read backpressure comes from withholding `ACK`s. A stream stalled past the 45 s lease ends through normal lease handling.

**Admission.** The CLI is the only admission authority. The launch cap is **8** concurrent streams and **2** concurrent uploads (a request body over one frame, about 100 KB); both are constants in `tunnel-proto`, raised only after the deployed capacity check shows headroom. Two slots are reserved for short requests: a stream is *long* if its request has `Accept: text/event-stream` or once it is older than 15 s, and an SSE request is admitted only while fewer than 6 long streams are open. Everything else is admitted up to 8 total. Rejection is immediate, before any buffering, with `ERROR busy`. Nothing is evicted.

**Origin side.** `tunnel <port>` means plain HTTP to `127.0.0.1:<port>`, retrying `::1` on connection refused. The Visitor's `Host` passes through and `X-Forwarded-Host` is set to the same value. The client never decompresses. Header fidelity is bounded by the Function URL event, which delivers request headers as a map: duplicate request headers are expected to arrive comma-joined and original order is not available. The CLI preserves what it receives and does not merge or reorder it. The deployed fidelity check records the actual behaviour in both directions, notably multiple `Set-Cookie`.

**Credential failures on reconnect.** A network failure retries with backoff. A rejected refresh token stops retrying, prints "run `tunnel login`" and exits non-zero. A running Tunnel needs no new credentials until it reconnects.

### 3.2 Edge (CloudFront)

Two distributions:
- **Tunnel distribution**: alternate names `*.t.<parent-domain>` and `t.<parent-domain>`. Origins: the bridge Function URL, the Auth Lambda (paths `/_tunnel/grant` and `/_tunnel/logout` only), and the S3 pages bucket. Caching is disabled (managed `CachingDisabled` policy, error-caching TTL 0). The origin response timeout is set explicitly to 60 s.
- **Auth distribution**: alternate name `auth.t.<parent-domain>`; the Auth Lambda is the origin. Separate so the Tunnel Function needs no login-host special case.

Both: HTTP redirects to HTTPS, minimum TLS 1.2, HTTP/2 and HTTP/3 on.

**Bridge ingress.** The bridge's Function URL has auth NONE. CloudFront adds a secret origin header and the bridge rejects any request without it, so Visitors cannot bypass the Edge, and the bridge trusts `X-Tunnel-User` on that basis. The bridge accepts two secrets, current and previous, from Secrets Manager. Rotation is an Owner runbook step: deploy the pair, swap the CloudFront origin header, drop the old secret at the next rotation. No automatic schedule.

**Viewer-request Function.** On every request:
1. **Cookie check.** Verify the HMAC-signed `__Host-tunnel-session` cookie, so strangers are rejected before any Lambda or MQTT work. The payload is `email, host, exp`; a cookie whose `host` differs from the request host is rejected. The HMAC key is in a CloudFront KeyValueStore with current and previous slots so rotation does not log everyone out. The exact paths `/_tunnel/grant` and `/_tunnel/logout` skip this check.
2. **Cross-origin check.** A state-changing request (not GET, HEAD or OPTIONS) is rejected when `Sec-Fetch-Site` is `cross-site` or `same-site`, or when `Origin` does not match the request host. Requests carrying neither header pass. `same-site` covers sibling Tunnels. There is no per-Tunnel exception in v1.
3. **Identity toward the Origin.** Strip the Session and nonce cookies from the `Cookie` header and set `X-Tunnel-User: <email>`, always overwriting any inbound value.
4. **Expired or missing Session.** Browser navigations (`Sec-Fetch-Mode: navigate`, or `Accept` including `text/html`) get a short-lived `__Host-tunnel-nonce` cookie and a redirect to the login host carrying a hash of the nonce. Everything else gets 401 with a small JSON body.

**Edge errors.** There is no viewer-response Function and no CloudFront custom error response. CloudFront does not run viewer-response functions when the origin returns 400 or higher, so a rewrite could not normalize error statuses anyway. Application errors are therefore explicit and come from the bridge: an Origin's own 429, 502 and 503, the "busy" page and the bridge's own 504 pass through unchanged. Infrastructure errors (Lambda throttling, a crash, CloudFront's own 502 and 504) reach the Visitor as AWS's native error response, which is accepted for v1 and checked under throttling.

**Static pages** (private S3 bucket with OAC, filled by `BucketDeployment` from `pages/`)
- The Edge serves from S3 directly where the Function can decide from the host alone: the apex, reserved names, the `auth` host's error pages, and the shared `/_tunnel/assets/*` path.
- The bridge returns the registry-dependent pages itself, with the right status: "not active" (404), "busy, try again shortly" (503 with `Retry-After: 2`), Origin timeout (504), "update your CLI" (503). It reads each page from the bucket once per cold start and caches it in memory.
- Wording is deliberately non-revealing. "Offline", "unclaimed", "reserved", "apex", "connecting", "Origin down" and "not on this Tunnel's visitor list" all return the same 404 "Not Active" page, so a signed-in Visitor cannot tell which Tunnel names exist. Unauthenticated requests redirect to login.

### 3.3 Bridge Lambda (`lambdas/`)

Node (streaming responses are Node-only), bundled by `NodejsFunction`/esbuild, sharing an npm workspace with `infra/`. One invocation per Visitor request.

Per request:
1. Reject any request without a current or previous secret origin header.
2. Generate a request id; send it to the Origin as `X-Tunnel-Request-Id`.
3. Strongly consistent `BatchGetItem` of the Tunnel item and the kill flag (a set kill flag returns the Not Active page first): visitor list (the Owner always passes), state, generation and supported protocol version. No caching, so removal is seen as soon as the update commits. Unclaimed, `connecting` or offline returns the "Not Active" page; a protocol version the bridge does not speak returns the "update your CLI" page.
4. Reject request bodies over 4 MB with 413 before touching MQTT. The cap is below Lambda's 6 MB invocation limit because the event body is base64-encoded.
5. Generate a `stream_id`, subscribe to `t/v1/{name}/s/{stream_id}`, then publish `REQ_HEAD` and body `DATA` to `t/v1/{name}/g/{gen}/req`.
6. Wait up to 3 s for the CLI's `ACK` or `ERROR`. No `ACK` sends `CANCEL` and returns the "Not Active" 504. A CLI `ERROR` maps to its status and page.
7. Reassemble response frames by seq and stream them to the Visitor. The `ACK` is sent only after bytes drain to the response stream.
8. While the stream is open, re-read the Tunnel item and the kill flag every 30 s (one strongly consistent `BatchGetItem`). Send `CANCEL` and close the stream if the Visitor was removed, the Tunnel was released, the generation changed, or the kill flag is set.
9. Deadlines: 50 s from request start to `RES_HEAD`, after which the bridge returns its own 504; 30 s for a request body to complete; 2 s for a missing seq; 45 s of silence; 120 s without `DATA` after the head (the idle ceiling, below).
10. At about 880 s send `CANCEL` and end the response cleanly. A non-SSE response that outlasts the cap is truncated. The bridge never rewrites bodies except for the SSE keepalive, so Origins should honour `Last-Event-ID`.

**Response failures.** A failure before `RES_HEAD` returns a specific bridge error page; an Origin's own 5xx passes through untouched. Content frames that arrive before the head are held for the 2 s gap timeout. A failure after headers commit (silence, idle ceiling, lost frame, Origin death, size limit, and a write blocked for 30 s) aborts the response by failing the invocation: the handler throws once the bridge has finished, and the runtime ends the response with an error trailer. The runtime's stream is never destroyed, because that crashes the execution environment. A Visitor who already left is not reported. The platform may still show a truncated transfer to the Visitor as a clean end, so a failed transfer is best effort. Only the 880 s cut ends cleanly.

**Idle ceiling.** A started response with no `DATA` from the CLI for 120 s is aborted and the CLI is sent `CANCEL`. `PING`, `ACK` and the bridge's own SSE keepalive do not count, since they continue while an Origin request stays open. This bounds a quiet abandoned stream (tab closed, stalled viewer, quiet SSE) to 120 s of Lambda time instead of 880 s. Lambda does not tell the bridge that a Visitor left, so tab close, mid-body interruption and slow viewer are best effort; the ceiling is the backstop. A chatty abandoned stream, one whose Origin keeps sending `DATA`, is not stopped by the ceiling and is bounded only by the 880 s cut, because Lambda gives no disconnect signal. Origins of quiet event streams should send an event at least every 120 s or accept a reconnect.

**Response size.** Function URLs truncate a streamed response silently past their quota, so long downloads are best effort and there is no retransmit. A response that declares a length over 10 MB gets an error page before headers commit; a streamed one is aborted at 10 MB. The cap is low because the IoT broker drops about one delivery per tens of MB, which truncates the transfer.

**SSE.** For `text/event-stream` only, the bridge writes `: keepalive\n\n` after 15 s with no body bytes, and only when the last bytes ended on a blank-line boundary or none were sent. The same write is the disconnect probe: a write error or response `close` makes the bridge send `CANCEL`, and the CLI aborts the Origin request (the 45 s `ACK` lease is the backstop). Non-SSE streams notice a departed Visitor only on the next body write, and before headers commit they run out their deadline; both are documented.

**Slow viewers.** A write blocked for 30 s with no drain aborts the stream (hard abort after headers) and sends `CANCEL`. SSE streams are exempt while the keepalive write succeeds. A write completes when the runtime takes the chunk, not when the Visitor reads it, so this rule rarely fires and a stalled Visitor is not reliably noticed: the Origin transfer finishes, bounded by the response cap, the idle ceiling for quiet streams, and the 880 s clean cut.

**Response cookies.** The bridge drops Origin `Set-Cookie` headers that carry a `Domain` attribute or a name starting `__Host-tunnel`. Other Origin cookies pass through, host-only.

Memory 128 to 256 MB is expected to suffice (prototype peak 115 MB). Reserved concurrency is a CDK parameter defaulting to 50, a coarse backstop since one CLI can never use more than 8 streams.

### 3.4 Auth

**Login host** `auth.t.<parent-domain>`, served by the Auth Lambda. Cognito callbacks need an exact URL match, so login is one fixed host.
- Authorization code with PKCE and a random `state` bound to a short-lived cookie. The login host keeps its own host-only session.
- `/logout` clears the login-host session. A Tunnel host's Session is cleared by `GET /_tunnel/logout` on that host, routed to the Auth Lambda like `/_tunnel/grant` (the Edge function skips its cookie check for that exact path); the login-host `/logout` redirects there for the host the Visitor came from. Other hosts expire naturally; `tunnel revoke --all` is the global logout.
- Identity provider: Google only, verified email required. The Allow-list is enforced by this Lambda, not by Cognito: it issues a Grant only if the verified email is on the Allow-list (DynamoDB) or is the Owner's.
- `auth` and `www` and the other reserved names cannot be claimed as Tunnel names.

**Grant flow.** Every Tunnel host has its own Session.
1. An unauthenticated navigation gets a nonce cookie and a redirect to the login host (section 3.2).
2. After the Allow-list check the login host redirects back to `/_tunnel/grant` on the Tunnel host with an HMAC-signed Grant: email, exact host, nonce hash, `exp` 60 s, `jti`, and the login session's expiry.
3. `/_tunnel/grant` (GET only) is routed to the Auth Lambda. It verifies the HMAC, `exp`, that the host equals the request host, and that the nonce cookie matches the nonce hash. It consumes the `jti` with a conditional DynamoDB write (TTL 2 min), clears the nonce cookie, sets the Session cookie and redirects to the original path. The nonce prevents login CSRF.
4. `return_to` must be one DNS label under `t.<parent-domain>`, valid by the name rules and not reserved. It need not be claimed, so the redirect does not reveal which Names exist. Its path and query must start with a single `/` (not `//` or `/\`). Anything else lands on the generic page.

The Grant rides in a query string, so no log may record query strings (section 9).

**Session.** Cookie `__Host-tunnel-session`: `Path=/`, `Secure`, `HttpOnly`, `SameSite=Lax`, no `Domain` attribute anywhere, so it never reaches a sibling Tunnel. Payload is `email, host, exp`. `exp` is capped at the login-host session's expiry, so everything ends 12 hours after the Google login with no sliding refresh.

**Revocation.**
- Removal from one Tunnel's visitor list applies to new requests as soon as the update commits, and open streams end within about 30 s.
- `tunnel allow rm` removes the person from the Allow-list and from every Tunnel visitor list, so their access ends the same way. Their Session cookie stays valid until it expires but opens nothing. Both commands say so.
- `tunnel revoke --all` rotates the HMAC secret in both KeyValueStore slots and logs everyone out. Rotating only the current slot is the routine path and does not log anyone out.
- Per-Visitor revocation (a KeyValueStore denylist) is a later milestone.

**Allow-list and visitor lists.** `tunnel visitors add` also adds the person to the Allow-list and says so. `tunnel allow rm` is one `TransactWriteItems` covering the Allow-list entry and every Tunnel item listing the email, found by scanning the small table. Above 99 affected Tunnels it updates Tunnel items first and the Allow-list entry last. Both ways are re-runnable. The bridge does not read the Allow-list per request.

**CLI login.** `tunnel login` runs loopback PKCE against a CLI-only Cognito app client with one fixed loopback callback; if the port is busy it fails with a clear message. The refresh token (30 days) lives in the keychain. A Cognito identity pool exchanges the ID token for AWS credentials via rules-based role mapping on the verified `email` claim: the Owner gets the role, everyone else gets none. The Owner email is a CDK parameter and is also what the Auth Lambda treats as always allowed. The role grants IoT connect, publish and subscribe on the Tunnel topics plus registry access. Credentials last 1 hour and are refreshed before reconnecting; an established MQTT connection outlives credential expiry up to the 24 h SigV4 cap. Short-lived credentials and ID tokens are held in memory only.

### 3.5 Registry (DynamoDB)

One on-demand table with point-in-time recovery and `RemovalPolicy.RETAIN`.
- **Tunnel item** per claimed name: claim time, visitor email set, presence (generation, state, lease expiry, supported protocol version).
- **Allow-list items**: one per email, same table.
- **Kill flag item**: one fixed key, present while the kill switch is engaged.
- Reserved names live in code, as one constant shared by the CLI and CDK.

**Name rules.** Lowercase `a-z0-9-`, 3 to 32 characters, no leading or trailing hyphen, no `xn--` prefix. CLI input is lowercased and normalised. Reserved: `auth`, `www`, `api`, `admin`, `mail`, `static`, `tunnel`, `login`, `logout`. The default name from the directory is sanitised to these rules; the CLI fails clearly if nothing usable remains. Random names are an adjective-noun pair plus 4 hex characters, retried on collision.

**Claims** are conditional writes, so there is no read-then-write race. With one Owner, a taken name means the Owner already holds it, so the CLI just serves it.

**Presence and fencing.**
- Every connect, takeover and reconnect replaces the per-connection **generation** on the Tunnel item with a fresh random value, never a counter, so a generation cannot repeat after the item is released and the name is claimed again. Heartbeat, lifecycle cleanup and release writes are conditioned on equality with it. The MQTT client id is `{name}-{gen}`, and the request topic includes the generation, so a displaced CLI receives nothing new.
- A claim writes the new generation as `connecting`. The CLI subscribes, then writes `ready` conditioned on the generation. The bridge treats `connecting` as offline.
- Heartbeat every 30 s, lease 90 s. A crashed CLI blocks a fresh connect for at most 90 s. Connecting succeeds only when no live lease exists; `--takeover` overwrites unconditionally. A reconnect by the same CLI whose generation is still current replaces it with a fresh one without `--takeover`.
- The IoT disconnect-event rule clears presence conditioned on the generation, so a late disconnect from a displaced CLI does nothing.
- A displaced or released CLI sees its conditional heartbeat fail (or the item gone) and exits with a distinct message for each cause.

**Release.** `tunnel names release <name>` is a conditional delete of the whole Tunnel item including the visitor list, so a re-claimed name starts as Owner only. Plain release needs no live lease. `--force` deletes conditioned on the generation it just read and retries once, which also disconnects the CLI. Allow-list entries are untouched.

## 4. Wire protocol

Defined independently of the transport. MQTT is the only v1 binding.

**Frame** = 14-byte header + payload of at most 100 KB (102400 bytes, 100 x 1024).

| Offset | Size | Field |
|---|---|---|
| 0 | 1 | type |
| 1 | 1 | flags: bit 0 is direction (0 = bridge to CLI, 1 = CLI to bridge); other bits are written as 0 and ignored on read |
| 2 | 8 | `stream_id`, random, generated by the bridge |
| 10 | 4 | seq, big-endian |

- A receiver drops any frame whose direction bit matches its own role, and ignores unknown types.
- Types: `REQ_HEAD` 0x01, `RES_HEAD` 0x02, `DATA` 0x03, `END` 0x04, `CANCEL` 0x05, `ACK` 0x06, `PING` 0x07, `ERROR` 0x08. 0x10 to 0x12 are reserved for `WS_OPEN`, `WS_MSG`, `WS_CLOSE`.
- **Sequencing.** Seq counts only content frames (`REQ_HEAD`/`RES_HEAD`, `DATA`, `END`), per stream per direction, starting at 0 with the head. `ACK`, `PING`, `CANCEL` and `ERROR` are unsequenced and carry seq 0.
- **Payloads.** Heads are CBOR text-key maps: request `{method, path, query?, headers}`, response `{status, headers}`. `headers` is an ordered array of `[name, value]` text pairs, `path` excludes the query, unknown keys are ignored on read, and a non-UTF-8 header value fails with `bad_head`. Heads are definite-length CBOR with shortest-form integers; keys are written in the order listed (request: method, path, query, headers; response: status, headers; error: code, message), an absent `query` is omitted, and decoders accept any key order. A head map may gain keys, including a reserved `upgrade` key. A head that does not fit one frame gets 431. `DATA` is raw bytes. `ACK` is a u32 big-endian cumulative highest contiguous seq received. `ERROR` is CBOR `{code, message?}` with `code` the text string. `CANCEL` and `PING` are empty.
- Hop-by-hop headers (`Connection`, `Upgrade`, `Transfer-Encoding`) are stripped. The CLI adds `X-Forwarded-*` and `X-Tunnel-User`. `Content-Encoding` and `Content-Length` pass through; the CLI never compresses.

**Addressing**
- All bridge-to-CLI frames go to `t/v1/{name}/g/{gen}/req`, the CLI's one standing subscription.
- All CLI-to-bridge frames go to `t/v1/{name}/s/{stream_id}`, which the bridge subscribes to before publishing `REQ_HEAD`.
- The version is in the topic prefix. The CLI writes its supported protocol version into the presence record.

**Request side**
- The CLI answers `REQ_HEAD` with `ACK` (cumulative 0) or `ERROR`. Codes: `busy` (503 with `Retry-After`), `too_large` (413), `bad_head` (431 or 400), `timeout`, `internal`. The bridge maps each to a specific status and page.
- The CLI cumulatively `ACK`s upload `DATA`, so the bridge's window of 4 paces uploads like downloads.
- No application retransmit anywhere, because replaying a POST is unsafe; the broker's PUBACK covers delivery. A gap or timeout fails the stream loudly. An exact duplicate (same stream, direction and seq) is dropped, because QoS 1 is at-least-once; a duplicate `REQ_HEAD` for a live stream is dropped by the CLI's tombstone rule.
- Duplicate starts: the CLI keeps a set of live `stream_id`s plus 5 minute tombstones, and drops a repeated `REQ_HEAD` and any repeated seq.
- The CLI buffers the whole request (cap 4 MB) and dispatches to the Origin only after `END` with every seq present. A request not complete 30 s after `REQ_HEAD` is dropped with `ERROR timeout`. Buffered request memory is bounded at 8 MB for uploads and about 32 MB worst case.

**Sender rules.** Coalesce at least 20 ms, frames of 100 KB or less, pace to about 400 KB/s, in-flight window about 4. IoT Core limits are 128 KB per publish, 100 publishes/s and 512 KB/s per connection. Visitor `Upgrade` requests get 501.

**Liveness**
- The CLI sends `PING` on every open stream every 15 s; the bridge fails the stream after 45 s of silence.
- The bridge sends cumulative `ACK` every 4 frames and only after those frames have drained to the response stream, so a slow Visitor withholds `ACK`s and the CLI slows. The bridge also sends `PING` on every open stream every 15 s. The lease is any of `ACK`, `PING` or `CANCEL`: the CLI aborts the Origin request after 45 s with none of them. A stalled Visitor is best effort: a write completes when the Lambda runtime accepts the chunk, so the stall is not noticed and the Origin transfer simply finishes, bounded by the response cap, the 120 s idle ceiling for quiet streams, and the 880 s clean cut.
- Gap timeout: 2 s for a missing seq, then the stream fails.
- The bridge reads presence before its first publish, so an offline Tunnel gets the offline page immediately.

**Concurrency and reconnect**
- One MQTT connection per CLI and one round-robin send scheduler sharing a pacing budget of about 50 publishes/s. Small frames take priority over bulk `DATA`. Admission caps are in section 3.1.
- No stream resume. A dropped connection fails every in-flight stream; SSE clients reconnect themselves.
- Reconnect uses exponential backoff (1 s doubling to 30 s, with jitter) and a clean session; it resubscribes, replaces the generation and rewrites the lease. The CLI reconnects proactively at an idle moment before the 24 h SigV4 cap and at 23.5 h at the latest.

## 5. Domain, DNS and certificates

- **Tunnel domain** `t.<parent-domain>`. Tunnels are `<name>.t.<parent-domain>`; login is `auth.t.<parent-domain>`. `<parent-domain>` is registered in Route 53 in the same account, must not be on the public suffix list, and `t.` must have no existing NS records.
- **Hosted zone** for `t.<parent-domain>` is created by CDK. The stack looks up the parent zone (`<parent-zone-name>`) and writes the NS delegation record into it, so the first deploy is unattended. A CAA record on the new zone allows only Amazon to issue.
- **Records.** A and AAAA aliases for `*.t.<parent-domain>` and the apex `t.<parent-domain>` to the Tunnel distribution; for `auth.t.<parent-domain>` to the Auth distribution. The explicit `auth` record beats the wildcard.
- **Certificate.** One ACM certificate for `*.t.<parent-domain>` and `t.<parent-domain>`, DNS-validated in the new zone, in `us-east-1` (CloudFront requirement), shared by both distributions. The wildcard also covers `auth`.
- **Regions.** Everything except the certificate stack is in one home region (`<home-region>`, a parameter), chosen closest to the Owner for MQTT latency. The IoT endpoint is per region. Cross-region references link the stacks.

**Verify at build time:** CloudFront accepts a wildcard alternate name on one distribution and the specific `auth.t.…` on another in the same account; first-deploy certificate validation succeeds once the delegation record is written.

## 6. CDK layout and deploy

```
crates/    Rust workspace (section 3.1)
infra/     CDK app, TypeScript
lambdas/   bridge and auth, TypeScript, npm workspace shared with infra/
pages/     static Visitor pages
spec/      golden vectors shared by the Rust and TypeScript codecs
```

**Three stacks, no stages.**
- `TunnelEdgeCert` (`us-east-1`): hosted zone, delegation record, CAA record, wildcard certificate.
- `Tunnel` (home region, fixed stack name): both distributions, the CloudFront Functions and KeyValueStore, Lambdas, DynamoDB, Cognito user pool and identity pool, IoT policy, IoT lifecycle-event rule, alias records, pages bucket, log groups, budget and alarms.
- `TunnelEdgeLogs` (`us-east-1`): the private access-log bucket and the CloudFront standard logging v2 deliveries for both distributions. It is separate because the deliveries must be in us-east-1 and need the distribution ARNs, so they cannot live in `TunnelEdgeCert` (it would create a cycle) or in `Tunnel` (the home region is a parameter). Deploy order is `TunnelEdgeCert`, `Tunnel`, `TunnelEdgeLogs`; destroy in reverse.

**Data safety.** Table and user pool are `RETAIN`; the table has point-in-time recovery; all stacks have termination protection.

**Parameters.** A gitignored `deploy.config.json` at the CDK app root holds `parentDomain`, `parentZoneName`, `homeRegion` and `ownerEmail`, plus the budget amount and recipient and the bridge reserved concurrency. A committed `deploy.config.example.json` holds placeholders. The app validates at synth and names any missing key. `-c key=value` overrides one run. `cdk.context.json` and `cdk.out/` are gitignored because `HostedZone.fromLookup` writes the domain and zone id there. The account id comes from the active AWS profile.

**Secrets.** The Google OAuth client id and secret live in a Secrets Manager secret the Owner creates once; the stack references it. The bridge ingress secrets (current and previous) are in Secrets Manager too.

**Deploy.** Local only: `cdk bootstrap` in both regions, create the secret, then `cdk deploy --all` with the Owner's AWS profile. No CI deploy. The README carries a short deploy section and the secret-rotation runbook.

**Stack outputs read by `tunnel init`.** `tunnel init` calls `DescribeStacks` on stack `Tunnel` in the configured region. Outputs: tunnel domain, home region, user pool id, CLI app client id, Cognito login domain, identity pool id, IoT data endpoint, registry table name, stack schema version. The CLI refuses an unknown schema version with a redeploy-or-upgrade message. No export names.

## 7. CLI UX

- **Commands.** `tunnel <port>` with `--name <n>` or `--random`; subcommands `init`, `login`, `status`, `names ls|release [--force]`, `allow add|rm|ls <email>`, `visitors add|rm|ls <email> [--name n]`, `revoke --all`. Flags `--takeover` and `-v`. No `doctor`, no `deploy`.
- **Default name** is derived from the current directory name and claimed on first use. The CLI prints the name and URL before connecting.
- **Config** lives in `~/.config/tunnel/` (AWS profile and region, domain, login state). `tunnel.toml` is not in v1.
- **Run mode.** Foreground, one process per Tunnel, Ctrl-C ends it. It runs cleanly without a TTY (plain lines) so launchd or systemd wrapping can come later.
- **Display.** A banner (URL, Origin, state: connecting, online, reconnecting with backoff), then one plain line per request: method, path, status, duration, Visitor identity. Protocol anomalies (lost frame, lease expiry, throttle, reorder, reconnect, rejected `busy`) print as a warning under the affected request. `-v` adds the frame trace. No TUI, no end-of-run summary.
- **Name already online elsewhere** is refused with a message saying where; `--takeover` overrides.
- **Displaced or released** CLIs exit with a message that names the cause.
- **Status** shows login state, online Tunnels and stack reachability.

## 8. Guardrails and kill switch

- No WAF in v1. Unauthenticated requests end at the Function's cookie check and never reach a Lambda.
- Reserved concurrency on the bridge (parameter, default 50). Excess requests are throttled and the Visitor sees AWS's native error response.
- Caps from the protocol: 4 MB request body, 8 streams and 2 uploads per CLI, 10 MB response. This is a deliberate omission of any other rate limiter: there is no cheap place for per-Visitor counters.
- AWS Budgets alert by email, notify only: monthly amount default $20, alerts at 50% and 100%. No automatic action.
- **Kill switch.** A documented pair of AWS CLI commands sets the bridge's reserved concurrency to 0 and writes the kill flag item; a second pair reverses it. New requests are rejected at once (throttled, and the Edge still rejects strangers). Open streams see the flag at their next 30 s re-check and are cancelled, so they end within about 30 s. No CLI command is added.
- **Accepted tradeoffs.**
  - The bridge Function URL is public, so a request without the secret header still starts a Lambda invocation before it is rejected. A flood of them consumes reserved concurrency and can throttle real Visitors. The rejection is cheap, and the concurrency cap and Budgets alert bound the cost.
  - The two slots reserved for short requests are guaranteed only against SSE admission (SSE is admitted only while fewer than 6 long streams are open). Ordinary requests that age past 15 s become long and can fill all 8 slots. Capacity scenario (c) measures the SSE case only.
- `tunnel revoke --all` and the ingress-secret rotation are Owner runbook steps in the README.

## 9. Observability

- The bridge writes one structured JSON log line per stream (tunnel name, Visitor, status, bytes, frames lost, close reason) to CloudWatch Logs, retained 14 days.
- CloudFront standard logging v2 goes to a private S3 bucket with a 30-day lifecycle rule, with an explicit field list: timestamp, host, method, URI stem, status, bytes sent, edge result type, time taken and the edge request id. Query string, `Referer`, `Cookie` and `User-Agent` are not selected. CloudFront Function logs are off.
- Logs never contain bodies, query strings or cookies, including the Auth Lambda's logs, since the Grant rides in a query string. The URI stem is logged, so Origins must not put secrets in paths.
- Default AWS metrics only. CDK creates alarms for bridge throttles and bridge errors (not counting responses the bridge aborts on purpose), publishing to the same SNS topic as the Budgets alert, so one email address hears every guardrail.
- No request inspection and no `tunnel logs`. The Owner reads the CLI log, then CloudWatch Logs Insights with saved queries shipped in the docs.
- `X-Tunnel-Request-Id` correlates the CLI line, the Lambda log and the bridge's own dynamic error responses. Static Edge pages and the generic page carry no id.

## 10. Release gate

Layers 1 to 3 run in CI; layer 4 is run by hand before each release. v1 does not ship with a deployed check failed and unresolved.

### Testing layers

1. **Unit**: Rust codec and scheduler, TypeScript codec and bridge logic, CDK assertions.
2. **Contract**: golden vectors under `spec/` that both codecs must match.
3. **Local integration**:
   - The real CLI and real bridge handler against a fake `Transport`, no AWS, no Docker. The in-memory fake broker injects reorder, drop, delay and duplicate faults and enforces the IoT Core limits as configurable caps.
   - **Shared-broker cross-process test.** A local MQTT broker process (the `rumqttd` crate as a dev tool) runs while the Rust and Node codecs exchange frames through it in both directions, as separate processes. It does not claim IoT Core limits.
4. **Deployed end-to-end**, with a script for the machine-checkable parts and a manual checklist for the rest.

**Protocol robustness.** Scripted scenarios for each failure the prototype found (reorder, drop, dead CLI, lease expiry, the clean cut at about 880 s) plus a `proptest` property test on codec and sequencer. A stream is delivered intact or fails cleanly with lost-frame detection; it never hangs or delivers corrupt data.

**CloudFront Functions.** Node unit tests with a stub event. Request Function: valid, expired, tampered, wrong-host and missing cookie; the grant-path skip; cross-origin cases; `X-Tunnel-User` overwrite. Plus one deployed check that the real runtime accepts the Function.

**CI** (no AWS credentials, no personal values): `cargo fmt`, `clippy`, `test`; Node unit tests and `vitest`; `cdk synth` against the example config; a golden-vector drift check; the shared-broker test.

### Deployed checks

Scripted unless marked manual.

| Area | Check |
|---|---|
| Baseline | Claim a name; an allowed Visitor gets 200; a stranger gets the static page; SSE stream; multi-MB response; CLI offline then the offline page (manual: browser Google login) |
| Ingress | A request without the secret header is rejected; secret rotation with current and previous both accepted; 4 MB POST and PUT succeed and 413 above; the 60 s origin timeout is in effect |
| Edge errors | An Origin's own 429, 502 and 503 pass through; the "busy" page keeps `Retry-After: 2`; under Lambda throttling the Visitor gets AWS's native error and the result is recorded in the docs |
| Grant and Session | A replayed Grant, a wrong-host Grant and a missing nonce are all rejected; hostile `return_to` values land on the generic page |
| Hostile sibling Origins | An Origin that sends `Set-Cookie` with `Domain` or a `__Host-tunnel` name has it dropped; cookie tossing against a sibling host has no effect; an Origin cannot read another host's Session; a forged `X-Tunnel-User` is overwritten; a cross-site POST and a same-site POST from a sibling Tunnel are rejected |
| Authorization changes | `visitors rm`, `allow rm` and `names release` stop new requests as soon as they commit, and cancel open streams within about 30 s; an interrupted `allow rm` is re-runnable |
| Takeover | A late disconnect event from the displaced CLI does not clear the new presence; the displaced CLI exits naming the cause; it receives no new requests; force-release, reclaim of the same name, then a delayed disconnect from the old CLI leaves the new claim's presence intact |
| Streams | Quiet SSE past 60 s; the 880 s clean cut; the Origin request stops and the Lambda slot frees within the 120 s idle ceiling plus margin after the Visitor leaves, a viewer stops draining, or the response is cut mid-body (quiet streams; a chatty abandoned one runs to the response cap or the 880 s cut); a streamed response past the 10 MB cap is aborted by the bridge. Best effort, not asserted: what the Visitor sees in those cases (a failed transfer or a clean end) and whether a slow viewer is noticed at 30 s |
| Kill switch | New requests are rejected, strangers are still rejected, and open streams end within about 30 s; resume restores service |
| Logs | A request with a query string leaves no query in the CloudFront log, the bridge log or the Auth Lambda log |
| Browser fidelity | **Manual**, with a fixed fixture page: form post, multipart upload up to 4 MB, redirects, multiple `Set-Cookie`, duplicate and ordered headers, `Content-Encoding`. The result is recorded and any fidelity limit is added to the docs |
| IoT Core codecs | A short cross-process run of the Rust and Node codecs over the real IoT Core topics |

### Capacity gate

Four deployed scenarios at the launch cap:
- (a) 2 simultaneous 4 MB uploads plus short requests;
- (b) 6 simultaneous 5 MB downloads;
- (c) 6 quiet SSE streams for 5 minutes, with short-request latency measured;
- (d) 1 slow viewer (about 50 KB/s) plus 7 healthy streams.

**Pass:** every admitted stream progresses with no stall over 5 s, zero seq gaps or silent drops, the 9th request is rejected with `busy` within 1 s, and short-request p95 is under 1 s during (c).

**On failure, in order:** lower the cap or upload limit and retest, down to a floor of 4 streams; if that cannot pass, or real usage needs more than the passing cap, add a second MQTT connection per CLI sharded by stream id; if sharding fails the same scenarios, adopt the Relay.

## 11. Build order and build-time verifications

Recommended sequence, riskiest first:
1. `tunnel-proto`, the in-memory fake broker and the shared-broker test, with golden vectors.
2. Deployed skeleton: Edge, bridge, IoT Core and CLI carrying plain HTTP, with auth stubbed by a manually minted host-only Session cookie.
3. Real auth: login host, Grant flow, Allow-list, loopback PKCE, identity pool.
4. SSE, with lease, heartbeats, sequenced frames and keepalive.
5. Registry features: names, visitor lists, generation fencing, takeover, release.
6. Guardrails, observability, offline and error pages, then the release gate.

**Build-time verifications**
- Presigned `wss` URLs including the session token in the query work with `rumqttc`'s websocket transport. If not, the build stops and reopens the decision; no bespoke MQTT client is built speculatively.
- `keyring` on headless Ubuntu, confirming the file fallback triggers cleanly.
- The identity pool's rules-based mapping can match on `email` and fails closed.
- The CloudFront and ACM checks in section 5.
- How the CloudFront origin custom header takes its value from Secrets Manager, and that the Auth Lambda's Function URL origin works with OAC (every auth route is GET).
- A CloudFront Function can set a cookie in the viewer-request stage, within the Function size limit.

## 12. Beyond v1

Later milestones, in the order they are likely wanted:
- **Visitor WebSocket.** Wire frame types are reserved and Visitor `Upgrade` returns 501. First task is a small prototype: it is unverified whether the Function's cookie check and the Function URL bridge work for upgrade requests. CloudFront WebSockets need HTTP/1.1 and idle out at 10 minutes; Lambda caps a connection at 900 s.
- **Large uploads** over 4 MB: needs either a streaming ingress or the Relay.
- **Non-browser access** (webhooks, token callers): a per-Tunnel token checked at the Edge. v1 must not rule it out; it gets no design now.
- **Per-Visitor revocation** via a KeyValueStore denylist, and fan-out logout across Tunnel hosts.
- **Optional `tunnel.toml`** to pin name, port and visitors so bare `tunnel` works in a directory; flags override it.
- **Per-Tunnel response caching** opt-in.
- **Redacted header printing** under `-v` (`Cookie`, `Authorization`, `Set-Cookie` removed).
- WAF if logs show abuse; HTTPS or non-localhost Origins; launchd and systemd wrapping; the Relay if the capacity gate demands it.

## 13. Appendix: sources

Decisions: `.scratch/tunnel/issues/04` to `17` (CLI UX, transport, auth, registry, wire protocol, domain, crates, CDK, guardrails, observability, testing, v1 cut) and `18` to `23` (browser ingress, trust boundary, presence fencing, wire contract, capacity, this release gate). Where `04` to `17` disagree with `18` to `23`, the later ticket wins.
Review: `.scratch/tunnel/design-review.md`.
Prototypes: ticket `11`, branch `prototype/sse-over-iot`; ticket `18`, branch `prototype/browser-http-ingress`.
Research: `.scratch/tunnel/research/` (serverless streaming limits, edge auth and CLI login options, tunnel prior art, IoT Core as a channel).
