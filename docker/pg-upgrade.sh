#!/usr/bin/env bash
# docker/pg-upgrade.sh — der gemessene Weg von PostgreSQL 16 auf 18.7 (Phase 57).
#
# Betrieblicher Vertrag (linear, kein Saldo-Pruefer):
#   Exit 0 — der Modus ist vollstaendig gelaufen, alle Messungen sind gruen.
#   Exit 1 — eine Messung oder ein Verify ist fehlgeschlagen (nach der ersten
#            Nebenwirkung ist das ein Befund, kein Vorbedingungsfehler).
#   Exit 2 — eine Vorbedingung ist verletzt; es wurde NICHTS veraendert.
#            Exit 2 schlaegt Befund 1.
#
# Zwei Regeln, die nicht verhandelbar sind:
#   - Readiness ausschliesslich ueber eine echte SQL-Abfrage (`psql ... -tAc 'select 1'`),
#     nie ueber einen Socket- oder Binaer-Check: waehrend initdb laeuft ein temporaerer
#     Server auf dem Socket und beantwortet ihn bereits.
#   - kein Shell-Tracing und keine Secrets auf argv: Zugangsdaten kommen per printenv
#     aus dem laufenden Container, Wegwerf-Passwoerter nur ueber eine 0600-Datei mit
#     --env-file. Die .env wird nie gesourct und nie ausgewertet.
#
# Modi:
#   dump      vollstaendiger pg_dump aus dem laufenden Quell-Container, Hash, Manifest
#             und ein Wegwerf-Restore in postgres:18.7-alpine als Beweis
#   apply     Volume-Kopie + Copy-Check (ohne --apply endet es hier); erst --apply
#             tauscht das Live-Volume, startet PG18 und restauriert den Dump
#   rollback  Rueckweg: die Kopie der bisherigen Major-Version aus dem Backup-Volume
#             zurueck in das kanonische Live-Volume, dann db + api starten. Setzt den
#             Compose-Revert voraus (Image der bisherigen Major-Version) und schreibt
#             ihn nicht selbst; ohne --apply zeigt er nur Vorbedingungen und Ablauf.
#             Ausschliesslich von Hand gestartet — apply faellt nie hierher zurueck (D-12).
#   ohne Modus bzw. --dry-run: zeigt den Ablauf samt Vorbedingungen und aendert nichts
#
# Belege (U-02/D-22): alle Laufartefakte (pg-upgrade.txt, pg-upgrade-signature.txt,
# rowcounts-*/sequences-*.txt) liegen im gitignorierten, publish-verbotenen backups/
# unterhalb des Repo-Roots — nicht in .planning/, das nicht veroeffentlicht wird und
# im Betreiber-Checkout ein fremdes Phasenverzeichnis hinterliesse. Eine gesetzte
# Umgebungsvariable PG_UPGRADE_EVIDENCE_DIR ueberschreibt den Ort. Die Belege der
# Phase 57 im damaligen Phasenverzeichnis bleiben unveraendert liegen und werden nicht
# fortgeschrieben.
#
# Funktionen: log, ok, fail, precondition, ensure_evidence_dir, db_credentials,
# db_credentials_env, manifest_value, psql_ta, psql_tt, read_counts, read_sequences,
# wait_db_ready, evidence_section, run_logged, usage, mode_dump, throwaway_pg18_verify,
# assert_apply_preconditions, assert_copy_preconditions, assert_swap_preconditions,
# select_dump, copy_volume, copy_check, swap_and_restore, live_verify, mode_apply,
# rollback_preconditions, rollback_copy, mode_rollback.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"
ENV_FILE="${ROOT}/.env"

# shellcheck source=docker/compose-project.sh
source "${SCRIPT_DIR}/compose-project.sh"
# compose-project.sh beendet sich bei ungueltigem ASTRONEX_PROJECT_NAME mit 1; im
# 0/1/2-Vertrag DIESES Skripts ist das eine Vorbedingung (nichts veraendert). Die
# Pruefung laeuft in einer Subshell — deren exit beendet nur sie, und es entsteht kein
# zweiter Regelsatz neben dem in compose-project.sh. Die Zuweisungen holt der zweite
# Aufruf im echten Shell-Kontext (IN-08).
if ! ( astronex_project_env 2>/dev/null ); then
  printf '[pg-upgrade] FEHLER: Vorbedingung — ASTRONEX_PROJECT_NAME=%s ist ungueltig (erlaubt: a-z, 0-9, _ und -, erstes Zeichen a-z oder 0-9)\n' \
    "${ASTRONEX_PROJECT_NAME:-}" >&2
  exit 2
fi
astronex_project_env

PROJECT="${ASTRONEX_PROJECT_NAME}"
PREFIX="${ASTRONEX_VOLUME_PREFIX}"
DB_CT="${PROJECT}-db"
LIVE_VOL="${PREFIX}_postgres_data"
BACKUP_VOL="${PREFIX}_postgres_data_pg16_backup"
# Der von Compose gerenderte Name desselben Volumes — die zweite Wahrheit fuer jede
# Pruefung unmittelbar vor `docker volume rm` (WR-10). Wird in den Vorbedingungen aus
# `compose config` gelesen, nie aus $LIVE_VOL abgeleitet.
LIVE_VOL_RENDERED=""

# Kanonische Compose-Langform — woertlich wie docker/build.sh:46. Ohne diese Parameter
# entstuende ein zweiter Container-Satz (AGENTS.md).
COMPOSE=(docker compose --project-name "${PROJECT}" --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}")

# Belegverzeichnis (U-02/D-22): Default `backups/` unter dem Repo-Root — gitignoriert
# und im Publish-Stufen-Gate als verbotene Verzeichnisklasse gefuehrt; die Umgebungs-
# variable aus dem Kopfkommentar erlaubt einen anderen Ort (Probe, anderer Host).
EVIDENCE_DIR="${PG_UPGRADE_EVIDENCE_DIR:-${ROOT}/backups}"
LOG="${EVIDENCE_DIR}/pg-upgrade.txt"
BACKUP_SIG="${EVIDENCE_DIR}/pg-upgrade-signature.txt"
BACKUP_DIR="${ROOT}/backups"
TARGET_MAJOR=18
TARGET_IMAGE="postgres:18.7-alpine"

DB_USER=""
DB_NAME=""
ALEMBIC_SOURCE=""
DUMP=""
MANIFEST=""
DB_IMAGE=""
LIVE_MAJOR=""
OLD_MAJOR=""
OLD_IMAGE=""
ROLLBACK_SRC_FILES=""
ROLLBACK_SRC_SIG=""
ROLLBACK_LIVE_PRESENT=0

VERIFY_CT="pg18verify"
VERIFY_CREATED=0
TMPENV=""
CLEANED_UP=0
COPY_PRESENT=0
api_stopped=0
# 1 = copy_check-Ausgabe geht in den Beleg, 0 = nur nach stderr. assert_swap_preconditions
# misst VOR dem Abschnittskopf und darf den getrackten Beleg nicht fuellen (WR-18).
EVIDENCE_TEE=1

log()  { printf '[pg-upgrade] %s\n' "$*" >&2; }
ok()   { printf '  OK   %s\n' "$*"; }
fail() { log "FEHLER: $*"; exit 1; }

precondition() {
  log "FEHLER: Vorbedingung — $*"
  exit 2
}

# Legt das Belegverzeichnis an — erst NACH den Vorbedingungen und erst unmittelbar vor
# der ersten Nebenwirkung. Ein nicht beschreibbares Ziel ist eine Vorbedingung (Exit 2,
# "es wurde NICHTS veraendert"), kein Befund nach dem Abschnittskopf. Geprueft wird das
# Verzeichnis selbst oder, solange es noch fehlt, sein Elternverzeichnis. Ein reiner
# --dry-run- oder Exit-2-Lauf ruft diese Funktion nicht auf und legt deshalb auch kein
# Verzeichnis an (U-02/D-22).
ensure_evidence_dir() {
  [ -w "${EVIDENCE_DIR}" ] || [ -w "$(dirname "${EVIDENCE_DIR}")" ] \
    || precondition "Belegverzeichnis ${EVIDENCE_DIR} ist nicht beschreibbar — es wurde nichts veraendert"
  mkdir -p "${EVIDENCE_DIR}"
}

# Wie `tee -a "$LOG"`, aber abschaltbar. copy_check laeuft auch als Vorbedingungs-Messung
# VOR dem Abschnittskopf (assert_swap_preconditions); dort darf der getrackte Beleg nicht
# wachsen. Sonst haengen ~2800 Zeilen ohne Kapitel am Dateiende, und Exit 2 ("es wurde
# NICHTS veraendert") waere unwahr (WR-18). Im roten Fall geht die Ausgabe nach stderr,
# bleibt also sichtbar.
tee_evidence() {
  if [ "$EVIDENCE_TEE" -eq 1 ]; then
    tee -a "$LOG"
  else
    cat >&2
  fi
}

# Liest POSTGRES_USER/POSTGRES_DB aus dem laufenden db-Container. Der awk-Fallback
# gilt nur, wenn der Container (noch) nicht antwortet; er liest die .env zeilenweise,
# ohne sie zu sourcen. `tr -d '\r'` entfernt den CR, sonst ist jeder Vergleich still
# falsch.
db_credentials() {
  DB_USER="$(docker exec "$DB_CT" printenv POSTGRES_USER 2>/dev/null | tr -d '\r' || true)"
  DB_NAME="$(docker exec "$DB_CT" printenv POSTGRES_DB 2>/dev/null | tr -d '\r' || true)"
  if [ -z "$DB_USER" ]; then
    DB_USER="$(awk -F= '$1=="DB_USER"{sub(/^[^=]*=/,"");print;exit}' "$ENV_FILE" 2>/dev/null | tr -d '\r' || true)"
  fi
  if [ -z "$DB_NAME" ]; then
    DB_NAME="$(awk -F= '$1=="DB_NAME"{sub(/^[^=]*=/,"");print;exit}' "$ENV_FILE" 2>/dev/null | tr -d '\r' || true)"
  fi
  [ -n "$DB_USER" ] && [ -n "$DB_NAME" ]
}

# Wie db_credentials, aber ausschliesslich aus der .env — ohne jeden Zugriff auf den
# Container. Die apply-Vorbedingung muss auch bei GESTOPPTEM db-Container halten
# (die Kopierhaelfte laesst ihn gestoppt zurueck); Compose reicht POSTGRES_USER/
# POSTGRES_DB aus genau dieser Datei durch, deshalb ist sie hier die richtige Quelle.
db_credentials_env() {
  DB_USER="$(awk -F= '$1=="DB_USER"{sub(/^[^=]*=/,"");print;exit}' "$ENV_FILE" 2>/dev/null | tr -d '\r' || true)"
  DB_NAME="$(awk -F= '$1=="DB_NAME"{sub(/^[^=]*=/,"");print;exit}' "$ENV_FILE" 2>/dev/null | tr -d '\r' || true)"
  [ -n "$DB_USER" ] && [ -n "$DB_NAME" ]
}

# Liest einen key=value-Schluessel aus dem Manifest (kein JSON-Werkzeug auf diesem Host).
manifest_value() {  # $1=Datei  $2=Schluessel
  awk -F= -v k="$2" '$1==k{sub(/^[^=]*=/,"");print;exit}' "$1"
}

# Liest den gerenderten Namen des Volumes postgres_data aus der compose-config (stdin).
rendered_volume_name() {
  awk '
    /^volumes:/ { inv = 1; next }
    inv && /^[^[:space:]]/ { inv = 0 }
    inv && /^  postgres_data:/ { key = 1; next }
    key && /^    name:/ { print $2; exit }
    key && /^  [^[:space:]]/ { key = 0 }
  '
}

# Prueft, dass das rm-Ziel auch das von Compose gerenderte Volume ist. Die fruehere
# Zeile `[ "$LIVE_VOL" = "${PREFIX}_postgres_data" ]` verglich die Variable mit ihrem
# eigenen Initialisierungsterm und konnte nie fehlschlagen; hier steht eine Messung
# gegen eine zweite Quelle (WR-10).
# Rueckgabewert statt exit (WR-17): vor der ersten Nebenwirkung ist die verletzte
# Bedingung Exit 2, nach `stop api`/`rm -sf db` nur noch Exit 1 — die Klassifikation
# gehoert deshalb zum Aufrufer.
check_live_volume_target() {
  if [ -z "$LIVE_VOL_RENDERED" ]; then
    log "FEHLER: der gerenderte Name des Volumes postgres_data ist unbekannt — das rm-Ziel '${LIVE_VOL}' ist nicht geprueft"
    return 1
  fi
  if [ "$LIVE_VOL" != "$LIVE_VOL_RENDERED" ]; then
    log "FEHLER: Live-Volume '${LIVE_VOL}' ist nicht das von Compose gerenderte '${LIVE_VOL_RENDERED}' — das rm-Ziel waere falsch"
    return 1
  fi
  return 0
}

# Erstes lokal vorhandenes Image fuer eine read-only Messung auf einem Volume. `docker run`
# zieht ein fehlendes Image implizit nach; weder die blosse Anzeige von `rollback` noch
# `--dry-run` duerfen das (D-14, WR-11). Gibt den Namen aus, 1 wenn keines lokal ist.
measure_image() {
  local img
  for img in "$@"; do
    [ -n "$img" ] || continue
    if docker image inspect "$img" >/dev/null 2>&1; then
      printf '%s\n' "$img"
      return 0
    fi
  done
  return 1
}

