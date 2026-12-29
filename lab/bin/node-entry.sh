#!/bin/sh
# Entry point of a lab node. A scenario can drop /ctl/<node>.env to change the
# node's environment (or its binary, with BIN=main|patch) and then restart it.
NODE="$1"
if [ -f "/ctl/$NODE.env" ]; then
  set -a; . "/ctl/$NODE.env"; set +a
fi
echo "lab: $NODE starting binary=$BIN profile=$LAB_PROFILE destinations=${S3_DESTINATIONS:-}" >&2
exec "/out/$BIN/instant-server"
