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

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "Fehler: .env nicht gefunden: ${ENV_FILE}" >&2
  exit 1
fi

exec docker compose --project-name "${PROJECT_NAME}" --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" stop "$@"