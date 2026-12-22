#!/usr/bin/env bash
# Deployed checks (docs/spec.md section 10). Run by hand against your own deployed stack, never in CI.
# Usage: deploy-check/run.sh [--only <area>]... [--yes] [--slow] [--list]
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

case " $* " in
  *" --list "*) ;;
  *) require_env_file ;;
esac
run_main run "$@"
