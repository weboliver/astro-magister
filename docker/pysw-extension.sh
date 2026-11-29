#!/usr/bin/env bash
# Stellt die kompilierte Swiss-Ephemeris-Erweiterung `_pysw.so` im Repo-Wurzelverzeichnis
# bereit, passend zur Host-Architektur (wird von docker/build.sh, docker/start.sh und
# docker/update.sh gesourced).
#
# Hintergrund: `_pysw.so` ist gitignored. Ein frischer Klon enthaelt sie deshalb nicht, und
# die API bricht ohne sie schon beim Import ab (`ModuleNotFoundError: No module named
# '_pysw'`) — der Stack kommt nie hoch. Mitgeliefert werden zwei vorkompilierte Varianten.
# Welche passt, entscheidet die ARCHITEKTUR, nicht der Dateiname: `_pysw_ubuntu.so` ist
# x86-64, `_pysw_arm.so` ist aarch64 (Raspberry Pi 5, ARM-Linux). Auf einem ARM-Host die
# Ubuntu-Datei zu kopieren waere ein Fehlschlag erst beim Import im Container.
#
# Eine bereits vorhandene `_pysw.so` wird NIE ueberschrieben: sie kann aus einem eigenen
# `make` in `ext/ext64` stammen und genau zu dieser Maschine passen.
#
# Verwendung:
#   source "${SCRIPT_DIR}/pysw-extension.sh"
#   astronex_ensure_pysw_extension "${SCRIPT_DIR}/.." || true
#
# `|| true` beim Aufrufer ist Absicht: fehlt die Erweiterung und gibt es auch keine passende
# vorkompilierte Variante, bleibt das eine Warnung. Der Stack scheitert dann ohnehin beim
# Start der API — aber mit der Anleitung im Log statt mit einem nackten ImportError.
#
# Test-Hook: ASTRONEX_PYSW_ARCH — Architektur statt `uname -m` (Muster ENV_SETUP_DOCKER_BIN).

astronex_ensure_pysw_extension() {
  local root="${1:-.}"
  local target="${root}/_pysw.so"
  local arch="${ASTRONEX_PYSW_ARCH:-}"
  local source=""
  local build_hint="Bitte in ext/ext64 bauen: make && cp _pysw.so ../.. && cp pysw.py ../.."

  # Vorhanden (selbst gebaut oder schon kopiert) — nichts tun, nichts ueberschreiben.
  if [ -f "${target}" ]; then
    return 0
  fi

  if [ -z "${arch}" ]; then
    arch="$(uname -m 2>/dev/null || true)"
  fi

  case "${arch}" in
    x86_64|amd64|x64|i386|i686)
      source="${root}/_pysw_ubuntu.so"
      ;;
    aarch64|arm64|armv8*)
      source="${root}/_pysw_arm.so"
      ;;
    *)
      echo "WARNUNG: unbekannte Architektur '${arch:-<leer>}' — _pysw.so fehlt und keine passende vorkompilierte Variante ist bekannt. ${build_hint}" >&2
      return 1
      ;;
  esac

  if [ ! -f "${source}" ]; then
    echo "WARNUNG: _pysw.so fehlt und $(basename "${source}") ist nicht vorhanden — die API startet ohne die Erweiterung nicht. ${build_hint}" >&2
    return 1
  fi

  if ! cp "${source}" "${target}" 2>/dev/null; then
    echo "WARNUNG: _pysw.so konnte nicht aus $(basename "${source}") erzeugt werden (Schreibrechte im Repo-Wurzelverzeichnis?). ${build_hint}" >&2
    return 1
  fi

  echo "[setup] _pysw.so aus $(basename "${source}") bereitgestellt (${arch})."
  return 0
}
