# Shared-broker cross-process test

Spec section 10, layer 3. `bash tests/shared-broker/run.sh` starts `rumqttd` on a free 127.0.0.1 port (`crates/tunnel-testkit/examples/local_broker.rs`) and runs a Rust peer (`examples/rust_peer.rs`, `rumqttc`) and a Node peer (`lambdas/testkit/peer/shared-broker-peer.ts`, `mqtt`) as separate processes, once with each language as the bridge. The broker models no IoT Core limits; those belong to the fake broker.

Each pair uses its own topic name, so the two runs do not interfere:

- Bridge to CLI frames go to `t/v1/{name}/g/g1/req`; CLI to bridge frames go to `t/v1/{name}/s/{stream_id}`.
- Control markers use `test/{name}/ctl/{ready|done}/{role}`. A peer repeats `ready` until it sees the other's, and sends `done` only after everything it was owed has arrived, so neither exits early.

What each peer publishes and checks:

1. **Golden frames.** Every vector in `spec/vectors/frames.json` flowing in the peer's sending direction, as raw bytes, including the over-cap and unknown-type vectors. The receiver matches each received message to a vector by its whole bytes, requires every owed vector to arrive exactly once, and checks it decodes to the stated fields (or fails with `too_large` / is ignored as unknown) and re-encodes byte for byte unless marked `decode_only`.
2. **A live stream on stream id `5a5a5a5a5a5a5a5a`.** The Rust peer drives a real `tunnel_proto::scheduler::Scheduler` (head, 350,000 body bytes as several `DATA` frames, `END`). That is more content frames than the send window, so it only completes if the Node peer's `ACK`s come back through the broker. The Node peer encodes head, 2,500 body bytes and `END` with `@tunnel/codec`. Heads, bodies and ordering are verified on arrival.

Any failure, including a broker that cannot start or accept connections, exits non-zero. Node runs with `--experimental-transform-types` because the codec uses a TypeScript parameter property.
