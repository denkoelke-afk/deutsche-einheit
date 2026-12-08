'use strict';
/*
 * Deutsche Einheit – anonymer, Discord-ähnlicher Chat.
 * Zugang nur für Leute, deren Discord-ID auf der Whitelist steht
 * (oder die in deinem Discord-Server sind / eine bestimmte Rolle haben).
 * Andere Nutzer sehen nie, wer hinter einem Nickname steckt.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { WebSocketServer } = require('ws');

// ---------------------------------------------------------------------------
// Konfiguration
// ---------------------------------------------------------------------------
const env = (name, def = '') => {
  const v = process.env[name];
  return v === undefined || v.trim() === '' ? def : v.trim();
};
const list = (name) => env(name).split(',').map((s) => s.trim()).filter(Boolean);

const CFG = {
  port: Number(env('PORT', '3000')),
  host: env('HOST', '127.0.0.1'),
  publicUrl: env('PUBLIC_URL', 'http://localhost:3000').replace(/\/+$/, ''),
  appName: env('APP_NAME', 'Deutsche Einheit'),
  clientId: env('DISCORD_CLIENT_ID'),
  clientSecret: env('DISCORD_CLIENT_SECRET'),
  secret: env('APP_SECRET'),
  allowedIds: list('ALLOWED_DISCORD_IDS'),
  adminIds: list('ADMIN_DISCORD_IDS'),
  guildId: env('ALLOWED_GUILD_ID'),
  roleId: env('ALLOWED_ROLE_ID'),
  dataDir: path.resolve(env('DATA_DIR', path.join(__dirname, 'data'))),
  trustProxy: env('TRUST_PROXY', '0') === '1',
  defaultChannels: list('DEFAULT_CHANNELS'),
  maxUploadMb: Number(env('MAX_UPLOAD_MB', '8')),
};

const problems = [];
if (!CFG.clientId) problems.push('DISCORD_CLIENT_ID fehlt');
if (!CFG.clientSecret) problems.push('DISCORD_CLIENT_SECRET fehlt');
if (CFG.secret.length < 32) problems.push('APP_SECRET fehlt oder ist kürzer als 32 Zeichen');
if (!CFG.allowedIds.length && !CFG.adminIds.length && !CFG.guildId)
  problems.push('Niemand hat Zugang: setze ALLOWED_DISCORD_IDS und/oder ALLOWED_GUILD_ID');
if (problems.length) {
  console.error('Konfigurationsfehler:\n - ' + problems.join('\n - '));
  console.error('Siehe .env.example');
  process.exit(1);
}

const PUBLIC_ORIGIN = new URL(CFG.publicUrl).origin;
const SECURE = CFG.publicUrl.startsWith('https://');
const REDIRECT_URI = CFG.publicUrl + '/callback';
const DISCORD_API = 'https://discord.com/api/v10';
const MAX_UPLOAD = Math.floor(CFG.maxUploadMb * 1024 * 1024);
const DAY = 24 * 60 * 60 * 1000;
const REACTIONS = ['👍', '👎', '😂', '❤️', '🔥', '😮', '😢', '🎉', '💀', '👀', '🤡', '✅'];
const UPLOAD_DIR = path.join(CFG.dataDir, 'uploads');
// Website-Dateien liegen normalerweise in ./public – falls sie flach neben server.js
// hochgeladen wurden, werden sie auch dort gefunden.
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public', 'login.html'))
  ? path.join(__dirname, 'public')
  : __dirname;
// Nur diese Dateien werden ausgeliefert (nie server.js, .env usw.)
const STATIC_FILES = new Set(['app.js', 'style.css', 'icon.svg']);

// Discord-ID -> anonymer, nicht umkehrbarer Schlüssel (ohne APP_SECRET).
// In der Datenbank steht NIE eine Discord-ID oder ein Discord-Name.
const userKey = (discordId) =>
  crypto.createHmac('sha256', CFG.secret).update('user:' + discordId).digest('hex');
const allowedKeys = new Set(CFG.allowedIds.map(userKey));
const adminKeys = new Set(CFG.adminIds.map(userKey));
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ---------------------------------------------------------------------------
// Datenbank (SQLite, alles wird dauerhaft gespeichert)
// ---------------------------------------------------------------------------
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = new DatabaseSync(path.join(CFG.dataDir, 'chat.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL UNIQUE,
    nick TEXT NOT NULL UNIQUE COLLATE NOCASE,
    created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    via_guild INTEGER NOT NULL DEFAULT 0,
    expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    topic TEXT NOT NULL DEFAULT '',
    creator_id INTEGER,
    created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    author_id INTEGER NOT NULL REFERENCES users(id),
    content TEXT NOT NULL,
    reply_to INTEGER,
    attachment TEXT,
    created INTEGER NOT NULL,
    edited INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, id);
  CREATE TABLE IF NOT EXISTS reactions (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (message_id, emoji, user_id)
  );
`);

const Q = {
  userByKey: db.prepare('SELECT id, key, nick FROM users WHERE key = ?'),
  userById: db.prepare('SELECT id, key, nick FROM users WHERE id = ?'),
  userByNick: db.prepare('SELECT id FROM users WHERE nick = ?'),
  insertUser: db.prepare('INSERT INTO users (key, nick, created) VALUES (?, ?, ?)'),
  setNick: db.prepare('UPDATE users SET nick = ? WHERE id = ?'),
  allUsers: db.prepare('SELECT id, nick FROM users ORDER BY nick COLLATE NOCASE'),

  insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, via_guild, expires) VALUES (?, ?, ?, ?)'),
  getSession: db.prepare('SELECT token_hash, user_id, via_guild, expires FROM sessions WHERE token_hash = ?'),
  delSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  delExpiredSessions: db.prepare('DELETE FROM sessions WHERE expires < ?'),

  channelCount: db.prepare('SELECT COUNT(*) AS n FROM channels'),
  allChannels: db.prepare(`SELECT c.id, c.name, c.topic, c.creator_id,
      (SELECT MAX(id) FROM messages m WHERE m.channel_id = c.id) AS last_id
    FROM channels c ORDER BY c.id`),
  channelById: db.prepare('SELECT id, name, topic, creator_id FROM channels WHERE id = ?'),
  channelByName: db.prepare('SELECT id FROM channels WHERE name = ?'),
  insertChannel: db.prepare('INSERT INTO channels (name, topic, creator_id, created) VALUES (?, ?, ?, ?)'),
  updateChannel: db.prepare('UPDATE channels SET name = ?, topic = ? WHERE id = ?'),
  deleteChannel: db.prepare('DELETE FROM channels WHERE id = ?'),
  channelAttachments: db.prepare('SELECT attachment FROM messages WHERE channel_id = ? AND attachment IS NOT NULL'),

  insertMessage: db.prepare(`INSERT INTO messages (channel_id, author_id, content, reply_to, attachment, created)
    VALUES (?, ?, ?, ?, ?, ?)`),
  messageById: db.prepare('SELECT * FROM messages WHERE id = ?'),
  historyBefore: db.prepare('SELECT * FROM messages WHERE channel_id = ? AND id < ? ORDER BY id DESC LIMIT ?'),
  editMessage: db.prepare('UPDATE messages SET content = ?, edited = ? WHERE id = ?'),
  deleteMessage: db.prepare('DELETE FROM messages WHERE id = ?'),
  replyPreview: db.prepare('SELECT id, author_id, substr(content, 1, 120) AS content, attachment FROM messages WHERE id = ?'),
  allAttachments: db.prepare('SELECT attachment FROM messages WHERE attachment IS NOT NULL'),

  reactionsForRange: db.prepare(`SELECT r.message_id, r.emoji, r.user_id FROM reactions r
    JOIN messages m ON m.id = r.message_id
    WHERE m.channel_id = ? AND m.id BETWEEN ? AND ?`),
  reactionsForMessage: db.prepare('SELECT message_id, emoji, user_id FROM reactions WHERE message_id = ?'),
  hasReaction: db.prepare('SELECT 1 AS x FROM reactions WHERE message_id = ? AND emoji = ? AND user_id = ?'),
  addReaction: db.prepare('INSERT INTO reactions (message_id, emoji, user_id) VALUES (?, ?, ?)'),
  delReaction: db.prepare('DELETE FROM reactions WHERE message_id = ? AND emoji = ? AND user_id = ?'),
  reactionKinds: db.prepare('SELECT COUNT(DISTINCT emoji) AS n FROM reactions WHERE message_id = ?'),
};

if (Q.channelCount.get().n === 0) {
  const defaults = CFG.defaultChannels.length ? CFG.defaultChannels : ['allgemein', 'memes', 'zocken'];
  for (const name of defaults) {
    const n = normalizeChannelName(name);
    if (n && !Q.channelByName.get(n)) Q.insertChannel.run(n, '', null, Date.now());
  }
}

// ---------------------------------------------------------------------------
// Rate-Limits (ähnlich wie bei Discord) – nur im Arbeitsspeicher
// ---------------------------------------------------------------------------
class Limiter {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
  }
  /** Gibt 0 zurück, wenn erlaubt, sonst die Wartezeit in ms. */
  take(key) {
    const now = Date.now();
    const arr = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs);
    if (arr.length >= this.limit) {
      this.hits.set(key, arr);
      return this.windowMs - (now - arr[0]);
    }
    arr.push(now);
    this.hits.set(key, arr);
    return 0;
  }
  sweep() {
    const now = Date.now();
    for (const [k, arr] of this.hits) {
      if (!arr.length || now - arr[arr.length - 1] >= this.windowMs) this.hits.delete(k);
    }
  }
}

