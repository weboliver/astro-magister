import { defineConfig } from 'astro/config'
// Der öffentliche Host steht im Code genau einmal: `app/frontend/src/services/canonical.js`
// (D-07/D-10). Dieselbe Aussage trägt `NGINX_CANONICAL_HOST` in `.env`; hier wird sie
// importiert, nicht als zweites Literal wiederholt. `Astro.site` ist damit die eine
// Host-Quelle des Builds — Canonical, JSON-LD und interne absolute Links leiten daraus ab.
import { CANONICAL_ORIGIN } from '../frontend/src/services/canonical.js'

export default defineConfig({
  output: 'static',
  site: CANONICAL_ORIGIN,
  // WIKI-04/D-05: gegen den Astro-7-Default `'jsx'`. Mit `'jsx'` verschwände das Leerzeichen
  // zwischen `↗` und dem Hidden-Span im BMC-Footer — still, ohne Gate; der Beleg ist der
  // Byte-Vergleich gegen `/tmp/m18-wiki-dist-astro4`. `true` ist der dokumentierte Opt-out.
  compressHTML: true,
  // Layout-Vertrag gegen `docker/nginx.https.conf.template`: die Locations liefern `index.html`
  // bzw. `<seite>/index.html` (`build.format: 'directory'`) und aliasen `dist/_astro`
  // (`build.assets: '_astro'`). Beide Werte sind heute die Defaults — gepinnt, damit ein
  // künftiger Default-Wechsel im Diff bricht statt still im Betrieb.
  build: {
    format: 'directory',
    assets: '_astro',
  },
  // D-05 (Nutzerentscheidung 2026-11-24): gleiche Browser-Basis wie das Frontend (Vite 7).
  // Ohne den Pin schreibt der Minifier von Vite 8 `(max-width:640px)` in `(width<=640px)` um —
  // Safari vor 16.4 verlöre das Mobil-Layout.
  vite: {
    build: {
      cssTarget: ['chrome107', 'edge107', 'firefox104', 'safari16'],
    },
  },
})
