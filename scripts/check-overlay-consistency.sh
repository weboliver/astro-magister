#!/usr/bin/env bash
# scripts/check-overlay-consistency.sh — reiner Lese-Prüfer (Phase 63, REL-02, D-05), der die
# publizierten Kernfakten zwischen der Quelle docker/README.md und der Overlay-Fassung
# .publish/overlays/core/docker/README.md vergleicht.
#
# Warum es diesen Prüfer gibt: scripts/publish.sh legt die Overlay-Fassung per rsync ÜBER die
# Stage — die englische Datei ERSETZT dort docker/README.md. Jeder Fakt, der nur in der Quelle
# steht, ist im veröffentlichten Baum weg; jede Zahl, die nur das Overlay kennt, steht im
# Repo. Das Overlay liegt außerhalb der Doku-Pin-Verzeichnisse (GATE_DIRS), deshalb sieht
# keine der beiden Vertragsprüfungen diese Lücke an — dieser Prüfer ist die eine Stelle, die
# beide Seiten gegeneinander hält.
#
# Öffentlicher Vertrag (identisch zu scripts/check-env-defaults.sh und
# scripts/check-requirements-lock.sh):
#   Exit 0 — jeder Fakt steht auf beiden Seiten; letzte Zeile ist die Grün-Zeile des
#            Hausvertrags. Sie steht in dieser Datei genau einmal, im echo des
#            Abschlussblocks, weil die Vertragsprüfung sie mit grep -c zählt.
#   Exit 1 — mindestens ein Fakt fehlt; letzte Zeile nennt die gezählten Befunde. Auch diese
#            Zeile steht nur einmal, aus demselben Grund.
#   Exit 2 — die Prüfung ist gar nicht möglich: eine der beiden Dateien fehlt. Exit 2 ist
#            Vorbedingung, nicht Befund.
#
# Der öffentliche Baum ist der wichtigere Fall: dort existiert das Overlay nicht, weil
# publish.sh es erst beim Spiegeln erzeugt. Der Lauf endet deshalb mit Exit 2 und sagt in
# einer gemessenen Zeile, warum er nichts vergleichen kann — er meldet nie still grün.
#
# Präzedenz (Hausform aus scripts/check-requirements-lock.sh:15-18): ein gezählter Befund
# gewinnt gegen eine fehlende Vorbedingung. Hier kann das nicht greifen: der Faktvergleich
# läuft nur, wenn BEIDE Dateien existieren, und jeder Vergleich gegen eine fehlende Datei wäre
# ein Befund über die Vorbedingung statt über den Inhalt. Fehlt eine Datei, wird der Vergleich
# übersprungen, fails bleibt 0 und der Lauf endet mit Exit 2.
#
# Test-Hooks (Muster LOCK_CHECK_FREEZE_FILE aus Phase 48, ENV_DEFAULTS_FILE aus Phase 50):
# OVERLAY_CHECK_SOURCE und OVERLAY_CHECK_OVERLAY biegen beide Seiten auf Fixture-Dateien um.
# Damit ist der Exit-0/1/2-Vertrag ohne Anfassen der echten Dokumente belegbar; im
# Normalbetrieb sind beide Variablen ungesetzt.
#
# Bewusst `set -uo pipefail` OHNE `-e`: der Prüfer muss nach einem fehlenden Fakt weiterlaufen,
# sonst bliebe jeder zweite Befund unsichtbar.
#
# Jede Zeile nennt den GEMESSENEN Zählerstand beider Dateien, nie den erwarteten — nur so ist
# eine rote Zeile zitierbar.
#
# Das Skript mutiert nichts: kein mktemp, kein mkdir, kein Lock, keine Datei wird geschrieben.
# Es liest ausschließlich (grep -cF) und hinterlässt keinen Zustand.
#
# Aufruf:
#   scripts/check-overlay-consistency.sh
#   OVERLAY_CHECK_SOURCE=/tmp/opencode/x/source.md OVERLAY_CHECK_OVERLAY=/tmp/opencode/x/overlay.md \
#     scripts/check-overlay-consistency.sh   # Fixture-Probe
set -uo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
fails=0
checked=0
oks=0

log()  { printf '[check-overlay-consistency] %s\n' "$*" >&2; }
ok()   { printf '  OK   %s\n' "$*"; }
# Kein Präfix vor "  FAIL": die `^  FAIL`-Gates der Verifikation hängen an dieser Form,
# und der Faktname steht direkt dahinter.
bad()  { printf '  FAIL %s\n' "$*" >&2; fails=$((fails+1)); }