# Signatur eines Volume-Baums: Dateien, Bytes, Verzeichnisse, PG_VERSION, Owner/Mode der
# Wurzel und der Nachweis, dass global/pg_control vorhanden ist. Dieselbe Form, die
# copy_check protokolliert — hier als AUFZEICHNUNG, damit der Rueckweg die Quelle gegen
# einen frueheren Messwert stellen kann. Ohne diese Aufzeichnung waere die einzige
# Messung der Quelle ein Vergleich mit der Kopie — bei einem beschaedigten Backup-Volume
# sind beide gleich kaputt und der Check ist gruen (WR-01).
# stderr bleibt sichtbar (WR-15): der Exit-Code allein sagt nicht, WARUM `docker run`
# gescheitert ist (Daemon, belegtes Volume, fehlendes Image). Unterdrueckt man ihn,
# endet ein gescheiterter Lauf ohne jede Diagnose.
volume_signature() {  # $1=Volume  $2=Image
  docker run --rm --volume "$1:/v:ro" --entrypoint sh "$2" -c '
    echo "files=$(find /v -type f | wc -l)"
    echo "bytes=$(du -sb /v | cut -f1)"
    echo "dirs=$(find /v -type d | wc -l)"
    echo "PG_VERSION=$(cat /v/PG_VERSION 2>/dev/null)"
    echo "root=$(stat -c "%u:%g %a" /v)"
    if [ -s /v/global/pg_control ]; then echo "pg_control=yes"; else echo "pg_control=no"; fi
  '
}

psql_ta() {  # $1=Container  $2=SQL — Ausgabe ohne Kopf, eine Zeile je Treffer
  docker exec "$1" psql -U "$DB_USER" -d "$DB_NAME" -tAc "$2"
}

psql_tt() {  # wie psql_ta, tab-separiert (zeilenstabil fuer diff)
  docker exec "$1" psql -U "$DB_USER" -d "$DB_NAME" -tAF$'\t' -c "$2"
}

# Exakte Zeilenzahl aller public-Tabellen in EINER Abfrage — keine Schaetzung, keine
# Shell-Schleife. `pg_tables.tablename` ist der Feldname (nicht relname).
read_counts() {  # $1=Container
  psql_tt "$1" "
    SELECT schemaname||'.'||tablename,
           (xpath('/row/c/text()',
                  query_to_xml(format('SELECT count(*) AS c FROM %I.%I', schemaname, tablename),
                               false, true, '')))[1]::text::bigint
    FROM pg_tables WHERE schemaname='public' ORDER BY 1;"
}

read_sequences() {  # $1=Container — last_value kann NULL sein (nie benutzte Sequenz)
  psql_tt "$1" "SELECT sequencename, coalesce(last_value::text,'NULL') FROM pg_sequences WHERE schemaname='public' ORDER BY 1;"
}

# Wartet auf einen ECHTEN Server: `select 1` gegen $DB_NAME muss zweimal im Abstand
# von 2 s gelingen. Der initdb-Temp-Server kennt $DB_NAME noch nicht.
wait_db_ready() {  # $1=Container
  local ct="$1" hits=0 deadline
  deadline=$(( $(date +%s) + 60 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if docker exec "$ct" psql -U "$DB_USER" -d "$DB_NAME" -tAc 'select 1' >/dev/null 2>&1; then
      hits=$(( hits + 1 ))
      if [ "$hits" -ge 2 ]; then
        return 0
      fi
      sleep 2
    else
      hits=0
      sleep 1
    fi
  done
  docker logs --tail 40 "$ct" 2>&1 || true
  fail "Datenbank in ${ct} war nicht bereit (60 s, select 1 zweimal)"
}

# Setzt einen Abschnittskopf in den Beleg. Existiert der Marker schon, wird NUR dieser
# Abschnitt ersetzt — vom eigenen Marker bis zum naechsten Abschnittskopf, nie bis zum
# Dateiende. Damit bleiben die Kapitel erhalten, die danach stehen (WR-03: der alte Kopf
# schnitt am Marker ab und loeschte alles Folgende — ein erneuter `dump` haette
# copy-check, swap, live-verify und rollback-proof mitgenommen).
# Der neue Kopf steht am Dateiende, weil der Rumpf des Laufs anhaengt: Kopf und Messwerte
# bleiben so zusammen. Ersetzt wird deshalb der LETZTE Treffer (tail -1) und nicht der
# erste (WR-13): der juengste Treffer ist der eigene. Der ausgelieferte Beleg traegt
# `--- live-verify ---` absichtlich zweimal (zwei Messungen); mit `head -1` loeschte jeder
# weitere Lauf den aelteren, fremden Block und hinterliesse zwei Koepfe — mit `tail -1`
# bleibt der historische Abschnitt unangetastet und die Markerzahl stabil.
evidence_section() {  # $1=Marker
  local marker="$1" start end tmp mode
  ensure_evidence_dir
  touch "$LOG"
  # mktemp liefert 0600 und `mv` ueber den Beleg erbt diesen Modus; der Beleg ist ein
  # getracktes 0644-Artefakt. Der urspruengliche Modus wird deshalb VOR dem mv gemessen
  # und danach wiederhergestellt (IN-15) — die Atomaritaet von mv bleibt erhalten, ein
  # `cat > "$LOG"` wuerde bei vollem Datentraeger den Beleg zerreissen.
  mode="$(stat -c %a "$LOG" 2>/dev/null || echo 644)"
  start="$(grep -nxF -- "--- ${marker} ---" "$LOG" | tail -1 | cut -d: -f1 || true)"
  tmp="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-log.XXXXXX")"
  if [ -n "$start" ]; then
    end="$(awk -v s="$start" 'NR > s && /^--- .* ---$/ { print NR; exit }' "$LOG")"
    if [ -n "$end" ]; then
      {
        head -n "$(( start - 1 ))" "$LOG"
        tail -n "+${end}" "$LOG"
      } > "$tmp"
    else
      head -n "$(( start - 1 ))" "$LOG" > "$tmp"
    fi
  else
    # Kein Marker vorhanden (erster Lauf dieses Modus): die Datei UNVERAENDERT uebernehmen
    # und den Abschnitt am Ende anhaengen. Frueher stand hier `: > "$tmp"`, was den gesamten
    # Beleg verwarf — bei fehlendem Marker ist das der regulaere Fall, nicht die Ausnahme
    # (CR-02: `rollback --apply` haette 3734 Zeilen Beweismaterial geloescht).
    cat "$LOG" > "$tmp"
  fi
  # Die Leerzeile trennt nur dann, wenn die Datei nicht ohnehin auf einer Zeilengrenze
  # endet. Ein unbedingtes '\n' wuchs in den VORHERIGEN Abschnitt hinein (die Zusage
  # "alle anderen Kapitel bleiben unangetastet" waere zu stark, IN-13); fehlt der
  # Zeilenumbruch dagegen, wuerde der Kopf an die letzte Zeile kleben.
  if [ -s "$tmp" ] && [ -n "$(tail -c1 "$tmp")" ]; then
    printf '\n' >> "$tmp"
  fi
  printf -- '--- %s ---\n' "$marker" >> "$tmp"
  mv "$tmp" "$LOG"
  chmod "$mode" "$LOG" 2>/dev/null || true
}

# Fuehrt ein Kommando aus und schreibt die woertliche Zeile, seine Ausgabe und den
# Exit-Code in den Beleg. Der Exit-Code wird direkt nach dem Kommando gemessen, nie
# aus einer Pipe gelesen.
run_logged() {
  local desc="$1"; shift
  local out rc
  printf '$ %s\n' "$desc" | tee -a "$LOG"
  out="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-run.XXXXXX")"
  set +e
  "$@" >"$out" 2>&1
  rc=$?
  set -e
  cat "$out" | tee -a "$LOG"
  rm -f "$out"
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  return "$rc"
}

# Baut Wegwerf-Container und Temp-Env ab; idempotent und `|| true`, damit der Trap
# den Exit-Code des Abbruchs nicht veraendert. Ein Restore liegt bewusst NICHT hier
# (D-12): ein Trap, der nach einem Abbruch mitten im Restore weiterarbeitet, waere
# genau die Fehlerklasse, die ohne menschliche Entscheidung schiefgeht. Er startet
# ausserdem NIE einen Dienst — er meldet nur, dass api noch gestoppt ist.
cleanup_throwaway() {
  if [ "$CLEANED_UP" -eq 1 ]; then
    return 0
  fi
  CLEANED_UP=1
  if [ -n "$TMPENV" ]; then
    rm -f "$TMPENV" 2>/dev/null || true
  fi
  # Nur den Container entfernen, den DIESER Lauf gestartet hat (WR-05): ein fremder
  # Container gleichen Namens (anderer Host-Lauf, anderes Projekt) wird nicht mitgerissen.
  if [ "$VERIFY_CREATED" -eq 1 ]; then
    docker rm -f "$VERIFY_CT" >/dev/null 2>&1 || true
  fi
  if [ "$api_stopped" -eq 1 ]; then
    # Der Folgeplan haengt am Modus: `rollback --apply` startet die api selbst
    # (rollback_copy), `apply` ueberlaesst das 57-04. MODE wird zwar erst weiter unten
    # gesetzt, aber der Trap feuert nicht vorher; ${MODE:-} haelt ihn set -u-fest (IN-04).
    log "api ist gestoppt (Modus ${MODE:-<kein Modus>}); Start: ${COMPOSE[*]} up -d api"
  fi
  return 0
}

# Der Trap wird GLOBAL und VOR der ersten Temp-Datei registriert. Die Wegwerf-
# Passwortdatei entsteht in throwaway_pg18_verify, und ein SIGINT/SIGTERM zwischen ihrem
# mktemp und einem spaeter dort registrierten Trap haette sie (0600, aber mit Passwort)
# in /tmp hinterlassen (WR-05). Er aendert den Exit-Code nicht — jeder Schritt endet auf
# `|| true` — und er startet nie einen Dienst (D-12).
trap cleanup_throwaway EXIT
trap 'exit 130' INT TERM

usage() {
  cat <<'USAGE'
Usage: docker/pg-upgrade.sh [dump|apply|rollback] [--apply] [--dry-run] [--dump=<pfad>] [-h|--help]

  dump       vollstaendiger pg_dump aus dem laufenden Quell-Container, Hash, Manifest
             und ein Wegwerf-Restore in postgres:18.7-alpine als Beweis
  apply      Volume-Kopie nach <prefix>_postgres_data_pg16_backup plus Copy-Check;
             ohne --apply endet der Lauf dort (kein Loeschen, kein Neustart)
  rollback   Rueckweg: die Kopie aus <prefix>_postgres_data_pg16_backup zurueck in
             das kanonische Live-Volume, danach db + api starten. Setzt den
             Compose-Revert voraus (Image der bisherigen Major-Version) und schreibt
             ihn nicht selbst; ohne --apply nur Vorbedingungen und Ablauf.
  --apply    tauscht im Modus apply das Live-Volume, startet PG18 und restauriert
             den Dump; im Modus rollback fuehrt es den Rueckweg wirklich aus und
             ueberschreibt dabei den PG18-Stand im Live-Volume. Ohne das Flag zeigen
             beide Modi nur ihren Ablauf.
  --dry-run  zeigt den Ablauf samt Vorbedingungen und aendert nichts
  --dump=…   waehlt eine vorhandene Dump-Datei (nur fuer apply; nur backups/pre-pg18-*)
  -h, --help zeigt diese Hilfe

Exit-Vertrag:
  0  gruen — der Modus ist vollstaendig gelaufen
  1  eine Messung oder ein Verify ist fehlgeschlagen
  2  eine Vorbedingung ist verletzt; es wurde nichts veraendert
USAGE
}

