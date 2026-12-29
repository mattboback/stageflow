#!/usr/bin/env bash
set -euo pipefail

# Renders the production Quadlet units from the *.in templates next to this
# script. A deployment control plane can run it on every deploy,
# restart and drift check; production secrets live outside the source tree.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE_DIR="${SCRIPT_DIR}"
OUTPUT_DIR="${QUADLET_DIR:-${HOME}/.config/containers/systemd}"
USER_SYSTEMD_DIR="${USER_SYSTEMD_DIR:-${HOME}/.config/systemd/user}"
SKIP_STAGEFLOW_TARGET_BACKUP="${SKIP_STAGEFLOW_TARGET_BACKUP:-0}"

ENV_FILE="${ENV_FILE:-${XDG_CONFIG_HOME:-${HOME}/.config}/stageflow/production.env}"
APP_ENV_FILE="${APP_ENV_FILE:-${ENV_FILE}}"
POSTGRES_ENV_FILE="${POSTGRES_ENV_FILE:-${APP_ENV_FILE}}"
API_ENV_FILE="${API_ENV_FILE:-${APP_ENV_FILE}}"
ORCHESTRATOR_ENV_FILE="${ORCHESTRATOR_ENV_FILE:-${APP_ENV_FILE}}"
NETWORK_NAME="${STAGEFLOW_NETWORK_NAME:-${NETWORK_NAME:-stageflow_net}}"
JOBS_NETWORK_NAME="${STAGEFLOW_JOBS_NETWORK_NAME:-stageflow_jobs}"

# Units run the images tagged IMAGE_TAG. The control plane passes the commit
# SHA it built; without one, render what is deployed now (the state file's
# current= line, which the control plane writes).
STATE_FILE="${STAGEFLOW_STATE_FILE:-${XDG_STATE_HOME:-${HOME}/.local/state}/stageflow/image-tags}"
if [[ -z "${IMAGE_TAG:-}" && -f "${STATE_FILE}" ]]; then
  IMAGE_TAG="$(sed -n 's/^current=//p' "${STATE_FILE}")"
fi
IMAGE_TAG="${IMAGE_TAG:-}"

if [[ ! "${IMAGE_TAG}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "quadlet-install: set IMAGE_TAG, or record current=<tag> in ${STATE_FILE}" >&2
  exit 1
fi

for required_env_file in "${POSTGRES_ENV_FILE}" "${API_ENV_FILE}" "${ORCHESTRATOR_ENV_FILE}"; do
  if [[ ! -f "${required_env_file}" ]]; then
    echo "quadlet-install: missing env file: ${required_env_file}" >&2
    exit 1
  fi
done

mkdir -p "${OUTPUT_DIR}"

# Prune: a rendered StageFlow unit whose template is gone is stopped, unmasked
# and deleted, so removing a template removes the service.
for rendered in "${OUTPUT_DIR}"/stageflow*.container "${OUTPUT_DIR}"/stageflow*.pod "${OUTPUT_DIR}"/stageflow*.network; do
  [[ -f "${rendered}" ]] || continue
  filename="$(basename "${rendered}")"
  [[ -f "${TEMPLATE_DIR}/${filename}.in" ]] && continue

  case "${filename}" in
    *.container) service="${filename%.container}.service" ;;
    *.pod) service="${filename%.pod}-pod.service" ;;
    *.network) service="${filename%.network}-network.service" ;;
  esac
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user stop "${service}" >/dev/null 2>&1 || true
    systemctl --user reset-failed "${service}" >/dev/null 2>&1 || true
    systemctl --user unmask "${service}" >/dev/null 2>&1 || true
  fi
  rm -f "${rendered}"
  echo "Pruned ${rendered} (no template)"
done

escape_sed() {
  printf '%s' "$1" | sed -e 's/[&|]/\\&/g'
}

