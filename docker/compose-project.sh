#!/usr/bin/env bash
# Projektname und die daraus abgeleiteten Docker-Objekte (wird von docker/build.sh,
# docker/start.sh, docker/stop.sh und docker/update.sh gesourced).
#
# ASTRONEX_PROJECT_NAME wählt den Stack (Default `astronex`). Container-Namen, Netzwerk
# und Volumes werden daraus abgeleitet: Docker erzwingt eindeutige `container_name`,
# Netz- und Volume-Namen, ein zweiter Stack — etwa eine Wegwerf-Umgebung — könnte sonst
# neben dem Standard-Stack gar nicht existieren. Mit einem eigenen Namen bekommt er
# eigene Container, ein eigenes Netz und eigene Volumes und lässt den Standard-Stack
# unberührt.
#
# Die historischen Volume-Namen `docker_*` bleiben für den Standardnamen unverändert:
# sie kommen aus dem Verzeichnisnamen, nicht aus dem Projektnamen. Ein abweichender Name
# bekommt sein eigenes Präfix `<name>_*` — sonst würde er die Datenbank des
# Standard-Stacks mounten (Datenverlust-Risiko, nicht nur eine Kollision).
#
# Die Image-Tags (`astronex-api:dev`, `astronex-nginx:letsencrypt`) bleiben bewusst
# unabhängig vom Projektnamen: Images sind unveränderlicher Build-Output, kein
# Laufzeitzustand. Beide Stacks können dasselbe Image benutzen; wer getrennte Images
# braucht, baut sie über einen eigenen Tag.
#
# Verwendung:
#   source "${SCRIPT_DIR}/compose-project.sh"
#   astronex_project_env

# Setzt ASTRONEX_PROJECT_NAME und ASTRONEX_VOLUME_PREFIX und exportiert sie für
# docker compose. Bei einem abweichenden Namen werden zusätzlich NETWORK_NAME (sonst
# gewinnt `astronex_internal` aus der .env) und ENV_SETUP_VOLUME_NAME (Volume-Guard der
# .env-Ersteinrichtung) auf die abgeleiteten Werte gesetzt.
astronex_project_env() {
  local name="${ASTRONEX_PROJECT_NAME:-astronex}"
  local prefix="${ASTRONEX_VOLUME_PREFIX:-}"

  # Compose akzeptiert für Projektnamen nur ^[a-z0-9][a-z0-9_-]*$. Geprüft wird hier,
  # damit ein Tippfehler nicht erst in einem Compose-Fehler landet — und damit ein Wert
  # wie `../x` nie in einem Volume-Namen auftaucht, den dieser Code weiterreicht.
  case "${name}" in
    ''|*[!a-z0-9_-]*)
      echo "Fehler: ASTRONEX_PROJECT_NAME='${name}' ist kein gültiger Compose-Projektname (erlaubt: a-z, 0-9, '_' und '-', erstes Zeichen a-z oder 0-9)." >&2
      exit 1
      ;;
  esac
  case "${name}" in
    [a-z0-9]*) ;;
    *)
      echo "Fehler: ASTRONEX_PROJECT_NAME='${name}' muss mit einem Buchstaben oder einer Ziffer beginnen." >&2
      exit 1
      ;;
  esac

  if [ "${name}" = "astronex" ]; then
    # Standardname: das historische Präfix `docker` bleibt. Ein Wechsel auf
    # `astronex_*` würde bestehende Installationen von ihren Daten trennen.
    prefix="${prefix:-docker}"
    # NETWORK_NAME kommt unverändert aus der .env (Default `astronex_internal`); hier
    # nichts exportieren, damit die .env weiterhin Vorrang hat.
  else
    prefix="${prefix:-${name}}"
    # `astronex_internal` steht fest in der .env und würde sonst gewinnen: die
    # Prozessumgebung schlägt `--env-file`. Nur ein ausdrücklich gesetzter Wert bleibt.
    : "${NETWORK_NAME:=${name}_internal}"
    export NETWORK_NAME
  fi

  # Der Volume-Guard der .env-Ersteinrichtung prüft genau das Postgres-Volume dieses
  # Stacks, nicht das des Standard-Stacks.
  : "${ENV_SETUP_VOLUME_NAME:=${prefix}_postgres_data}"

  export ASTRONEX_PROJECT_NAME="${name}"
  export ASTRONEX_VOLUME_PREFIX="${prefix}"
  export ENV_SETUP_VOLUME_NAME
}
