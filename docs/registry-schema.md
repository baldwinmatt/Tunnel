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
- The first claim of a name is a conditional put (`attribute_not_exists(pk)`) creating `{pk, claimedAt}`; an existing item is left untouched. A presence claim never creates the item: it is conditioned on `attribute_exists(pk)`, so an absent item means the name was released and the CLI exits as released.
- Presence attributes (`generation`, `state`, `leaseExpiresAt`, `protocolVersion`) are written together and always conditioned on the stored `generation`, except the presence claim (a live lease or the CLI's previous generation) and `--takeover` (only `attribute_exists(pk)`). A heartbeat that fails on an existing item without `generation` means the lifecycle rule cleared presence, so the CLI claims again; a different generation means displaced; no item means released. Clearing presence removes all four attributes, `protocolVersion` included.
- The bridge reads the Tunnel item and the `KILL` item together with one strongly consistent `BatchGetItem` of exactly those two keys, on every new request and every 30 s while a stream is open. A set kill flag always wins. It treats an item without `generation`, with `state` other than `ready`, or with an expired lease as offline.
- The IoT presence rule on `$aws/events/presence/disconnected/+` invokes the lifecycle Lambda. For a client id `{name}-{generation}` (32 lowercase hex characters, parsed from the end) it removes `generation`, `state`, `leaseExpiresAt` and `protocolVersion` from `TUNNEL#<name>` conditioned on `generation` equalling the id's. Bridge (`br_`) and malformed ids are ignored; a failed condition or missing item is not an error.
- Reserved names are listed once in `spec/reserved-names.json`; the CLI, Auth Lambda and CDK tests each assert their copy equals it.
