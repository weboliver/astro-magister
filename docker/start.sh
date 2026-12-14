#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"
ENV_FILE="${SCRIPT_DIR}/../.env"

# Projektname und abgeleitete Docker-Objekte (siehe docker/compose-project.sh).
# Default `astronex`; ASTRONEX_PROJECT_NAME adressiert einen zweiten Stack.
# shellcheck source=docker/compose-project.sh
source "${SCRIPT_DIR}/compose-project.sh"
astronex_project_env
PROJECT_NAME="${ASTRONEX_PROJECT_NAME}"

# Swiss-Ephemeris-Erweiterung architekturrichtig bereitstellen (siehe build.sh).
# shellcheck source=docker/pysw-extension.sh
source "${SCRIPT_DIR}/pysw-extension.sh"
astronex_ensure_pysw_extension "${SCRIPT_DIR}/.." || true

# Ersteinrichtung über die gemeinsame Lib (D-05) — identisch zu docker/build.sh:
# fehlende .env aus .env.example (Volume-Guard, atomar, Modus 600), Setup-Flags
# (--production/--debug=…) aus "$@" entfernen, bevor Compose sie sieht (P-02).
# shellcheck source=docker/env-setup.sh
source "${SCRIPT_DIR}/env-setup.sh"
ASTRONEX_SETUP_ARGS=("$@")
astronex_env_setup_split_args
set -- ${ASTRONEX_SETUP_ARGS[@]+"${ASTRONEX_SETUP_ARGS[@]}"}
astronex_ensure_env_file "${ENV_FILE}" "${SCRIPT_DIR}/../.env.example"

# Abschlussmeldung genau einmal über den EXIT-Trap, mit dem echten Exit-Code (P-01).
if [ "${ASTRONEX_ENV_CREATED:-0}" = "1" ]; then
  trap 'rc=$?; ASTRONEX_ENV_SETUP_RC=$rc; astronex_env_setup_report; exit $rc' EXIT
fi

# CR-01: ein 1.2-Volume (PG16 an der Volume-Wurzel) darf keinen leeren PG18-Cluster
# starten — die Sperre liest die Lage der PG_VERSION vor jedem Compose-Aufruf.
# shellcheck source=docker/pg-version-guard.sh
source "${SCRIPT_DIR}/pg-version-guard.sh"
astronex_pg_version_guard

# shellcheck source=docker/compose-network-env.sh
source "${SCRIPT_DIR}/compose-network-env.sh"
astronex_network_env "${ENV_FILE}"

# Kein `exec`: nach dem Start läuft der EXIT-Trap und druckt die Abschlussmeldung (P-01).
rc=0
docker compose --project-name "${PROJECT_NAME}" --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" up -d "$@" || rc=$?
exit $rc