const LIMITS = {
  message: new Limiter(5, 5_000),        // 5 Nachrichten pro 5 Sekunden (wie Discord)
  everyone: new Limiter(1, 5 * 60_000),  // @everyone / @here max. 1x pro 5 Minuten
  edit: new Limiter(5, 5_000),
  del: new Limiter(5, 5_000),
  react: new Limiter(10, 5_000),
  typing: new Limiter(1, 3_000),
  history: new Limiter(10, 5_000),
  channel: new Limiter(3, 60_000),       // Channels erstellen/ändern/löschen
  nick: new Limiter(2, 60_000),
  upload: new Limiter(5, 60_000),
  login: new Limiter(10, 60_000),        // pro IP (IP wird nirgends gespeichert)
  wsConnect: new Limiter(10, 60_000),    // Verbindungen pro Nutzer
  wsFlood: new Limiter(40, 10_000),      // Gesamtpakete pro Verbindung -> sonst Kick
};
setInterval(() => Object.values(LIMITS).forEach((l) => l.sweep()), 60_000).unref();

// ---------------------------------------------------------------------------
// Hilfsfunktionen
// ---------------------------------------------------------------------------
function normalizeChannelName(name) {
  if (typeof name !== 'string') return null;
  const n = name
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9äöüß_-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  return n.length ? n : null;
}

