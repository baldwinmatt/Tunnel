/** What `tests/e2e/run.sh` provides: a local broker and the CLI binary built from `crates/tunnel-cli`. */
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run the suite through tests/e2e/run.sh`);
  return value;
}

export const environment = {
  brokerPort: Number(required("E2E_BROKER_PORT")),
  brokerWebsocketPort: Number(required("E2E_BROKER_WEBSOCKET_PORT")),
  cliBinary: required("E2E_CLI_BINARY"),
};
