#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const http = require('http')
const { execSync } = require('child_process')

const PORT = 9000
const WIKI_DIR = '/workspace/app/wiki'
const LOCK_FILE = path.join(WIKI_DIR, 'package-lock.json')
// `npm ci` schreibt diese Datei als Abbild des installierten Baums.
const INSTALLED_LOCK = path.join(WIKI_DIR, 'node_modules', '.package-lock.json')

// Install + Build müssen zusammen unter dem Timeout der API (`app/routers/wiki.py`,
// BUILD_REQUEST_TIMEOUT) und dem nginx-`proxy_read_timeout` (300 s) bleiben.
const INSTALL_TIMEOUT_MS = 120000
const BUILD_TIMEOUT_MS = 120000

/**
 * `npm ci` löscht `node_modules` und lädt alles neu aus der Registry. Deshalb nur
 * installieren, wenn noch nichts installiert ist oder der Lock neuer ist als der
 * installierte Baum — sonst bleibt ein Rebuild auch ohne Netz möglich.
 */
function needsInstall() {
  try {
    return fs.statSync(LOCK_FILE).mtimeMs > fs.statSync(INSTALLED_LOCK).mtimeMs
  } catch {
    return true
  }
}

/** Letzte 2000 Zeichen einer Prozessausgabe als Text (Buffer oder String). */
function tail(value) {
  if (value == null) return ''
  return value.toString('utf8').slice(-2000)
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/build') {
    try {
      if (needsInstall()) {
        execSync('npm ci', {
          cwd: WIKI_DIR,
          encoding: 'utf8',
          timeout: INSTALL_TIMEOUT_MS,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      }
      const buildOutput = execSync('npm run build', {
        cwd: WIKI_DIR,
        encoding: 'utf8',
        timeout: BUILD_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', output: tail(buildOutput) }))
    } catch (e) {
      const output = tail(e.stdout)
      const errMsg = tail(e.stderr) || e.message
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: errMsg, output: output }))
    }
  } else {
    res.writeHead(404)
    res.end()
  }
})

server.listen(PORT, () => {
  console.log(`Wiki build server listening on ${PORT}`)
})
