# Registry table schema

One on-demand DynamoDB table, partition key `pk` (string), no sort key. Shared contract between the bridge Lambda, the Auth Lambda, the IoT lifecycle rule and the CLI.

| Item | `pk` | Attributes |
|---|---|---|
| Tunnel | `TUNNEL#<name>` | `claimedAt` (ISO 8601 string), `visitors` (string set of lowercase emails; absent when empty), `generation` (string, random, absent when no presence), `state` (`connecting` or `ready`), `leaseExpiresAt` (epoch seconds, number), `protocolVersion` (number) |
| Allow-list entry | `ALLOW#<email>` | `addedAt` |
| Kill flag | `KILL` | present while the kill switch is engaged |
| Grant nonce use | `JTI#<jti>` | `ttl` (epoch seconds; DynamoDB TTL attribute) |

Rules
- `<name>` follows the name rules in `docs/spec.md` section 3.5. Emails are lowercased before use as keys or set members.
- Presence attributes (`generation`, `state`, `leaseExpiresAt`, `protocolVersion`) are written together and always conditioned on the stored `generation`, except the initial claim and `--takeover`.
- The bridge reads a Tunnel item with a strongly consistent `GetItem` and treats an item without `generation`, with `state` other than `ready`, or with an expired lease as offline.
- Reserved names are a single constant shared by the CLI and CDK (`reserved-names.json` at the repo root, owned by the registry package).