read_env_value() {
  local file="$1"
  local target_key="$2"
  local line key value found="" found_any=0

  [[ -f "$file" ]] || return 1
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
    [[ "$key" == "$target_key" ]] || continue
    if [[ ${#value} -ge 2 ]]; then
      if [[ "$value" == \"*\" && "$value" == *\" ]]; then
        value="${value:1:${#value}-2}"
      elif [[ "$value" == \'*\' && "$value" == *\' ]]; then
        value="${value:1:${#value}-2}"
      fi
    fi
    found="$value"
    found_any=1
  done < "$file"

  (( found_any == 1 )) || return 1
  printf '%s' "$found"
}

resolve_api_policy() {
  local key="$1"
  local default_value="$2"
  local value

  if [[ -v "$key" && -n "${!key}" ]]; then
    printf '%s' "${!key}"
    return 0
  fi
  if value="$(read_env_value "${API_ENV_FILE}" "$key")" && [[ -n "$value" ]]; then
    printf '%s' "$value"
    return 0
  fi
  if [[ "${APP_ENV_FILE}" != "${API_ENV_FILE}" ]] && \
     value="$(read_env_value "${APP_ENV_FILE}" "$key")" && [[ -n "$value" ]]; then
    printf '%s' "$value"
    return 0
  fi
  printf '%s' "$default_value"
}

PLATFORM_API_ALLOW_PRIVATE_TARGETS_VAL="$(resolve_api_policy PLATFORM_API_ALLOW_PRIVATE_TARGETS false)"
PLATFORM_API_MAX_PAGES_VAL="$(resolve_api_policy PLATFORM_API_MAX_PAGES 100)"
PLATFORM_API_ZIP_UPLOAD_ENABLED_VAL="$(resolve_api_policy PLATFORM_API_ZIP_UPLOAD_ENABLED false)"

APP_ENV_FILE_ESC="$(escape_sed "${APP_ENV_FILE}")"
POSTGRES_ENV_FILE_ESC="$(escape_sed "${POSTGRES_ENV_FILE}")"
API_ENV_FILE_ESC="$(escape_sed "${API_ENV_FILE}")"
ORCHESTRATOR_ENV_FILE_ESC="$(escape_sed "${ORCHESTRATOR_ENV_FILE}")"
NETWORK_NAME_ESC="$(escape_sed "${NETWORK_NAME}")"
JOBS_NETWORK_NAME_ESC="$(escape_sed "${JOBS_NETWORK_NAME}")"
IMAGE_TAG_ESC="$(escape_sed "${IMAGE_TAG}")"
PLATFORM_API_ALLOW_PRIVATE_TARGETS_ESC="$(escape_sed "${PLATFORM_API_ALLOW_PRIVATE_TARGETS_VAL}")"
PLATFORM_API_MAX_PAGES_ESC="$(escape_sed "${PLATFORM_API_MAX_PAGES_VAL}")"
PLATFORM_API_ZIP_UPLOAD_ENABLED_ESC="$(escape_sed "${PLATFORM_API_ZIP_UPLOAD_ENABLED_VAL}")"

for template in "${TEMPLATE_DIR}"/*.in; do
  filename="$(basename "${template}")"

  output_path="${OUTPUT_DIR}/${filename%.in}"
  sed \
    -e "s|@APP_ENV_FILE@|${APP_ENV_FILE_ESC}|g" \
    -e "s|@POSTGRES_ENV_FILE@|${POSTGRES_ENV_FILE_ESC}|g" \
    -e "s|@API_ENV_FILE@|${API_ENV_FILE_ESC}|g" \
    -e "s|@ORCHESTRATOR_ENV_FILE@|${ORCHESTRATOR_ENV_FILE_ESC}|g" \
    -e "s|@NETWORK_NAME@|${NETWORK_NAME_ESC}|g" \
    -e "s|@JOBS_NETWORK_NAME@|${JOBS_NETWORK_NAME_ESC}|g" \
    -e "s|@IMAGE_TAG@|${IMAGE_TAG_ESC}|g" \
    -e "s|@PLATFORM_API_ALLOW_PRIVATE_TARGETS@|${PLATFORM_API_ALLOW_PRIVATE_TARGETS_ESC}|g" \
    -e "s|@PLATFORM_API_MAX_PAGES@|${PLATFORM_API_MAX_PAGES_ESC}|g" \
    -e "s|@PLATFORM_API_ZIP_UPLOAD_ENABLED@|${PLATFORM_API_ZIP_UPLOAD_ENABLED_ESC}|g" \
    "${template}" > "${output_path}"
  echo "Installed ${output_path}"
done

# systemd prefers unit files from ~/.config/systemd/user over quadlet-generated targets.
# Make the repo authoritative by also installing stageflow.target there.
USER_TARGET="${USER_SYSTEMD_DIR}/stageflow.target"
RENDERED_TARGET="${OUTPUT_DIR}/stageflow.target"

if [[ ! -f "${RENDERED_TARGET}" ]]; then
  echo "quadlet-install: missing rendered target: ${RENDERED_TARGET}" >&2
  exit 1
fi

mkdir -p "${USER_SYSTEMD_DIR}"

if ! cmp -s "${RENDERED_TARGET}" "${USER_TARGET}" 2>/dev/null; then
  if [[ "${SKIP_STAGEFLOW_TARGET_BACKUP}" != "1" && -f "${USER_TARGET}" ]]; then
    timestamp="$(date +%Y%m%d_%H%M%S)"
    backup_dir="${USER_SYSTEMD_DIR}/_backup_stageflow_${timestamp}"
    mkdir -p "${backup_dir}"
    cp "${USER_TARGET}" "${backup_dir}/stageflow.target"
    echo "Backed up ${USER_TARGET} -> ${backup_dir}/stageflow.target"
  fi

  cp "${RENDERED_TARGET}" "${USER_TARGET}"
  echo "Installed ${USER_TARGET}"
else
  echo "stageflow.target unchanged: ${USER_TARGET}"
fi

if command -v systemctl >/dev/null 2>&1; then
  systemctl --user daemon-reload
fi
