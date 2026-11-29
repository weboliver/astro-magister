#!/usr/bin/env bash
# Ersteinrichtung der .env (wird von docker/build.sh, docker/start.sh und
# docker/update.sh gesourct — D-05). Eine Quelle für Erzeugung, Volume-Guard,
# Argument-Filter und Abschlussmeldung.
#
# Die Lib setzt bewusst KEIN `set -euo pipefail` — das gehört dem Aufrufer.
# Sie liest die vorhandene .env nie: eine existierende Zieldatei beendet den
# Aufruf sofort (D-02/P-03). Geschrieben wird ausschließlich in eine neu
# erzeugte Datei, atomar über eine Tempdatei im Zielverzeichnis und `mv -f`.
#
# Verwendung:
#   source "${SCRIPT_DIR}/env-setup.sh"
#   ASTRONEX_SETUP_ARGS=("$@")
#   astronex_env_setup_split_args
#   set -- ${ASTRONEX_SETUP_ARGS[@]+"${ASTRONEX_SETUP_ARGS[@]}"}
#   astronex_ensure_env_file "${ENV_FILE}" "${SCRIPT_DIR}/../.env.example"
#   trap 'rc=$?; ASTRONEX_ENV_SETUP_RC=$rc; astronex_env_setup_report; exit $rc' EXIT
#
# Test-Hooks (Muster ENV_DEFAULTS_FILE aus scripts/check-env-defaults.sh):
#   ENV_SETUP_ENV_FILE       — Zieldatei statt Argument 1
#   ENV_SETUP_EXAMPLE_FILE   — Vorlage statt Argument 2
#   ENV_SETUP_DOCKER_BIN     — Docker-CLI (Default `docker`)
#   ENV_SETUP_VOLUME_NAME    — Volume-Name (Default `docker_postgres_data`)
#
# Ergebnisvariablen: ASTRONEX_ENV_CREATED (0/1), ASTRONEX_ENV_FILE,
# ASTRONEX_GENERATED_ADMIN_PASSWORD, ASTRONEX_ENV_DEBUG, ASTRONEX_SETUP_DEBUG,
# ASTRONEX_ENV_SETUP_RC.

# Ein vom Operator gesetztes `bash -x` würde über die Array-Zuweisungen und die
# `[`-Tests jeden gelesenen Wert ausgeben. Die einzige Ausgabe eines Secrets ist die
# eine ADMIN_PASSWORD-Zeile in `astronex_env_setup_report` (D-18) — deshalb hier
# defensiv abschalten, in JEDEM Pfad (Hausform scripts/check-env-defaults.sh:56-59).
set +x 2>/dev/null

# Normalisiert einen Wert wie `_astronex_env_value` in docker/compose-network-env.sh:
# CRLF entfernen, Leerraum an den Rändern trimmen, eine Lage einfacher und doppelter
# Quotes entfernen. Eine Regel für alle, die einen .env-Wert vergleichen.
_astronex_setup_normalize() {
  local value="${1:-}"
  value="${value%$'\r'}"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  value="${value%\"}"; value="${value#\"}"
  value="${value%\'}"; value="${value#\'}"
  printf '%s' "${value}"
}

# Wahr, wenn der Wert (nach Normalisierung) exakt der Platzhalter CHANGE_ME ist —
# ohne Beachtung der Groß-/Kleinschreibung (D-01/D-02a). `${var,,}` gibt es erst ab
# bash 4; hier läuft tr, damit die Lib auch auf der bash 3.2 von macOS funktioniert.
_astronex_setup_is_placeholder() {
  local normalized lower
  normalized="$(_astronex_setup_normalize "${1:-}")"
  lower="$(printf '%s' "${normalized}" | tr '[:upper:]' '[:lower:]')"
  if [ "${lower}" = "change_me" ]; then
    return 0
  fi
  return 1
}