mode_dump() {
  local running image pg_major pg_version vol_major base_tables db_info server_version
  local ts dump toc table_data sha bytes manifest pg_dump_version rowcounts_sha
  local rc err db_tables toc_tables diff_out

  # -------------------------------------------------------------------------
  # (a) Vorbedingungen — die Quelle muss die bisherige Major-Version sein.
  #     Bewusst kein Zeichenvergleich mit dem alten Tag: die Major-Zahl ist die
  #     belastbarere Pruefung.
  # -------------------------------------------------------------------------
  running="$(docker inspect -f '{{.State.Running}}' "$DB_CT" 2>/dev/null || true)"
  [ "$running" = "true" ] || precondition "Container ${DB_CT} laeuft nicht"

  image="$(docker inspect -f '{{.Config.Image}}' "$DB_CT" 2>/dev/null || true)"
  case "$image" in
    ''|*[!A-Za-z0-9._:/-]*) precondition "Image-Name '${image}' ist unbrauchbar" ;;
    *-alpine) ;;
    *) precondition "Image '${image}' ist kein Alpine-Tag" ;;
  esac

  pg_major="$(docker exec "$DB_CT" printenv PG_MAJOR 2>/dev/null | tr -d '\r' || true)"
  case "$pg_major" in
    ''|*[!0-9]*) precondition "PG_MAJOR='${pg_major}' ist nicht numerisch" ;;
  esac
  [ "$pg_major" -lt "$TARGET_MAJOR" ] || precondition "PG_MAJOR=${pg_major} ist nicht kleiner als ${TARGET_MAJOR}"

  pg_version="$(docker exec "$DB_CT" printenv PG_VERSION 2>/dev/null | tr -d '\r' || true)"

  # `if [ -f … ]` statt eines nackten cat: ein LEERES Volume liefert damit rc 0 und
  # leere Ausgabe, waehrend ein gescheitertes `docker run` (Daemon, fehlendes Image,
  # belegtes Volume) rc != 0 liefert. Ohne diese Trennung meldete ein Docker-Fehler
  # "PG_VERSION ist leer" — eine Fehldiagnose (IN-19). stderr bleibt sichtbar.
  set +e
  vol_major="$(docker run --rm --volume "${LIVE_VOL}:/v:ro" --entrypoint sh "$image" -c 'if [ -f /v/PG_VERSION ]; then cat /v/PG_VERSION; fi' | tr -d '\r\n')"
  rc=$?
  set -e
  [ "$rc" -eq 0 ] \
    || precondition "PG_VERSION im Volume ${LIVE_VOL} ist nicht messbar (docker run Exit ${rc}) — die Messung ist gescheitert, nicht das Volume leer"
  [ "$vol_major" = "$pg_major" ] || precondition "Volume ${LIVE_VOL} nennt PG_VERSION='${vol_major}', der Container PG_MAJOR=${pg_major}"

  db_credentials || precondition "POSTGRES_USER/POSTGRES_DB sind nicht lesbar"

  if [ "$DRY" -eq 1 ]; then
    log "Dry-Run: wuerde nach ${BACKUP_DIR}/pre-pg18-<UTC>.dump dumpen, hashen, den TOC lesen,"
    log "Dry-Run: das Vorher-Bild schreiben und den Dump in einem Wegwerf-${TARGET_IMAGE} einspielen."
    log "Dry-Run: Vorbedingungen erfuellt (${image}, PG_MAJOR ${pg_major}, Volume ${LIVE_VOL})."
    exit 0
  fi

  # (i) Kopf des Belegs: nach den Vorbedingungen, vor jeder Messung. Ein zweiter Lauf
  # ersetzt genau diesen Abschnitt (evidence_section schneidet nur bis zum naechsten
  # Abschnittskopf, nie bis zum Dateiende).
  evidence_section dump

  # Ab hier ist die Welt veraendert (Beleg, Dump, Sidecar, TOC, Manifest): jeder weitere
  # rote Befund ist Exit 1 und keine Vorbedingung mehr. Exit 2 verspricht "es wurde
  # NICHTS veraendert" — das gilt nur, solange kein Artefakt geschrieben ist (WR-09).

  # -------------------------------------------------------------------------
  # (b) Zielname und Ablage — ein erneuter Lauf erzeugt einen neuen Zeitstempel;
  #     der vorige Dump bleibt liegen (keine Rotation, kein Loeschen).
  # -------------------------------------------------------------------------
  umask 077
  mkdir -p "$BACKUP_DIR"
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  dump="${BACKUP_DIR}/pre-pg18-${ts}.dump"
  DUMP="$dump"

  # -------------------------------------------------------------------------
  # (c) Der vollstaendige Dump — kein -t/-n/--exclude-table, kein stderr-Filter.
  #     rc wird neben der Umleitung gemessen.
  # -------------------------------------------------------------------------
  err="${dump}.stderr"
  printf '$ docker exec %s pg_dump -U %s -d %s --format=custom > %s\n' "$DB_CT" "$DB_USER" "$DB_NAME" "$dump" | tee -a "$LOG"
  set +e
  docker exec "$DB_CT" pg_dump -U "$DB_USER" -d "$DB_NAME" --format=custom > "$dump" 2> "$err"
  rc=$?
  set -e
  cat "$err" | tee -a "$LOG"
  rm -f "$err"
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "pg_dump ist mit Exit ${rc} gescheitert"

  chmod 600 "$dump"
  if [ "$(head -c5 "$dump")" != "PGDMP" ]; then
    fail "Dump beginnt nicht mit PGDMP"
  fi
  sha="$(sha256sum "$dump" | awk '{print $1}')"
  bytes="$(stat -c '%s' "$dump")"
  printf '%s\n' "$sha" > "${dump}.sha256"
  chmod 600 "${dump}.sha256"
  printf 'dump=%s\nbytes=%s\nsha256=%s\n' "$dump" "$bytes" "$sha" | tee -a "$LOG"

  # -------------------------------------------------------------------------
  # (f) TOC mit dem Ziel-Client lesen und die Tabellenmenge gegen die public-
  #     Tabellen des Quell-Containers stellen. Stimmen die Mengen nicht, beschreiben
  #     Dump und Vorher-Bild nicht dieselbe Welt — Befund, kein Vorbedingungsfehler
  #     (der Dump liegt schon auf der Platte, siehe Kopf von mode_dump).
  # -------------------------------------------------------------------------
  toc="${dump%.dump}.toc.txt"
  printf '$ docker run --rm --volume %s:/b:ro --entrypoint pg_restore %s -l /b/%s > %s\n' "$BACKUP_DIR" "$TARGET_IMAGE" "$(basename "$dump")" "$toc" | tee -a "$LOG"
  set +e
  docker run --rm --volume "${BACKUP_DIR}:/b:ro" --entrypoint pg_restore "$TARGET_IMAGE" -l "/b/$(basename "$dump")" > "$toc" 2> "${toc}.stderr"
  rc=$?
  set -e
  cat "${toc}.stderr" | tee -a "$LOG"
  rm -f "${toc}.stderr"
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "pg_restore -l konnte den Dump nicht lesen (Exit ${rc})"

  table_data="$(grep -c ' TABLE DATA ' "$toc" || true)"
  printf 'tables(TABLE DATA)=%s\n' "$table_data" | tee -a "$LOG"

  if ! read_counts "$DB_CT" | sort > "${EVIDENCE_DIR}/rowcounts-before.txt"; then
    fail "Zeilenzahlen aus ${DB_CT} sind nicht lesbar"
  fi
  db_tables="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-dbtables.XXXXXX")"
  toc_tables="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-toctables.XXXXXX")"
  cut -f1 "${EVIDENCE_DIR}/rowcounts-before.txt" | sed 's/^public\.//' | sort > "$db_tables"
  awk '$4=="TABLE" && $5=="DATA" && $6=="public" {print $7}' "$toc" | sort > "$toc_tables"
  diff_out="$(diff -u "$db_tables" "$toc_tables" || true)"
  if [ -n "$diff_out" ]; then
    printf '%s\n' "$diff_out" | tee -a "$LOG"
    rm -f "$db_tables" "$toc_tables"
    fail "TOC-Tabellenmenge und public-Tabellen des Quell-Containers unterscheiden sich"
  fi
  printf 'table-name-set: diff leer (%s Tabellen)\n' "$(wc -l < "$db_tables" | tr -d ' ')" | tee -a "$LOG"
  rm -f "$db_tables" "$toc_tables"

  # -------------------------------------------------------------------------
  # (g) Vorher-Bild: Sequenzstaende, Rahmendaten, Alembic-Stand.
  # -------------------------------------------------------------------------
  if ! read_sequences "$DB_CT" | sort > "${EVIDENCE_DIR}/sequences-before.txt"; then
    fail "Sequenzstaende aus ${DB_CT} sind nicht lesbar"
  fi
  ALEMBIC_SOURCE="$(psql_ta "$DB_CT" "SELECT version_num FROM alembic_version;" 2>/dev/null || true)"
  [ -n "$ALEMBIC_SOURCE" ] || fail "alembic_version ist im Quell-Container nicht lesbar"
  base_tables="$(psql_ta "$DB_CT" "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE';" 2>/dev/null || true)"
  case "$base_tables" in
    ''|*[!0-9]*) fail "Tabellenzahl ist nicht numerisch: '${base_tables}'" ;;
  esac
  db_info="$(psql_ta "$DB_CT" "SELECT datname, datcollate, datctype, pg_encoding_to_char(encoding) FROM pg_database WHERE datname=current_database();" 2>/dev/null || true)"
  server_version="$(psql_ta "$DB_CT" "SELECT version();" 2>/dev/null || true)"
  {
    printf 'base_tables=%s\n' "$base_tables"
    printf 'alembic_source=%s\n' "$ALEMBIC_SOURCE"
    printf 'database=%s\n' "$db_info"
    printf 'server=%s\n' "$server_version"
    printf 'rowcounts-before=%s Zeilen\n' "$(wc -l < "${EVIDENCE_DIR}/rowcounts-before.txt" | tr -d ' ')"
    printf 'sequences-before=%s Zeilen\n' "$(wc -l < "${EVIDENCE_DIR}/sequences-before.txt" | tr -d ' ')"
  } | tee -a "$LOG"

  # -------------------------------------------------------------------------
  # (h) Manifest als key=value (kein JSON-Werkzeug auf diesem Host).
  # -------------------------------------------------------------------------
  manifest="${dump%.dump}.manifest"
  pg_dump_version="$(docker exec "$DB_CT" pg_dump --version 2>/dev/null | tr -d '\r' || true)"
  rowcounts_sha="$(sha256sum "${EVIDENCE_DIR}/rowcounts-before.txt" | awk '{print $1}')"
  {
    printf 'sha256=%s\n' "$sha"
    printf 'bytes=%s\n' "$bytes"
    printf 'created_utc=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'source_image=%s\n' "$image"
    printf 'pg_major=%s\n' "$pg_major"
    printf 'pg_version=%s\n' "$pg_version"
    printf 'pg_dump_version=%s\n' "$pg_dump_version"
    printf 'alembic=%s\n' "$ALEMBIC_SOURCE"
    printf 'tables=%s\n' "$table_data"
    printf 'rowcounts_sha256=%s\n' "$rowcounts_sha"
    printf 'log=%s\n' "$LOG"
  } > "$manifest"
  chmod 600 "$manifest"
  sed 's/^/manifest: /' "$manifest" | tee -a "$LOG"

  # Kapitel fuer den Wegwerf-Restore, dann der Restore selbst.
  evidence_section throwaway-verify
  throwaway_pg18_verify

  ok "Dump ${dump} (${bytes} Bytes, sha256 ${sha})"
  ok "Wegwerf-PG18-Restore mit --no-owner --no-privileges --exit-on-error --single-transaction"
  ok "diff der Zeilenzahlen leer ($(wc -l < "${EVIDENCE_DIR}/rowcounts-before.txt" | tr -d ' ') Tabellen)"
  ok "diff der Sequenzstaende leer ($(wc -l < "${EVIDENCE_DIR}/sequences-before.txt" | tr -d ' ') Sequenzen), alembic ${ALEMBIC_SOURCE}"
  exit 0
}

throwaway_pg18_verify() {
  local pw rc rout diff_counts diff_seq alembic_throw server_throw

  # Der EXIT-Trap ist global und VOR dieser Datei registriert (siehe cleanup_throwaway):
  # ein SIGINT/SIGTERM zwischen mktemp und dem ersten docker run laesst sie also nicht
  # mit Passwort in /tmp liegen (WR-05).
  TMPENV="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-env.XXXXXX")"
  chmod 600 "$TMPENV"
  if command -v openssl >/dev/null 2>&1; then
    pw="$(openssl rand -hex 16)"
  else
    pw="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi
  printf 'POSTGRES_PASSWORD=%s\n' "$pw" > "$TMPENV"

  printf '$ docker run -d --rm --name %s --network none --env-file <0600-Datei> -e POSTGRES_USER=%s -e POSTGRES_DB=%s %s\n' "$VERIFY_CT" "$DB_USER" "$DB_NAME" "$TARGET_IMAGE" | tee -a "$LOG"
  set +e
  docker run -d --rm --name "$VERIFY_CT" --network none \
    --env-file "$TMPENV" \
    -e POSTGRES_USER="$DB_USER" -e POSTGRES_DB="$DB_NAME" \
    "$TARGET_IMAGE" >/dev/null 2>&1
  rc=$?
  set -e
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  # Gemessen statt durchgereicht: unter set -e beendete ein fehlgeschlagenes `docker run`
  # den Lauf mit dessen Exit-Code (typisch 125) statt mit 1 und verliess damit den
  # Exit-Vertrag. Realistischer Ausloeser: ein Rest pg18verify aus einem harten Abbruch.
  [ "$rc" -eq 0 ] || fail "Wegwerf-Container ${VERIFY_CT} ist nicht gestartet (docker run Exit ${rc}) — ggf. Rest eines abgebrochenen Laufs: docker rm -f ${VERIFY_CT}"
  VERIFY_CREATED=1
  wait_db_ready "$VERIFY_CT"
  ok "Wegwerf-PG18 bereit (select 1 zweimal)"

  run_logged "docker cp ${DUMP} ${VERIFY_CT}:/tmp/pre.dump" docker cp "$DUMP" "${VERIFY_CT}:/tmp/pre.dump" \
    || fail "docker cp in ${VERIFY_CT} ist gescheitert"

  printf '$ docker exec %s pg_restore -U %s -d %s --no-owner --no-privileges --exit-on-error --single-transaction /tmp/pre.dump\n' "$VERIFY_CT" "$DB_USER" "$DB_NAME" | tee -a "$LOG"
  rout="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-restore.XXXXXX")"
  set +e
  docker exec "$VERIFY_CT" pg_restore -U "$DB_USER" -d "$DB_NAME" \
    --no-owner --no-privileges --exit-on-error --single-transaction /tmp/pre.dump > "$rout" 2>&1
  rc=$?
  set -e
  cat "$rout" | tee -a "$LOG"
  rm -f "$rout"
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "pg_restore in ${VERIFY_CT} ist mit Exit ${rc} gescheitert"

  if ! read_counts "$VERIFY_CT" | sort > "${EVIDENCE_DIR}/rowcounts-throwaway.txt"; then
    fail "Zeilenzahlen aus ${VERIFY_CT} sind nicht lesbar"
  fi
  if ! read_sequences "$VERIFY_CT" | sort > "${EVIDENCE_DIR}/sequences-throwaway.txt"; then
    fail "Sequenzstaende aus ${VERIFY_CT} sind nicht lesbar"
  fi
  alembic_throw="$(psql_ta "$VERIFY_CT" "SELECT version_num FROM alembic_version;" 2>/dev/null || true)"
  server_throw="$(psql_ta "$VERIFY_CT" "SELECT version();" 2>/dev/null || true)"

  diff_counts="$(diff -u "${EVIDENCE_DIR}/rowcounts-before.txt" "${EVIDENCE_DIR}/rowcounts-throwaway.txt" || true)"
  diff_seq="$(diff -u "${EVIDENCE_DIR}/sequences-before.txt" "${EVIDENCE_DIR}/sequences-throwaway.txt" || true)"

  {
    printf 'alembic_throwaway=%s\n' "$alembic_throw"
    printf 'server_throwaway=%s\n' "$server_throw"
    printf 'rowcounts-throwaway=%s Zeilen\n' "$(wc -l < "${EVIDENCE_DIR}/rowcounts-throwaway.txt" | tr -d ' ')"
    printf 'sequences-throwaway=%s Zeilen\n' "$(wc -l < "${EVIDENCE_DIR}/sequences-throwaway.txt" | tr -d ' ')"
    if [ -z "$diff_counts" ]; then
      printf 'diff-rowcounts=leer\n'
    else
      printf 'diff-rowcounts=ABWEICHUNG\n'
    fi
    if [ -z "$diff_seq" ]; then
      printf 'diff-sequences=leer\n'
    else
      printf 'diff-sequences=ABWEICHUNG\n'
    fi
  } | tee -a "$LOG"

  # Der Wegwerf-Restore ist nur dann der Beweis "laedt in PG18.7", wenn dort auch PG18
  # laeuft. Bisher wurde die Serverversion nur protokolliert: ein umgezeigter Tag
  # postgres:18.7-alpine (Retag, fremde Registry) waere gruen durchgelaufen und haette
  # PostgreSQL 16.x in den Beleg geschrieben (WR-07).
  case "$server_throw" in
    "PostgreSQL ${TARGET_MAJOR}."*) ok "Wegwerf-Server meldet PostgreSQL ${TARGET_MAJOR}.x" ;;
    *) fail "Wegwerf-Container meldet '${server_throw}', erwartet PostgreSQL ${TARGET_MAJOR}.x aus ${TARGET_IMAGE}" ;;
  esac

  if [ -n "$diff_counts" ]; then
    printf '%s\n' "$diff_counts" | tee -a "$LOG"
    fail "Zeilenzahlen zwischen Quelle und Wegwerf-PG18 weichen ab"
  fi
  if [ -n "$diff_seq" ]; then
    printf '%s\n' "$diff_seq" | tee -a "$LOG"
    fail "Sequenzstaende zwischen Quelle und Wegwerf-PG18 weichen ab"
  fi
  [ "$alembic_throw" = "$ALEMBIC_SOURCE" ] || fail "alembic_version weicht ab (${ALEMBIC_SOURCE} vs '${alembic_throw}')"
  ok "alembic_version in beiden Containern: ${ALEMBIC_SOURCE}"
}

