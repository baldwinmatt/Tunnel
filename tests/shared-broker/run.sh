#!/usr/bin/env bash
# Shared-broker cross-process test (spec section 10, layer 3). Starts a local
# rumqttd on a free port, then runs the Rust and Node peers against it as
# separate processes, once with each language as the bridge. Exits non-zero if
# the broker cannot start or any peer fails.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

work_dir="$(mktemp -d)"
broker_pid=""
peer_pids=""
cleanup() {
  for pid in $peer_pids; do
    kill "$pid" 2>/dev/null || true
  done
  if [ -n "$broker_pid" ]; then
    kill "$broker_pid" 2>/dev/null || true
    wait "$broker_pid" 2>/dev/null || true
  fi
  rm -rf "$work_dir"
}
trap cleanup EXIT

die() {
  echo "shared-broker test FAILED: $*" >&2
  exit 1
}

[ -d node_modules/mqtt ] || npm ci
cargo build --quiet -p tunnel-testkit --examples

target_dir="$(cargo metadata --format-version 1 --no-deps | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).target_directory)')"
broker_bin="$target_dir/debug/examples/local_broker"
rust_peer="$target_dir/debug/examples/rust_peer"
node_peer="lambdas/testkit/peer/shared-broker-peer.ts"
vectors="spec/vectors/frames.json"

port="$(node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')"

"$broker_bin" "$port" >"$work_dir/broker.log" 2>&1 &
broker_pid=$!

# Poll for the listening socket; a broker that exits early or never listens is a hard failure.
for _ in $(seq 1 100); do
  kill -0 "$broker_pid" 2>/dev/null || { cat "$work_dir/broker.log" >&2; die "rumqttd exited during startup"; }
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    break
  fi
  sleep 0.1
done
(exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null || { cat "$work_dir/broker.log" >&2; die "rumqttd did not listen on 127.0.0.1:$port"; }
echo "rumqttd listening on 127.0.0.1:$port"

run_node() {
  node --no-warnings --experimental-transform-types "$node_peer" "$@"
}

# Runs one bridge and one CLI concurrently under topic name $1 and fails if either does.
run_pair() {
  local name="$1" bridge="$2" cli="$3"
  local status=0
  echo "== $name: $bridge bridge, $cli cli"
  start_peer "$bridge" bridge "$name" "$work_dir/$name-bridge.log" "${bridge_delay_ms:-0}"
  local bridge_pid=$!
  start_peer "$cli" cli "$name" "$work_dir/$name-cli.log" "${cli_delay_ms:-0}"
  local cli_pid=$!
  peer_pids="$bridge_pid $cli_pid"
  # When one peer dies the other would only wait out its deadline, so stop it at once.
  while kill -0 "$bridge_pid" 2>/dev/null && kill -0 "$cli_pid" 2>/dev/null; do sleep 0.1; done
  wait_for_peer "$bridge_pid" "$cli_pid" || status=1
  wait_for_peer "$cli_pid" "$bridge_pid" || status=1
  cat "$work_dir/$name-bridge.log" "$work_dir/$name-cli.log"
  [ "$status" -eq 0 ] || die "$name: a peer failed"
}

# Waits for peer $1; if it failed, kills peer $2.
wait_for_peer() {
  local pid="$1" other="$2"
  if ! wait "$pid"; then
    kill "$other" 2>/dev/null || true
    return 1
  fi
}

start_peer() {
  local language="$1" role="$2" name="$3" log="$4" delay_ms="$5"
  export SHARED_BROKER_START_DELAY_MS="$delay_ms"
  if [ "$language" = rust ]; then
    "$rust_peer" "$role" "$port" "$name" "$vectors" >"$log" 2>&1 &
  else
    run_node "$role" "$port" "$name" "$vectors" >"$log" 2>&1 &
  fi
}

run_pair node-bridge node rust
# The Rust peer sends `done` only after the Node peer's, so it must flush it before exiting.
SHARED_BROKER_DONE_LAST=1 run_pair rust-done-last node rust
run_pair rust-bridge rust node
# A peer that subscribes late must still get a reply to the other's early `ready`.
bridge_delay_ms=700 run_pair late-node-bridge node rust
cli_delay_ms=700 run_pair late-rust-cli rust node
bridge_delay_ms=700 run_pair late-rust-bridge rust node
cli_delay_ms=700 run_pair late-node-cli node rust
echo "shared-broker test passed"