# Erzeugt <byte-count> Zufallsbytes als Hex (2*n Zeichen). Hausform aus
# scripts/test-db.sh:140-145: openssl, sonst /dev/urandom über od.
_astronex_setup_random_hex() {
  local bytes="${1:-16}" out=""
  if command -v openssl >/dev/null 2>&1; then
    out="$(openssl rand -hex "${bytes}" 2>/dev/null || true)"
  fi
  if [ -z "${out}" ]; then
    # `head -c bytes` BYTES, danach hex: das ergibt 2*bytes Zeichen. Vorher stand hier
    # `bytes * 2` Bytes — der Fallback lieferte die doppelte Laenge und die
    # Laengenpruefung unten brach ohne openssl immer ab (WR-06).
    out="$(head -c "${bytes}" /dev/urandom 2>/dev/null | od -An -tx1 | tr -d ' \n' || true)"
  fi
  printf '%s' "${out}"
}

# Eigentümer-UID einer Datei — GNU und BSD. `stat -c` ist GNU-only (PR-04); unter
# BSD-stat würde ein nacktes `$(stat -c …)` den Aufrufer NACHDEM das mv gelaufen ist
# unter `set -e` beenden, das Initialpasswort erschiene nie (D-18). Eine leere
# Antwort überspringt die Warnung.
_astronex_setup_file_uid() {
  local file="$1" uid=""
  uid="$(stat -c '%u' "${file}" 2>/dev/null || stat -f '%u' "${file}" 2>/dev/null || true)"
  printf '%s' "${uid}"
}

# Entfernt die Setup-Flags aus der globalen Array-Variable ASTRONEX_SETUP_ARGS und
# merkt sich den gewählten DEBUG-Wert (`false`/`true`, letztes Flag gewinnt).
# P-02: `update.sh` sichert `pull`/`build` mit `|| true` ab — ein unbekanntes Flag
# würde dort still verschluckt und erst das finale `up` bräche.
# Bash-3.2-tauglich: `local -a` + `+=`, kein `declare -n`; leere Arrays über die
# `${arr[@]+"${arr[@]}"}`-Form (docker/build.sh:119-124).
astronex_env_setup_split_args() {
  local -a kept=()
  local arg
  for arg in ${ASTRONEX_SETUP_ARGS[@]+"${ASTRONEX_SETUP_ARGS[@]}"}; do
    case "${arg}" in
      --production)  ASTRONEX_SETUP_DEBUG="false" ;;
      --debug=false) ASTRONEX_SETUP_DEBUG="false" ;;
      --debug=true)  ASTRONEX_SETUP_DEBUG="true" ;;
      *)             kept+=("${arg}") ;;
    esac
  done
  if [ ${#kept[@]} -gt 0 ]; then
    ASTRONEX_SETUP_ARGS=("${kept[@]}")
  else
    ASTRONEX_SETUP_ARGS=()
  fi
}

# Dreistufige Volume-Prüfung, damit „Volume fehlt“ nie mit „Docker nicht erreichbar“
# verwechselt wird (D-15, P-06, A-03):
#   0 — Volume existiert
#   1 — Volume existiert nicht (docker war erreichbar, inspect scheiterte)
#   2 — Docker-CLI fehlt
#   3 — Docker-Daemon nicht erreichbar (Existenz unbestimmt)
_astronex_env_setup_volume_exists() {
  local docker_bin="${ENV_SETUP_DOCKER_BIN:-docker}"
  local volume_name="${ENV_SETUP_VOLUME_NAME:-docker_postgres_data}"

  if ! command -v "${docker_bin}" >/dev/null 2>&1; then
    echo "FEHLER: Docker-CLI nicht gefunden — die Volume-Prüfung ist ohne Docker nicht möglich; es wurde nichts geschrieben." >&2
    return 2
  fi
  if ! "${docker_bin}" info >/dev/null 2>&1; then
    echo "FEHLER: Docker-Daemon nicht erreichbar — die Existenz des Volumes \"${volume_name}\" ist damit unbestimmt; es wurde nichts geschrieben." >&2
    return 3
  fi
  if "${docker_bin}" volume inspect "${volume_name}" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

# TTY-Frage zur DEBUG-Wahl (D-20, A-02). Reihenfolge: ein per Flag gesetztes
# ASTRONEX_SETUP_DEBUG (aus astronex_env_setup_split_args) gewinnt; sonst wird an
# einem Terminal genau einmal gefragt. Ohne TTY (CI, Pipe, /dev/null) bleibt es beim
# Default true, damit nichts hängt. `n`/`N`/`nein`/`no` ergeben false, alles andere —
# auch EOF und eine unbekannte Eingabe — true. Das Skript schaltet später nie selbst um.
_astronex_env_setup_choose_debug() {
  local answer="" lower=""
  if [ -n "${ASTRONEX_SETUP_DEBUG:-}" ]; then
    case "${ASTRONEX_SETUP_DEBUG}" in
      false|False|FALSE|0|no|nein) printf 'false' ;;
      *)                           printf 'true' ;;
    esac
    return 0
  fi
  if [ -t 0 ]; then
    # Die Frage geht auf stderr: sie ist Terminal-Ausgabe, kein Rückgabewert — und
    # `$( )` im Aufrufer fängt sonst genau diesen Text als DEBUG-Wert ab.
    printf '%s\n' 'Entwicklungsmodus (`DEBUG=true`) oder produktionsnah (`DEBUG=false`)? [DEBUG=true]' >&2
    read -r answer || answer=""
    lower="$(printf '%s' "${answer}" | tr '[:upper:]' '[:lower:]')"
    lower="${lower#"${lower%%[![:space:]]*}"}"
    lower="${lower%"${lower##*[![:space:]]}"}"
    case "${lower}" in
      n|nein|no) printf 'false'; return 0 ;;
    esac
  fi
  printf 'true'
}