# ---------------------------------------------------------------------------
# Modus apply — die Zielkonfiguration steht (18.7, Mount /var/lib/postgresql),
# der Container ist noch der alte Major. Zwei Haelften mit eigenen Vorbedingungen:
#   ohne --apply  Volume kopieren, Kopie messen, danach enden (D-11, erster Halt)
#   mit  --apply  Live-Volume tauschen, PG18 starten, den Dump restaurieren
# ---------------------------------------------------------------------------

# Gemeinsame Vorbedingung beider Haelften. Bewusst OHNE Zugriff in den db-Container
# per Container-Exec oder Umgebungsabfrage: die Kopierhaelfte laesst api UND db
# gestoppt zurueck, und beide Wiederholungsfaelle (erneuter Kopierlauf, apply
# --apply) beginnen genau in diesem Zustand. Image und Cluster-Major kommen deshalb
# aus .Config.Image und aus PG_VERSION im Live-Volume; `docker inspect` und ein
# --rm-Leselauf brauchen keinen laufenden Container.
assert_apply_preconditions() {
  local cfg rc
  # Die gerenderte Konfiguration enthaelt die interpolierten Werte (POSTGRES_PASSWORD,
  # DATABASE_URL). Sie bleibt deshalb in einer Shell-Variablen und wird NIE in eine
  # Datei geschrieben: keine Temp-Datei, die vor dem ersten Trap entstuende und bei
  # Ctrl-C mit Passwort in /tmp liegen bliebe (WR-04).
  # stderr bleibt sichtbar (IN-19): wenn compose config scheitert, ist YAML-Fehler,
  # fehlende Variable und kaputte .env sonst nicht unterscheidbar. Kein Secret ist
  # betroffen — die interpolierten Werte landen auf stdout in $cfg, nicht auf stderr.
  set +e
  cfg="$("${COMPOSE[@]}" config)"
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    precondition "compose config ist mit Exit ${rc} gescheitert"
  fi
  # Zeilenexakt und als Fixstring (-qxF): die fruehere Form war eine unverankerte
  # Teilstring-Suche mit einem BRE-Muster, in dem '.' jedes Zeichen trifft
  # ('postgres:18x7-alpine' waere durchgegangen, '…-debug' ebenfalls). Die gerenderte
  # Form ist vier Leerzeichen + 'image: …' (IN-09).
  if ! printf '%s\n' "$cfg" | grep -qxF -- "    image: ${TARGET_IMAGE}"; then
    precondition "Compose-Zielkonfiguration nennt ${TARGET_IMAGE} nicht"
  fi
  if ! printf '%s\n' "$cfg" | grep -q 'target: /var/lib/postgresql$'; then
    precondition "Compose-Zielkonfiguration mountet das Volume nicht auf /var/lib/postgresql"
  fi
  if printf '%s\n' "$cfg" | grep -q '/var/lib/postgresql/data'; then
    precondition "Compose-Zielkonfiguration nennt noch den alten Unterpfad"
  fi
  LIVE_VOL_RENDERED="$(printf '%s\n' "$cfg" | rendered_volume_name)"
  [ -n "$LIVE_VOL_RENDERED" ] \
    || precondition "compose config nennt keinen gerenderten Namen fuer das Volume postgres_data"

  if ! docker volume inspect "$LIVE_VOL" >/dev/null 2>&1; then
    precondition "Live-Volume ${LIVE_VOL} existiert nicht"
  fi
  check_live_volume_target \
    || precondition "das rm-Ziel ${LIVE_VOL} ist nicht gegen den gerenderten Compose-Namen geprueft"

  # COPY_PRESENT wird HIER gemessen und nicht erst in assert_copy_preconditions: mode_apply
  # liest die Variable in BEIDEN Haelften, im --apply-Lauf lief assert_copy_preconditions
  # aber nie (dort greift assert_swap_preconditions) — die Variable behielt ihren
  # Initialwert 0 und `apply --apply` kopierte erneut ueber die einzige PG16-Sicherung
  # (CR-03). Eine Messung an einer Stelle, damit beide Haelften dieselbe Wahrheit lesen.
  if docker volume inspect "$BACKUP_VOL" >/dev/null 2>&1; then
    COPY_PRESENT=1
  else
    COPY_PRESENT=0
  fi

  DB_IMAGE="$(docker inspect -f '{{.Config.Image}}' "$DB_CT" 2>/dev/null || true)"
  [ -n "$DB_IMAGE" ] || precondition "Container ${DB_CT} existiert nicht (docker inspect .Config.Image ist leer)"

  # Die Major-Diskriminierung ohne Container-Zugriff: Image-Tag und Cluster-Major im
  # Live-Volume muessen uebereinstimmen (16 gegen 18). Ein leeres Volume oder ein
  # PG18-Baum ohne PG_VERSION im Root ist damit ebenfalls eine Vorbedingung — genau
  # das ist der Zustand nach einem erfolgreichen Tausch.
  # Wie in mode_dump: `if [ -f … ]` trennt "Volume leer" (rc 0, leere Ausgabe) von
  # "docker run gescheitert" (rc != 0); stderr bleibt sichtbar (IN-19).
  set +e
  LIVE_MAJOR="$(docker run --rm --volume "${LIVE_VOL}:/v:ro" --entrypoint sh "$DB_IMAGE" -c 'if [ -f /v/PG_VERSION ]; then cat /v/PG_VERSION; fi' | tr -d '\r\n')"
  rc=$?
  set -e
  [ "$rc" -eq 0 ] \
    || precondition "PG_VERSION im Live-Volume ${LIVE_VOL} ist nicht messbar (docker run Exit ${rc}) — die Messung ist gescheitert, nicht das Volume leer"
  case "$LIVE_MAJOR" in
    ''|*[!0-9]*) precondition "PG_VERSION im Live-Volume '${LIVE_MAJOR}' ist nicht numerisch (leeres Volume oder schon getauscht)" ;;
  esac
  [ "$DB_IMAGE" = "postgres:${LIVE_MAJOR}-alpine" ] || precondition "Image '${DB_IMAGE}' und Cluster-Major ${LIVE_MAJOR} im Volume ${LIVE_VOL} passen nicht zusammen"

  db_credentials_env || precondition "DB_USER/DB_NAME sind in ${ENV_FILE} nicht lesbar"

  if [ "$APPLY" -eq 1 ]; then
    assert_swap_preconditions
  else
    assert_copy_preconditions
  fi
}

# Kopierhaelfte: das Backup-Volume darf fehlen ODER bereits vollstaendig kopiert
# sein. Ein vorhandenes Volume ist kein Fehler, sondern der Wiederaufnahme-Fall —
# es wird nicht ueberschrieben, sondern im naechsten Schritt neu gemessen.
# COPY_PRESENT ist hier bereits gemessen (assert_apply_preconditions); diese Funktion
# meldet nur noch.
assert_copy_preconditions() {
  if [ "$COPY_PRESENT" -eq 1 ]; then
    log "Backup-Volume ${BACKUP_VOL} existiert bereits — die Kopie wird nicht ueberschrieben, sondern erneut gemessen."
  else
    log "Backup-Volume ${BACKUP_VOL} fehlt — die Kopierhaelfte legt es an."
  fi
  if [ "$DRY" -eq 1 ]; then
    log "Dry-Run: die fuenf Quelle-zu-Kopie-Gleichheiten (copy_check) laufen erst im echten Lauf."
  fi
}

# Tauschhaelfte: die Kopie MUSS existieren und der Copy-Check MUSS gruen sein. Die
# Messung laeuft hier erneut, unmittelbar bevor geloescht wird. --apply kopiert nie
# selbst — die Reihenfolge bleibt kopieren, pruefen, freigeben, tauschen (D-11).
assert_swap_preconditions() {
  local rc=0
  if ! docker volume inspect "$BACKUP_VOL" >/dev/null 2>&1; then
    precondition "Backup-Volume ${BACKUP_VOL} fehlt — erst die Kopierhaelfte laufen lassen"
  fi
  # Hier ist die Kopie per Vorbedingung vorhanden: COPY_PRESENT defensiv mitschreiben,
  # damit kein spaeterer Leser der Variable den Initialwert 0 sieht (CR-03).
  COPY_PRESENT=1
  if [ "$DRY" -eq 1 ]; then
    log "Dry-Run: copy_check (fuenf Quelle-zu-Kopie-Gleichheiten) laeuft im echten Lauf unmittelbar vor dem Tausch."
    return 0
  fi
  # Diese Messung steht VOR dem Abschnittskopf von mode_apply: ihre Ausgabe darf nicht in
  # den getrackten Beleg (WR-18). `|| rc=$?` statt `copy_check || precondition`: der
  # Schalter muss auch im roten Fall zurueckgesetzt werden, und ein blankes `copy_check`
  # wuerde unter `set -e` sofort beenden.
  EVIDENCE_TEE=0
  copy_check || rc=$?
  EVIDENCE_TEE=1
  [ "$rc" -eq 0 ] || precondition "Copy-Check ist rot — der Tausch unterbleibt"
}

