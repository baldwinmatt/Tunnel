#!/usr/bin/env bash
# End-to-end test (spec section 10): the real Node bridge code against the real Rust CLI through a
# local rumqttd, serving a real local Origin. Starts the broker on free loopback ports, builds the
# CLI example, runs the vitest suite in tests/e2e and stops the broker on every exit path.
# Extra arguments go to vitest, for example a test name filter.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

work_dir="$(mktemp -d)"
broker_pid=""
cleanup() {
  if [ -n "$broker_pid" ]; then
    kill "$broker_pid" 2>/dev/null || true
    wait "$broker_pid" 2>/dev/null || true
  fi
  rm -rf "$work_dir"
}
trap cleanup EXIT

die() {
  echo "e2e test FAILED: $*" >&2
  exit 1
}

[ -d node_modules/mqtt ] || npm ci
cargo build --quiet -p tunnel-testkit -p tunnel-cli --examples

target_dir="$(cargo metadata --format-version 1 --no-deps | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).target_directory)')"
broker_bin="$target_dir/debug/examples/local_broker"

# Two distinct free ports: the broker's MQTT listener (the bridge) and its websocket listener (the CLI).
read -r broker_port websocket_port < <(node -e '
const net = require("net");
const open = () => new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => resolve(s)); });
Promise.all([open(), open()]).then((servers) => {
  console.log(servers.map((s) => s.address().port).join(" "));
  servers.forEach((s) => s.close());
});')

"$broker_bin" "$broker_port" "$websocket_port" >"$work_dir/broker.log" 2>&1 &
broker_pid=$!

listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for _ in $(seq 1 100); do
  kill -0 "$broker_pid" 2>/dev/null || { cat "$work_dir/broker.log" >&2; die "rumqttd exited during startup"; }
  if listening "$broker_port" && listening "$websocket_port"; then
    break
  fi
  sleep 0.1
done
listening "$broker_port" && listening "$websocket_port" || { cat "$work_dir/broker.log" >&2; die "rumqttd did not listen on $broker_port and $websocket_port"; }

export E2E_BROKER_PORT="$broker_port"
export E2E_BROKER_WEBSOCKET_PORT="$websocket_port"
export E2E_CLI_BINARY="$target_dir/debug/examples/e2e_cli"

npx vitest run --config tests/e2e/vitest.config.mts "$@"