const NICK_RE = /^[\p{L}\p{N}_.-]{2,32}$/u;
const RESERVED_NICKS = new Set(['everyone', 'here', 'system', 'admin']);
function validNick(nick) {
  return typeof nick === 'string' && NICK_RE.test(nick) && !RESERVED_NICKS.has(nick.toLowerCase());
}

function cleanText(s, max) {
  if (typeof s !== 'string') return null;
  // Steuerzeichen entfernen (außer Zeilenumbruch / Tab)
  const t = s.replace(/[\u0000-\u0008\u000B-\u001F\u007F‪-‮⁦-⁩]/g, '').trim();
  if (t.length > max) return null;
  return t;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookie(name, value, maxAgeSec) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${SECURE ? '; Secure' : ''}`;
}

function clientIp(req) {
  if (CFG.trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
  }
  return req.socket.remoteAddress || '?';
}

function timingSafeEq(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self'",
  "script-src 'self'",
  `connect-src 'self' ${PUBLIC_ORIGIN.replace(/^http/, 'ws')}`,
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

function baseHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': CSP,
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    ...extra,
  };
}

function sendJson(res, status, obj, headers = {}) {
  res.writeHead(status, baseHeaders({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }));
  res.end(JSON.stringify(obj));
}

function redirect(res, location, headers = {}) {
  res.writeHead(302, baseHeaders({ Location: location, 'Cache-Control': 'no-store', ...headers }));
  res.end();
}

function infoPage(res, status, title, text) {
  res.writeHead(status, baseHeaders({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }));
  res.end(`<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(CFG.appName)}</title><link rel="stylesheet" href="/static/style.css"></head>
