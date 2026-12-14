#!/usr/bin/env sh
DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
SVLIGHT_SIM_AGENT=vibe exec "${SVLIGHT_SIM_NODE:-node}" "$DIR/../simulators/acp-sim.mjs" "$@"