# Erzeugt die Zieldatei aus der Vorlage, wenn (und nur wenn) sie fehlt.
#
# Ablauf: existierende Zieldatei ⇒ sofort ASTRONEX_ENV_CREATED=0 zurück, ohne die
# Datei zu öffnen (D-02/P-03). Sonst Volume-Guard, dann Werte erzeugen, Kommentarblock
# voranstellen, jedes exakte CHANGE_ME ersetzen (D-02a), DEBUG/BYPASS_CAPTCHA setzen
# (D-20/D-21), Rechte 600, atomar per mv.
astronex_ensure_env_file() {
  local env_path="${ENV_SETUP_ENV_FILE:-${1:-}}"
  local example_path="${ENV_SETUP_EXAMPLE_FILE:-${2:-}}"
  local volume_name="${ENV_SETUP_VOLUME_NAME:-docker_postgres_data}"
  local volume_rc=0
  local debug_value="" bypass_value="" secret_key="" db_password="" admin_password=""
  local effective_admin="" saw_admin="0"
  local tmp="" prev_umask="" line="" trimmed="" key="" value="" generic=""
  local file_uid="" current_uid=""

  ASTRONEX_ENV_CREATED=0

  if [ -e "${env_path}" ]; then
    return 0
  fi

  if [ -z "${env_path}" ]; then
    echo "FEHLER: kein Zielpfad für die .env angegeben; es wurde nichts geschrieben." >&2
    exit 1
  fi
  if [ ! -f "${example_path}" ]; then
    echo "FEHLER: Vorlage ${example_path} nicht gefunden; es wurde nichts geschrieben." >&2
    exit 1
  fi

  _astronex_env_setup_volume_exists || volume_rc=$?
  case "${volume_rc}" in
    0)
      # D-15 / UI-SPEC §2: Wortlaut ist Vertrag — nichts schreiben, kein Volume anfassen.
      {
        echo "FEHLER: .env fehlt, aber das Volume \"${volume_name}\" existiert bereits."
        echo "Ein neues DB_PASSWORD würde die API von der vorhandenen Datenbank aussperren."
        echo "Nichts wurde geschrieben und kein Volume wurde verändert."
        echo "Ausweg: die alte .env wiederherstellen oder das bekannte DB_PASSWORD selbst in .env eintragen."
      } >&2
      exit 1
      ;;
    2|3)
      # Die Meldung steht bereits auf stderr; nur noch ohne Schreiben abbrechen.
      exit 1
      ;;
    *)
      : # Volume existiert nicht ⇒ erzeugen (der einzige Schreibpfad).
      ;;
  esac

  # DEBUG-Wahl (D-20): das Flag gewinnt, sonst fragt ein Terminal genau einmal,
  # sonst gilt der Default true (CI, Pipe, /dev/null).
  debug_value="$(_astronex_env_setup_choose_debug)"
  # D-21: DEBUG=true ⇒ BYPASS_CAPTCHA=true, damit der Admin sich sofort einloggen kann.
  if [ "${debug_value}" = "true" ]; then
    bypass_value="true"
  else
    bypass_value="false"
  fi

  # D-04: SECRET_KEY 64 Hex (= 32 Byte), DB_PASSWORD 48 Hex (= 24 Byte, URL-tauglich),
  # ADMIN_PASSWORD `Aa1-` + 32 Hex — erfüllt validate_password_strength (P-07).
  secret_key="$(_astronex_setup_random_hex 32)"
  db_password="$(_astronex_setup_random_hex 24)"
  admin_password="Aa1-$(_astronex_setup_random_hex 16)"
  if [ ${#secret_key} -ne 64 ] || [ ${#db_password} -ne 48 ] || [ ${#admin_password} -lt 20 ]; then
    echo "FEHLER: Secret-Erzeugung fehlgeschlagen (openssl und /dev/urandom beide ohne Ergebnis?); es wurde nichts geschrieben." >&2
    exit 1
  fi

  prev_umask="$(umask)"
  umask 077
  tmp="${env_path}.astronex.tmp.$$"

  {
    printf '# Automatisch erzeugt von docker/build.sh — %s\n' "$(date +%Y-%m-%d 2>/dev/null || true)"
    printf '%s\n' '# SECRET_KEY, DB_PASSWORD und ADMIN_PASSWORD wurden hier frisch erzeugt.'
    printf '%s\n' '# ADMIN_PASSWORD ist nur das Erstpasswort des Kontos "admin"; nach der ersten Änderung ist der Wert veraltet.'
    printf '%s\n' '# Vor Produktivbetrieb: DEBUG=false und BYPASS_CAPTCHA=false setzen sowie echte Turnstile-Schlüssel eintragen.'
    printf '\n'

    # PR-05: `|| [ -n "$line" ]` — sonst fällt eine letzte Vorlagenzeile ohne
    # abschließenden Zeilenumbruch still weg.
    while IFS= read -r line || [ -n "${line}" ]; do
      line="${line%$'\r'}"
      trimmed="${line#"${line%%[![:space:]]*}"}"
      case "${trimmed}" in
        ''|\#*)
          printf '%s\n' "${line}"
          ;;
        *=*)
          key="${trimmed%%=*}"
          value="${trimmed#*=}"
          case "${key}" in
            ''|[0-9]*|*[!A-Za-z0-9_]*)
              # Keine reine KEY=VALUE-Zeile (z. B. `export FOO=bar`) — unverändert übernehmen.
              printf '%s\n' "${line}"
              ;;
            DEBUG)
              printf 'DEBUG=%s\n' "${debug_value}"
              ;;
            BYPASS_CAPTCHA)
              printf 'BYPASS_CAPTCHA=%s\n' "${bypass_value}"
              ;;
            *)
              if _astronex_setup_is_placeholder "${value}"; then
                case "${key}" in
                  SECRET_KEY)
                    printf 'SECRET_KEY=%s\n' "${secret_key}"
                    ;;
                  DB_PASSWORD)
                    printf 'DB_PASSWORD=%s\n' "${db_password}"
                    ;;
                  ADMIN_PASSWORD)
                    printf 'ADMIN_PASSWORD=%s\n' "${admin_password}"
                    effective_admin="${admin_password}"
                    saw_admin="1"
                    ;;
                  *)
                    # D-02a: jeder weitere Schlüssel mit exakt CHANGE_ME bekommt einen
                    # generischen starken Hex-Wert (48 Zeichen, URL-tauglich).
                    generic="$(_astronex_setup_random_hex 24)"
                    printf '%s=%s\n' "${key}" "${generic}"
                    ;;
                esac
              else
                printf '%s\n' "${line}"
                if [ "${key}" = "ADMIN_PASSWORD" ]; then
                  effective_admin="$(_astronex_setup_normalize "${value}")"
                  saw_admin="1"
                fi
              fi
              ;;
          esac
          ;;
        *)
          printf '%s\n' "${line}"
          ;;
      esac
    done < "${example_path}"

    if [ "${saw_admin}" != "1" ]; then
      printf 'ADMIN_PASSWORD=%s\n' "${admin_password}"
      effective_admin="${admin_password}"
    fi
  } > "${tmp}" || {
    rm -f "${tmp}"
    umask "${prev_umask}"
    echo "FEHLER: ${tmp} konnte nicht geschrieben werden; es wurde nichts verändert." >&2
    exit 1
  }
  umask "${prev_umask}"

  # P-07: die drei Zeichenklassen von validate_password_strength vor dem mv assertieren —
  # ein zu schwaches Passwort soll hier scheitern, nicht später beim Admin-Anlegen.
  if ! printf '%s\n' "${effective_admin}" | grep -q '[A-Z]' \
    || ! printf '%s\n' "${effective_admin}" | grep -q '[0-9]' \
    || ! printf '%s\n' "${effective_admin}" | grep -q '[^A-Za-z0-9]'; then
    rm -f "${tmp}"
    echo "FEHLER: erzeugtes ADMIN_PASSWORD erfüllt die Stärkeregeln nicht; es wurde nichts geschrieben." >&2
    exit 1
  fi

  chmod 600 "${tmp}" 2>/dev/null || {
    rm -f "${tmp}"
    echo "FEHLER: chmod 600 auf ${tmp} fehlgeschlagen; es wurde nichts verändert." >&2
    exit 1
  }

  # Race-Schutz (D-02): zwischen Prüfung und mv darf niemand die Zieldatei angelegt haben.
  if [ -e "${env_path}" ]; then
    rm -f "${tmp}"
    echo "FEHLER: ${env_path} wurde während der Erzeugung angelegt; nichts überschrieben." >&2
    exit 1
  fi
  if ! mv -f "${tmp}" "${env_path}"; then
    rm -f "${tmp}"
    echo "FEHLER: ${env_path} konnte nicht angelegt werden; es wurde nichts verändert." >&2
    exit 1
  fi

  ASTRONEX_ENV_CREATED=1
  ASTRONEX_ENV_FILE="${env_path}"
  ASTRONEX_GENERATED_ADMIN_PASSWORD="${effective_admin}"
  ASTRONEX_ENV_DEBUG="${debug_value}"

  # P-05: die API liest die 600-Datei als UID 1000 über den Bind-Mount. Fremder
  # Eigentümer ist ein Hinweis, kein Abbruch — und zwischen dem mv und `return 0`
  # darf nichts unter `set -e` scheitern (PR-04).
  file_uid="$(_astronex_setup_file_uid "${env_path}")"
  current_uid="$(id -u 2>/dev/null || true)"
  if [ -n "${file_uid}" ] && [ -n "${current_uid}" ] && [ "${file_uid}" != "${current_uid}" ]; then
    echo "WARNUNG: ${env_path} gehört UID ${file_uid}, das Skript läuft als UID ${current_uid}." >&2
    echo "WARNUNG: Die API liest die Datei (Modus 600) als UID 1000 über den Bind-Mount — als Repo-Eigentümer (UID 1000) ausführen." >&2
  fi

  return 0
}

