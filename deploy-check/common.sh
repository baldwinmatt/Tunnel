# Sourced by run.sh and capacity.sh.
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/.." && pwd)"

# Fails before any AWS call when there is nothing to run against.
require_env_file() {
  DEPLOY_CHECK_ENV="${DEPLOY_CHECK_ENV:-$here/env.local}"
  export DEPLOY_CHECK_ENV
  if [ ! -f "$DEPLOY_CHECK_ENV" ]; then
    echo "deploy-check: $DEPLOY_CHECK_ENV not found." >&2
    echo "Copy deploy-check/env.example to deploy-check/env.local and fill in your own values (see deploy-check/README.md)." >&2
    exit 2
  fi
}

run_main() {
  cd "$repo_root"
  exec node --no-warnings --experimental-transform-types "$here/main.ts" "$@"
}