# Ungeprüftes `cd` würde jeden relativen Pfad gegen das falsche Verzeichnis auflösen; ein
# Fehlschlag ist eine Vorbedingung, kein Befund.
cd "$ROOT" || { log "FEHLER: cd nach ${ROOT} fehlgeschlagen"; exit 2; }

SOURCE="${OVERLAY_CHECK_SOURCE:-docker/README.md}"
OVERLAY="${OVERLAY_CHECK_OVERLAY:-.publish/overlays/core/docker/README.md}"

# Gründe, die den Lauf zu Exit 2 machen — sofern kein Befund gezählt wurde.
PRECONDITION_REASON=""
precondition() {  # $* = Grund; der erste Grund wird gemerkt, jeder geloggt.
  if [ -z "$PRECONDITION_REASON" ]; then
    PRECONDITION_REASON="$*"
  fi
  log "FEHLER: Vorbedingung fehlt — $*"
}

# Die Faktliste ist DATEN, keine Shell-Auswertung: jeder Eintrag wird als feste Zeichenkette
# (grep -F) gesucht, nie als Muster und nie als Kommando. Die vier Volume-Namen, die zwei
# Image-Tags und die zwei Engine-uid-Angaben sind die Fakten, die eine Leserin im
# veröffentlichten Baum braucht, um den Stack zu betreiben.
FACTS=(
  docker_postgres_data
  docker_valkey_data
  docker_letsencrypt_data
  docker_certbot_webroot
  'postgres:18.7-alpine'
  'valkey/valkey:9.2.1-alpine'
  'uid 999'
  'uid 70'
)

log "Quelle:  ${SOURCE}"
log "Overlay: ${OVERLAY}"

# ---------------------------------------------------------------------------
# Vorbedingungen: beide Dateien müssen existieren. Fehlt eine, wird der Faktvergleich
# übersprungen — ein grep gegen eine fehlende Datei zählte jeden Fakt als Befund, der Lauf
# endete mit Exit 1 statt mit der Vorbedingung Exit 2, und die eigentliche Aussage ("hier ist
# nichts zu vergleichen") wäre hinter acht Scheinbefunden versteckt.
# ---------------------------------------------------------------------------
if [ ! -f "$SOURCE" ] || [ ! -f "$OVERLAY" ]; then
  [ -f "$SOURCE" ] || precondition "Quelle fehlt: ${SOURCE}"
  [ -f "$OVERLAY" ] || precondition "Overlay fehlt: ${OVERLAY} — im öffentlichen Baum der Normalfall, publish.sh erzeugt ihn erst beim Spiegeln"
  log "Faktvergleich übersprungen: ohne beide Dateien gibt es keinen Vergleich"
else
  for fact in "${FACTS[@]}"; do
    checked=$((checked+1))
    in_source="$(grep -cF -- "$fact" "$SOURCE" 2>/dev/null || true)"
    in_overlay="$(grep -cF -- "$fact" "$OVERLAY" 2>/dev/null || true)"
    # grep -c druckt bei null Treffern "0"; die Zuweisung faengt nur den Fall einer leeren
    # Ausgabe ab (Fehlerpfad), damit der Zahlenvergleich unten nie an einer leeren Zeichenkette
    # scheitert.
    in_source="${in_source:-0}"
    in_overlay="${in_overlay:-0}"

    missing=""
    [ "$in_source" -gt 0 ] || missing="$SOURCE"
    [ "$in_overlay" -gt 0 ] || missing="${missing:+${missing} und }$OVERLAY"

    if [ -z "$missing" ]; then
      oks=$((oks+1))
      ok "fakt=${fact} quelle=${in_source} overlay=${in_overlay}"
    else
      bad "fakt=${fact} quelle=${in_source} overlay=${in_overlay} — fehlt in ${missing}"
    fi
  done
fi

# Gemessene Verteilung vor dem Abschluss (Hausform: gemessene Werte, nie erwartete).
log "fakten=${checked} ok=${oks} fails=${fails}"


# ---------------------------------------------------------------------------
# Abschluss — Vorbedingung vor dem Vertragsblock: fehlt eine Vorbedingung und wurde kein
# Befund gezählt, ist der Lauf Exit 2. Ein Befund gewinnt (Präzedenz oben).
# ---------------------------------------------------------------------------
if [ -n "$PRECONDITION_REASON" ] && [ "$fails" -eq 0 ]; then
  exit 2
fi

echo
if [ "$fails" -eq 0 ]; then
  ok "${oks} von ${checked} Fakten stehen in beiden Dateien"
  echo "ALLE PRÜFUNGEN GRÜN"
  exit 0
fi
echo "$fails Prüfung(en) rot"
exit 1