# Abschlussmeldung — nur im Lauf, der die .env erzeugt hat (D-17/D-18), und genau
# einmal über den EXIT-Trap des Aufrufers (P-01). Genau ein Wert wird gedruckt:
# ADMIN_PASSWORD. Checkliste und Produktivblock ergänzt 54.2-04; D-16: der Wert
# bleibt unverändert in der .env stehen — dieser Report leert oder löscht ihn nie.
astronex_env_setup_report() {
  if [ "${ASTRONEX_ENV_CREATED:-0}" != "1" ]; then
    return 0
  fi

  echo
  echo "Einrichtung abgeschlossen: .env wurde aus .env.example erzeugt."
  echo
  echo "  Admin-Login:  Benutzer \"admin\""
  echo "  Initialpasswort (ADMIN_PASSWORD): ${ASTRONEX_GENERATED_ADMIN_PASSWORD:-}"
  echo "    → wird nur in diesem Lauf angezeigt; steht sonst in der .env."
  echo "    → nach der ersten Änderung ist der Wert veraltet."
  echo

  # UI-SPEC §3 Invariante 6 / P-01: scheiterte der Stack-Start, sagt die Meldung es —
  # das Passwort steht dann nur noch in der Datei.
  if [ -n "${ASTRONEX_ENV_SETUP_RC:-}" ] && [ "${ASTRONEX_ENV_SETUP_RC}" != "0" ]; then
    echo "Hinweis: der Stack-Start ist fehlgeschlagen (Exit ${ASTRONEX_ENV_SETUP_RC}) — das Initialpasswort steht in der .env."
  fi

  # D-19: Checkliste der offenen Fremdwerte — je Zeile Variable, Zweck und Herkunft,
  # nie ein Wert (UI-SPEC §3 Invariante 2). Feste Spaltenform aus UI-SPEC §3.
  echo 'Offene Fremdwerte (Variable — Zweck — woher):'
  printf '  %-26s %-32s %s\n' 'API_KEY' 'Perplexity-Zugang' 'Perplexity-Konsole'
  printf '  %-26s %-32s %s\n' 'MISTRAL_API_KEY' 'nur bei CHAT_PROVIDER=mistral' 'Mistral-Konsole'
  if [ "${ASTRONEX_ENV_DEBUG:-true}" = "false" ]; then
    # D-21: bei DEBUG=false bleiben die Turnstile-Schlüssel blockierend — ohne sie ist
    # weder Login noch Registrierung möglich.
    printf '  %-26s %-32s %s\n' 'TURNSTILE_SECRET_KEY' 'Captcha-Server (blockierend)' 'Cloudflare Turnstile'
    printf '  %-26s %-32s %s\n' 'VITE_TURNSTILE_SITE_KEY' 'Captcha-Widget (blockierend)' 'Cloudflare Turnstile'
    echo '  Blockierend: ohne die beiden Turnstile-Schlüssel ist weder Login noch Registrierung möglich.'
  else
    printf '  %-26s %-32s %s\n' 'TURNSTILE_SECRET_KEY' 'Captcha-Serverprüfung' 'Cloudflare Turnstile'
    printf '  %-26s %-32s %s\n' 'VITE_TURNSTILE_SITE_KEY' 'Captcha-Widget im Browser' 'Cloudflare Turnstile'
  fi
  printf '  %-26s %-32s %s\n' 'LETSENCRYPT_DOMAINS' 'nur Produktiv-HTTPS' 'eigene Domain'
  printf '  %-26s %-32s %s\n' 'LETSENCRYPT_EMAIL' 'nur Produktiv-HTTPS' 'eigene Adresse'
  printf '  %-26s %-32s %s\n' 'NGINX_SERVER_NAME' 'nur Produktiv-HTTPS' 'eigene Domain'
  echo

  # D-22: abgesetzter Warnblock mit GENAU zwei Punkten — alles Weitere steht in der
  # Checkliste oben, nie ein dritter Punkt.
  echo 'Vor Produktivbetrieb:'
  echo '  1. DEBUG=false setzen (damit auch BYPASS_CAPTCHA=false).'
  echo '  2. Echte Turnstile-Schlüssel eintragen — ohne sie ist weder Login noch Registrierung möglich.'
}
