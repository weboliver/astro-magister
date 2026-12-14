#!/usr/bin/env bash
# docker/pg-version-guard.sh — Sperre gegen ein PG16-Volume unter dem PG18-Entrypoint
# (CR-01, D-21/U-01). Wird von docker/build.sh, docker/start.sh und docker/update.sh
# gesourct, bevor Compose irgendetwas baut, zieht oder startet.
#
# Warum: PostgreSQL 18 legt seinen Cluster unter <major>/docker/ ab und setzt PGDATA
# fest; der Mount zeigt auf den ELTERNpfad (/var/lib/postgresql). Ein 1.2-Volume trägt
# PG_VERSION dagegen an der Volume-Wurzel. Der PG18-Entrypoint findet dort keine
# Version, ruft initdb in /var/lib/postgresql/18/docker auf und die Altdaten wirken
# verschwunden — der leere Cluster startet neben ihnen. Diese Lib prüft die LAGE der
# PG_VERSION vor dem ersten Compose-Aufruf.
#
# Die Lib setzt bewusst keine eigenen Shell-Optionen — die gehören dem Aufrufer. Sie
# legt kein Volume an, zieht kein Image nach und gibt nie ein Secret oder einen
# .env-Inhalt aus: Meldungen nennen nur Volume-Name und gefundene Major-Version.
#
# Verwendung:
#   # shellcheck source=docker/pg-version-guard.sh
#   source "${SCRIPT_DIR}/pg-version-guard.sh"
#   astronex_pg_version_guard
#
# Rückgabe:
#   0 — Volume frisch (leer) oder PG18 (PG_VERSION nur unter <major>/docker/)
#   2 — PG16-Volume (Sperre) oder Zustand nicht messbar (fail-closed)
#
# Test-Hooks (Muster docker/env-setup.sh):
#   PG_GUARD_DOCKER_BIN — Docker-CLI (Default `docker`)
#   PG_GUARD_IMAGE      — erstes Lese-Image (Default: die eingebaute Kandidatenliste)
#   ENV_SETUP_VOLUME_NAME — Volume-Name (Default `${ASTRONEX_VOLUME_PREFIX:-docker}_postgres_data`)

astronex_pg_version_guard() {
  local docker_bin="${PG_GUARD_DOCKER_BIN:-docker}"
  local volume="${ENV_SETUP_VOLUME_NAME:-${ASTRONEX_VOLUME_PREFIX:-docker}_postgres_data}"
  local db_ct="${ASTRONEX_PROJECT_NAME:-astronex}-db"
  local db_image="" image="" candidate="" major=""

  if ! command -v "${docker_bin}" >/dev/null 2>&1; then
    echo "FEHLER: Docker-CLI '${docker_bin}' nicht gefunden — der Zustand des Postgres-Volumes \"${volume}\" ist damit unbestimmt; es wurde nichts gestartet." >&2
    return 2
  fi
  if ! "${docker_bin}" info >/dev/null 2>&1; then
    echo "FEHLER: Docker-Daemon nicht erreichbar — der Zustand des Postgres-Volumes \"${volume}\" ist damit unbestimmt; es wurde nichts gestartet." >&2
    return 2
  fi

  # Kein Volume: frische Installation, der PG18-Entrypoint legt den Baum selbst an.
  # Die Prüfung steht VOR jedem Mount — ein `docker run --volume` auf ein fehlendes
  # Volume würde es anlegen (T-62.1-20).
  if ! "${docker_bin}" volume inspect "${volume}" >/dev/null 2>&1; then
    return 0
  fi

  # Lese-Image ohne impliziten Pull: das erste LOKAL vorhandene. Auf einem 1.2-Host
  # ist postgres:16-alpine sicher da, postgres:18.7-alpine aber noch nicht — ein
  # `docker run` würde es sonst still nachziehen bzw. offline scheitern. Muster
  # `measure_image` aus docker/pg-upgrade.sh, nur mit `docker image inspect`.
  db_image="$("${docker_bin}" inspect -f '{{.Config.Image}}' "${db_ct}" 2>/dev/null || true)"
  for candidate in "${PG_GUARD_IMAGE:-}" "postgres:18.7-alpine" "postgres:16-alpine" "${db_image}"; do
    [ -n "${candidate}" ] || continue
    if "${docker_bin}" image inspect "${candidate}" >/dev/null 2>&1; then
      image="${candidate}"
      break
    fi
  done
  if [ -z "${image}" ]; then
    echo "FEHLER: Lese-Image fehlt (docker pull postgres:18.7-alpine) — der Zustand des Postgres-Volumes \"${volume}\" ist nicht messbar; es wurde nichts gestartet." >&2
    return 2
  fi

  # `-v`-Kurzform statt `--mount`: die No-Copy-Option der Langform ist in der
  # Kurzform ein anderer Bezeichner — `nocopy` schaltet den Populate-Schritt ab
  # (gemessen: `:ro,nocopy` → Exit 0; die Langform-Schreibweise in `-v` ergibt
  # `invalid mode`/Exit 125 — K-02). stderr bleibt sichtbar: der Exit-Code allein
  # sagt nicht, WARUM `docker run` gescheitert ist (Daemon, fehlendes Image,
  # belegtes Volume).
  if ! major="$("${docker_bin}" run --rm --volume "${volume}:/v:ro,nocopy" --entrypoint sh "${image}" -c 'if [ -f /v/PG_VERSION ]; then cat /v/PG_VERSION; fi')"; then
    echo "FEHLER: PG_VERSION im Volume \"${volume}\" ist nicht messbar (docker run mit ${image} gescheitert) — fail-closed, es wurde nichts gestartet." >&2
    return 2
  fi
  major="$(printf '%s' "${major}" | tr -d '\r\n')"

  # Leere Ausgabe: PG18 (PG_VERSION liegt unter 18/docker/) oder frisch — beides
  # darf starten. Diskriminator ist die Lage, nicht der Wert.
  if [ -z "${major}" ]; then
    return 0
  fi
  case "${major}" in
    ''|*[!0-9]*)
      echo "FEHLER: PG_VERSION an der Wurzel des Volumes \"${volume}\" ist nicht numerisch ('${major}') — der Zustand ist unbestimmt; es wurde nichts gestartet." >&2
      return 2
      ;;
  esac
  if [ "${major}" -lt 18 ]; then
    echo "FEHLER: Das Postgres-Volume \"${volume}\" gehört zu PostgreSQL ${major} (PG_VERSION an der Volume-Wurzel). PostgreSQL 18 erwartet seinen Cluster unter 18/docker/ — ein Start würde einen LEEREN PG18-Cluster neben den Altdaten anlegen (CR-01)." >&2
    echo "FEHLER: Erst upgraden: 'bash docker/pg-upgrade.sh dump' (Schritte 4–6 aus 62.1-UPGRADE-1.2-1.3.md: Schreibzugriffe anhalten, Dump, apply/apply --apply), danach erneut starten. Es wurde nichts gestartet." >&2
    return 2
  fi
  return 0
}
