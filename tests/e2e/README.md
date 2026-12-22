# End-to-end test

Spec section 10. `bash tests/e2e/run.sh` (or `npm run test:e2e`) runs the real bridge code from `lambdas/bridge` against the real CLI library from `crates/tunnel-cli`, through a local `rumqttd`, serving a real local HTTP Origin.

- **Bridge side** (`support/bridge.ts`): `handleVisitorRequest` and the real `createMqttTransport` over plain `mqtt://` to the broker, with an in-memory registry and pages. An HTTP front turns each Visitor request into a Function URL event and the bridge's response sink back into an HTTP response. A transport wrapper traces every frame and injects faults (drop `PING`/`ACK`, redeliver request frames).
- **CLI side** (`crates/tunnel-cli/examples/e2e_cli.rs`): the real `Supervisor` and `Connection` with `MqttConnector::without_tls()` against the broker's websocket listener. Its registry is in memory and prints `REGISTRY ready <generation>`, which is how the bridge's registry learns the generation.
- **Broker**: `crates/tunnel-testkit/examples/local_broker.rs`, shared with `tests/shared-broker/`, started with an extra websocket port.

## Time

Both peers take the same `speedup`: the CLI through `Timing::accelerated`, the bridge through its injected `Scheduler` (`support/clock.ts`). Protocol deadlines (45 s silence, the 880 s cap, pacing) shrink by that factor, so a scenario waits out 45 s in a few seconds. Scenarios run in real time unless they must wait out a long protocol deadline, because the bridge's 3 s wait for a first `ACK` shrinks with the factor too. No wait in the suite is a fixed sleep longer than 2 s; waits poll for the condition with a ceiling.

## Cleanup

`run.sh` stops the broker on every exit path. Each test stops its CLI (by PID), bridge and Origin in `afterEach`; a hard exit of the runner kills any CLI still alive.