# Dump-Auswahl: --dump=<pfad> oder der juengste backups/pre-pg18-*.dump. Ein Dump
# ohne passenden Sidecar-Hash oder ohne Vorher-Zahlen wird nie akzeptiert (T-57-01):
# fehlende Dateien sind eine Vorbedingung (Exit 2), eine Abweichung ist ein Befund
# (Exit 1).
select_dump() {
  local cand sha side k m_major
  if [ -n "$DUMP_PATH" ]; then
    cand="$DUMP_PATH"
    case "$cand" in
      /*) ;;
      *) cand="${ROOT}/${cand}" ;;
    esac
  else
    cand="$(ls -1t "${BACKUP_DIR}"/pre-pg18-*.dump 2>/dev/null | head -n 1 || true)"
  fi
  [ -n "$cand" ] || precondition "kein Dump unter ${BACKUP_DIR}/pre-pg18-*.dump gefunden"
  # Ein '..' haelt das Praefix-Muster unten nicht auf ('backups/pre-pg18-../../etc/passwd'
  # erfuellt es), obwohl die dokumentierte Absicht "nur backups/pre-pg18-*" lautet.
  # Bewusst kein realpath: das waere eine zweite Abhaengigkeit und eine zweite Wahrheit (IN-10).
  case "$cand" in
    *..*) precondition "Dump '${cand}' enthaelt '..' — erlaubt ist nur ein Pfad unter ${BACKUP_DIR}/pre-pg18-*" ;;
  esac
  case "$cand" in
    "${BACKUP_DIR}"/pre-pg18-*) ;;
    *) precondition "Dump '${cand}' liegt nicht unter ${BACKUP_DIR}/pre-pg18-*" ;;
  esac
  [ -f "$cand" ] || precondition "Dump '${cand}' existiert nicht"
  side="${cand}.sha256"
  MANIFEST="${cand%.dump}.manifest"
  [ -f "$side" ] || precondition "Sidecar '${side}' fehlt"
  [ -f "$MANIFEST" ] || precondition "Manifest '${MANIFEST}' fehlt"

  sha="$(sha256sum "$cand" | awk '{print $1}')"
  [ "$sha" = "$(cat "$side")" ] || fail "sha256 von '${cand}' stimmt nicht mit dem Sidecar ueberein"
  [ "$(manifest_value "$MANIFEST" sha256)" = "$sha" ] || fail "Manifest-sha256 in '${MANIFEST}' stimmt nicht zum Dump"

  for k in alembic rowcounts_sha256; do
    [ -n "$(manifest_value "$MANIFEST" "$k")" ] || precondition "Manifest '${MANIFEST}' traegt kein ${k}="
  done
  # pg_major wird nicht nur auf "nicht leer" geprueft, sondern numerisch gegen das Ziel
  # gestellt: sonst passierte der Dump eines FREMDEN Major die Pruefung. Nicht gegen
  # LIVE_MAJOR vergleichen — select_dump laeuft vor assert_apply_preconditions, die
  # Variable ist hier noch leer (IN-02).
  m_major="$(manifest_value "$MANIFEST" pg_major)"
  case "$m_major" in
    ''|*[!0-9]*) precondition "Manifest '${MANIFEST}' traegt kein numerisches pg_major= ('${m_major}')" ;;
  esac
  [ "$m_major" -lt "$TARGET_MAJOR" ] \
    || precondition "Dump '${cand}' nennt pg_major=${m_major}; erwartet < ${TARGET_MAJOR} — das ist kein Vor-Upgrade-Dump"
  [ -f "${EVIDENCE_DIR}/rowcounts-before.txt" ] || precondition "Vorher-Zeilenzahlen ${EVIDENCE_DIR}/rowcounts-before.txt fehlen"
  [ "$(manifest_value "$MANIFEST" rowcounts_sha256)" = "$(sha256sum "${EVIDENCE_DIR}/rowcounts-before.txt" | awk '{print $1}')" ] || fail "Manifest-rowcounts_sha256 passt nicht zu den Vorher-Zahlen"

  DUMP="$cand"
  ALEMBIC_SOURCE="$(manifest_value "$MANIFEST" alembic)"
  ok "Dump ${DUMP} (sha256 ${sha}, Manifest ${MANIFEST})"
}

# Stoppt api und db, legt das Backup-Volume OHNE Compose an und kopiert den Baum
# mit cp -a. Kein Dienst wird hier wieder gestartet.
#
# Reihenfolge (WR-16): ERST api stoppen, DANN den Drift messen, DANN db stoppen.
# Solange die api laeuft, schreibt sie weiter — das Fenster [dump, Kopie] schliesst
# erst mit dem Stopp der api, nicht mit dem der db. Eine Messung davor liesse
# Schreibvorgaenge (auch die In-Flight-Requests waehrend der Stop-Gnadenfrist) in der
# Kopie landen, die weder Dump noch Vorher-Bild kennen und die live_verify deshalb
# nicht sehen kann.
# Ab dem erfolgreichen `stop api` ist der Stack veraendert: jeder weitere rote Befund
# in dieser Funktion ist Exit 1 mit Neustart-Hinweis, nie mehr Exit 2 (WR-17).
copy_volume() {
  local rc out live_counts diff_live bak_major

  # CR-03, dritte Absicherung: eine Kopie ueber ein Ziel, das bereits einen Baum einer
  # ANDEREN Major-Version traegt, darf es nicht geben. `cp -a` ist additiv — zwei Major-
  # Baeume im selben Volume sind kein Backup, sondern ein unbrauchbarer Mischbaum; im
  # schlimmsten Fall ueberschreibt die Kopie die einzige Sicherung der bisherigen Major-
  # Version, ohne dass copy_check (der nur Dateilisten und Summen vergleicht) es sieht.
  # Diese Pruefung steht VOR dem ersten `stop api`: sie veraendert nichts.
  if docker volume inspect "$BACKUP_VOL" >/dev/null 2>&1; then
    # `|| echo none` trennt "Docker gescheitert" (rc != 0) von "Volume leer" ('none'):
    # ein leeres Volume ist der legitime Wiederaufnahme-Fall einer abgebrochenen Kopie.
    set +e
    bak_major="$(docker run --rm --volume "${BACKUP_VOL}:/v:ro" --entrypoint sh "$DB_IMAGE" -c 'cat /v/PG_VERSION 2>/dev/null || echo none' | tr -d '\r\n')"
    rc=$?
    set -e
    [ "$rc" -eq 0 ] \
      || fail "PG_VERSION im Ziel-Volume ${BACKUP_VOL} ist nicht messbar (docker run Exit ${rc}) — die Kopie unterbleibt, api und db laufen weiter"
    case "$bak_major" in
      none|'') log "Ziel-Volume ${BACKUP_VOL} ist leer — die Kopie fuellt es (Wiederaufnahme)." ;;
      *[!0-9]*) fail "PG_VERSION im Ziel-Volume ${BACKUP_VOL} ist nicht numerisch ('${bak_major}') — die Kopie unterbleibt, api und db laufen weiter" ;;
      *)
        [ "$bak_major" = "$LIVE_MAJOR" ] \
          || fail "Ziel-Volume ${BACKUP_VOL} traegt bereits einen PG${bak_major}-Baum, das Live-Volume einen PG${LIVE_MAJOR}-Baum — eine Kopie wuerde zwei Major-Versionen mischen bzw. die Sicherung der bisherigen Version ueberschreiben; es wird nichts kopiert und nichts gestoppt. Pruefen: docker run --rm --volume ${BACKUP_VOL}:/v:ro --entrypoint sh ${DB_IMAGE} -c 'ls /v'"
        ;;
    esac
  fi

  printf '$ %s stop api\n' "${COMPOSE[*]}" | tee -a "$LOG"
  set +e
  "${COMPOSE[@]}" stop api >/dev/null 2>&1
  rc=$?
  set -e
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "'stop api' ist gescheitert (Exit ${rc}) — die Welt ist bereits veraendert (Beleg), das ist keine Vorbedingung mehr; Stack neu starten: ${COMPOSE[*]} start"
  api_stopped=1
  ok "api gestoppt (ab hier schreibt niemand mehr)"

  # Drift-Nachweis (WR-08/WR-16): der Dump beschreibt den Stand von `dump`, und
  # live_verify vergleicht spaeter gegen genau dieses Vorher-Bild — Schreibvorgaenge
  # zwischen Dump und Kopie sieht es deshalb NICHT. Die api ist jetzt gestoppt, damit
  # ist das Fenster geschlossen; solange die db noch laeuft, wird hier hart gegen das
  # Vorher-Bild gemessen. Ein Unterschied heisst "erst neu dumpen".
  if [ "$(docker inspect -f '{{.State.Running}}' "$DB_CT" 2>/dev/null || true)" = "true" ]; then
    [ -f "${EVIDENCE_DIR}/rowcounts-before.txt" ] \
      || fail "Vorher-Zeilenzahlen ${EVIDENCE_DIR}/rowcounts-before.txt fehlen — der Drift vor der Kopie ist nicht messbar; die api ist bereits gestoppt (Start: ${COMPOSE[*]} start)"
    live_counts="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-livecounts.XXXXXX")"
    if ! read_counts "$DB_CT" | sort > "$live_counts"; then
      rm -f "$live_counts"
      fail "Zeilenzahlen aus ${DB_CT} sind nicht lesbar — der Drift vor der Kopie ist nicht messbar; die api ist bereits gestoppt (Start: ${COMPOSE[*]} start)"
    fi
    diff_live="$(diff -u "${EVIDENCE_DIR}/rowcounts-before.txt" "$live_counts" || true)"
    if [ -n "$diff_live" ]; then
      printf '%s\n' "$diff_live" | tee -a "$LOG"
      rm -f "$live_counts"
      fail "Zeilenzahlen des laufenden db weichen vom Dump-Vorher-Bild ab — erst neu dumpen, sonst geht das Fenster zwischen Dump und Kopie verloren; die api ist bereits gestoppt (Start: ${COMPOSE[*]} start)"
    fi
    rm -f "$live_counts"
    printf 'drift-check=leer (laufender db == Dump-Vorher-Bild, api gestoppt)\n' | tee -a "$LOG"
  else
    log "Drift-Check uebersprungen: ${DB_CT} laeuft nicht (Zustand nach einem abgebrochenen Lauf) — Schreibvorgaenge seit dem Dump sind nicht mehr messbar; die Kopie erfasst den aktuellen Volumestand."
  fi

  printf '$ %s stop db\n' "${COMPOSE[*]}" | tee -a "$LOG"
  set +e
  "${COMPOSE[@]}" stop db >/dev/null 2>&1
  rc=$?
  set -e
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "'stop db' ist gescheitert (Exit ${rc}) — die api ist bereits gestoppt; Stack neu starten: ${COMPOSE[*]} start"
  ok "db gestoppt (sauberer Shutdown fuer die Kopie)"

  # OHNE Compose anlegen: so entsteht kein com.docker.compose.*-Label, und ein
  # Compose-Lauf, der projektzugeordnete Volumes entfernt, kann das Backup nicht
  # mitnehmen (SC 4 / Pitfall 5).
  printf '$ docker volume create %s\n' "$BACKUP_VOL" | tee -a "$LOG"
  set +e
  docker volume create "$BACKUP_VOL" >/dev/null 2>&1
  rc=$?
  set -e
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "docker volume create ${BACKUP_VOL} ist mit Exit ${rc} gescheitert"

  # cp -a (nicht rsync --delete, nicht tar) erhaelt Owner 70:70 und Mode 700.
  out="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-copy.XXXXXX")"
  printf '$ docker run --rm --volume %s:/from:ro --volume %s:/to --entrypoint sh %s -c cp -a /from/. /to/\n' "$LIVE_VOL" "$BACKUP_VOL" "$DB_IMAGE" | tee -a "$LOG"
  set +e
  docker run --rm --volume "${LIVE_VOL}:/from:ro" --volume "${BACKUP_VOL}:/to" --entrypoint sh "$DB_IMAGE" -c 'cp -a /from/. /to/' > "$out" 2>&1
  rc=$?
  set -e
  cat "$out" | tee -a "$LOG"
  rm -f "$out"
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "die Volume-Kopie ist mit Exit ${rc} gescheitert"
  ok "Volume ${LIVE_VOL} nach ${BACKUP_VOL} kopiert (cp -a, ohne Compose-Label)"
}

# Copy-Check: Quelle und Kopie sind beide schreibgeschuetzt gemountet; gemessen wird
# die GLEICHHEIT Quelle zu Kopie, nicht ein eingefrorener Absolutwert. Die fuenf
# Gleichheiten (files, bytes = Summe der Dateigroessen, dirs, PG_VERSION, Owner/Mode der Wurzel) plus der
# Dateilisten-Diff sind das Gate; die Absolutzahlen darunter sind nur informativ und
# duerfen einen Tausch nie blockieren, solange Quelle und Kopie uebereinstimmen.
# Den Abschnittsmarker setzt der Aufrufer vor dieser Funktion.
# Rueckgabewert statt exit: 0 = gruen, 1 = rot. Die Exit-KLASSIFIKATION gehoert zum
# Aufrufer — vor dem Loeschen ist ein rotes Ergebnis eine Vorbedingung (Exit 2),
# nach dem Loeschen ein Befund (Exit 1). Ein `fail` hier waere beides Mal Exit 1 und
# machte die ||-Verzweigung des Vor-Tausch-Aufrufers unerreichbar (WR-02).
# $1=Quelle $2=Ziel $3=Image; ohne Argumente die apply-Richtung (Live -> Backup im
# Image des laufenden Containers). rollback dreht die Richtung um und nennt das Image
# der bisherigen Major-Version — derselbe Koerper, nur andere Argumente.
copy_check() {
  local from_vol="${1:-$LIVE_VOL}" to_vol="${2:-$BACKUP_VOL}" image="${3:-$DB_IMAGE}"
  local out from_list to_list rc diff_files a b k
  local files bytes dirs pgver rootv
  out="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-copycheck.XXXXXX")"
  from_list="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-from.XXXXXX")"
  to_list="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-to.XXXXXX")"

  printf '$ docker run --rm --volume %s:/from:ro --volume %s:/to:ro --entrypoint sh %s -c <Messskript>\n' "$from_vol" "$to_vol" "$image" | tee_evidence
  set +e
  docker run --rm --volume "${from_vol}:/from:ro" --volume "${to_vol}:/to:ro" --entrypoint sh "$image" -c '
    echo "files=$(find /from -type f | wc -l)"
    echo "files_copy=$(find /to -type f | wc -l)"
    # bytes = Summe der Groessen REGULAERER Dateien, nicht `du -sb`: du zaehlt die
    # Groesse der Verzeichniseintraege mit, und die haengt von der Anlage-Historie ab
    # (ext4-Verzeichnisse schrumpfen nie; `cp -a` legt Eintraege in anderer Reihenfolge
    # an). Gemessen auf dem Server: Quelle 133065976 vs Kopie 133070072 — genau ein
    # 4096-Byte-Verzeichnisblock bei gleicher Dateizahl. Das ist kein Datenunterschied.
    echo "bytes=$(find /from -type f -exec stat -c %s {} + | awk "{s+=\$1} END{printf \"%d\", s}")"
    echo "bytes_copy=$(find /to -type f -exec stat -c %s {} + | awk "{s+=\$1} END{printf \"%d\", s}")"
    echo "dirs=$(find /from -type d | wc -l)"
    echo "dirs_copy=$(find /to -type d | wc -l)"
    echo "PG_VERSION=$(cat /from/PG_VERSION)"
    echo "PG_VERSION_copy=$(cat /to/PG_VERSION)"
    echo "root=$(stat -c "%u:%g %a" /from)"
    echo "root_copy=$(stat -c "%u:%g %a" /to)"
    echo "##from"
    find /from -type f | sed "s#^/from##" | sort
    echo "##to"
    find /to -type f | sed "s#^/to##" | sort
  ' > "$out" 2>&1
  rc=$?
  set -e
  cat "$out" | tee_evidence
  printf 'exit=%s\n' "$rc" | tee_evidence

  if [ "$rc" -ne 0 ]; then
    rm -f "$out" "$from_list" "$to_list"
    log "FEHLER: Copy-Check-Container ist mit Exit ${rc} gescheitert"
    return 1
  fi

  files="$(awk -F= '$1=="files"{print $2;exit}' "$out")"
  bytes="$(awk -F= '$1=="bytes"{print $2;exit}' "$out")"
  dirs="$(awk -F= '$1=="dirs"{print $2;exit}' "$out")"
  pgver="$(awk -F= '$1=="PG_VERSION"{print $2;exit}' "$out")"
  rootv="$(awk -F= '$1=="root"{print $2;exit}' "$out")"

  for k in files bytes dirs PG_VERSION root; do
    a="$(awk -F= -v key="$k" '$1==key{print $2;exit}' "$out")"
    b="$(awk -F= -v key="${k}_copy" '$1==key{print $2;exit}' "$out")"
    if [ "$a" != "$b" ]; then
      rm -f "$out" "$from_list" "$to_list"
      log "FEHLER: Copy-Check: ${k} weicht ab (Quelle '${a}' vs Kopie '${b}')"
      return 1
    fi
  done

  awk '/^##from$/{f=1;next} /^##to$/{f=2;next} f==1{print}' "$out" > "$from_list"
  awk '/^##from$/{f=0} /^##to$/{f=1;next} f==1{print}' "$out" > "$to_list"
  diff_files="$(diff -u "$from_list" "$to_list" || true)"
  if [ -n "$diff_files" ]; then
    printf '%s\n' "$diff_files" | tee_evidence
    rm -f "$out" "$from_list" "$to_list"
    log "FEHLER: Copy-Check: die Dateiliste von Quelle und Kopie unterscheidet sich"
    return 1
  fi
  rm -f "$out" "$from_list" "$to_list"
  printf 'copy-check=gleich (files=%s bytes=%s dirs=%s PG_VERSION=%s root=%s), Dateilisten-Diff leer\n' "$files" "$bytes" "$dirs" "$pgver" "$rootv" | tee_evidence
  return 0
}

# Die --apply-Haelfte: Container weg (sonst haelt er das Volume), Live-Volume
# loeschen, PG18 darauf starten, Dump kopieren und mit den strengen Flags
# restaurieren. Kein API-Start (das ist 57-04).
swap_and_restore() {
  local rc rout
  # Nach copy_volume (api und db gestoppt, Kopie liegt vor) ist der Stack veraendert:
  # ein rotes Ziel hier ist Exit 1, keine Vorbedingung (WR-17).
  check_live_volume_target \
    || fail "das rm-Ziel ${LIVE_VOL} ist nicht gegen den gerenderten Compose-Namen geprueft — der Tausch unterbleibt; api und db sind gestoppt, das Live-Volume ist unangetastet"

  printf '$ %s rm -sf db\n' "${COMPOSE[*]}" | tee -a "$LOG"
  if ! "${COMPOSE[@]}" rm -sf db >/dev/null 2>&1; then
    fail "'rm -sf db' ist gescheitert — api und db sind gestoppt, ${LIVE_VOL} bleibt unangetastet"
  fi
  ok "db-Container entfernt (das Volume ist damit freigegeben)"

  evidence_section swap
  # Die Verlustgrenze (D-15) wird am Tauschzeitpunkt entschieden, nicht am Dump-Namen:
  # pre-pg18-<UTC>.dump nennt den DUMP-Zeitpunkt. Ohne diese Zeile suchte der Operator
  # im Abschnitt `--- swap ---` vergeblich nach einem Zeitstempel (WR-19).
  printf 'swap_utc=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" | tee -a "$LOG"
  printf '$ docker volume rm %s\n' "$LIVE_VOL" | tee -a "$LOG"
  set +e
  docker volume rm "$LIVE_VOL" >/dev/null 2>&1
  rc=$?
  set -e
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "docker volume rm ${LIVE_VOL} ist mit Exit ${rc} gescheitert"

  printf '$ %s up -d db\n' "${COMPOSE[*]}" | tee -a "$LOG"
  set +e
  "${COMPOSE[@]}" up -d db >/dev/null 2>&1
  rc=$?
  set -e
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "'up -d db' ist mit Exit ${rc} gescheitert"

  wait_db_ready "$DB_CT"
  ok "PG18-Datenbank bereit (select 1 zweimal)"

  printf '$ docker cp %s %s:/tmp/pre-pg18.dump\n' "$DUMP" "$DB_CT" | tee -a "$LOG"
  if ! docker cp "$DUMP" "${DB_CT}:/tmp/pre-pg18.dump" >/dev/null 2>&1; then
    fail "docker cp nach ${DB_CT} ist gescheitert"
  fi

  printf '$ docker exec %s pg_restore -U %s -d %s --no-owner --no-privileges --exit-on-error --single-transaction /tmp/pre-pg18.dump\n' "$DB_CT" "$DB_USER" "$DB_NAME" | tee -a "$LOG"
  rout="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-restore.XXXXXX")"
  set +e
  docker exec "$DB_CT" pg_restore -U "$DB_USER" -d "$DB_NAME" --no-owner --no-privileges --exit-on-error --single-transaction /tmp/pre-pg18.dump > "$rout" 2>&1
  rc=$?
  set -e
  cat "$rout" | tee -a "$LOG"
  rm -f "$rout"
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "pg_restore ist mit Exit ${rc} gescheitert"

  docker exec "$DB_CT" rm -f /tmp/pre-pg18.dump >/dev/null 2>&1 || true
}

# Live-Verify nach dem Restore: After-Bild gegen Before-Bild, alembic_version gegen
# das Manifest und die SC-1-Assertions (Image, Cluster-Verzeichnis, genau ein Mount
# auf /var/lib/postgresql, kein alter Unterpfad, kein anonymes 64-Hex-Volume).
live_verify() {
  local diff_counts diff_seq alembic_live image_live pgdata_live mounts_live mount_lines
  evidence_section live-verify

  if ! read_counts "$DB_CT" | sort > "${EVIDENCE_DIR}/rowcounts-after.txt"; then
    fail "Zeilenzahlen aus ${DB_CT} sind nicht lesbar"
  fi
  if ! read_sequences "$DB_CT" | sort > "${EVIDENCE_DIR}/sequences-after.txt"; then
    fail "Sequenzstaende aus ${DB_CT} sind nicht lesbar"
  fi
  printf 'rowcounts-after=%s Zeilen\nsequences-after=%s Zeilen\n' "$(wc -l < "${EVIDENCE_DIR}/rowcounts-after.txt" | tr -d ' ')" "$(wc -l < "${EVIDENCE_DIR}/sequences-after.txt" | tr -d ' ')" | tee -a "$LOG"

  diff_counts="$(diff -u "${EVIDENCE_DIR}/rowcounts-before.txt" "${EVIDENCE_DIR}/rowcounts-after.txt" || true)"
  if [ -n "$diff_counts" ]; then
    printf '%s\n' "$diff_counts" | tee -a "$LOG"
    fail "Zeilenzahlen nach dem Restore weichen von den Vorher-Zahlen ab"
  fi
  diff_seq="$(diff -u "${EVIDENCE_DIR}/sequences-before.txt" "${EVIDENCE_DIR}/sequences-after.txt" || true)"
  if [ -n "$diff_seq" ]; then
    printf '%s\n' "$diff_seq" | tee -a "$LOG"
    fail "Sequenzstaende nach dem Restore weichen von den Vorher-Werten ab"
  fi
  printf 'diff-rowcounts=leer\ndiff-sequences=leer\n' | tee -a "$LOG"

  alembic_live="$(psql_ta "$DB_CT" "SELECT version_num FROM alembic_version;" 2>/dev/null || true)"
  image_live="$(docker inspect -f '{{.Config.Image}}' "$DB_CT" 2>/dev/null || true)"
  pgdata_live="$(docker exec "$DB_CT" printenv PGDATA 2>/dev/null | tr -d '\r\n' || true)"
  mounts_live="$(docker inspect -f '{{range .Mounts}}{{.Type}} {{.Name}} -> {{.Destination}}{{"\n"}}{{end}}' "$DB_CT" 2>/dev/null || true)"
  mount_lines="$(printf '%s\n' "$mounts_live" | grep -c . || true)"

  printf 'alembic_live=%s\nalembic_manifest=%s\nimage_live=%s\nPGDATA_live=%s\nmounts_live=%s\n' "$alembic_live" "$ALEMBIC_SOURCE" "$image_live" "$pgdata_live" "$mounts_live" | tee -a "$LOG"

  [ -n "$alembic_live" ] && [ "$alembic_live" = "$ALEMBIC_SOURCE" ] || fail "alembic_version '${alembic_live}' weicht vom Manifest '${ALEMBIC_SOURCE}' ab"
  [ "$image_live" = "$TARGET_IMAGE" ] || fail "db-Container nennt '${image_live}', erwartet ${TARGET_IMAGE}"
  [ "$pgdata_live" = "/var/lib/postgresql/18/docker" ] || fail "Cluster-Verzeichnis im Container ist '${pgdata_live}', erwartet /var/lib/postgresql/18/docker"
  [ "$mount_lines" -eq 1 ] || fail "db-Container traegt ${mount_lines} Mounts, erwartet genau einen"
  [ "$mounts_live" = "volume ${LIVE_VOL} -> /var/lib/postgresql" ] || fail "Mount ist '${mounts_live}', erwartet 'volume ${LIVE_VOL} -> /var/lib/postgresql'"
  if printf '%s\n' "$mounts_live" | grep -q '/var/lib/postgresql/data'; then
    fail "der alte Unterpfad haengt noch am db-Container"
  fi
  if printf '%s\n' "$mounts_live" | grep -Eq '^volume [0-9a-f]{64} '; then
    fail "ein anonymes 64-Hex-Volume haengt am db-Container"
  fi
  ok "Live-Verify: Zahlen und Sequenzen gleich, alembic ${ALEMBIC_SOURCE}, Image ${TARGET_IMAGE}"
}

mode_apply() {
  local backup_sig_text

  # select_dump laeuft VOR assert_apply_preconditions (WR-17): mit --apply misst
  # assert_swap_preconditions dort copy_check. Seit WR-18 geht diese Messung nur noch
  # nach stderr — der Grund fuer die Reihenfolge bleibt aber derselbe: ein rotes Ergebnis
  # ist dort Exit 2 ("es wurde NICHTS veraendert"), was nur stimmt, solange vorher nichts
  # geschrieben wurde. Die Dump-Auswahl steht deshalb davor.
  select_dump
  assert_apply_preconditions

  if [ "$DRY" -eq 1 ]; then
    log "Dry-Run: Vorbedingungen erfuellt (Image ${DB_IMAGE}, Cluster-Major ${LIVE_MAJOR}, Volume ${LIVE_VOL}); nichts wird ausgefuehrt:"
    log "  1. copy_volume: ${COMPOSE[*]} stop api (danach schreibt niemand mehr)"
    log "  2. copy_volume: Drift-Check read_counts gegen rowcounts-before.txt, db laeuft noch (Abweichung = Exit 1, api ist bereits gestoppt)"
    log "  3. copy_volume: ${COMPOSE[*]} stop db"
    log "  4. copy_volume: docker volume create ${BACKUP_VOL}"
    log "  5. copy_volume: docker run --rm --volume ${LIVE_VOL}:/from:ro --volume ${BACKUP_VOL}:/to --entrypoint sh ${DB_IMAGE} -c 'cp -a /from/. /to/'"
    log "  6. copy_check: fuenf Quelle-zu-Kopie-Gleichheiten plus Dateilisten-Diff, read-only"
    log "  7. swap_and_restore (nur mit --apply): ${COMPOSE[*]} rm -sf db"
    log "  8. swap_and_restore (nur mit --apply): docker volume rm ${LIVE_VOL}"
    log "  9. swap_and_restore (nur mit --apply): ${COMPOSE[*]} up -d db"
    log " 10. swap_and_restore (nur mit --apply): docker cp ${DUMP} ${DB_CT}:/tmp/pre-pg18.dump und docker exec ${DB_CT} pg_restore mit --single-transaction"
    log " 11. live_verify (nur mit --apply): read_counts/read_sequences nach -after, diff, alembic_version, SC-1-Assertions"
    log "Dry-Run: apply ohne --apply fuehrt 1 bis 6 aus (Kopie plus Messung) und endet dort;"
    log "Dry-Run: apply --apply setzt 1 bis 5 voraus (die Kopie stammt aus dem vorigen Lauf, --apply kopiert nie) und fuehrt 6 bis 11 aus."
    exit 0
  fi

  # Der EXIT-Trap ist global registriert (siehe cleanup_throwaway) und greift auch hier:
  # kein Abbruchpfad laesst etwas Unfertiges stehen. Er macht keinen Restore rueckgaengig
  # (D-12) und startet keinen Dienst.

  # Ab hier ist die Welt veraendert (Abschnittskopf im Beleg): jeder weitere rote
  # Befund in mode_apply ist Exit 1 und keine Vorbedingung mehr — dieselbe Grenze,
  # die mode_dump seit WR-09 zieht (WR-17).
  evidence_section copy-check
  # Die Tauschhaelfte kopiert NIE — unabhaengig von COPY_PRESENT. Die Regel steht als
  # eigene Verzweigung und nicht als `COPY_PRESENT=1`-Zufall: ein spaeterer Edit an der
  # Variable darf das Kopieren hier nicht wieder oeffnen (CR-03, D-11: kopieren, pruefen,
  # freigeben, tauschen).
  if [ "$APPLY" -eq 1 ]; then
    log "apply --apply kopiert nicht — die Kopie in ${BACKUP_VOL} und ihr Copy-Check aus der Vorbedingung sind die Freigabe; hier folgt nur die Messung."
  elif [ "$COPY_PRESENT" -eq 0 ]; then
    copy_volume
  else
    log "Backup-Volume ${BACKUP_VOL} existiert bereits — keine zweite Kopie, nur die Messung."
  fi
  copy_check || fail "Copy-Check nach dem Kopieren rot (copy_check meldet 1) — die Kopie in ${BACKUP_VOL} ist nicht bewiesen; das Live-Volume bleibt unangetastet"

  # Signatur der Kopie festhalten, BEVOR irgendetwas getauscht wird: der Rueckweg
  # stellt die Quelle dann gegen diese Aufzeichnung und nicht nur gegen sich selbst
  # (WR-01). Sie entsteht nach copy_check, also von einer als gleich gemessenen Kopie.
  backup_sig_text="$(volume_signature "$BACKUP_VOL" "$DB_IMAGE")" \
    || fail "Signatur von ${BACKUP_VOL} ist nicht lesbar"
  printf '%s\n' "$backup_sig_text" > "$BACKUP_SIG"
  printf '%s\n' "$backup_sig_text" | sed 's/^/backup-signature: /' | tee -a "$LOG"

  if [ "$APPLY" -eq 0 ]; then
    ok "Volume-Kopie ${LIVE_VOL} -> ${BACKUP_VOL} angelegt und mit fuenf Gleichheiten gemessen"
    ok "Ohne --apply endet apply hier (D-11): kein Volume geloescht, kein Dienst gestartet"
    exit 0
  fi

  swap_and_restore
  live_verify

  ok "Live-Restore aus ${DUMP} auf ${TARGET_IMAGE}: Zeilenzahlen und Sequenzstaende gleich"
  ok "api bleibt gestoppt; der API-Start folgt in 57-04 (nicht Teil dieses Skripts)"
  exit 0
}

# ---------------------------------------------------------------------------
# Modus rollback — der Rueckweg. Bewusst ein eigener, ausschliesslich von Hand
# gestarteter Modus (D-12): er setzt den Compose-Revert voraus und schreibt ihn
# nicht selbst (D-04). `apply` ruft ihn nie auf; es gibt keinen Rueckfall
# zwischen den Modi. Die blosse Anzeige (ohne --apply) veraendert nichts.
# ---------------------------------------------------------------------------

# Vorbedingungen des Rueckwegs. Eine verletzte Vorbedingung ist Exit 2, BEVOR
# irgendetwas kopiert oder geloescht wird. Zwei Ausnahmen mit Exit 1: eine Messung, die
# nicht laufen konnte (WR-15), und der Abbruch nach dem Pull-Versuch, sobald also eine
# Nebenwirkung begonnen hat (WR-17). Das Image der bisherigen Major-Version wird aus der
# PG_VERSION-Datei des Backup-Volumes ABGELEITET, nicht als Zeichenkette
# verdrahtet — so bleibt der Rueckweg vollstaendig, ohne dass eine alte
# Tagzeichenfolge im Code steht (PG18-07).
rollback_preconditions() {
  local cfg rc src_files mount_hint svc rollback_mount src_sig sig_rc meas_image db_img_here

  # (1) Quelle: Volume vorhanden, PG_VERSION lesbar, Signatur vollstaendig. Die Quelle
  #     wird VOR jedem Loeschen gemessen (T-57-15). Gemessen wird ausschliesslich mit
  #     einem LOKAL vorhandenen Image — `docker run` zieht ein fehlendes sonst nach, und
  #     weder die blosse Anzeige noch --dry-run haben eine Nebenwirkung (D-14, WR-11).
  if ! docker volume inspect "$BACKUP_VOL" >/dev/null 2>&1; then
    precondition "Backup-Volume ${BACKUP_VOL} existiert nicht — ohne die Kopie der bisherigen Major-Version gibt es keinen Rueckweg"
  fi
  db_img_here="$(docker inspect -f '{{.Config.Image}}' "$DB_CT" 2>/dev/null || true)"
  meas_image="$(measure_image "$TARGET_IMAGE" "$db_img_here")" \
    || precondition "weder ${TARGET_IMAGE} noch ${db_img_here:-<Image des db-Containers>} ist lokal vorhanden — die Quelle laesst sich ohne Pull nicht messen, und die Anzeige zieht nichts nach (D-14)"
  # Wie oben: "Volume leer" (rc 0, leere Ausgabe) und "docker run gescheitert"
  # (rc != 0) werden getrennt gemeldet; stderr bleibt sichtbar (IN-19).
  set +e
  OLD_MAJOR="$(docker run --rm --volume "${BACKUP_VOL}:/v:ro" --entrypoint sh "$meas_image" -c 'if [ -f /v/PG_VERSION ]; then cat /v/PG_VERSION; fi' | tr -d '\r\n')"
  rc=$?
  set -e
  [ "$rc" -eq 0 ] \
    || precondition "PG_VERSION im Backup-Volume ist nicht messbar (docker run Exit ${rc}) — die Messung ist gescheitert, nicht das Volume leer"
  case "$OLD_MAJOR" in
    ''|*[!0-9]*) precondition "PG_VERSION im Backup-Volume '${OLD_MAJOR}' ist nicht numerisch — die Quelle ist nicht lesbar" ;;
  esac
  OLD_IMAGE="postgres:${OLD_MAJOR}-alpine"

  # Die Quelle wird VOR jedem Loeschen gemessen (T-57-15) — nicht nur "lesbar", sondern
  # als ganze Signatur und, wenn vorhanden, gegen die beim Kopieren aufgezeichnete
  # gestellt. Ein Vergleich Quelle<->Kopie weiter unten (copy_check) waere bei einem
  # beschaedigten Backup-Volume auf beiden Seiten gleich kaputt und damit gruen (WR-01).
  # Die Messung wird explizit ausgewertet (WR-15): als nackte Zuweisung unter `set -e`
  # beendete ein gescheitertes `docker run` den Lauf mit dessen Exit-Code (typisch 125)
  # und verliess damit den 0/1/2-Vertrag. Eine Messung, die nicht laufen konnte, ist
  # Exit 1 — der Vertrag nennt sie "Messung fehlgeschlagen", nicht "Vorbedingung
  # verletzt"; stderr des `docker run` bleibt dafuer sichtbar (volume_signature).
  set +e
  src_sig="$(volume_signature "$BACKUP_VOL" "$meas_image")"
  sig_rc=$?
  set -e
  [ "$sig_rc" -eq 0 ] \
    || fail "Signatur von ${BACKUP_VOL} ist nicht lesbar (docker run Exit ${sig_rc}) — die Quelle ist ohne diese Messung nicht pruefbar"
  # Aufgezeichnet wird die Signatur erst im ausfuehrenden Lauf und erst hinter dem
  # Abschnittskopf von rollback_copy (WR-14): ein reiner Anzeige-/Dry-Run-Lauf zeigt
  # seinen Plan und darf den getrackten Beleg nicht anfassen (D-14) — `tee -a` legte
  # ihn auf einem frischen Checkout sogar ueberhaupt erst an. In einem ausfuehrenden
  # Lauf haelt das zugleich die Vorbedingungsphase frei von Schreibzugriffen: solange
  # hier nichts geschrieben ist, bleibt Exit 2 ("es wurde NICHTS veraendert") wahr
  # (WR-17).
  if [ "$APPLY" -eq 1 ] && [ "$DRY" -eq 0 ]; then
    ROLLBACK_SRC_SIG="$src_sig"
  else
    printf '%s\n' "$src_sig" | sed 's/^/signature-source: /' >&2
  fi
  src_files="$(printf '%s\n' "$src_sig" | awk -F= '$1=="files"{print $2;exit}')"
  case "$src_files" in
    ''|*[!0-9]*) precondition "Quelldatei-Liste in ${BACKUP_VOL} ist nicht lesbar ('${src_files}')" ;;
  esac
  [ "$src_files" -gt 0 ] || precondition "Backup-Volume ${BACKUP_VOL} enthaelt keine Dateien — der Rueckweg haette keine Quelle"
  case "$src_sig" in
    *"PG_VERSION=${OLD_MAJOR}"*) ;;
    *) precondition "PG_VERSION im Backup-Volume ist nicht ${OLD_MAJOR} — die Quelle ist nicht der Baum der bisherigen Major-Version" ;;
  esac
  case "$src_sig" in
    *"pg_control=yes"*) ;;
    *) precondition "global/pg_control in ${BACKUP_VOL} fehlt oder ist leer — der Baum ist kein vollstaendiges Cluster-Verzeichnis" ;;
  esac
  ROLLBACK_SRC_FILES="$src_files"

  # Der eigentliche WR-01-Punkt: die aufgezeichnete Signatur aus dem Kopierlauf. Fehlt
  # sie (Volume aus der Zeit vor dieser Aufzeichnung), bleibt die strukturelle Pruefung
  # darueber — sie wird aber als Luecke GEMELDET, nicht verschwiegen.
  if [ -f "$BACKUP_SIG" ]; then
    if ! printf '%s\n' "$src_sig" | diff -u "$BACKUP_SIG" - >/dev/null; then
      # Der Diff bleibt auf stderr (WR-14): dieser Abbruch ist Exit 2, und ein Lauf,
      # der nichts veraendert, darf den getrackten Beleg nicht fortschreiben.
      printf '%s\n' "$src_sig" | diff -u "$BACKUP_SIG" - >&2 || true
      precondition "Signatur der Quelle weicht von ${BACKUP_SIG} ab — die Kopie ist nicht die beim Kopieren gemessene; es wird nichts geloescht"
    fi
    ok "Signatur der Quelle stimmt mit ${BACKUP_SIG} ueberein (${src_files} Dateien)"
  else
    log "WARNUNG: ${BACKUP_SIG} fehlt — die Quelle ist nur strukturell geprueft (PG_VERSION, pg_control, Dateizahl > 0), nicht gegen eine aufgezeichnete Signatur. 'apply' zeichnet sie auf."
  fi

  # (2) Der Compose-Revert muss vorliegen: compose config nennt das Image der
  #     bisherigen Major-Version. Das Skript schreibt ihn nicht (D-04).
  if [ ! -f "$COMPOSE_FILE" ]; then
    precondition "Compose-Datei ${COMPOSE_FILE} fehlt — api und db sind nicht startbar"
  fi
  if [ ! -f "$ENV_FILE" ]; then
    precondition "Env-Datei ${ENV_FILE} fehlt — api und db sind nicht startbar"
  fi
  # Wie in assert_apply_preconditions: die gerenderte Konfiguration enthaelt die
  # interpolierten Secrets und bleibt darum in einer Variablen statt in /tmp (WR-04);
  # stderr bleibt sichtbar, damit ein YAML-/Env-Fehler nicht als "Exit N" allein
  # erscheint (IN-19).
  set +e
  cfg="$("${COMPOSE[@]}" config)"
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    precondition "compose config ist mit Exit ${rc} gescheitert"
  fi
  # Zeilenexakt und als Fixstring — dieselbe Schaerfung wie in assert_apply_preconditions
  # (IN-09).
  if ! printf '%s\n' "$cfg" | grep -qxF -- "    image: ${OLD_IMAGE}"; then
    precondition "Compose nennt nicht das Image der Major-Version aus dem Backup-Volume (${OLD_IMAGE}) — der Revert-Hunk fehlt; das Skript schreibt ihn nicht"
  fi

  # (2b) Der Revert-Hunk muss auch das MOUNT-ZIEL zurueckdrehen — genau es entscheidet,
  #      ob die bisherige Major-Version den zurueckkopierten Baum ueberhaupt findet:
  #      PG16 hat PGDATA=/var/lib/postgresql/data (Image-Default), PG18 hat
  #      /var/lib/postgresql. Bleibt der PG18-Mount stehen, legt der Entrypoint NEBEN
  #      dem zurueckkopierten Baum ein leeres Cluster an; jeder Readiness-Check wird
  #      gruen und der Beleg meldet Erfolg (CR-01). Die Image-Pruefung darueber deckt
  #      das nicht ab — sie ist das Einzige, was der Revert-Hunk aendern muss.
  rollback_mount="/var/lib/postgresql/data"
  if [ "$OLD_MAJOR" -ge "$TARGET_MAJOR" ]; then
    rollback_mount="/var/lib/postgresql"
  fi
  if ! printf '%s\n' "$cfg" | grep -q "target: ${rollback_mount}\$"; then
    precondition "Compose mountet das Volume nicht auf ${rollback_mount} — PG${OLD_MAJOR} erwartet dort sein Datenverzeichnis; der Rueckweg liefe auf einem leeren initdb-Cluster (stilles Gruen)"
  fi
  if [ "$rollback_mount" = "/var/lib/postgresql/data" ] && printf '%s\n' "$cfg" | grep -q 'target: /var/lib/postgresql$'; then
    precondition "Compose nennt noch den PG18-Mount /var/lib/postgresql — der Revert-Hunk muss das Mount-Ziel mit zurueckdrehen"
  fi

  # (3) Das Live-Volume darf existieren oder fehlen — beides ist erlaubt. Existiert
  #     es, wird seine Groesse NICHT bewertet: der Rueckweg ueberschreibt bewusst.
  if docker volume inspect "$LIVE_VOL" >/dev/null 2>&1; then
    ROLLBACK_LIVE_PRESENT=1
  else
    ROLLBACK_LIVE_PRESENT=0
  fi

  # (4) api und db muessen stopbar und startbar sein: beide Services muessen in der
  #     Konfiguration stehen.
  for svc in api db; do
    if ! printf '%s\n' "$cfg" | grep -qE "^  ${svc}:"; then
      precondition "Compose kennt den Service '${svc}' nicht — der Rueckweg kann ihn nicht stoppen und nicht starten"
    fi
  done
  mount_hint="$(printf '%s\n' "$cfg" | grep -E 'target: /var/lib/postgresql' | head -1 | sed 's/^[[:space:]]*//' || true)"
  LIVE_VOL_RENDERED="$(printf '%s\n' "$cfg" | rendered_volume_name)"
  [ -n "$LIVE_VOL_RENDERED" ] \
    || precondition "compose config nennt keinen gerenderten Namen fuer das Volume postgres_data"
  log "Compose nennt ${OLD_IMAGE}; Mount-Ziel laut config: ${mount_hint:-<kein /var/lib/postgresql-Mount gefunden>}"

  # Zugangsdaten fuer die Readiness nach dem Start: aus der .env, weil der
  # db-Container zu diesem Zeitpunkt gestoppt oder schon entfernt sein kann.
  db_credentials_env || precondition "DB_USER/DB_NAME sind in ${ENV_FILE} nicht lesbar"

  # (5) Image der bisherigen Major-Version lokal pruefen und nur im echten
  #     --apply-Lauf nachziehen (D-14): weder die blosse Anzeige noch --dry-run
  #     haben eine Nebenwirkung. Nicht dauerhaft vorhalten, nicht loeschen.
  if docker image inspect "$OLD_IMAGE" >/dev/null 2>&1; then
    log "Image ${OLD_IMAGE} ist lokal vorhanden (wird weder vorgehalten noch geloescht)"
  elif [ "$APPLY" -eq 1 ] && [ "$DRY" -eq 0 ]; then
    log "Image ${OLD_IMAGE} fehlt lokal — wird nachgezogen (D-14)"
    # Die erste Zeile dieses Zweigs geht in den Beleg: Verzeichnis und Schreibbarkeit
    # stehen deshalb VOR dem Pull (U-02/D-22) — ein nicht beschreibbarer Belegort ist
    # noch eine Vorbedingung, kein Befund nach der ersten Nebenwirkung.
    ensure_evidence_dir
    printf '$ docker pull %s\n' "$OLD_IMAGE" | tee -a "$LOG"
    set +e
    docker pull "$OLD_IMAGE" 2>&1 | tail -5 | tee -a "$LOG"
    rc=${PIPESTATUS[0]}
    set -e
    printf 'exit=%s\n' "$rc" | tee -a "$LOG"
    # Nach dem Pull-Versuch (und einer Zeile im Beleg) ist Exit 2 nicht mehr wahr:
    # der Abbruch ist Exit 1 mit demselben Befund (WR-17).
    docker image inspect "$OLD_IMAGE" >/dev/null 2>&1 \
      || fail "Image ${OLD_IMAGE} ist weder lokal vorhanden noch ziehbar (docker pull Exit ${rc}) — der Rueckweg hat kein Ziel"
  else
    log "Image ${OLD_IMAGE} ist nicht lokal — 'rollback --apply' zieht es vor dem Kopieren nach (D-14)"
  fi
}

