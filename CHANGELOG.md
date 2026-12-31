# Changelog

Was sich für Nutzerinnen und Nutzer von Astro-Magister ändert — nutzernah beschrieben, ohne interne
Ticket-Nummern.

Format: [Keep a Changelog](https://keepachangelog.com/de/1.0.0/); die interne Meilenstein-Historie
dokumentiert ältere Versionen. Ab `1.1` folgt die Nummerierung den öffentlichen Releases; `v3.1`
und `v3.2` darunter tragen noch die interne Meilenstein-Nummer.

## [1.4] — unveröffentlicht

### Neu

- **Combin-Transite-Seite:** Für Combin-Auswertungen gibt es eine eigene Seite. Man wählt zwei
  Personen (das eigene Profil und eine gespeicherte Person oder ein zweites Profil); die
  Combin-Zeit und der Combin-Ort werden daraus berechnet — als Mittel aus beiden Geburtsdaten
  mit einer kleinen Korrektur über den mittleren MC — und lassen sich nicht frei einstellen.
  Einstellbar ist der Stichtag der Transite: Er kann in der Zeit verschoben werden, um zu
  sehen, wie sich die Transite am selben Combin entwickeln. Fehlt bei einer Person die
  Geburtszeit, wird mit 12:00 Uhr gerechnet und dies auf der Seite angezeigt.
- **Aspekt-Cover im Wiki-CMS:** Zu Wiki-Beiträgen lassen sich jetzt auch Cover mit
  Aspekt-Zeichen (Verbindungen zwischen Planeten) anlegen — mit Live-Vorschau direkt im CMS.
- **Startseite mit Tabs:** Die Startseite ist in Tabs gegliedert; Auswertungen und Beiträge
  sind darüber getrennt erreichbar.
- **KI-Denkblöcke sichtbar:** Die Denkphasen der KI werden jetzt angezeigt. Man sieht, dass
  die Auswertung nachdenkt, statt nur auf den fertigen Text zu warten.

### Geändert

- **Neue Passwörter mit Argon2id:** Neue Passwörter werden im Argon2id-Format gespeichert.
  Auch ein bestehendes Passwort wird beim nächsten erfolgreichen Login automatisch in dieses
  Format umgestellt — man muss dafür nichts tun. Wer danach auf eine ältere Version
  zurückwechselt (Downgrade), kann diese Konten nicht mehr mit dem alten Passwort anmelden:
  Für sie ist dann ein Passwort-Reset nötig. Einen Rückweg für umgestellte Hashes gibt es nicht.
- **Protokolle mit vollständiger IP, Löschung nach spätestens 90 Tagen:** Die
  nginx-Protokolle (Zugriffs- und Fehlerprotokoll) zeichnen jetzt die vollständige
  Client-IP-Adresse auf. Die Protokolldateien werden täglich rotiert und nach spätestens
  90 Tagen gelöscht.

### Behoben

- **Absturz bei der Sternsuche behoben:** Die `/fixstar`-Suche stürzte bei kurzen Sternnamen
  ab. Sie liefert jetzt wieder Ergebnisse.
- **Zeitumrechnung ab 2038 korrigiert:** Zeiten ab 2038 wurden falsch umgerechnet (die alte
  Bibliothek war auf Daten vor 2038 beschränkt); Sommer- und Winterzeit stimmen jetzt auch
  für spätere Jahre. Auch Zeiten vor Dezember 1901 werden jetzt genauer umgerechnet:
  Gemessen am 15.06.1901 unterscheidet sich das Ergebnis von 1.3 um 7 Minuten (Berlin)
  beziehungsweise 26 Minuten (Zürich), weil die alte Bibliothek dort noch die lokale
  mittlere Zeit verwendet hat.
- **Um einen Tag verschobene Horoskope korrigiert:** Betroffen sind Geburten, deren Datum in
  Weltzeit (UTC) ein anderes ist als am Geburtsort: in Deutschland die ersten ein bis zwei
  Stunden nach Mitternacht, in Japan alle Geburten vor 9 Uhr, an der US-Ostküste der Abend,
  an der US-Westküste schon der späte Nachmittag. Horoskop, Häuser, Mondknoten,
  Planetenpositionen, Aszendent, Alterspunkte, Solar-Return und Grafiken wurden dafür um
  einen Tag verschoben berechnet und zeigen nach dem Update die richtigen Positionen. Alle
  übrigen Geburten bleiben unverändert. Bereits gespeicherte KI-Texte behalten ihren
  bisherigen Stand, bis sie neu erzeugt werden.
- **Gespeicherte Synastrie bleibt sichtbar:** Eine Auswertung mit dem eigenen Profil als zweiter
  Seite verschwindet nach dem Laden aus der Historie nicht mehr sofort wieder.
- **Person B in der Synastrie richtig angezeigt:** Ist nur eine Person gespeichert und als
  Person A gewählt, zeigt Person B jetzt „Eigenes Profil verwenden“ statt dieser Person.
- **Verständliche Fehlermeldungen:** Statt roher technischer Fehlermeldungen (Exception-Texte)
  erscheinen jetzt feste, verständliche deutsche Texte. Die genauen Einzelheiten stehen nur
  noch im Server-Protokoll.

### Beim Upgrade beachten

- **Backup anlegen:** Vor dem Update ein eigenes Backup erstellen.
- **Stack über `docker/build.sh` neu erstellen:** Erst die Neuerstellung über `docker/build.sh`
  aktiviert die Rotation der nginx-Protokolle mit der Löschung nach spätestens 90 Tagen.
- **Automatische Datenbank-Migrationen:** Beim Start der API laufen zwei Migrationen zu den
  Denk-Blöcken automatisch — auch auf bestehenden Datenbanken:
  `20261228_thinking_blocks` und `20261228_thinking_blocks_unique`. Nichts ist manuell zu tun.
- **Wiki neu bauen:** Wegen der neuen Cover-URLs (Render-Stand 4) das Wiki neu bauen, damit
  alle Cover-Bilder wieder erreichbar sind.
- **Datenschutztexte im CMS übernehmen:** Beide Datenschutztexte für das CMS übernehmen —
  den Text zu den Protokollen (volle IP, Löschung nach spätestens 90 Tagen) und den Zusatz
  zu den KI-Denkblöcken. Das sind Schritte für den Betreiber im CMS.
- **Argon2id-Hinweis zum Downgrade:** Wer nach dem Update auf eine ältere Version
  zurückwechselt, kann Konten mit umgestellten Passwörtern nicht mehr anmelden; für sie ist
  ein Passwort-Reset nötig.
- **Laufende Version prüfen:** Nach dem Update über `/health` prüfen, dass `"version":"1.4"`
  antwortet.

## [1.3.1] — 2026-12-23

Reines Sicherheitsupdate. An Bedienung, Daten und Konfiguration ändert sich nichts.

### Sicherheit

- **Kritische Lücke im Entwicklungsserver geschlossen:** Vite ist auf 7.3.8 angehoben
  (`GHSA-p4f5-76q4-ffq7`). Betroffen sind Installationen, die mit `DEBUG=true` laufen und aus dem
  Netz erreichbar sind: Dort konnte über den Entwicklungsserver fremder Code ausgeführt werden.
  Solche Installationen bitte umgehend aktualisieren; öffentlich erreichbare Server sollten
  grundsätzlich mit `DEBUG=false` laufen.
- **`semver` auf 6.3.2 angehoben** (`GHSA-rfgr-cjwv-66j6`): betrifft nur Entwicklungswerkzeuge.

## [1.3] — 2026-12-14

### Behoben

- **KI-Auswertungen brechen nicht mehr ab:** Bei einigen Auswertungen, etwa eines Transits,
  erschien statt des Textes die Meldung `Object of type ThinkChunk is not JSON serializable`.
  Ursache waren Mistral-Modelle, die vor der Antwort eigene Denkschritte mitschicken. Diese
  Denkschritte werden jetzt verworfen, angezeigt wird nur der eigentliche Text.
- **Der Text erscheint wieder fortlaufend:** In der Stufe „Experte“ stand lange nur „Analyse wird
  erstellt …“, und der Text kam am Ende in einem Stück. Die Auswertung läuft jetzt auf einem
  Modell ohne vorgeschaltete Denkphase, der Text baut sich wieder Wort für Wort auf.

### Geändert

- **Feste KI-Modellversionen:** Jede Stufe nutzt eine fest eingestellte Modellversion statt eines
  Alias, der beim Anbieter jederzeit auf ein anderes Modell umgestellt werden kann. Laie läuft auf
  `mistral-small-2603`, Fortgeschritten und Experte auf `mistral-medium-2604`.
- **Ausführlichere Experten-Auswertungen:** „Experte“ nutzt dasselbe Modell wie
  „Fortgeschritten“ und hebt sich durch den größeren Antwortumfang ab. Dieser ist doppelt so groß
  wie bisher: 32768 statt 16384 Tokens, bei Folgefragen 36864 statt 20480. Ausführliche
  Auswertungen dauern dadurch etwas länger.
- **Auswertungen als Chat-Verlauf:** Die KI-Interaktion auf allen sechs Auswertungsseiten liest
  sich jetzt wie ein Chat. Die Erstantwort steht als erste Nachricht, jede Zusatzfrage erscheint
  direkt darunter mit ihrer eigenen Antwort, und die Antwort baut sich während des Schreibens Wort
  für Wort auf. Das Eingabefeld (der „Composer“) sitzt als Fuß der Verlaufs-Karte und bleibt auch
  auf schmalen Bildschirmen erreichbar.
- **Stillgelegte Altadressen:** Adressen eines früheren Webauftritts unter `/event/` antworten
  jetzt mit `410 Gone` statt mit einer leeren Seite. Lesezeichen und Suchmaschinen erfahren damit
  eindeutig, dass es diese Seiten nicht mehr gibt.

### Beim Upgrade beachten

- **Die JWT-Blacklist geht verloren:** Der bisherige Zwischenspeicher wird nicht weitergeführt,
  deshalb geht seine Liste gesperrter Anmeldungen verloren. Ein Zugangstoken, das vor dem Update
  abgemeldet wurde, gilt bis zu seinem Ablauf wieder — höchstens 60 Minuten lang. Die
  Erneuerungs-Token sind nicht betroffen: sie liegen in der Datenbank, nicht im Speicher.
- **Der bisherige Zwischenspeicher startet leer:** Sein Datenvolumen wird bewusst nicht
  wiederverwendet. Die darin liegenden Dateien tragen das alte Speicherformat `REDIS0012`, das
  Valkey 9.2.1 unter der Standardprüfung `rdb-version-check strict` ablehnt — mit dem alten
  Volumen würde der Dienst nie gesund und die API nie starten. Der neue Speicher beginnt deshalb
  leer; am Umstiegstag wurden darin 0 Einträge gemessen, es ging also kein Inhalt verloren.
- **Ablauf und Rückweg:** Die vollständige Reihenfolge des Updates steht in `docs/DEPLOYMENT.md`
  im Runbook „Upgrading 1.2 → 1.3“; derselbe Abschnitt beschreibt den Rückweg zu PostgreSQL 16.
  Beide Einmalverluste sind Handlungen am Update, keine automatischen Nebeneffekte — das alte
  Datenvolumen bleibt unangetastet und wird nie wieder eingebunden.

## [1.2] — 2026-11-29

Diese Fassung stellt die Laufzeitbasis von Web-Anwendung und Wiki auf die aktuelle Node-Linie und
hebt das eingebaute Wiki auf Astro 7. Das Audit-Gate prüft jetzt beide JavaScript-Ökosysteme
einschließlich der Entwicklungsabhängigkeiten. An der Bedienung ändert sich nichts; der Betreiber
beendet beim Update einmalig alle Sitzungen, danach ist eine neue Anmeldung nötig.

### Geändert

- **Aktuelle Laufzeitbasis (Node 24):** Frontend und Wiki-Builder laufen beide auf Node 24
  (`node:24-alpine`); die Abhängigkeiten werden ausschließlich aus den versionierten Lock-Dateien
  installiert.
- **Eingebautes Wiki auf Astro 7:** Das Wiki läuft mit Astro 7 (`^7.4.13`). Die alte
  Inhalts-Collection samt ihrer Konfiguration ist entfernt; die Inhalte kommen unverändert aus dem
  CMS.

### Sicherheit

- **Audit-Gate über beide npm-Bäume:** Die Abhängigkeitsprüfung deckt jetzt `app/frontend` und
  `app/wiki` ab — einschließlich der Entwicklungsabhängigkeiten und gegen die jeweils versionierte
  Lock-Datei. Vorher war nur der Produktionsumfang eines Baums geprüft. Benannte
  Advisory-Ausnahmen gibt es nicht mehr: Jede gemeldete Schwachstelle färbt das Gate rot.

### Hinweise zum Update

- **Einmalige neue Anmeldung:** Der Betreiber beendet beim Update einmalig alle Sitzungen mit
  `DELETE FROM refresh_tokens;` — die Mechanik steht in `docs/SECRETS.md` im Abschnitt `SECRET_KEY`.
  Danach ist eine neue Anmeldung nötig. Das ist eine Handlung am Update, kein automatischer
  Nebeneffekt: Ohne den Schritt bleiben bereits ausgestellte Token weiter gültig. Der Grund für den
  Schritt ist eine Entscheidung, keine technische Notwendigkeit: Mit dem Austausch der
  Token-Bibliothek (jetzt `PyJWT`) beenden wir die bestehenden Sitzungen bewusst.
- **Stack neu erstellen:** Frontend und Wiki-Builder werden über `docker/build.sh` neu gebaut, damit
  beide auf dem neuen Basis-Image laufen (`node:24-alpine`, ein Stock-Image ohne eigenen Build).
- **`SECRET_KEY` prüfen:** Der Schlüssel muss mindestens 32 Zeichen haben und darf nicht der
  Platzhalter aus der Beispieldatei sein — sonst startet die API ohne `DEBUG=true` nicht. Erzeugen
  mit `python -c "import secrets; print(secrets.token_hex(32))"`.

## [1.1] — 2026-11-23

Erste öffentliche Fassung. Sie enthält den Stand aus v3.1 und v3.2 (siehe unten) sowie die
Härtung dieses Releases.

### Geändert

- **Klares Verhalten bei Ausfall des Zwischenspeichers:** Fällt der Zwischenspeicher aus, antworten
  Anmeldung, Registrierung und Sitzungserneuerung mit `503` und einem Hinweis, wann es weitergeht —
  statt Anfragen durchzulassen. Sobald der Dienst zurück ist, läuft alles ohne Neustart der API
  weiter, und eine abgemeldete Sitzung wird nicht wieder gültig.
- **KI-Budget bei Ausfall nachvollziehbar:** Die KI-Funktionen antworten weiter; das Tagesbudget
  greift in dieser Zeit eingeschränkt, und jede Einschränkung steht mit benanntem Grund im Log.

### Entfernt

- **Länder-Sperre (GeoIP2):** Die Seite ist weltweit ohne regionale Zugangsbeschränkung erreichbar.
  Die Ländererkennung samt ihrer `GEOIP2_*`-Konfiguration, dem nginx-Modul und dem Aktualisierungs-
  skript für die Datenbank ist entfernt. Wer die Seite aufruft, wird nicht mehr nach seinem Land
  beurteilt.

### Sicherheit

- **Sicherheits-Header auf allen Seiten:** Jede Seite liefert jetzt eine durchsetzende
  Content-Security-Policy sowie `X-Content-Type-Options: nosniff`, `Referrer-Policy`,
  `Permissions-Policy`, `frame-ancestors 'none'` und HSTS — auch auf Asset- und API-Pfaden, wo
  eigene Header-Regeln die geerbten sonst verdrängen würden.
- **Abhängigkeiten aus geprüftem Stand:** API und Frontend installieren ausschließlich aus
  versionierten Lock-Dateien; beide Ökosysteme laufen durch ein Audit-Gate. Zum Stand dieses
  Releases: keine Laufzeit-Findings, benannte Ausnahmen sind dokumentiert.
- **Dienste ohne Root-Rechte:** Die Container laufen mit eigenem Benutzer und lesbarem
  Wurzeldateisystem; geschrieben wird nur in den dafür vorgesehenen Verzeichnissen.

## [v3.2] — 2026-11-06

### Hinzugefügt

- **Startseite mit ausgewählten Artikeln:** Die Startseite ist öffentlich und zeigt eine vom Team
  kuratierte Auswahl an Artikeln — mit Bild, Bereich, Kategorie und Anriss. Frisch veröffentlichte
  Artikel tragen ein „Neu"-Kennzeichen.
- **Artikelbilder:** Jeder Artikel kann ein Bild aus einer festen Auswahl an Symbolen und Farben
  bekommen. Fehlt eine Datei, entsteht sie beim ersten Aufruf; Artikel ohne eigene Auswahl erhalten
  ein Standardbild.
- **Datenkästchen am Chart:** Ein Klick neben dem Chartbild öffnet eine Tabelle mit Planetenständen,
  Aspekten und Häusern zum selben Zeitpunkt — ohne dass die KI ein zweites Mal rechnet.
- **Eigene Adressen für die Rechtstexte:** Impressum, Datenschutz und Kontakt sind direkt
  erreichbar und verlinkbar.
- **Auffindbarkeit:** Startseite und Wiki dürfen von Suchmaschinen gefunden werden, Rechner- und
  Verwaltungsseiten nicht. Eine `robots.txt` und eine Sitemap gehören dazu.

### Geändert

- **Adressen und Neuladen:** Jede Seite hat eine eigene Adresse. Ein Neuladen bleibt auf der Seite,
  ein geteilter Link öffnet dieselbe Ansicht, und der Zurück-Knopf führt dorthin zurück, wo man
  herkam — auch beim Wiki-Artikel und beim Admin-Reiter.
- **Ein einziger API-Eingang:** Die Anwendung spricht den Server nur noch über `/api/…` an;
  Entwicklung und Produktion nutzen dieselbe Grenze.
- **Neue Navigation und Hülle:** Eine einheitliche Kopfzeile mit Menü und Gruppen („Auswertungen",
  „Konto"), ein Footer mit dem Rechtlichen und ein Sprunglink für die Tastaturbedienung — auf
  Desktop und Mobil dieselbe Struktur.
- **Anwendernahe KI-Texte:** Die Auswertungen sind knapper und auf die Anwendung bezogen;
  Folgefragen bleiben für Poweruser möglich.
- **Testeinstieg:** Gezielte Testläufe laufen über ein Skript mit genau einem Ziel. Der volle
  Backend-Lauf nutzt eine Wegwerf-Datenbank, der E2E-Lauf ein Umschalt-Skript, das die Umgebung
  danach unverändert wiederherstellt.

### Entfernt

- **Häuser-Auswertung als eigene Seite:** Sie ist entfallen; die alte Adresse leitet auf die
  Startseite um. Häuserstellungen bleiben im Horoskop, in der Synastrie und in den Transiten
  sichtbar.

### Behoben

- Die Transit-Auswertung rechnete Planeten doppelt und verlor dabei Chiron; Transit- und
  Grafik-Auswertung liefern jetzt dieselben 13 Planeten.
- Ein fehlender Aspekt-Eintrag führt nicht mehr zu einem Serverfehler, sondern zu einer entfallenden
  Zeile.
- Die Interpretation eines Charts wurde gelegentlich mehrfach geladen; sie wird jetzt nur noch
  einmal geholt.
- Der E2E-Lauf scheiterte am eigenen Versuchslimit für Sitzungs-Erneuerungen; der Testmodus hebt
  das Limit für die Dauer des Laufs an.
- Ein Layout-Test der Interpretationsseite prüfte eine Ansicht, die es mit vollständigen
  Profildaten nie gibt; er prüft jetzt das tatsächlich angezeigte Chartbild.

## [v3.1] — 2026-10-30

### Hinzugefügt

- **Sichtbare Sicherheitsprüfung als Ausweichweg:** Lässt sich die unsichtbare Prüfung auf der
  Anmelde- oder Registrierungsseite nicht abschließen (Inhaltsblocker, Privat-Relay, langsames
  Skript), erscheint an derselben Stelle eine sichtbare Cloudflare-Challenge. Nach dem Lösen geht es
  automatisch weiter; ein Tastendruck nach einem Fehlversuch schaltet auf einen ausdrücklichen
  Absende-Klick um, ohne die angefangene Challenge zu verlieren.
- **Änderungsprotokoll:** diese Datei.

### Geändert

- Das Turnstile-Skript wird nur noch einmal geladen. Trudelt die Antwort eines zuvor abgebrochenen
  Ladeversuchs später ein, wird sie übernommen, statt ein zweites Skript zu starten.
- Die E2E-Tests laufen über HTTPS gegen den vollen Stack und prüfen die Anmeldung am
  Dashboard-Anker statt an einer nicht mehr existierenden Überschrift.
- Die Testsuite startet über ein versioniertes Umschalt-Skript, das die nötigen Testwerte setzt und
  die `.env` danach wiederherstellt.

### Entfernt

- Die GeoIP2-Länder-Sperre samt ihrer `GEOIP2_*`-Variablen ist aus nginx und der Docker-Umgebung
  verschwunden. Seite und API sind weltweit erreichbar.

### Behoben

- Der Login bleibt bei einer blockierten oder zu langsamen Sicherheitsprüfung nicht mehr bei
  „Lade…" hängen: Es erscheint eine klare Fehlermeldung, und ein erneuter Versuch ist ohne
  Seiten-Neuladen möglich.
- Die Registrierung meldet ehrlich, wenn nach der Kontoerstellung ein anderes Passwort eingegeben
  wurde, statt eine falsche Anmeldung zu versuchen.
- Ein Tastendruck verwirft die angefangene Sicherheitsprüfung nicht mehr.
- Die Anmeldung bleibt in Safari über einen Reload und einen Neustart hinweg erhalten
  (Secure-Cookies über HTTPS).
