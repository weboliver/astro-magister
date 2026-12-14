#!/usr/bin/env bash
# docker/pg-version-guard-probe.sh — Wegwerf-Probe für docker/pg-version-guard.sh
# (U-01/CR-01, D-21). Drei eigens angelegte Volumes decken die drei Zustände ab:
#   frisch   (leer)                  → Guard 0 (Start erlaubt)
#   PG16     (PG_VERSION=16 an der Wurzel) → Guard 2 (Sperre)
#   PG18     (nur 18/docker/PG_VERSION=18) → Guard 0 (Start erlaubt)
# Dazu der fail-closed-Fall ohne Docker-CLI (PG_GUARD_DOCKER_BIN=/nonexistent) → 2.
# Alle Volumes tragen das Präfix pg-guard-probe und werden im EXIT-Trap entfernt —
# der Lauf hinterlässt kein Volume.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WRITER_IMAGE="alpine:3.24"
PREFIX="pg-guard-probe-$$"
FRESH="${PREFIX}-fresh"
PG16="${PREFIX}-pg16"
PG18="${PREFIX}-pg18"
FAIL=0

cleanup() {
  docker volume rm -f "${FRESH}" "${PG16}" "${PG18}" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

# Ruft den Guard in einer eigenen Shell auf und gibt seinen Exit-Code aus.
run_guard() {  # $1=Volume-Name
  local rc=0
  GUARD_DIR="${SCRIPT_DIR}" ENV_SETUP_VOLUME_NAME="$1" \
    bash -c 'source "${GUARD_DIR}/pg-version-guard.sh"; astronex_pg_version_guard' || rc=$?
  printf '%s' "${rc}"
}

check() {  # $1=Fall  $2=Volume  $3=Soll-Code
  local got
  got="$(run_guard "$2")"
  if [ "${got}" = "$3" ]; then
    printf 'OK   %-12s Soll %s, Ist %s\n' "$1" "$3" "${got}"
  else
    printf 'ABWEICHUNG %-12s Soll %s, Ist %s\n' "$1" "$3" "${got}" >&2
    FAIL=1
  fi
}

docker volume create "${FRESH}" >/dev/null
docker volume create "${PG16}" >/dev/null
docker volume create "${PG18}" >/dev/null

docker run --rm --volume "${PG16}:/v" --entrypoint sh "${WRITER_IMAGE}" \
  -c 'printf "16\n" > /v/PG_VERSION' >/dev/null
docker run --rm --volume "${PG18}:/v" --entrypoint sh "${WRITER_IMAGE}" \
  -c 'mkdir -p /v/18/docker && printf "18\n" > /v/18/docker/PG_VERSION' >/dev/null

check "frisch" "${FRESH}" 0
check "PG16" "${PG16}" 2
check "PG18" "${PG18}" 0

# Fail-closed: ohne Docker-CLI ist der Zustand unbestimmt und der Guard sperrt.
rc=0
GUARD_DIR="${SCRIPT_DIR}" ENV_SETUP_VOLUME_NAME="${FRESH}" PG_GUARD_DOCKER_BIN=/nonexistent \
  bash -c 'source "${GUARD_DIR}/pg-version-guard.sh"; astronex_pg_version_guard' || rc=$?
if [ "${rc}" = "2" ]; then
  printf 'OK   %-12s Soll 2, Ist %s\n' "ohne-docker" "${rc}"
else
  printf 'ABWEICHUNG %-12s Soll 2, Ist %s\n' "ohne-docker" "${rc}" >&2
  FAIL=1
fi

if [ "${FAIL}" -ne 0 ]; then
  echo "GUARD-PROBE-FEHLER" >&2
  exit 1
fi
echo "GUARD-PROBE-OK"
exit 0