# Die --apply-Haelfte des Rueckwegs: api und db stoppen, db-Container entfernen
# (sonst haelt er das Volume), das Live-Volume loeschen und LEER neu anlegen und
# den Baum aus dem Backup-Volume zurueckkopieren. Danach db und api starten.
# Ab dem Abschnittskopf ist der Beleg veraendert, ab `stop api` der Stack: jeder rote
# Befund hier ist Exit 1, nie Exit 2 (WR-17).
rollback_copy() {
  local rc out
  local live_pgdata live_dest live_major live_tables live_alembic live_counts

  evidence_section rollback

  # Die in rollback_preconditions gemessene Quellensignatur wird hier aufgezeichnet —
  # hinter dem Abschnittskopf und ausschliesslich im ausfuehrenden Lauf (WR-14: eine
  # Anzeige schreibt gar nicht, ein ausfuehrender Lauf erst ab der ersten Nebenwirkung).
  printf '%s\n' "$ROLLBACK_SRC_SIG" | sed 's/^/signature-source: /' | tee -a "$LOG"

  printf '$ %s stop api\n' "${COMPOSE[*]}" | tee -a "$LOG"
  set +e
  "${COMPOSE[@]}" stop api >/dev/null 2>&1
  rc=$?
  set -e
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "'stop api' ist gescheitert (Exit ${rc}) — der Beleg ist bereits veraendert, das ist keine Vorbedingung mehr; Stack neu starten: ${COMPOSE[*]} start"
  api_stopped=1
  ok "api gestoppt"

  printf '$ %s stop db\n' "${COMPOSE[*]}" | tee -a "$LOG"
  set +e
  "${COMPOSE[@]}" stop db >/dev/null 2>&1
  rc=$?
  set -e
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "'stop db' ist gescheitert (Exit ${rc}) — die api ist bereits gestoppt; Stack neu starten: ${COMPOSE[*]} start"
  ok "db gestoppt (sauberer Shutdown vor dem Zurueckkopieren)"

  printf '$ %s rm -sf db\n' "${COMPOSE[*]}" | tee -a "$LOG"
  if ! "${COMPOSE[@]}" rm -sf db >/dev/null 2>&1; then
    fail "'rm -sf db' ist gescheitert — api und db sind gestoppt, ${LIVE_VOL} bleibt unangetastet"
  fi
  ok "db-Container entfernt (das Live-Volume ist damit freigegeben)"

  check_live_volume_target \
    || fail "das rm-Ziel ${LIVE_VOL} ist nicht gegen den gerenderten Compose-Namen geprueft — es wird nichts geloescht (api gestoppt, db-Container entfernt)"

  # Das Live-Volume wird nur geloescht, wenn es existiert. Der von
  # rollback_preconditions (3) ausdruecklich erlaubte Zustand "kein Live-Volume"
  # laeuft bis docker volume create durch — ein unbedingtes rm braeche unter
  # set -e ab und verliesse den Exit-Vertrag 0/1/2.
  if docker volume inspect "$LIVE_VOL" >/dev/null 2>&1; then
    printf '$ docker volume rm %s\n' "$LIVE_VOL" | tee -a "$LOG"
    set +e
    docker volume rm "$LIVE_VOL" >/dev/null 2>&1
    rc=$?
    set -e
    printf 'exit=%s\n' "$rc" | tee -a "$LOG"
    [ "$rc" -eq 0 ] || fail "docker volume rm ${LIVE_VOL} ist mit Exit ${rc} gescheitert"
  else
    printf '# %s existiert nicht — es ist nichts zu loeschen (von rollback_preconditions erlaubt)\n' "$LIVE_VOL" | tee -a "$LOG"
  fi

  # Immer NEU anlegen: das frische Volume ist leer, damit der PG18-Baum unter 18/
  # nicht neben dem zurueckkopierten Baum liegen bleibt und die Wiederherstellung
  # wirklich DIE Kopie der bisherigen Major-Version ist. Der verworfene PG18-Stand
  # ist die in D-15 dokumentierte Verlustgrenze; --apply ist die ausdrueckliche
  # Freigabe dafuer.
  printf '$ docker volume create %s\n' "$LIVE_VOL" | tee -a "$LOG"
  set +e
  docker volume create "$LIVE_VOL" >/dev/null 2>&1
  rc=$?
  set -e
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "docker volume create ${LIVE_VOL} ist mit Exit ${rc} gescheitert"

  out="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-rollback.XXXXXX")"
  printf '$ docker run --rm --volume %s:/from:ro --volume %s:/to --entrypoint sh %s -c cp -a /from/. /to/\n' "$BACKUP_VOL" "$LIVE_VOL" "$OLD_IMAGE" | tee -a "$LOG"
  set +e
  docker run --rm --volume "${BACKUP_VOL}:/from:ro" --volume "${LIVE_VOL}:/to" --entrypoint sh "$OLD_IMAGE" -c 'cp -a /from/. /to/' > "$out" 2>&1
  rc=$?
  set -e
  cat "$out" | tee -a "$LOG"
  rm -f "$out"
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "die Rueckkopie ist mit Exit ${rc} gescheitert"

  # Dieselben fuenf Quelle<->Kopie-Gleichheiten wie beim Vorwaertsweg, nur in der
  # umgekehrten Richtung: Quelle ist jetzt das Backup-Volume.
  copy_check "$BACKUP_VOL" "$LIVE_VOL" "$OLD_IMAGE" \
    || fail "Copy-Check nach dem Rueckkopieren rot — ${BACKUP_VOL} bleibt unangetastet, ${LIVE_VOL} enthaelt die Rueckkopie ungeprueft"

  printf '$ %s up -d db\n' "${COMPOSE[*]}" | tee -a "$LOG"
  set +e
  "${COMPOSE[@]}" up -d db >/dev/null 2>&1
  rc=$?
  set -e
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "'up -d db' ist mit Exit ${rc} gescheitert"

  wait_db_ready "$DB_CT"
  ok "Datenbank der bisherigen Major-Version bereit (select 1 zweimal)"

  # CR-01: wait_db_ready beweist nur, dass IRGENDEIN Server antwortet. Der
  # zurueckkopierte Baum ist erst dann live, wenn das Mount-Ziel genau PGDATA ist und
  # der laufende Cluster danach aussieht. Liegt das Mount-Ziel daneben (PG18-Form,
  # PGDATA des PG16-Images = /var/lib/postgresql/data), initialisiert der Entrypoint
  # ein leeres Cluster und `select 1` antwortet darauf — deshalb die Kopplung
  # Mount-Ziel == PGDATA, der Major aus der laufenden Instanz und der Beweis, dass
  # Schema und Alembic-Stand da sind.
  live_pgdata="$(docker exec "$DB_CT" printenv PGDATA 2>/dev/null | tr -d '\r\n' || true)"
  live_dest="$(docker inspect -f "{{range .Mounts}}{{if eq .Name \"${LIVE_VOL}\"}}{{.Destination}}{{end}}{{end}}" "$DB_CT" 2>/dev/null || true)"
  live_major="$(docker exec "$DB_CT" cat "${live_pgdata}/PG_VERSION" 2>/dev/null | tr -d '\r\n' || true)"
  live_tables="$(psql_ta "$DB_CT" "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE';" 2>/dev/null || true)"
  live_alembic="$(psql_ta "$DB_CT" "SELECT version_num FROM alembic_version;" 2>/dev/null || true)"
  printf 'PGDATA_live=%s\nmount_live=%s\nPG_VERSION_live=%s\npublic_tables_live=%s\nalembic_live=%s\n' \
    "$live_pgdata" "${live_dest:-<kein Mount auf ${LIVE_VOL}>}" "$live_major" "$live_tables" "$live_alembic" | tee -a "$LOG"
  [ -n "$live_pgdata" ] || fail "db meldet kein PGDATA — der Rueckweg ist nicht messbar"
  [ "$live_dest" = "$live_pgdata" ] || fail "Mount-Ziel '${live_dest:-<kein Mount auf ${LIVE_VOL}>}' ist nicht PGDATA '${live_pgdata}' — der zurueckkopierte Baum ist nicht das Live-Cluster (stilles Gruen)"
  [ "$live_major" = "$OLD_MAJOR" ] || fail "Live-Cluster meldet Major '${live_major}', erwartet ${OLD_MAJOR}"
  case "$live_tables" in
    ''|*[!0-9]*) fail "Tabellenzahl im Live-Cluster ist nicht numerisch: '${live_tables}'" ;;
  esac
  [ "$live_tables" -gt 0 ] || fail "das Live-Cluster hat keine public-Tabellen — der Rueckweg laeuft nicht auf dem zurueckkopierten Baum"
  [ -n "$live_alembic" ] || fail "alembic_version ist im Live-Cluster nicht lesbar — der Rueckweg laeuft nicht auf dem zurueckkopierten Baum"
  ok "Live-Cluster ist der zurueckkopierte Baum (PGDATA ${live_pgdata}, Major ${live_major}, ${live_tables} public-Tabellen)"

  # Informativ, kein Gate: die Kopie entstand NACH dem Dump, Schreibvorgaenge in der
  # Zwischenzeit sind erlaubt (D-15). Ein Unterschied ist ein Hinweis, kein Befund.
  if [ -f "${EVIDENCE_DIR}/rowcounts-before.txt" ]; then
    live_counts="$(mktemp "${TMPDIR:-/tmp}/pg-upgrade-rollbackcounts.XXXXXX")"
    if read_counts "$DB_CT" | sort > "$live_counts"; then
      if ! diff -u "${EVIDENCE_DIR}/rowcounts-before.txt" "$live_counts" >/dev/null; then
        log "Hinweis: Zeilenzahlen des zurueckgekehrten Clusters weichen vom Dump-Vorher-Bild ab (Schreibvorgaenge nach dem Dump — erwartbar, kein Befund)."
      else
        ok "Zeilenzahlen des zurueckgekehrten Clusters deckungsgleich mit dem Dump-Vorher-Bild"
      fi
    fi
    rm -f "$live_counts"
  fi

  printf '$ %s up -d api\n' "${COMPOSE[*]}" | tee -a "$LOG"
  set +e
  "${COMPOSE[@]}" up -d api >/dev/null 2>&1
  rc=$?
  set -e
  printf 'exit=%s\n' "$rc" | tee -a "$LOG"
  [ "$rc" -eq 0 ] || fail "'up -d api' ist mit Exit ${rc} gescheitert"
  api_stopped=0
  ok "api gestartet"
}