<body class="center-page"><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>
<a class="btn" href="/">Zurück</a></div></body></html>`);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

function serveFile(res, file, cacheControl = 'no-cache') {
  fs.readFile(file, (err, data) => {
    if (err) return infoPage(res, 404, 'Nicht gefunden', 'Diese Seite gibt es nicht.');
    res.writeHead(200, baseHeaders({
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': cacheControl,
    }));
    res.end(data);
  });
}

function sameOrigin(req) {
  return req.headers.origin === PUBLIC_ORIGIN;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
function isAllowedKey(key) {
  return allowedKeys.has(key) || adminKeys.has(key);
}

function sessionFromHash(tokenHash) {
  const s = Q.getSession.get(tokenHash);
  if (!s) return null;
  if (s.expires < Date.now()) {
    Q.delSession.run(tokenHash);
    return null;
  }
  const u = Q.userById.get(s.user_id);
  if (!u) return null;
  // Wer von der Whitelist entfernt wurde, fliegt sofort raus (Guild-Logins laufen nach 7 Tagen ab).
  if (!s.via_guild && !isAllowedKey(u.key)) {
    Q.delSession.run(tokenHash);
    return null;
  }
  return { tokenHash, user: { id: u.id, nick: u.nick }, isAdmin: adminKeys.has(u.key) };
}

function getSession(req) {
  const tok = parseCookies(req).sid;
  if (!tok || tok.length > 200) return null;
  return sessionFromHash(sha256(tok));
}

setInterval(() => Q.delExpiredSessions.run(Date.now()), 60 * 60_000).unref();

function randomNick() {
  for (let i = 0; i < 20; i++) {
    const nick = 'anon-' + crypto.randomBytes(2).toString('hex');
    if (!Q.userByNick.get(nick)) return nick;
  }
  return 'anon-' + crypto.randomBytes(4).toString('hex');
}

// ---------------------------------------------------------------------------
// Discord-Login (OAuth2). Discord-Token wird sofort wieder widerrufen,
// gespeichert wird nur der anonyme Schlüssel.
// ---------------------------------------------------------------------------
async function discordFetch(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

function handleLogin(req, res) {
  const wait = LIMITS.login.take(clientIp(req));
  if (wait) return infoPage(res, 429, 'Langsam', `Zu viele Login-Versuche. Warte ${Math.ceil(wait / 1000)} Sekunden.`);
  const state = crypto.randomBytes(24).toString('base64url');
  const scope = CFG.guildId ? 'identify guilds.members.read' : 'identify';
  const url = 'https://discord.com/oauth2/authorize?' + new URLSearchParams({
    client_id: CFG.clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope,
    state,
    prompt: 'none',
  });
  redirect(res, url, { 'Set-Cookie': cookie('oauth_state', state, 600) });
}

async function handleCallback(req, res, url) {
  const wait = LIMITS.login.take(clientIp(req));
  if (wait) return infoPage(res, 429, 'Langsam', `Zu viele Login-Versuche. Warte ${Math.ceil(wait / 1000)} Sekunden.`);

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const expected = parseCookies(req).oauth_state;
  const clearState = cookie('oauth_state', '', 0);
  if (!code || !state || !expected || !timingSafeEq(state, expected)) {
    res.setHeader('Set-Cookie', clearState);
    return infoPage(res, 400, 'Login fehlgeschlagen', 'Ungültige Anfrage. Bitte nochmal versuchen.');
  }

  let accessToken = null;
  try {
    const tokRes = await discordFetch(DISCORD_API + '/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        client_id: CFG.clientId,
        client_secret: CFG.clientSecret,
      }),
    });
    if (!tokRes.ok) throw new Error('token ' + tokRes.status);
    accessToken = (await tokRes.json()).access_token;
    const auth = { Authorization: 'Bearer ' + accessToken };

    const meRes = await discordFetch(DISCORD_API + '/users/@me', { headers: auth });
    if (!meRes.ok) throw new Error('me ' + meRes.status);
    const discordId = String((await meRes.json()).id || '');
    if (!/^\d{5,25}$/.test(discordId)) throw new Error('bad id');

    const key = userKey(discordId);
    let viaGuild = false;
    let allowed = isAllowedKey(key);
    if (!allowed && CFG.guildId) {
      const mRes = await discordFetch(`${DISCORD_API}/users/@me/guilds/${CFG.guildId}/member`, { headers: auth });
      if (mRes.ok) {
        const member = await mRes.json();
        const roles = Array.isArray(member.roles) ? member.roles : [];
        if (!CFG.roleId || roles.includes(CFG.roleId)) {
          allowed = true;
          viaGuild = true;
        }
      }
    }

    if (!allowed) {
      res.setHeader('Set-Cookie', clearState);
      return infoPage(res, 403, 'Kein Zugang', 'Dieser Account ist nicht freigeschaltet.');
    }

    let user = Q.userByKey.get(key);
    if (!user) {
      Q.insertUser.run(key, randomNick(), Date.now());
      user = Q.userByKey.get(key);
    }

    const token = crypto.randomBytes(32).toString('base64url');
    const ttl = viaGuild ? 7 * DAY : 30 * DAY;
    Q.insertSession.run(sha256(token), user.id, viaGuild ? 1 : 0, Date.now() + ttl);
    res.setHeader('Set-Cookie', [clearState, cookie('sid', token, Math.floor(ttl / 1000))]);
    redirect(res, '/');
  } catch (err) {
    console.error('Login-Fehler:', err.message); // keine personenbezogenen Daten im Log
    res.setHeader('Set-Cookie', clearState);
    infoPage(res, 502, 'Login fehlgeschlagen', 'Discord hat nicht richtig geantwortet. Bitte nochmal versuchen.');
  } finally {
    if (accessToken) {
      // Token sofort widerrufen – wir brauchen ihn nicht mehr.
      discordFetch(DISCORD_API + '/oauth2/token/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: accessToken,
          token_type_hint: 'access_token',
          client_id: CFG.clientId,
          client_secret: CFG.clientSecret,
        }),
      }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// Bild-Uploads (Metadaten wie GPS werden entfernt)
// ---------------------------------------------------------------------------
const pendingUploads = new Map(); // id -> { userId, ts }
const UPLOAD_NAME_RE = /^[a-f0-9]{32}\.(png|jpg|gif|webp)$/;

function detectImage(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  const g = buf.toString('latin1', 0, 6);
  if (buf.length > 6 && (g === 'GIF87a' || g === 'GIF89a')) return 'gif';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

function stripJpeg(buf) {
  const out = [buf.subarray(0, 2)];
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) throw new Error('jpeg');
    let m = buf[i + 1];
    while (m === 0xff && i + 2 < buf.length) { i++; m = buf[i + 1]; }
    if (m === 0xda) { out.push(buf.subarray(i)); return Buffer.concat(out); } // Bilddaten: Rest übernehmen
    if (m === 0xd9) { out.push(buf.subarray(i, i + 2)); return Buffer.concat(out); }
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { out.push(buf.subarray(i, i + 2)); i += 2; continue; }
    if (i + 4 > buf.length) throw new Error('jpeg');
    const len = buf.readUInt16BE(i + 2);
    const end = i + 2 + len;
    if (len < 2 || end > buf.length) throw new Error('jpeg');
    // APP1 (EXIF/XMP/GPS), APP3-13, APP15, Kommentare raus. APP0, APP2 (Farbprofil), APP14 bleiben.
    const drop = m === 0xfe || (m >= 0xe1 && m <= 0xef && m !== 0xe2 && m !== 0xee);
    if (!drop) out.push(buf.subarray(i, end));
    i = end;
  }
  return Buffer.concat(out);
}

function stripPng(buf) {
  const drop = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME']);
  const out = [buf.subarray(0, 8)];
  let i = 8;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    const end = i + 12 + len;
    if (end > buf.length) throw new Error('png');
    if (!drop.has(type)) out.push(buf.subarray(i, end));
    i = end;
    if (type === 'IEND') break;
  }
  return Buffer.concat(out);
}

function stripWebp(buf) {
  const chunks = [];
  let i = 12;
  while (i + 8 <= buf.length) {
    const type = buf.toString('latin1', i, i + 4);
    const size = buf.readUInt32LE(i + 4);
    if (i + 8 + size > buf.length) throw new Error('webp');
    const end = Math.min(i + 8 + size + (size & 1), buf.length);
    if (type !== 'EXIF' && type !== 'XMP ') {
      const c = Buffer.from(buf.subarray(i, end));
      if (type === 'VP8X' && c.length > 8) c[8] &= ~0x0c; // EXIF/XMP-Flags löschen
      chunks.push(c);
    }
    i = end;
  }
  const body = Buffer.concat(chunks);
  const hdr = Buffer.alloc(12);
  hdr.write('RIFF', 0, 'latin1');
  hdr.writeUInt32LE(body.length + 4, 4);
  hdr.write('WEBP', 8, 'latin1');
  return Buffer.concat([hdr, body]);
}

async function handleUpload(req, res, session) {
  if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Ungültige Herkunft' });
  const wait = LIMITS.upload.take(session.user.id);
  if (wait) return sendJson(res, 429, { error: 'Zu viele Uploads', retry_after: wait });
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_UPLOAD) return sendJson(res, 413, { error: `Max. ${CFG.maxUploadMb} MB` });

  const chunks = [];
  let size = 0;
  let aborted = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_UPLOAD) {
      aborted = true;
      sendJson(res, 413, { error: `Max. ${CFG.maxUploadMb} MB` });
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (aborted) return;
    try {
      let buf = Buffer.concat(chunks);
      const type = detectImage(buf);
      if (!type) return sendJson(res, 415, { error: 'Nur PNG, JPG, GIF oder WEBP' });
      if (type === 'jpg') buf = stripJpeg(buf);
      else if (type === 'png') buf = stripPng(buf);
      else if (type === 'webp') buf = stripWebp(buf);
      const id = crypto.randomBytes(16).toString('hex') + '.' + type;
      fs.writeFileSync(path.join(UPLOAD_DIR, id), buf);
      pendingUploads.set(id, { userId: session.user.id, ts: Date.now() });
      sendJson(res, 200, { id });
    } catch {
      sendJson(res, 400, { error: 'Bild ist kaputt oder ungültig' });
    }
  });
  req.on('error', () => {});
}

function removeUpload(name) {
  if (name && UPLOAD_NAME_RE.test(name)) fs.unlink(path.join(UPLOAD_DIR, name), () => {});
}

// Hochgeladene, aber nie verschickte Bilder aufräumen
function cleanupUploads() {
  const used = new Set(Q.allAttachments.all().map((r) => r.attachment));
  const cutoff = Date.now() - 60 * 60_000;
  for (const [id, u] of pendingUploads) if (u.ts < cutoff) pendingUploads.delete(id);
  for (const name of fs.readdirSync(UPLOAD_DIR)) {
    if (used.has(name) || pendingUploads.has(name)) continue;
    try {
      const st = fs.statSync(path.join(UPLOAD_DIR, name));
      if (st.mtimeMs < cutoff) fs.unlinkSync(path.join(UPLOAD_DIR, name));
    } catch {}
  }
}
cleanupUploads();
setInterval(cleanupUploads, 60 * 60_000).unref();

// ---------------------------------------------------------------------------
// HTTP-Server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, PUBLIC_ORIGIN);
  } catch {
    res.writeHead(400);
    return res.end();
  }
  const p = url.pathname;

  try {
    if (req.method === 'GET' && p === '/') {
      return serveFile(res, path.join(PUBLIC_DIR, getSession(req) ? 'app.html' : 'login.html'));
    }
    if (req.method === 'GET' && p.startsWith('/static/')) {
      const name = p.slice('/static/'.length);
      if (!STATIC_FILES.has(name)) return infoPage(res, 404, 'Nicht gefunden', '');
      return serveFile(res, path.join(PUBLIC_DIR, name));
    }
    if (req.method === 'GET' && p === '/login') return handleLogin(req, res);
    if (req.method === 'GET' && p === '/callback') return await handleCallback(req, res, url);
    if (req.method === 'POST' && p === '/logout') {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Ungültige Herkunft' });
      const s = getSession(req);
      if (s) {
        Q.delSession.run(s.tokenHash);
        kickSession(s.tokenHash);
      }
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie('sid', '', 0) });
    }

    // Ab hier nur eingeloggt
    const session = getSession(req);
    if (req.method === 'GET' && p === '/api/me') {
      if (!session) return sendJson(res, 401, { error: 'Nicht eingeloggt' });
      return sendJson(res, 200, { id: session.user.id, nick: session.user.nick, admin: session.isAdmin });
    }
    if (req.method === 'POST' && p === '/api/upload') {
      if (!session) return sendJson(res, 401, { error: 'Nicht eingeloggt' });
      return handleUpload(req, res, session);
    }
    if (req.method === 'GET' && p.startsWith('/uploads/')) {
      if (!session) return infoPage(res, 401, 'Nicht eingeloggt', 'Bitte zuerst einloggen.');
      const name = p.slice('/uploads/'.length);
      if (!UPLOAD_NAME_RE.test(name)) return infoPage(res, 404, 'Nicht gefunden', '');
      return serveFile(res, path.join(UPLOAD_DIR, name), 'private, max-age=86400, immutable');
    }
    infoPage(res, 404, 'Nicht gefunden', 'Diese Seite gibt es nicht.');
  } catch (err) {
    console.error('HTTP-Fehler:', err.message);
    if (!res.headersSent) infoPage(res, 500, 'Fehler', 'Interner Fehler.');
  }
});

// ---------------------------------------------------------------------------
// WebSocket (Echtzeit-Chat)
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const online = new Map(); // userId -> Set<ws>

server.on('upgrade', (req, socket, head) => {
  const reject = (code, text) => {
    socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };
  let p;
  try { p = new URL(req.url, PUBLIC_ORIGIN).pathname; } catch { return reject(400, 'Bad Request'); }
  if (p !== '/ws') return reject(404, 'Not Found');
  if (!sameOrigin(req)) return reject(403, 'Forbidden');
  const session = getSession(req);
  if (!session) return reject(401, 'Unauthorized');
  if (LIMITS.wsConnect.take(session.user.id)) return reject(429, 'Too Many Requests');
  wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, session));
});

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcast(obj) {
  const data = JSON.stringify(obj);
  for (const ws of wss.clients) if (ws.readyState === 1 && ws.session) ws.send(data);
}

function publicUser(u) {
  return { id: u.id, nick: u.nick, online: online.has(u.id) };
}

function kickSession(tokenHash) {
  for (const ws of wss.clients) if (ws.session && ws.session.tokenHash === tokenHash) ws.close(4001, 'logout');
}

function groupReactions(rows) {
  const map = new Map(); // message_id -> { emoji: [userIds] }
  for (const r of rows) {
    if (!map.has(r.message_id)) map.set(r.message_id, {});
    const m = map.get(r.message_id);
    (m[r.emoji] ||= []).push(r.user_id);
  }
  return map;
}

function serializeMessage(row, reactions) {
  let reply = null;
  if (row.reply_to) {
    const r = Q.replyPreview.get(row.reply_to);
    reply = r ? { id: r.id, author_id: r.author_id, content: r.content, attachment: !!r.attachment } : { id: row.reply_to, deleted: true };
  }
  return {
    id: row.id,
    channel_id: row.channel_id,
    author_id: row.author_id,
    content: row.content,
    reply_to: row.reply_to,
    reply,
    attachment: row.attachment,
    created: row.created,
    edited: row.edited,
    reactions: reactions || {},
  };
}

function onConnection(ws, session) {
  ws.session = session;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const uid = session.user.id;
  const firstConn = !online.has(uid);
  if (firstConn) online.set(uid, new Set());
  online.get(uid).add(ws);

  const me = Q.userById.get(uid);
  send(ws, {
    op: 'ready',
    me: { id: me.id, nick: me.nick, admin: session.isAdmin },
    appName: CFG.appName,
    channels: Q.allChannels.all(),
    users: Q.allUsers.all().map(publicUser),
    reactions: REACTIONS,
    maxUploadMb: CFG.maxUploadMb,
  });
  if (firstConn) broadcast({ op: 'presence', user: publicUser(me) });

  ws.on('message', (raw) => {
    if (LIMITS.wsFlood.take(ws)) return ws.close(4008, 'Zu viele Pakete');
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg !== 'object' || typeof msg.op !== 'string') return;
    // Session bei jeder Aktion frisch prüfen (Logout / von Whitelist entfernt)
    const fresh = sessionFromHash(session.tokenHash);
    if (!fresh) return ws.close(4001, 'Session abgelaufen');
    ws.session = fresh;
    try {
      handleOp(ws, fresh, msg);
    } catch (err) {
      console.error('WS-Fehler:', err.message);
      send(ws, { op: 'error', message: 'Interner Fehler' });
    }
  });

  ws.on('close', () => {
    const set = online.get(uid);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) {
      online.delete(uid);
      const u = Q.userById.get(uid);
      if (u) broadcast({ op: 'presence', user: publicUser(u) });
    }
  });
}

// Tote Verbindungen + abgelaufene Sessions regelmäßig rauswerfen
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    if (ws.session && !sessionFromHash(ws.session.tokenHash)) { ws.close(4001, 'Session abgelaufen'); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000).unref();

function limited(ws, limiter, key, what) {
  const wait = limiter.take(key);
  if (wait) {
    send(ws, { op: 'error', message: `${what} – warte ${Math.ceil(wait / 1000)} s`, retry_after: wait });
    return true;
  }
  return false;
}
const err = (ws, message) => send(ws, { op: 'error', message });
const toInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);

function handleOp(ws, s, msg) {
  const uid = s.user.id;
  switch (msg.op) {
    // ---------------- Nachrichten ----------------
    case 'history': {
      const channelId = toInt(msg.channel);
      if (!channelId || !Q.channelById.get(channelId)) return err(ws, 'Channel existiert nicht');
      if (limited(ws, LIMITS.history, uid, 'Zu schnell')) return;
      const before = toInt(msg.before) || Number.MAX_SAFE_INTEGER;
      const rows = Q.historyBefore.all(channelId, before, 50).reverse();
      let reactions = new Map();
      if (rows.length) reactions = groupReactions(Q.reactionsForRange.all(channelId, rows[0].id, rows[rows.length - 1].id));
      return send(ws, {
        op: 'history',
        channel: channelId,
        before: toInt(msg.before),
        done: rows.length < 50,
        messages: rows.map((r) => serializeMessage(r, reactions.get(r.id))),
      });
    }

    case 'send': {
      const channelId = toInt(msg.channel);
      if (!channelId || !Q.channelById.get(channelId)) return err(ws, 'Channel existiert nicht');
      const content = cleanText(msg.content ?? '', 2000);
      if (content === null) return err(ws, 'Nachricht zu lang (max. 2000 Zeichen)');
      let attachment = null;
      if (msg.attachment != null) {
        const up = typeof msg.attachment === 'string' && pendingUploads.get(msg.attachment);
        if (!up || up.userId !== uid) return err(ws, 'Bild nicht gefunden – nochmal hochladen');
        attachment = msg.attachment;
      }
      if (!content && !attachment) return;
      let replyTo = null;
      if (msg.reply_to != null) {
        const target = Q.messageById.get(toInt(msg.reply_to) || 0);
        if (target && target.channel_id === channelId) replyTo = target.id;
      }
      if (limited(ws, LIMITS.message, uid, 'Du schreibst zu schnell')) return;
      if (/@(everyone|here)\b/i.test(content) && !s.isAdmin) {
        if (limited(ws, LIMITS.everyone, uid, '@everyone/@here geht nur alle 5 Minuten')) return;
      }
      if (attachment) pendingUploads.delete(attachment);
      const info = Q.insertMessage.run(channelId, uid, content, replyTo, attachment, Date.now());
      const row = Q.messageById.get(Number(info.lastInsertRowid));
      return broadcast({ op: 'message', message: serializeMessage(row) });
    }

    case 'edit': {
      const row = Q.messageById.get(toInt(msg.id) || 0);
      if (!row) return err(ws, 'Nachricht nicht gefunden');
      if (row.author_id !== uid) return err(ws, 'Nur eigene Nachrichten bearbeiten');
      const content = cleanText(msg.content ?? '', 2000);
      if (content === null) return err(ws, 'Nachricht zu lang (max. 2000 Zeichen)');
      if (!content && !row.attachment) return err(ws, 'Leere Nachricht – lösch sie lieber');
      if (content === row.content) return;
      if (limited(ws, LIMITS.edit, uid, 'Zu schnell')) return;
      if (/@(everyone|here)\b/i.test(content) && !/@(everyone|here)\b/i.test(row.content) && !s.isAdmin) {
        if (limited(ws, LIMITS.everyone, uid, '@everyone/@here geht nur alle 5 Minuten')) return;
      }
      const now = Date.now();
      Q.editMessage.run(content, now, row.id);
      return broadcast({ op: 'message_update', message: { id: row.id, channel_id: row.channel_id, content, edited: now } });
    }

    case 'delete': {
      const row = Q.messageById.get(toInt(msg.id) || 0);
      if (!row) return;
      if (row.author_id !== uid && !s.isAdmin) return err(ws, 'Nur eigene Nachrichten löschen');
      if (limited(ws, LIMITS.del, uid, 'Zu schnell')) return;
      Q.deleteMessage.run(row.id);
      removeUpload(row.attachment);
      return broadcast({ op: 'message_delete', id: row.id, channel_id: row.channel_id });
    }

    case 'react': {
      const row = Q.messageById.get(toInt(msg.id) || 0);
      if (!row) return;
      if (!REACTIONS.includes(msg.emoji)) return err(ws, 'Unbekannte Reaktion');
      if (limited(ws, LIMITS.react, uid, 'Zu schnell')) return;
      const has = Q.hasReaction.get(row.id, msg.emoji, uid);
      if (has) Q.delReaction.run(row.id, msg.emoji, uid);
      else Q.addReaction.run(row.id, msg.emoji, uid);
      return broadcast({ op: 'reaction', message_id: row.id, channel_id: row.channel_id, emoji: msg.emoji, user_id: uid, added: !has });
    }

    case 'typing': {
      const channelId = toInt(msg.channel);
      if (!channelId) return;
      if (LIMITS.typing.take(uid)) return; // still ignorieren
      return broadcast({ op: 'typing', channel: channelId, user_id: uid });
    }

    // ---------------- Channels ----------------
    case 'channel_create': {
      const name = normalizeChannelName(msg.name);
      if (!name) return err(ws, 'Ungültiger Channel-Name');
      const topic = cleanText(msg.topic ?? '', 200);
      if (topic === null) return err(ws, 'Beschreibung zu lang (max. 200)');
      if (Q.channelCount.get().n >= 100) return err(ws, 'Maximal 100 Channels');
      if (Q.channelByName.get(name)) return err(ws, 'Den Channel gibt es schon');
      if (limited(ws, LIMITS.channel, uid, 'Zu viele Channel-Änderungen')) return;
      const info = Q.insertChannel.run(name, topic, uid, Date.now());
      const ch = Q.channelById.get(Number(info.lastInsertRowid));
      return broadcast({ op: 'channel_create', channel: { ...ch, last_id: null } });
    }

    case 'channel_update': {
      const ch = Q.channelById.get(toInt(msg.id) || 0);
      if (!ch) return err(ws, 'Channel existiert nicht');
      if (ch.creator_id !== uid && !s.isAdmin) return err(ws, 'Nur der Ersteller oder ein Admin darf das');
      const name = msg.name != null ? normalizeChannelName(msg.name) : ch.name;
      if (!name) return err(ws, 'Ungültiger Channel-Name');
      const topic = msg.topic != null ? cleanText(msg.topic, 200) : ch.topic;
      if (topic === null) return err(ws, 'Beschreibung zu lang (max. 200)');
      const dupe = Q.channelByName.get(name);
      if (dupe && dupe.id !== ch.id) return err(ws, 'Den Channel gibt es schon');
      if (limited(ws, LIMITS.channel, uid, 'Zu viele Channel-Änderungen')) return;
      Q.updateChannel.run(name, topic, ch.id);
      return broadcast({ op: 'channel_update', channel: { id: ch.id, name, topic, creator_id: ch.creator_id } });
    }

    case 'channel_delete': {
      const ch = Q.channelById.get(toInt(msg.id) || 0);
      if (!ch) return;
      if (ch.creator_id !== uid && !s.isAdmin) return err(ws, 'Nur der Ersteller oder ein Admin darf das');
      if (Q.channelCount.get().n <= 1) return err(ws, 'Der letzte Channel kann nicht gelöscht werden');
      if (limited(ws, LIMITS.channel, uid, 'Zu viele Channel-Änderungen')) return;
      const files = Q.channelAttachments.all(ch.id).map((r) => r.attachment);
      Q.deleteChannel.run(ch.id); // Nachrichten + Reaktionen werden mitgelöscht
      files.forEach(removeUpload);
      return broadcast({ op: 'channel_delete', id: ch.id });
    }

    // ---------------- Profil ----------------
    case 'nick': {
      const nick = typeof msg.nick === 'string' ? msg.nick.trim() : '';
      if (!validNick(nick)) return err(ws, 'Nickname: 2–32 Zeichen, nur Buchstaben, Zahlen, _ . -');
      const taken = Q.userByNick.get(nick);
      if (taken && taken.id !== uid) return err(ws, 'Nickname ist schon vergeben');
      if (limited(ws, LIMITS.nick, uid, 'Nickname nur 2x pro Minute ändern')) return;
      Q.setNick.run(nick, uid);
      return broadcast({ op: 'user_update', user: publicUser({ id: uid, nick }) });
    }

    default:
      return;
  }
}

// ---------------------------------------------------------------------------
server.listen(CFG.port, CFG.host, () => {
  console.log(`${CFG.appName} läuft auf http://${CFG.host}:${CFG.port} (öffentlich: ${CFG.publicUrl})`);
  console.log(`Whitelist: ${CFG.allowedIds.length} IDs, Admins: ${CFG.adminIds.length}` +
    (CFG.guildId ? `, plus Mitglieder von Server ${CFG.guildId}${CFG.roleId ? ' mit Rolle ' + CFG.roleId : ''}` : ''));
});

function shutdown() {
  for (const ws of wss.clients) ws.close(1012, 'Neustart');
  server.close(() => {
    try { db.close(); } catch {}
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
