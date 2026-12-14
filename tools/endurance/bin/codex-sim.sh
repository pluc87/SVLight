#!/usr/bin/env sh
DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
exec "${SVLIGHT_SIM_NODE:-node}" "$DIR/../simulators/codex-sim.mjs" "$@"
