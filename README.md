# Deutsche Einheit

Anonymer Chat im Discord-Stil für einen festen Kreis von Leuten.

## Was kann das?

- **Channels**: jeder kann welche erstellen. Umbenennen und Löschen darf der Ersteller oder ein Admin.
- **Pings**: `@nick`, `@everyone`, `@here`, mit Autovervollständigung, Hervorhebung, Ton und Browser-Benachrichtigung
- **Antworten, Reaktionen, Bearbeiten, Löschen** (Pfeil hoch bearbeitet die letzte eigene Nachricht)
- **Bilder** per Button, Einfügen oder Drag & Drop. GPS- und EXIF-Daten werden im Browser **und** auf dem Server entfernt.
- **Formatierung**: `**fett**`, `*kursiv*`, `__unterstrichen__`, `~~durch~~`, `||spoiler||`, `` `code` ``, ```` ``` Codeblock ``` ````, `> Zitat`, Links
- Online-/Offline-Liste, Anzeige „schreibt…“, ungelesene Channels, Zähler für Erwähnungen, Handy-Ansicht
- **Alles wird gespeichert** (SQLite in `data/chat.db`, Bilder in `data/uploads/`)

## Befehle (im Chat eintippen, `/` zeigt Vorschläge)

| Befehl | Wer darf das |
|---|---|
| `/help`, `/nick <name>`, `/roles`, `/perms` | alle |
| `/timeout @nick 10m [grund]`, `/untimeout @nick` | Recht `timeout` |
| `/ban @nick [grund]`, `/unban nick`, `/bans` | Recht `ban` |
| `/whitelist <discord-id>`, `/unwhitelist <discord-id>` | Recht `whitelist` |
| `/purge <1-100>` | Recht `nachrichten` |
| `/slowmode <sekunden>` | Recht `channels` |
| `/role create Mod #ff0000` · `/role perms Mod ban,timeout` · `/role give @nick Mod` · `/role take` · `/role color` · `/role rename` · `/role position` · `/role delete` | Recht `rollen` |

Rechte-Namen: `admin, channels, erstellen, nachrichten, rollen, ban, timeout, whitelist, everyone, uploads`.
`/role perms everyone uploads,erstellen` setzt, was *alle* dürfen. Owner (ADMIN_DISCORD_IDS) dürfen immer alles und können nicht gebannt werden.
Auf dem Handy: Namen antippen → Timeout / Bannen / Rolle per Knopf.

**Screenshot-Schutz:** Am PC wird der Chat unscharf, sobald das Fenster nicht aktiv ist (z. B. Snipping-Tool), die Druck-Taste wird erkannt und allen gemeldet, Kopieren/Rechtsklick/Drucken sind gesperrt. Ehrlich: Handy-Screenshots kann keine Website verhindern – das geht nur in echten Apps.

**Uploads:** Bilder bis 8 MB, Videos (MP4/MOV/WEBM) bis 500 MB (`MAX_VIDEO_MB`). GPS-Daten werden entfernt. Profilbilder: unten links aufs eigene Bild tippen.


## Brawl-Stars-Tracker

Im Chat: `/tracker #SPIELERTAG` (postet ab jetzt jedes neue Match als Karte in diesen Channel), `/deletetracker #SPIELERTAG`, `/trackers`.
Wer das darf: Owner und Rollen mit dem Recht `tracker` (`/role perms Mod +tracker`). Max. 30 Tracker, Abfrage jede Minute.

**Einrichten (einmalig, 3 Minuten):**
1. Auf https://developer.brawlstars.com mit deinem Supercell-ID-Account einloggen → *My Account* → *Create New Key*.
2. Name/Beschreibung egal. Bei **Allowed IP Addresses** genau das eintragen: `45.79.218.79`
   (das ist der kostenlose Proxy von RoyaleAPI – nötig, weil Railway keine feste IP hat).
3. Den langen Key kopieren und in Railway unter *Variables* als `BRAWLSTARS_API_KEY` speichern.

Optional: `BRAWLSTARS_API_URL` (Standard `https://bsproxy.royaleapi.dev/v1`), `TRACKER_INTERVAL_SEC` (Standard 60).