mode_rollback() {
  rollback_preconditions

  if [ "$APPLY" -eq 0 ] || [ "$DRY" -eq 1 ]; then
    log "Rueckweg-Plan (es wird NICHTS ausgefuehrt):"
    log "  Quelle:       ${BACKUP_VOL} (PG_VERSION ${OLD_MAJOR}, ${ROLLBACK_SRC_FILES} Dateien)"
    log "  Ziel-Image:   ${OLD_IMAGE} (aus der PG_VERSION des Backup-Volumes abgeleitet)"
    log "  Live-Volume:  ${LIVE_VOL} (vorhanden: $([ "$ROLLBACK_LIVE_PRESENT" -eq 1 ] && echo ja || echo nein))"
    log "  Vorbedingung: Compose nennt ${OLD_IMAGE} und mountet das Volume auf das Datenverzeichnis von PG${OLD_MAJOR} — der Revert-Hunk liegt vor"
    log "  1. ${COMPOSE[*]} stop api"
    log "  2. ${COMPOSE[*]} stop db"
    log "  3. ${COMPOSE[*]} rm -sf db"
    log "  4. docker volume rm ${LIVE_VOL} (nur wenn vorhanden), dann docker volume create ${LIVE_VOL}"
    log "  5. docker run --rm --volume ${BACKUP_VOL}:/from:ro --volume ${LIVE_VOL}:/to --entrypoint sh ${OLD_IMAGE} -c 'cp -a /from/. /to/'"
    log "  6. copy_check ${BACKUP_VOL} -> ${LIVE_VOL} (fuenf Gleichheiten, read-only)"
    log "  7. ${COMPOSE[*]} up -d db, danach select 1 zweimal ueber psql (nie ueber den Socket)"
    log "  8. ${COMPOSE[*]} startet zuletzt den api-Service (up -d)"
    log "Hinweis: der PG18-Stand in ${LIVE_VOL} wird dabei ueberschrieben — Schreibvorgaenge nach dem Live-Restore sind verloren (D-15)."
    log "Mit --apply wird genau das ausgefuehrt; ohne bleibt es bei dieser Anzeige."
    exit 0
  fi

  # Der EXIT-Trap ist global registriert (siehe cleanup_throwaway): kein Abbruchpfad
  # laesst einen halben Rueckweg stehen. Er startet nie von selbst einen Dienst.

  rollback_copy

  ok "Rueckweg gelaufen: ${OLD_IMAGE} laeuft auf ${LIVE_VOL}; die Quelle ${BACKUP_VOL} bleibt unangetastet"
  exit 0
}

