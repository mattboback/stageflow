#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cat > "$work/podman" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$BUILD_TEST_LOG"
if [[ "${1:-}" == "volume" && "${2:-}" == "inspect" ]]; then
  vol="${3:-}"
  if [[ -n "${MOCK_VOLUME_NAME:-}" && "$vol" == "$MOCK_VOLUME_NAME" ]]; then
    printf '%s\n' "${MOCK_VOLUME_PATH:?}"
    exit 0
  fi
  exit 1
fi
MOCK
chmod +x "$work/podman"
cat > "$work/config.env" <<'ENV'
IMAGE_TAG=from-file
VITE_API_URL=http://localhost:28080
VITE_SITE_URL=http://localhost:23000
PODMAN_BUILD_NETWORK=bridge
ENV
export PODMAN="$work/podman" BUILD_TEST_LOG="$work/calls" ENV_FILE="$work/config.env"
IMAGE_TAG=explicit VITE_API_URL=http://localhost:18080 VITE_SITE_URL=http://localhost:13000 \
  PODMAN_BUILD_NETWORK=host "$root/infra/scripts/build-images.sh" > "$work/output"
grep -Eq -- '-t localhost/stageflow/platform-api:explicit' "$work/calls"
grep -Eq -- '--build-arg VITE_API_URL=http://localhost:18080' "$work/calls"
grep -Eq -- '--build-arg VITE_SITE_URL=http://localhost:13000' "$work/calls"
grep -Eq -- '--network host' "$work/calls"
if grep -Eq 'from-file|28080|23000|--network bridge' "$work/calls"; then
  echo 'build-images: environment file overrode explicit build settings' >&2
  exit 1
fi

: > "$work/calls"
env -u IMAGE_TAG -u VITE_API_URL -u VITE_SITE_URL -u PODMAN_BUILD_NETWORK \
  "$root/infra/scripts/build-images.sh" > "$work/output"
grep -Eq -- '-t localhost/stageflow/platform-api:from-file' "$work/calls"
grep -Eq -- '--build-arg VITE_API_URL=http://localhost:28080' "$work/calls"
grep -Eq -- '--network bridge' "$work/calls"

# Default build network must stay isolated (private), never host.
cat > "$work/default.env" <<ENV
# Shell metacharacters in .env must never be executed.
IMAGE_TAG="quoted-safe"
UNTRUSTED=\$(touch "$work/pwned")
ENV
: > "$work/calls"
ENV_FILE="$work/default.env" env -u IMAGE_TAG -u PODMAN_BUILD_NETWORK \
  "$root/infra/scripts/build-images.sh" > "$work/output"
grep -Eq -- '-t localhost/stageflow/platform-api:quoted-safe' "$work/calls"
grep -Eq -- '--network private' "$work/calls"
if grep -Eq -- '--network host' "$work/calls"; then
  echo 'build-images: default build network unexpectedly used host' >&2
  exit 1
fi
if [[ -e "$work/pwned" ]]; then
  echo 'build-images: executed shell command from ENV_FILE' >&2
  exit 1
fi

# Disk-space guard: resolves Compose project volume, explicit STAGEFLOW_DATA_VOLUME,
# and Quadlet stageflow_data fallback; enforces 2 GiB block, 10 GiB warning, and
# ignores non-numeric df output without false failure.
mkdir -p "$work/bin" "$work/vol"
cat > "$work/bin/df" <<'MOCK'
#!/usr/bin/env bash
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
printf '/dev/mock 20971520 100 %s 10%% /data\n' "${MOCK_DF_AVAIL:?}"
MOCK
chmod +x "$work/bin/df"

: > "$work/calls"
if PATH="$work/bin:$PATH" MOCK_VOLUME_NAME=custom_proj_data MOCK_VOLUME_PATH="$work/vol" \
  MOCK_DF_AVAIL=$((1 * 1024 * 1024)) COMPOSE_PROJECT_NAME=custom_proj ENV_FILE="$work/default.env" \
  "$root/infra/scripts/build-images.sh" > "$work/disk-low.out" 2>&1; then
  echo 'build-images: expected abort when Compose volume has < 2 GiB free' >&2
  exit 1
fi
grep -Fq 'Scan storage (custom_proj_data) below 2 GiB' "$work/disk-low.out"
if grep -Eq '^build ' "$work/calls"; then
  echo 'build-images: built images despite < 2 GiB free' >&2
  exit 1
fi

: > "$work/calls"
PATH="$work/bin:$PATH" MOCK_VOLUME_NAME=explicit_vol MOCK_VOLUME_PATH="$work/vol" \
  MOCK_DF_AVAIL=$((5 * 1024 * 1024)) STAGEFLOW_DATA_VOLUME=explicit_vol ENV_FILE="$work/default.env" \
  "$root/infra/scripts/build-images.sh" > "$work/disk-warn.out" 2>&1
grep -Fq 'Warning: scan storage (explicit_vol) below 10 GiB' "$work/disk-warn.out"
grep -Eq '^build ' "$work/calls"

: > "$work/calls"
PATH="$work/bin:$PATH" MOCK_VOLUME_NAME=stageflow_data MOCK_VOLUME_PATH="$work/vol" \
  MOCK_DF_AVAIL=not-a-number ENV_FILE="$work/default.env" \
  "$root/infra/scripts/build-images.sh" > "$work/disk-nan.out" 2>&1
grep -Fq 'Warning: could not determine free space for stageflow_data' "$work/disk-nan.out"
grep -Eq '^build ' "$work/calls"

printf 'IMAGE_TAG=invalid/tag\n' > "$work/config.env"
: > "$work/calls"
if env -u IMAGE_TAG "$root/infra/scripts/build-images.sh" > "$work/output" 2>&1; then
  echo 'build-images: accepted invalid file image tag' >&2
  exit 1
fi
[[ ! -s "$work/calls" ]]
echo 'Image build environment tests passed.'
