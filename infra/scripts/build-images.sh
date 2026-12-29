#!/usr/bin/env bash
set -Eeuo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

# Explicit shell settings (including deploy SHA tags and demo URLs) take
# precedence over the selected environment file, matching Compose and Just.
declare -A env_overrides=()
for name in PODMAN IMAGE_TAG PODMAN_BUILD_NETWORK PODMAN_BUILD_FORMAT PODMAN_BUILD_NO_CACHE \
  VITE_API_URL VITE_SITE_URL VITE_DEPLOYMENT_MODE \
  PLATFORM_API_PORT FRONTEND_PORT \
  COMPOSE_PROJECT_NAME STAGEFLOW_DATA_VOLUME; do
  if [[ -v "$name" ]]; then
    env_overrides["$name"]="${!name}"
  fi
done

# Parse KEY=VALUE lines without executing arbitrary shell syntax from ENV_FILE.
load_env_file() {
  local file="$1"
  local line key value

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    if [[ "$line" =~ ^[[:space:]]*export[[:space:]]+(.*)$ ]]; then
      line="${BASH_REMATCH[1]}"
    fi
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    value="${line#*=}"
    key="${key#"${key%%[![:space:]]*}"}"
    key="${key%"${key##*[![:space:]]}"}"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    if [[ ${#value} -ge 2 ]]; then
      if [[ "$value" == \"*\" && "$value" == *\" ]]; then
        value="${value:1:${#value}-2}"
      elif [[ "$value" == \'*\' && "$value" == *\' ]]; then
        value="${value:1:${#value}-2}"
      fi
    fi
    if [[ ! -v env_overrides["$key"] ]]; then
      export "$key=$value"
    fi
  done < "$file"
}

ENV_FILE="${ENV_FILE:-$REPO_ROOT/.env}"
if [[ -f "$ENV_FILE" ]]; then
  load_env_file "$ENV_FILE"
fi
for name in "${!env_overrides[@]}"; do
  export "$name=${env_overrides[$name]}"
done

PODMAN="${PODMAN:-podman}"
IMAGE_TAG="${IMAGE_TAG:-latest}"
PODMAN_BUILD_NETWORK="${PODMAN_BUILD_NETWORK:-private}"
PODMAN_BUILD_FORMAT="${PODMAN_BUILD_FORMAT:-docker}"
PODMAN_BUILD_NO_CACHE="${PODMAN_BUILD_NO_CACHE:-0}"
PODMAN_BUILD_ARGS=(--format "$PODMAN_BUILD_FORMAT" --network "$PODMAN_BUILD_NETWORK")

if [[ ! "$IMAGE_TAG" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "[images] invalid IMAGE_TAG: $IMAGE_TAG" >&2
  exit 1
fi
if [[ "$PODMAN_BUILD_NO_CACHE" == "1" ]]; then
  PODMAN_BUILD_ARGS+=(--no-cache)
fi
if [[ ! -f "$REPO_ROOT/justfile" ]]; then
  echo "[images] repo root resolution failed: expected $REPO_ROOT/justfile" >&2
  exit 1
fi

build() {
  local label="$1"
  local image="$2"
  local dockerfile="$3"
  shift 3

  echo "[images] -> $label ($dockerfile)"
  "$PODMAN" build "${PODMAN_BUILD_ARGS[@]}" -t "localhost/stageflow/$image:$IMAGE_TAG" -f "$dockerfile" "$REPO_ROOT" "$@"
}

# Check the actual scan volume on existing deployments. Never prune job images here.
volume_candidates=()
if [[ -n "${STAGEFLOW_DATA_VOLUME:-}" ]]; then
  volume_candidates=("$STAGEFLOW_DATA_VOLUME")
else
  default_compose_volume="${COMPOSE_PROJECT_NAME:-stageflow_dev}_data"
  volume_candidates=("$default_compose_volume")
  if [[ "$default_compose_volume" != "stageflow_data" ]]; then
    volume_candidates+=("stageflow_data")
  fi
fi

for volume_name in "${volume_candidates[@]}"; do
  if data_path="$("$PODMAN" volume inspect "$volume_name" --format '{{.Mountpoint}}' 2>/dev/null)" && [[ -d "$data_path" ]]; then
    available_kib="$(df -Pk "$data_path" 2>/dev/null | awk 'END {print $4}' || true)"
    if [[ "$available_kib" =~ ^[0-9]+$ ]]; then
      if (( available_kib < 2 * 1024 * 1024 )); then
        echo "[images] Scan storage (${volume_name}) below 2 GiB. Free space before building." >&2
        exit 1
      elif (( available_kib < 10 * 1024 * 1024 )); then
        echo "[images] Warning: scan storage (${volume_name}) below 10 GiB. Check free space after the build." >&2
      fi
    else
      echo "[images] Warning: could not determine free space for ${volume_name} (${data_path})." >&2
    fi
    break
  fi
done

echo "[images] Building Go services (tag $IMAGE_TAG)..."
build platform-api platform-api services/platform-api/Dockerfile
build orchestrator orchestrator services/orchestrator/Dockerfile

echo "[images] Building React frontend..."
build frontend-react frontend-react clients/web/Dockerfile \
  --build-arg VITE_API_URL="${VITE_API_URL:-http://localhost:${PLATFORM_API_PORT:-8080}}" \
  --build-arg VITE_SITE_URL="${VITE_SITE_URL:-http://localhost:${FRONTEND_PORT:-3000}}" \
  --build-arg VITE_DEPLOYMENT_MODE="${VITE_DEPLOYMENT_MODE:-self-hosted}"

echo "[images] Building job images..."
build archive-extractor extractor services/archive-extractor/Dockerfile
echo "[images] -> scanner-runner (services/scanner-runner/Dockerfile)"
echo "[images]    first-time builds download Playwright Chromium and take the longest"
"$PODMAN" build \
  "${PODMAN_BUILD_ARGS[@]}" \
  --ignorefile services/scanner-runner/.dockerignore \
  -t "localhost/stageflow/scanner-runner:$IMAGE_TAG" \
  -f services/scanner-runner/Dockerfile \
  "$REPO_ROOT"

# The orchestrator's health check verifies the job images it launches, and
# claiming waits while either is missing.
echo "[images] Done."