### Tracker für den normalen Discord-Server

Slash-Befehle (nur im jeweiligen Channel, Posts gehen nur dorthin):
- `/denkotracker spieler1 [spieler2 … spieler6]` → Channel `1580293670492577812`
- `/tokiotracker spieler1 [spieler2 … spieler6]` → Channel `1580293760439287966`
- `/stopdenkotracker`, `/stoptokiotracker` → stoppt den Tracker und entfernt alle Spieler

Einrichten: Im Discord Developer Portal bei deiner App → *Bot* → *Reset Token* → Token in Railway als
`DISCORD_BOT_TOKEN` speichern. Bot einladen:
`https://discord.com/oauth2/authorize?client_id=DEINE_CLIENT_ID&scope=bot%20applications.commands&permissions=19456`
Optional: `DENKO_CHANNEL_ID`, `TOKIO_CHANNEL_ID`. Braucht ebenfalls `BRAWLSTARS_API_KEY`.

## Rate-Limits (ähnlich wie bei Discord)

| Was | Limit |
|---|---|
| Nachrichten | 5 pro 5 Sekunden |
| `@everyone` / `@here` | 1× pro 5 Minuten (Admins ohne Limit) |
| Reaktionen | 10 pro 5 Sekunden |
| Bearbeiten / Löschen | je 5 pro 5 Sekunden |
| Channels erstellen/ändern/löschen | 3 pro Minute |
| Nickname ändern | 2 pro Minute |
| Bild-Uploads | 5 pro Minute, max. 8 MB |
| Login-Versuche | 10 pro Minute pro IP |
| Pakete insgesamt | über 40 in 10 Sekunden trennt die Verbindung |

## Wie der Zugang funktioniert

Es gibt keine Passwörter und keine Einladungs-Codes. Leute melden sich **mit ihrem Discord-Account** an:

1. Klick auf „Mit Discord anmelden“. Discord fragt nur nach der Berechtigung „Identität“.
2. Der Server prüft, ob die Discord-ID auf deiner Liste steht (oder ob die Person in deinem Discord-Server ist bzw. die Rolle hat).
3. Wenn nein, kommt sie nicht rein. Wenn ja, bekommt sie einen anonymen Nick (`anon-3f9a`), den sie selbst ändern kann.
4. Der Discord-Zugangstoken wird **sofort widerrufen**. In der Datenbank landet nur ein HMAC-Hash der ID, also weder die ID noch der Discord-Name.

Du musst niemandem etwas schicken außer dem Link. Jemanden rauswerfen: ID aus `ALLOWED_DISCORD_IDS` löschen und neu starten (`systemctl restart deutsche-einheit`). Die Person fliegt sofort raus.

### Wie anonym ist das?

- **Andere Nutzer** sehen nur Nickname und Avatar-Farbe. Sie haben keine Möglichkeit, das mit Discord zu verknüpfen.
- **Discord** weiß nur, dass jemand sich bei deiner App angemeldet hat. Nachrichten sieht Discord nie.
- **Du als Server-Betreiber** könntest es theoretisch: Mit `APP_SECRET` und der ID-Liste kannst du ausrechnen, welcher Hash zu wem gehört. Sag das deinen Leuten ehrlich. Wer dir nicht vertraut, sollte das wissen.
- Es werden **keine IP-Adressen gespeichert**. Die Caddy-Config verwirft Zugriffslogs, und der Server loggt keine IPs.
- Gib der Discord-App einen neutralen Namen, denn er steht bei den Leuten unter „Autorisierte Apps“.

## Einrichten

### 1. Discord-App anlegen (5 Minuten)

1. https://discord.com/developers/applications → **New Application** (neutraler Name)
2. Links **OAuth2** → `Client ID` und `Client Secret` (Reset Secret) kopieren
3. Unter **Redirects** eintragen: `https://chat.deinedomain.de/callback`
4. Kein Bot nötig.

Discord-IDs bekommst du so: Discord → Einstellungen → Erweitert → **Entwicklermodus** an, dann Rechtsklick auf eine Person → **ID kopieren**.

### 2. Hosting: Empfehlung

