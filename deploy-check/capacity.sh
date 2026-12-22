#!/usr/bin/env bash
# Capacity gate (docs/spec.md section 10): four scenarios at the launch cap against your deployed stack.
# Usage: deploy-check/capacity.sh
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_env_file
run_main capacity
