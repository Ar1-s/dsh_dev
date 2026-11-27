#!/bin/sh
# T4 seed lifecycle: fingerprint the image seed.
#
# The entrypoint compares a volume's .seed-id with this value to decide whether
# the profile must be refreshed. The base image and the upgrade test image both
# compute it here, so the recipe cannot drift between them.
set -eu

SEED_DIR=${1:-/opt/dsh-seed}
PLUGIN_DIR=${2:-/opt/plugins}

if [ ! -d "$SEED_DIR/profiles/web" ]; then
  printf '[dsh-sandbox] ERROR: seed profile missing at %s/profiles/web\n' "$SEED_DIR" >&2
  exit 1
fi
if [ ! -d "$PLUGIN_DIR" ]; then
  printf '[dsh-sandbox] ERROR: plugin sources missing at %s\n' "$PLUGIN_DIR" >&2
  exit 1
fi

# Hash the profile files and the plugin sources. file: installs reference
# /opt/plugins rather than copying every file, so the sources are part of the
# seed identity.
{ find "$SEED_DIR/profiles/web" -type f -print0
  find "$PLUGIN_DIR" -type f -print0
} | sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}' > "$SEED_DIR/.seed-id"