**Hetzner Cloud CX22** (Deutschland, ca. 4–5 €/Monat) mit Ubuntu 24.04. Das reicht locker für Hunderte Leute.

- Server in der EU (DSGVO), günstig, zuverlässig
- Dazu eine Domain (z. B. bei INWX/Namecheap, ~1–10 €/Jahr) oder kostenlos eine Subdomain über DuckDNS
- Alternativen: Netcup, OVH. Kostenlos geht auch: **Oracle Cloud Free Tier** oder ein PC/Raspberry Pi zu Hause mit **Cloudflare Tunnel** (dann ist deine Heim-IP versteckt, aber Cloudflare sieht den Verkehr).

Nicht geeignet sind Vercel, Netlify und GitHub Pages, weil dort kein dauerhafter Server und keine Datenbank-Datei laufen.

### 3. Auf dem Server (Ubuntu)

DNS: A-Record `chat.deinedomain.de` → IP des Servers.

```bash
# Node 24 + Caddy installieren
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo bash -
sudo apt install -y nodejs caddy

# App hochladen (z. B. per scp/WinSCP) nach /opt/deutsche-einheit, dann:
sudo useradd -r -s /usr/sbin/nologin deutsche-einheit
cd /opt/deutsche-einheit
sudo npm install --omit=dev
sudo cp .env.example .env
sudo nano .env                     # ausfüllen! APP_SECRET: openssl rand -hex 32
sudo mkdir -p data && sudo chown -R deutsche-einheit:deutsche-einheit data
sudo chmod 600 .env && sudo chown deutsche-einheit .env

# Dienst + HTTPS
sudo cp deploy/deutsche-einheit.service /etc/systemd/system/
sudo systemctl enable --now deutsche-einheit
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile   # Domain anpassen!
sudo systemctl reload caddy

# Firewall
sudo ufw allow OpenSSH && sudo ufw allow 80 && sudo ufw allow 443 && sudo ufw enable
```

Danach `https://chat.deinedomain.de` öffnen und fertig.

### Alternative: Railway (ohne eigenen Server)

Seite und Server laufen zusammen als **ein** Railway-Service.

1. Den Ordner auf GitHub hochladen (privates Repo). `.env` und `data/` werden durch `.gitignore` nicht mit hochgeladen.
2. Auf railway.com: **New Project → Deploy from GitHub repo**.
3. Beim Service: **Settings → Networking → Generate Domain**. Du bekommst `xyz.up.railway.app` mit HTTPS.
4. **Volume hinzufügen** (Rechtsklick auf den Service → Attach Volume), Mount-Pfad `/data`. Ohne Volume ist bei jedem Deploy alles weg!
5. Unter **Variables** eintragen:
   ```
   PUBLIC_URL=https://xyz.up.railway.app
   HOST=0.0.0.0
   DATA_DIR=/data
   TRUST_PROXY=1
   APP_SECRET=...            (openssl rand -hex 32)
   DISCORD_CLIENT_ID=...
   DISCORD_CLIENT_SECRET=...
   ALLOWED_DISCORD_IDS=...
   ADMIN_DISCORD_IDS=...
   ```
   `PORT` setzt Railway selbst.
6. In der Discord-App als Redirect `https://xyz.up.railway.app/callback` eintragen.

Kosten: Hobby-Plan ca. 5 $/Monat. Railway sitzt in den USA und kann Request-Logs mit IP-Adressen führen. Wenn dir das wichtig ist, nimm lieber Hetzner.

### Backup

Alles Wichtige liegt in `/opt/deutsche-einheit/data/` und `.env`. Ein Backup geht z. B. so:

```bash
sudo sqlite3 /opt/deutsche-einheit/data/chat.db ".backup /root/chat-backup.db"
```

**`APP_SECRET` nie verlieren und nie ändern.** Sonst erkennt der Server niemanden mehr wieder.

## Lokal testen

Node 22.13 oder neuer installieren, dann:

```bash
npm install
cp .env.example .env    # PUBLIC_URL=http://localhost:3000, TRUST_PROXY=0
                        # In Discord als Redirect http://localhost:3000/callback eintragen
npm start
```