MODE=""
APPLY=0
DRY=0
DUMP_PATH=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    dump|apply|rollback)
      if [ -n "$MODE" ]; then
        log "mehr als ein Modus angegeben: ${MODE} und $1"
        usage >&2
        exit 2
      fi
      MODE="$1"
      shift
      ;;
    --apply)
      APPLY=1
      shift
      ;;
    --dry-run)
      DRY=1
      shift
      ;;
    --dump=*)
      DUMP_PATH="${1#--dump=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log "unbekanntes Argument: $1"
      usage >&2
      exit 2
      ;;
  esac
done

if [ "$APPLY" -eq 1 ]; then
  case "$MODE" in
    apply|rollback)
      : # --apply ist in beiden Modi gueltig, aber bedeutungsverschieden (siehe usage)
      ;;
    *)
      log "--apply ist nur mit den Modi 'apply' und 'rollback' gueltig"
      usage >&2
      exit 2
      ;;
  esac
fi

if [ -z "$MODE" ]; then
  DRY=1
fi

case "$MODE" in
  dump)
    mode_dump
    ;;
  apply)
    mode_apply
    ;;
  rollback)
    mode_rollback
    ;;
  "")
    log "Kein Modus: Dry-Run — es wird nichts veraendert."
    mode_apply
    ;;
esac
