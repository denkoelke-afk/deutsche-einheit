'use strict';
/*
 * Deutsche Einheit – anonymer, Discord-ähnlicher Chat.
 * Zugang nur per Discord-Login + Whitelist. Andere sehen nie, wer hinter einem Nick steckt.
 * Rollen & Rechte, Befehle (/ban, /timeout, /whitelist, /role …), Bilder & Videos.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { WebSocketServer } = require('ws');

// ===========================================================================
// Konfiguration
// ===========================================================================
const env = (name, def = '') => {
  const v = process.env[name];
  return v === undefined || v.trim() === '' ? def : v.trim();
};
const list = (name) => env(name).split(',').map((s) => s.trim()).filter(Boolean);

const CFG = {
  port: Number(env('PORT', '3000')),
  host: env('HOST', '127.0.0.1'),
  publicUrl: env('PUBLIC_URL', 'http://localhost:3000').replace(/\/+$/, ''),
  appName: 'Deutsche Einheit', // fest eingebaut (eine alte APP_NAME-Variable wird ignoriert)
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
  maxVideoMb: Number(env('MAX_VIDEO_MB', '500')),
  bsKey: env('BRAWLSTARS_API_KEY'),
  bsApi: env('BRAWLSTARS_API_URL', 'https://bsproxy.royaleapi.dev/v1').replace(/\/+$/, ''),
  bsInterval: Math.max(10, Number(env('TRACKER_INTERVAL_SEC', '60'))),
};

const problems = [];
if (!CFG.clientId) problems.push('DISCORD_CLIENT_ID fehlt');
if (!CFG.clientSecret) problems.push('DISCORD_CLIENT_SECRET fehlt');
if (CFG.secret.length < 32) problems.push('APP_SECRET fehlt oder ist kürzer als 32 Zeichen');
if (!CFG.allowedIds.length && !CFG.adminIds.length && !CFG.guildId)
  problems.push('Niemand hat Zugang: setze ADMIN_DISCORD_IDS, ALLOWED_DISCORD_IDS oder ALLOWED_GUILD_ID');
if (problems.length) {
  console.error('Konfigurationsfehler:\n - ' + problems.join('\n - '));
  process.exit(1);
}

const PUBLIC_ORIGIN = new URL(CFG.publicUrl).origin;
const SECURE = CFG.publicUrl.startsWith('https://');
const REDIRECT_URI = CFG.publicUrl + '/callback';
const DISCORD_API = 'https://discord.com/api/v10';
const MB = 1024 * 1024;
const MAX_IMAGE = Math.floor(CFG.maxUploadMb * MB);
const MAX_VIDEO = Math.floor(CFG.maxVideoMb * MB);
const MAX_BODY = Math.max(MAX_IMAGE, MAX_VIDEO);
const DAY = 24 * 60 * 60 * 1000;
const REACTIONS = ['👍', '👎', '😂', '❤️', '🔥', '😮', '😢', '🎉', '💀', '👀', '🤡', '✅', '🇩🇪', '👑', '💯', '🙏', '😈', '🤝'];
const UPLOAD_DIR = path.join(CFG.dataDir, 'uploads');
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public', 'login.html')) ? path.join(__dirname, 'public') : __dirname;
const STATIC_FILES = new Set(['app.js', 'style.css', 'icon.svg']);

// ===========================================================================
// Rechte
// ===========================================================================
const P = {
  ADMIN: 1 << 0,
  MANAGE_CHANNELS: 1 << 1,
  MANAGE_MESSAGES: 1 << 2,
  MANAGE_ROLES: 1 << 3,
  BAN: 1 << 4,
  TIMEOUT: 1 << 5,
  WHITELIST: 1 << 6,
  MENTION_EVERYONE: 1 << 7,
  UPLOAD: 1 << 8,
  CREATE_CHANNELS: 1 << 9,
  TRACKER: 1 << 10,
};
const ALL_PERMS = Object.values(P).reduce((a, b) => a | b, 0);
// [Befehls-Name, Bit, Beschreibung]
const PERM_INFO = [
  ['admin', P.ADMIN, 'Administrator (darf alles)'],
  ['channels', P.MANAGE_CHANNELS, 'Channels verwalten + Slowmode'],
  ['erstellen', P.CREATE_CHANNELS, 'Channels erstellen'],
  ['nachrichten', P.MANAGE_MESSAGES, 'Fremde Nachrichten löschen, /purge'],
  ['rollen', P.MANAGE_ROLES, 'Rollen verwalten'],
  ['ban', P.BAN, 'Bannen'],
  ['timeout', P.TIMEOUT, 'Timeouts geben'],
  ['whitelist', P.WHITELIST, 'Whitelist verwalten'],
  ['everyone', P.MENTION_EVERYONE, '@everyone / @here'],
  ['uploads', P.UPLOAD, 'Bilder & Videos senden'],
  ['tracker', P.TRACKER, 'Brawl-Stars-Tracker verwalten'],
];
const DEFAULT_EVERYONE = P.UPLOAD | P.MENTION_EVERYONE | P.CREATE_CHANNELS;

const COMMANDS = [
  { usage: '/help', desc: 'Alle Befehle anzeigen' },
  { usage: '/nick <name>', desc: 'Eigenen Nickname ändern' },
  { usage: '/roles', desc: 'Alle Rollen anzeigen' },
  { usage: '/perms', desc: 'Alle Rechte-Namen anzeigen' },
  { usage: '/timeout @nick <dauer> [grund]', desc: 'Stummschalten, z. B. 10m, 2h, 1d', perm: P.TIMEOUT },
  { usage: '/untimeout @nick', desc: 'Timeout aufheben', perm: P.TIMEOUT },
  { usage: '/ban @nick [grund]', desc: 'Bannen und sofort rauswerfen', perm: P.BAN },
  { usage: '/unban <nick>', desc: 'Bann aufheben', perm: P.BAN },
  { usage: '/bans', desc: 'Gebannte anzeigen', perm: P.BAN },
  { usage: '/whitelist <discord-id>', desc: 'Discord-ID freischalten', perm: P.WHITELIST },
  { usage: '/unwhitelist <discord-id>', desc: 'Freischaltung entfernen + rauswerfen', perm: P.WHITELIST },
  { usage: '/purge <anzahl>', desc: 'Letzte Nachrichten hier löschen (max. 100)', perm: P.MANAGE_MESSAGES },
  { usage: '/slowmode <sekunden>', desc: 'Slowmode für diesen Channel (0 = aus)', perm: P.MANAGE_CHANNELS },
  { usage: '/role create <name> [#farbe]', desc: 'Rolle erstellen', perm: P.MANAGE_ROLES },
  { usage: '/role delete <name>', desc: 'Rolle löschen', perm: P.MANAGE_ROLES },
  { usage: '/role rename <name> <neu>', desc: 'Rolle umbenennen', perm: P.MANAGE_ROLES },
  { usage: '/role color <name> <#farbe>', desc: 'Farbe ändern', perm: P.MANAGE_ROLES },
  { usage: '/role perms <name|everyone> <rechte>', desc: 'Rechte setzen: ban,timeout … oder +ban -ban, all, none', perm: P.MANAGE_ROLES },
  { usage: '/role give @nick <rolle>', desc: 'Rolle geben', perm: P.MANAGE_ROLES },
  { usage: '/role take @nick <rolle>', desc: 'Rolle wegnehmen', perm: P.MANAGE_ROLES },
  { usage: '/role position <name> <zahl>', desc: 'Rang ändern (höher = mächtiger)', perm: P.MANAGE_ROLES },
  { usage: '/tracker #SPIELERTAG', desc: 'Brawl-Stars-Spieler hier tracken', perm: P.TRACKER },
  { usage: '/deletetracker #SPIELERTAG', desc: 'Brawl-Stars-Tracker entfernen', perm: P.TRACKER },
  { usage: '/trackers', desc: 'Alle Brawl-Stars-Tracker anzeigen' },
];

// Discord-ID -> anonymer Schlüssel (ohne APP_SECRET nicht umkehrbar)
const userKey = (discordId) => crypto.createHmac('sha256', CFG.secret).update('user:' + discordId).digest('hex');
const allowedKeys = new Set(CFG.allowedIds.map(userKey));
const ownerKeys = new Set(CFG.adminIds.map(userKey));
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ===========================================================================
// Datenbank
// ===========================================================================
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = new DatabaseSync(path.join(CFG.dataDir, 'chat.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE,
    nick TEXT NOT NULL UNIQUE COLLATE NOCASE, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    via_guild INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, topic TEXT NOT NULL DEFAULT '',
    creator_id INTEGER, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    author_id INTEGER NOT NULL REFERENCES users(id), content TEXT NOT NULL, reply_to INTEGER,
    attachment TEXT, created INTEGER NOT NULL, edited INTEGER);
  CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, id);
  CREATE TABLE IF NOT EXISTS reactions (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE, emoji TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY (message_id, emoji, user_id));
  CREATE TABLE IF NOT EXISTS roles (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    color TEXT NOT NULL DEFAULT '#a855f7', perms INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS user_roles (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE, PRIMARY KEY (user_id, role_id));
  CREATE TABLE IF NOT EXISTS whitelist (key TEXT PRIMARY KEY, added_by INTEGER, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS bans (key TEXT PRIMARY KEY, user_id INTEGER, reason TEXT, by_id INTEGER, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS trackers (
    id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT NOT NULL,
    channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT '', last_battle TEXT NOT NULL DEFAULT '', created_by INTEGER, created INTEGER NOT NULL,
    UNIQUE (tag, channel_id));
`);
// Spalten für ältere Datenbanken nachrüsten
for (const sql of [
  'ALTER TABLE users ADD COLUMN timeout_until INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE channels ADD COLUMN slowmode INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE users ADD COLUMN avatar TEXT',
  'ALTER TABLE messages ADD COLUMN embed TEXT',
]) {
  try { db.exec(sql); } catch { /* existiert schon */ }
}

const Q = {
  userByKey: db.prepare('SELECT id, key, nick, timeout_until, avatar FROM users WHERE key = ?'),
  userById: db.prepare('SELECT id, key, nick, timeout_until, avatar FROM users WHERE id = ?'),
  userByNick: db.prepare('SELECT id, key, nick, timeout_until, avatar FROM users WHERE nick = ?'),
  insertUser: db.prepare('INSERT INTO users (key, nick, created) VALUES (?, ?, ?)'),
  setNick: db.prepare('UPDATE users SET nick = ? WHERE id = ?'),
  setTimeout: db.prepare('UPDATE users SET timeout_until = ? WHERE id = ?'),
  setAvatar: db.prepare('UPDATE users SET avatar = ? WHERE id = ?'),
  allAvatars: db.prepare('SELECT avatar FROM users WHERE avatar IS NOT NULL'),
  allUsers: db.prepare('SELECT id, key, nick, timeout_until, avatar FROM users ORDER BY nick COLLATE NOCASE'),

  insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, via_guild, expires) VALUES (?, ?, ?, ?)'),
  getSession: db.prepare('SELECT token_hash, user_id, via_guild, expires FROM sessions WHERE token_hash = ?'),
  delSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  delUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
  delExpiredSessions: db.prepare('DELETE FROM sessions WHERE expires < ?'),

  channelCount: db.prepare('SELECT COUNT(*) AS n FROM channels'),
  allChannels: db.prepare(`SELECT c.id, c.name, c.topic, c.creator_id, c.slowmode,
      (SELECT MAX(id) FROM messages m WHERE m.channel_id = c.id) AS last_id FROM channels c ORDER BY c.id`),
  channelById: db.prepare('SELECT id, name, topic, creator_id, slowmode FROM channels WHERE id = ?'),
  channelByName: db.prepare('SELECT id FROM channels WHERE name = ?'),
  insertChannel: db.prepare('INSERT INTO channels (name, topic, creator_id, created) VALUES (?, ?, ?, ?)'),
  updateChannel: db.prepare('UPDATE channels SET name = ?, topic = ? WHERE id = ?'),
  setSlowmode: db.prepare('UPDATE channels SET slowmode = ? WHERE id = ?'),
  deleteChannel: db.prepare('DELETE FROM channels WHERE id = ?'),
  channelAttachments: db.prepare('SELECT attachment FROM messages WHERE channel_id = ? AND attachment IS NOT NULL'),

  insertEmbed: db.prepare('INSERT INTO messages (channel_id, author_id, content, embed, created) VALUES (?, ?, ?, ?, ?)'),
  allTrackers: db.prepare('SELECT t.*, c.name AS channel_name FROM trackers t JOIN channels c ON c.id = t.channel_id ORDER BY t.id'),
  trackerCount: db.prepare('SELECT COUNT(*) AS n FROM trackers'),
  trackerByTagChannel: db.prepare('SELECT * FROM trackers WHERE tag = ? AND channel_id = ?'),
  trackersByTag: db.prepare('SELECT * FROM trackers WHERE tag = ?'),
  insertTracker: db.prepare('INSERT INTO trackers (tag, channel_id, name, last_battle, created_by, created) VALUES (?, ?, ?, ?, ?, ?)'),
  setTrackerState: db.prepare('UPDATE trackers SET name = ?, last_battle = ? WHERE id = ?'),
  deleteTracker: db.prepare('DELETE FROM trackers WHERE id = ?'),
  insertMessage: db.prepare('INSERT INTO messages (channel_id, author_id, content, reply_to, attachment, created) VALUES (?, ?, ?, ?, ?, ?)'),
  messageById: db.prepare('SELECT * FROM messages WHERE id = ?'),
  historyBefore: db.prepare('SELECT * FROM messages WHERE channel_id = ? AND id < ? ORDER BY id DESC LIMIT ?'),
  lastMessages: db.prepare('SELECT id, attachment FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT ?'),
  editMessage: db.prepare('UPDATE messages SET content = ?, edited = ? WHERE id = ?'),
  deleteMessage: db.prepare('DELETE FROM messages WHERE id = ?'),
  replyPreview: db.prepare('SELECT id, author_id, substr(content, 1, 120) AS content, attachment FROM messages WHERE id = ?'),
  allAttachments: db.prepare('SELECT attachment FROM messages WHERE attachment IS NOT NULL'),

  reactionsForRange: db.prepare(`SELECT r.message_id, r.emoji, r.user_id FROM reactions r JOIN messages m ON m.id = r.message_id
    WHERE m.channel_id = ? AND m.id BETWEEN ? AND ?`),
  hasReaction: db.prepare('SELECT 1 AS x FROM reactions WHERE message_id = ? AND emoji = ? AND user_id = ?'),
  addReaction: db.prepare('INSERT INTO reactions (message_id, emoji, user_id) VALUES (?, ?, ?)'),
  delReaction: db.prepare('DELETE FROM reactions WHERE message_id = ? AND emoji = ? AND user_id = ?'),

  allRoles: db.prepare('SELECT id, name, color, perms, position FROM roles ORDER BY position DESC, id'),
  roleByName: db.prepare('SELECT id, name, color, perms, position FROM roles WHERE name = ?'),
  insertRole: db.prepare('INSERT INTO roles (name, color, perms, position, created) VALUES (?, ?, 0, 1, ?)'),
  shiftRoles: db.prepare('UPDATE roles SET position = position + 1'),
  updateRole: db.prepare('UPDATE roles SET name = ?, color = ?, perms = ?, position = ? WHERE id = ?'),
  deleteRole: db.prepare('DELETE FROM roles WHERE id = ?'),
  rolesOfUser: db.prepare('SELECT r.id, r.perms, r.position FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?'),
  allUserRoles: db.prepare('SELECT user_id, role_id FROM user_roles'),
  giveRole: db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)'),
  takeRole: db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ?'),

  allWhitelist: db.prepare('SELECT key FROM whitelist'),
  addWhitelist: db.prepare('INSERT OR IGNORE INTO whitelist (key, added_by, created) VALUES (?, ?, ?)'),
  delWhitelist: db.prepare('DELETE FROM whitelist WHERE key = ?'),
  allBans: db.prepare('SELECT b.key, b.reason, b.created, u.nick FROM bans b LEFT JOIN users u ON u.id = b.user_id ORDER BY b.created DESC'),
  addBan: db.prepare('INSERT OR REPLACE INTO bans (key, user_id, reason, by_id, created) VALUES (?, ?, ?, ?, ?)'),
  delBan: db.prepare('DELETE FROM bans WHERE key = ?'),

  getSetting: db.prepare('SELECT v FROM settings WHERE k = ?'),
  setSetting: db.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'),
};

function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

const whitelistKeys = new Set(Q.allWhitelist.all().map((r) => r.key));
const bannedKeys = new Set(Q.allBans.all().map((r) => r.key));
let everyonePerms = Number(Q.getSetting.get('everyone_perms')?.v ?? DEFAULT_EVERYONE);

if (Q.channelCount.get().n === 0) {
  for (const name of CFG.defaultChannels.length ? CFG.defaultChannels : ['allgemein', 'memes', 'zocken']) {
    const n = normalizeChannelName(name);
    if (n && !Q.channelByName.get(n)) Q.insertChannel.run(n, '', null, Date.now());
  }
}

// ===========================================================================
// Rate-Limits (wie bei Discord) – nur im Arbeitsspeicher
// ===========================================================================
class Limiter {
  constructor(limit, windowMs) { this.limit = limit; this.windowMs = windowMs; this.hits = new Map(); }
  take(key) {
    const now = Date.now();
    const arr = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs);
    if (arr.length >= this.limit) { this.hits.set(key, arr); return this.windowMs - (now - arr[0]); }
    arr.push(now);
    this.hits.set(key, arr);
    return 0;
  }
  sweep() {
    const now = Date.now();
    for (const [k, arr] of this.hits) if (!arr.length || now - arr[arr.length - 1] >= this.windowMs) this.hits.delete(k);
  }
}
const LIMITS = {
  message: new Limiter(5, 5_000),
  everyone: new Limiter(1, 5 * 60_000),
  edit: new Limiter(5, 5_000),
  del: new Limiter(5, 5_000),
  react: new Limiter(10, 5_000),
  typing: new Limiter(1, 2_000),
  history: new Limiter(15, 5_000),
  channel: new Limiter(3, 60_000),
  nick: new Limiter(2, 60_000),
  avatar: new Limiter(3, 60_000),
  command: new Limiter(8, 10_000),
  upload: new Limiter(5, 60_000),
  screenshot: new Limiter(1, 20_000),
  tracker: new Limiter(5, 60_000),
  login: new Limiter(10, 60_000),
  wsConnect: new Limiter(15, 60_000),
  wsFlood: new Limiter(50, 10_000),
};
setInterval(() => Object.values(LIMITS).forEach((l) => l.sweep()), 60_000).unref();
const slowmodeLast = new Map(); // "user:channel" -> Zeit

// ===========================================================================
// Hilfsfunktionen
// ===========================================================================
function normalizeChannelName(name) {
  if (typeof name !== 'string') return null;
  const n = name.toLowerCase().trim().replace(/\s+/g, '-').replace(/[^a-z0-9äöüß_-]/g, '')
    .replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
  return n.length ? n : null;
}
const NICK_RE = /^[\p{L}\p{N}_.-]{2,32}$/u;
const ROLE_RE = /^[\p{L}\p{N}_.-]{1,24}$/u;
const RESERVED = new Set(['everyone', 'here', 'system', 'admin', 'owner']);
const validNick = (n) => typeof n === 'string' && NICK_RE.test(n) && !RESERVED.has(n.toLowerCase());
const ROLE_COLORS = ['#a855f7', '#ec4899', '#f59e0b', '#22c55e', '#3b82f6', '#ef4444', '#14b8a6', '#eab308'];

function cleanText(s, max) {
  if (typeof s !== 'string') return null;
  const t = s.replace(/[\u0000-\u0008\u000B-\u001F\u007F‪-‮⁦-⁩]/g, '').trim();
  return t.length > max ? null : t;
}
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch {} }
  }
  return out;
}
const cookie = (name, value, maxAgeSec) =>
  `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${SECURE ? '; Secure' : ''}`;
function clientIp(req) {
  if (CFG.trustProxy && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket.remoteAddress || '?';
}
function timingSafeEq(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function fmtDuration(ms) {
  const m = Math.ceil(ms / 60_000);
  if (m < 60) return `${m} Min.`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} Std.` : `${Math.round(h / 24)} Tage`;
}
function parseDuration(s) {
  const m = /^(\d{1,5})\s*(s|sek|m|min|h|std|d|t|w)?$/i.exec(s || '');
  if (!m) return null;
  const mult = { s: 1e3, sek: 1e3, m: 6e4, min: 6e4, h: 36e5, std: 36e5, d: 864e5, t: 864e5, w: 6048e5 }[(m[2] || 'm').toLowerCase()];
  const ms = Number(m[1]) * mult;
  return ms > 0 && ms <= 28 * DAY ? ms : null;
}

const CSP = [
  "default-src 'self'", "img-src 'self' data: blob:", "media-src 'self' blob:", "style-src 'self'",
  "script-src 'self'", `connect-src 'self' ${PUBLIC_ORIGIN.replace(/^http/, 'ws')}`,
  "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'",
].join('; ');
const baseHeaders = (extra = {}) => ({
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': CSP, 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', ...extra,
});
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
  res.end(`<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<title>${escapeHtml(CFG.appName)}</title><link rel="stylesheet" href="/static/style.css"></head>
<body class="center-page"><main class="card"><h1 class="info-title">${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>
<a class="btn btn-discord" href="/">Zurück</a></main></body></html>`);
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
};
function serveFile(res, file, cacheControl = 'no-cache') {
  fs.readFile(file, (err, data) => {
    if (err) return infoPage(res, 404, 'Nicht gefunden', 'Diese Seite gibt es nicht.');
    res.writeHead(200, baseHeaders({ 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': cacheControl }));
    res.end(data);
  });
}
// Uploads mit Range-Support (nötig für Videos, v. a. auf iPhone)
function serveUpload(req, res, name) {
  const file = path.join(UPLOAD_DIR, name);
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return infoPage(res, 404, 'Nicht gefunden', '');
    const headers = baseHeaders({
      'Content-Type': MIME[path.extname(name)] || 'application/octet-stream',
      'Cache-Control': 'private, max-age=604800, immutable', 'Accept-Ranges': 'bytes', 'Content-Disposition': 'inline',
    });
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (!range) {
      res.writeHead(200, { ...headers, 'Content-Length': st.size });
      return fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
    }
    let start; let end;
    if (range[1] === '') { start = Math.max(0, st.size - Number(range[2] || 0)); end = st.size - 1; }
    else { start = Number(range[1]); end = range[2] === '' ? st.size - 1 : Math.min(Number(range[2]), st.size - 1); }
    if (!(start <= end) || start >= st.size) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
  });
}
const sameOrigin = (req) => req.headers.origin === PUBLIC_ORIGIN;

// ===========================================================================
// Zugang, Sessions, Rechte
// ===========================================================================
function isAllowedKey(key) {
  if (ownerKeys.has(key)) return true;
  if (bannedKeys.has(key)) return false;
  return allowedKeys.has(key) || whitelistKeys.has(key);
}
function sessionFromHash(tokenHash) {
  const s = Q.getSession.get(tokenHash);
  if (!s) return null;
  const u = s.expires >= Date.now() ? Q.userById.get(s.user_id) : null;
  const ok = u && !(bannedKeys.has(u.key) && !ownerKeys.has(u.key)) && (s.via_guild || isAllowedKey(u.key));
  if (!ok) { Q.delSession.run(tokenHash); return null; }
  return { tokenHash, userId: u.id };
}
function getSession(req) {
  const tok = parseCookies(req).sid;
  return tok && tok.length < 200 ? sessionFromHash(sha256(tok)) : null;
}
setInterval(() => Q.delExpiredSessions.run(Date.now()), 60 * 60_000).unref();

/** Aktueller Stand eines Nutzers inkl. Rechte */
function actor(userId) {
  const u = Q.userById.get(userId);
  if (!u) return null;
  const owner = ownerKeys.has(u.key);
  let perms = everyonePerms;
  let top = 0;
  for (const r of Q.rolesOfUser.all(userId)) { perms |= r.perms; top = Math.max(top, r.position); }
  if (owner || perms & P.ADMIN) perms = ALL_PERMS;
  return { id: u.id, nick: u.nick, key: u.key, owner, perms, top: owner ? 1e9 : top, timeoutUntil: u.timeout_until || 0 };
}
const can = (a, p) => (a.perms & p) === p;
const canModerate = (a, t) => a.id !== t.id && !t.owner && (a.owner || a.top > t.top);
const canManageRole = (a, r) => can(a, P.MANAGE_ROLES) && (a.owner || r.position < a.top);

function randomNick() {
  for (let i = 0; i < 20; i++) {
    const nick = 'anon-' + crypto.randomBytes(2).toString('hex');
    if (!Q.userByNick.get(nick)) return nick;
  }
  return 'anon-' + crypto.randomBytes(4).toString('hex');
}

// ===========================================================================
// Discord-Login
// ===========================================================================
async function discordFetch(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); } finally { clearTimeout(t); }
}
function handleLogin(req, res) {
  const wait = LIMITS.login.take(clientIp(req));
  if (wait) return infoPage(res, 429, 'Langsam', `Zu viele Login-Versuche. Warte ${Math.ceil(wait / 1000)} Sekunden.`);
  const state = crypto.randomBytes(24).toString('base64url');
  const url = 'https://discord.com/oauth2/authorize?' + new URLSearchParams({
    client_id: CFG.clientId, redirect_uri: REDIRECT_URI, response_type: 'code',
    scope: CFG.guildId ? 'identify guilds.members.read' : 'identify', state, prompt: 'none',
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
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: CFG.clientId, client_secret: CFG.clientSecret }),
    });
    if (!tokRes.ok) throw new Error('token ' + tokRes.status);
    accessToken = (await tokRes.json()).access_token;
    const auth = { Authorization: 'Bearer ' + accessToken };
    const meRes = await discordFetch(DISCORD_API + '/users/@me', { headers: auth });
    if (!meRes.ok) throw new Error('me ' + meRes.status);
    const discordId = String((await meRes.json()).id || '');
    if (!/^\d{5,25}$/.test(discordId)) throw new Error('bad id');

    const key = userKey(discordId);
    res.setHeader('Set-Cookie', clearState);
    if (bannedKeys.has(key) && !ownerKeys.has(key)) return infoPage(res, 403, 'Gebannt', 'Du wurdest von diesem Server gebannt.');
    let viaGuild = false;
    let allowed = isAllowedKey(key);
    if (!allowed && CFG.guildId) {
      const mRes = await discordFetch(`${DISCORD_API}/users/@me/guilds/${CFG.guildId}/member`, { headers: auth });
      if (mRes.ok) {
        const roles = (await mRes.json()).roles;
        if (!CFG.roleId || (Array.isArray(roles) && roles.includes(CFG.roleId))) { allowed = true; viaGuild = true; }
      }
    }
    if (!allowed) return infoPage(res, 403, 'Kein Zugang', 'Dieser Account ist nicht freigeschaltet.');

    let user = Q.userByKey.get(key);
    if (!user) { Q.insertUser.run(key, randomNick(), Date.now()); user = Q.userByKey.get(key); }
    const token = crypto.randomBytes(32).toString('base64url');
    const ttl = viaGuild ? 7 * DAY : 30 * DAY;
    Q.insertSession.run(sha256(token), user.id, viaGuild ? 1 : 0, Date.now() + ttl);
    res.setHeader('Set-Cookie', [clearState, cookie('sid', token, Math.floor(ttl / 1000))]);
    redirect(res, '/');
  } catch (err) {
    console.error('Login-Fehler:', err.message);
    res.setHeader('Set-Cookie', clearState);
    infoPage(res, 502, 'Login fehlgeschlagen', 'Discord hat nicht richtig geantwortet. Bitte nochmal versuchen.');
  } finally {
    if (accessToken) {
      discordFetch(DISCORD_API + '/oauth2/token/revoke', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: accessToken, token_type_hint: 'access_token', client_id: CFG.clientId, client_secret: CFG.clientSecret }),
      }).catch(() => {});
    }
  }
}

// ===========================================================================
// Uploads: Bilder + Videos. Metadaten (GPS usw.) werden entfernt.
// ===========================================================================
const pendingUploads = new Map(); // id -> { userId, ts }
const UPLOAD_NAME_RE = /^[a-f0-9]{32}\.(png|jpg|gif|webp|mp4|webm)$/;

function detectMedia(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return { ext: 'png', video: false };
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', video: false };
  const g = buf.toString('latin1', 0, 6);
  if (g === 'GIF87a' || g === 'GIF89a') return { ext: 'gif', video: false };
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return { ext: 'webp', video: false };
  if (buf.length > 12 && buf.toString('latin1', 4, 8) === 'ftyp') return { ext: 'mp4', video: true };
  if (buf.length > 4 && buf.readUInt32BE(0) === 0x1a45dfa3) return { ext: 'webm', video: true };
  return null;
}
function stripJpeg(buf) {
  const out = [buf.subarray(0, 2)];
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) throw new Error('jpeg');
    let m = buf[i + 1];
    while (m === 0xff && i + 2 < buf.length) { i++; m = buf[i + 1]; }
    if (m === 0xda) { out.push(buf.subarray(i)); return Buffer.concat(out); }
    if (m === 0xd9) { out.push(buf.subarray(i, i + 2)); return Buffer.concat(out); }
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { out.push(buf.subarray(i, i + 2)); i += 2; continue; }
    if (i + 4 > buf.length) throw new Error('jpeg');
    const end = i + 2 + buf.readUInt16BE(i + 2);
    if (end > buf.length || end < i + 4) throw new Error('jpeg');
    if (!(m === 0xfe || (m >= 0xe1 && m <= 0xef && m !== 0xe2 && m !== 0xee))) out.push(buf.subarray(i, end));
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
      if (type === 'VP8X' && c.length > 8) c[8] &= ~0x0c;
      chunks.push(c);
    }
    i = end;
  }
  const body = Buffer.concat(chunks);
  const hdr = Buffer.alloc(12);
  hdr.write('RIFF', 0, 'latin1'); hdr.writeUInt32LE(body.length + 4, 4); hdr.write('WEBP', 8, 'latin1');
  return Buffer.concat([hdr, body]);
}
// MP4/MOV: Metadaten-Boxen (udta/meta/uuid – dort steht z. B. der GPS-Ort) werden durch
// gleich große leere "free"-Boxen ersetzt. Dadurch verschiebt sich nichts und das Video bleibt abspielbar.
function scrubMp4File(file) {
  const fd = fs.openSync(file, 'r+');
  try {
    const hdrBuf = Buffer.alloc(16);
    const zero = Buffer.alloc(1024 * 1024);
    const walk = (start, end, inMoov, depth) => {
      let i = start;
      while (i + 8 <= end) {
        fs.readSync(fd, hdrBuf, 0, 16, i);
        let size = hdrBuf.readUInt32BE(0);
        const type = hdrBuf.toString('latin1', 4, 8);
        let hdr = 8;
        if (size === 1) {
          if (i + 16 > end) throw new Error('mp4');
          const big = hdrBuf.readBigUInt64BE(8);
          if (big > BigInt(end - i)) throw new Error('mp4');
          size = Number(big); hdr = 16;
        } else if (size === 0) size = end - i;
        if (size < hdr || i + size > end) throw new Error('mp4');
        if ((type === 'moov' || type === 'trak') && depth < 4) walk(i + hdr, i + size, true, depth + 1);
        else if (type === 'udta' || type === 'meta' || type === 'uuid' || (inMoov && type === 'XMP_')) {
          fs.writeSync(fd, Buffer.from('free', 'latin1'), 0, 4, i + 4);
          for (let p = i + hdr; p < i + size; p += zero.length) fs.writeSync(fd, zero, 0, Math.min(zero.length, i + size - p), p);
        }
        i += size;
      }
    };
    walk(0, fs.fstatSync(fd).size, false, 0);
  } finally { fs.closeSync(fd); }
}

// Upload wird direkt auf die Platte gestreamt (auch 500-MB-Videos brauchen kaum RAM)
function handleUpload(req, res, a) {
  if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Ungültige Herkunft' });
  if (!can(a, P.UPLOAD)) return sendJson(res, 403, { error: 'Du darfst keine Dateien senden' });
  if (a.timeoutUntil > Date.now()) return sendJson(res, 403, { error: 'Du bist im Timeout' });
  const wait = LIMITS.upload.take(a.id);
  if (wait) return sendJson(res, 429, { error: `Zu viele Uploads – warte ${Math.ceil(wait / 1000)} s` });
  if (Number(req.headers['content-length'] || 0) > MAX_BODY) return sendJson(res, 413, { error: `Max. ${CFG.maxVideoMb} MB` });
  const tmp = path.join(UPLOAD_DIR, 'tmp-' + crypto.randomBytes(12).toString('hex'));
  const out = fs.createWriteStream(tmp);
  let head = Buffer.alloc(0);
  let size = 0;
  let failed = false;
  const fail = (status, error) => {
    if (failed) return;
    failed = true;
    out.destroy();
    fs.unlink(tmp, () => {});
    if (!res.headersSent) sendJson(res, status, { error });
    req.resume();
  };
  out.on('error', () => fail(500, 'Speichern fehlgeschlagen'));
  out.on('drain', () => req.resume());
  req.on('data', (c) => {
    if (failed) return;
    size += c.length;
    if (head.length < 16) head = Buffer.concat([head, c.subarray(0, 16)]);
    if (size > MAX_BODY) return fail(413, `Max. ${CFG.maxVideoMb} MB`);
    if (head.length >= 16) {
      const k = detectMedia(head);
      if (!k) return fail(415, 'Nur PNG, JPG, GIF, WEBP, MP4 oder WEBM');
      if (!k.video && size > MAX_IMAGE) return fail(413, `Bilder max. ${CFG.maxUploadMb} MB`);
    }
    if (!out.write(c)) req.pause();
  });
  req.on('aborted', () => fail(400, 'Upload abgebrochen'));
  req.on('error', () => fail(400, 'Upload abgebrochen'));
  req.on('end', () => {
    if (failed) return;
    out.end(() => {
      if (failed) return;
      try {
        const kind = detectMedia(head);
        if (!kind) return fail(415, 'Nur PNG, JPG, GIF, WEBP, MP4 oder WEBM');
        const id = crypto.randomBytes(16).toString('hex') + '.' + kind.ext;
        const dest = path.join(UPLOAD_DIR, id);
        if (kind.video) {
          if (kind.ext === 'mp4') scrubMp4File(tmp);
          fs.renameSync(tmp, dest);
        } else {
          let buf = fs.readFileSync(tmp);
          if (kind.ext === 'jpg') buf = stripJpeg(buf);
          else if (kind.ext === 'png') buf = stripPng(buf);
          else if (kind.ext === 'webp') buf = stripWebp(buf);
          fs.writeFileSync(dest, buf);
          fs.unlinkSync(tmp);
        }
        pendingUploads.set(id, { userId: a.id, ts: Date.now() });
        sendJson(res, 200, { id });
      } catch {
        fail(400, 'Datei ist kaputt oder ungültig');
      }
    });
  });
}
const removeUpload = (name) => { if (name && UPLOAD_NAME_RE.test(name)) fs.unlink(path.join(UPLOAD_DIR, name), () => {}); };
function cleanupUploads() {
  const used = new Set([...Q.allAttachments.all().map((r) => r.attachment), ...Q.allAvatars.all().map((r) => r.avatar)]);
  const cutoff = Date.now() - 60 * 60_000;
  for (const [id, u] of pendingUploads) if (u.ts < cutoff) pendingUploads.delete(id);
  for (const name of fs.readdirSync(UPLOAD_DIR)) {
    if (used.has(name) || pendingUploads.has(name)) continue;
    try { if (fs.statSync(path.join(UPLOAD_DIR, name)).mtimeMs < cutoff) fs.unlinkSync(path.join(UPLOAD_DIR, name)); } catch {}
  }
}
cleanupUploads();
setInterval(cleanupUploads, 60 * 60_000).unref();

// ===========================================================================
// HTTP
// ===========================================================================
const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, PUBLIC_ORIGIN); } catch { res.writeHead(400); return res.end(); }
  const p = url.pathname;
  try {
    if (req.method === 'GET' && p === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
    if (req.method === 'GET' && p === '/') return serveFile(res, path.join(PUBLIC_DIR, getSession(req) ? 'app.html' : 'login.html'));
    if (req.method === 'GET' && p.startsWith('/static/')) {
      const name = p.slice(8);
      if (!STATIC_FILES.has(name)) return infoPage(res, 404, 'Nicht gefunden', '');
      return serveFile(res, path.join(PUBLIC_DIR, name));
    }
    if (req.method === 'GET' && p === '/login') return handleLogin(req, res);
    if (req.method === 'GET' && p === '/callback') return await handleCallback(req, res, url);
    if (req.method === 'POST' && p === '/logout') {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Ungültige Herkunft' });
      const s = getSession(req);
      if (s) { Q.delSession.run(s.tokenHash); kickSession(s.tokenHash); }
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie('sid', '', 0) });
    }
    const session = getSession(req);
    if (req.method === 'GET' && p === '/api/me') {
      if (!session) return sendJson(res, 401, { error: 'Nicht eingeloggt' });
      const a = actor(session.userId);
      return sendJson(res, 200, { id: a.id, nick: a.nick, owner: a.owner });
    }
    if (req.method === 'POST' && p === '/api/upload') {
      if (!session) return sendJson(res, 401, { error: 'Nicht eingeloggt' });
      return handleUpload(req, res, actor(session.userId));
    }
    if (req.method === 'GET' && p.startsWith('/uploads/')) {
      if (!session) return infoPage(res, 401, 'Nicht eingeloggt', 'Bitte zuerst einloggen.');
      const name = p.slice(9);
      if (!UPLOAD_NAME_RE.test(name)) return infoPage(res, 404, 'Nicht gefunden', '');
      return serveUpload(req, res, name);
    }
    infoPage(res, 404, 'Nicht gefunden', 'Diese Seite gibt es nicht.');
  } catch (err) {
    console.error('HTTP-Fehler:', err.message);
    if (!res.headersSent) infoPage(res, 500, 'Fehler', 'Interner Fehler.');
  }
});

// Große Uploads dürfen lange dauern (Standard wären 5 Minuten)
server.requestTimeout = 2 * 60 * 60_000;
server.timeout = 0;

// ===========================================================================
// WebSocket
// ===========================================================================
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const online = new Map(); // userId -> Set<ws>

server.on('upgrade', (req, socket, head) => {
  const reject = (code, text) => { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
  let p;
  try { p = new URL(req.url, PUBLIC_ORIGIN).pathname; } catch { return reject(400, 'Bad Request'); }
  if (p !== '/ws') return reject(404, 'Not Found');
  if (!sameOrigin(req)) return reject(403, 'Forbidden');
  const session = getSession(req);
  if (!session) return reject(401, 'Unauthorized');
  if (LIMITS.wsConnect.take(session.userId)) return reject(429, 'Too Many Requests');
  wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, session));
});

const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
function broadcast(obj) {
  const data = JSON.stringify(obj);
  for (const ws of wss.clients) if (ws.readyState === 1 && ws.session) ws.send(data);
}
const notice = (ws, text, kind = 'info', channel = null) => send(ws, { op: 'notice', text, kind, channel });
const announce = (text, channel = null, kind = 'mod') => broadcast({ op: 'notice', text, kind, channel });
const err = (ws, message) => send(ws, { op: 'error', message });

function kickSession(tokenHash) {
  for (const ws of wss.clients) if (ws.session && ws.session.tokenHash === tokenHash) ws.close(4001, 'logout');
}
function kickUser(uid, code, reason) {
  for (const ws of wss.clients) if (ws.session && ws.session.userId === uid) ws.close(code, reason);
}

function userRolesMap() {
  const m = new Map();
  for (const r of Q.allUserRoles.all()) (m.get(r.user_id) || m.set(r.user_id, []).get(r.user_id)).push(r.role_id);
  return m;
}
function publicUser(u, rolesMap) {
  return {
    id: u.id, nick: u.nick, bot: BOT_KEYS.has(u.key), online: online.has(u.id) || BOT_KEYS.has(u.key), owner: ownerKeys.has(u.key), banned: bannedKeys.has(u.key) && !ownerKeys.has(u.key),
    roles: rolesMap ? rolesMap.get(u.id) || [] : Q.rolesOfUser.all(u.id).map((r) => r.id),
    timeout_until: u.timeout_until > Date.now() ? u.timeout_until : 0,
    avatar: u.avatar || null,
  };
}
const pushUser = (uid) => { const u = Q.userById.get(uid); if (u) broadcast({ op: 'user_update', user: publicUser(u) }); };
const pushRoles = () => broadcast({ op: 'roles', roles: Q.allRoles.all(), everyonePerms });

function groupReactions(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.message_id)) map.set(r.message_id, {});
    (map.get(r.message_id)[r.emoji] ||= []).push(r.user_id);
  }
  return map;
}
const safeJson = (t) => { try { return JSON.parse(t); } catch { return null; } };
function serializeMessage(row, reactions) {
  let reply = null;
  if (row.reply_to) {
    const r = Q.replyPreview.get(row.reply_to);
    reply = r ? { id: r.id, author_id: r.author_id, content: r.content, attachment: !!r.attachment } : { id: row.reply_to, deleted: true };
  }
  return {
    id: row.id, channel_id: row.channel_id, author_id: row.author_id, content: row.content, reply_to: row.reply_to,
    reply, attachment: row.attachment, created: row.created, edited: row.edited, reactions: reactions || {},
    embed: row.embed ? safeJson(row.embed) : null,
  };
}

function onConnection(ws, session) {
  ws.session = session;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const uid = session.userId;
  const firstConn = !online.has(uid);
  if (firstConn) online.set(uid, new Set());
  online.get(uid).add(ws);

  const a = actor(uid);
  const rolesMap = userRolesMap();
  send(ws, {
    op: 'ready',
    appName: CFG.appName,
    me: { id: a.id, nick: a.nick, owner: a.owner },
    channels: Q.allChannels.all(),
    users: Q.allUsers.all().map((u) => publicUser(u, rolesMap)),
    roles: Q.allRoles.all(),
    everyonePerms,
    perms: PERM_INFO,
    allPerms: ALL_PERMS,
    commands: COMMANDS,
    reactions: REACTIONS,
    maxUploadMb: CFG.maxUploadMb,
    maxVideoMb: CFG.maxVideoMb,
  });
  if (firstConn) pushUser(uid);

  ws.on('message', (raw) => {
    if (LIMITS.wsFlood.take(ws)) return ws.close(4008, 'Zu viele Pakete');
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg !== 'object' || typeof msg.op !== 'string') return;
    const fresh = sessionFromHash(session.tokenHash);
    if (!fresh) return ws.close(4001, 'Session abgelaufen');
    const me = actor(fresh.userId);
    if (!me) return ws.close(4001, 'Session abgelaufen');
    try { handleOp(ws, me, msg); } catch (e) {
      console.error('WS-Fehler:', e.message);
      err(ws, 'Interner Fehler');
    }
  });
  ws.on('close', () => {
    const set = online.get(uid);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) { online.delete(uid); pushUser(uid); }
  });
  ws.on('error', () => {});
}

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
  if (wait) { send(ws, { op: 'error', message: `${what} – warte ${Math.ceil(wait / 1000)} s`, retry_after: wait }); return true; }
  return false;
}
const toInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
function timedOut(ws, a) {
  if (a.timeoutUntil > Date.now()) { err(ws, `Du bist im Timeout – noch ${fmtDuration(a.timeoutUntil - Date.now())}`); return true; }
  return false;
}

function handleOp(ws, a, msg) {
  const uid = a.id;
  switch (msg.op) {
    case 'history': {
      const channelId = toInt(msg.channel);
      if (!channelId || !Q.channelById.get(channelId)) return err(ws, 'Channel existiert nicht');
      if (limited(ws, LIMITS.history, uid, 'Zu schnell')) return;
      const rows = Q.historyBefore.all(channelId, toInt(msg.before) || Number.MAX_SAFE_INTEGER, 50).reverse();
      const reactions = rows.length ? groupReactions(Q.reactionsForRange.all(channelId, rows[0].id, rows[rows.length - 1].id)) : new Map();
      return send(ws, { op: 'history', channel: channelId, before: toInt(msg.before), done: rows.length < 50, messages: rows.map((r) => serializeMessage(r, reactions.get(r.id))) });
    }

    case 'send': {
      const ch = Q.channelById.get(toInt(msg.channel) || 0);
      if (!ch) return err(ws, 'Channel existiert nicht');
      if (timedOut(ws, a)) return;
      const content = cleanText(msg.content ?? '', 2000);
      if (content === null) return err(ws, 'Nachricht zu lang (max. 2000 Zeichen)');
      let attachment = null;
      if (msg.attachment != null) {
        const up = typeof msg.attachment === 'string' && pendingUploads.get(msg.attachment);
        if (!up || up.userId !== uid) return err(ws, 'Datei nicht gefunden – nochmal hochladen');
        attachment = msg.attachment;
      }
      if (!content && !attachment) return;
      let replyTo = null;
      if (msg.reply_to != null) {
        const t = Q.messageById.get(toInt(msg.reply_to) || 0);
        if (t && t.channel_id === ch.id) replyTo = t.id;
      }
      const bypass = can(a, P.MANAGE_MESSAGES) || can(a, P.MANAGE_CHANNELS);
      const smKey = uid + ':' + ch.id;
      if (ch.slowmode > 0 && !bypass) {
        const left = (slowmodeLast.get(smKey) || 0) + ch.slowmode * 1000 - Date.now();
        if (left > 0) return err(ws, `Slowmode – warte ${Math.ceil(left / 1000)} s`);
      }
      if (limited(ws, LIMITS.message, uid, 'Du schreibst zu schnell')) return;
      if (/@(everyone|here)\b/i.test(content)) {
        if (!can(a, P.MENTION_EVERYONE)) return err(ws, 'Du darfst @everyone/@here nicht benutzen');
        if (!can(a, P.ADMIN) && limited(ws, LIMITS.everyone, uid, '@everyone/@here geht nur alle 5 Minuten')) return;
      }
      if (attachment) pendingUploads.delete(attachment);
      if (ch.slowmode > 0) slowmodeLast.set(smKey, Date.now());
      const info = Q.insertMessage.run(ch.id, uid, content, replyTo, attachment, Date.now());
      return broadcast({ op: 'message', message: serializeMessage(Q.messageById.get(Number(info.lastInsertRowid))) });
    }

    case 'edit': {
      const row = Q.messageById.get(toInt(msg.id) || 0);
      if (!row) return err(ws, 'Nachricht nicht gefunden');
      if (row.author_id !== uid) return err(ws, 'Nur eigene Nachrichten bearbeiten');
      if (timedOut(ws, a)) return;
      const content = cleanText(msg.content ?? '', 2000);
      if (content === null) return err(ws, 'Nachricht zu lang (max. 2000 Zeichen)');
      if (!content && !row.attachment) return err(ws, 'Leere Nachricht – lösch sie lieber');
      if (content === row.content) return;
      if (limited(ws, LIMITS.edit, uid, 'Zu schnell')) return;
      if (/@(everyone|here)\b/i.test(content) && !/@(everyone|here)\b/i.test(row.content)) {
        if (!can(a, P.MENTION_EVERYONE)) return err(ws, 'Du darfst @everyone/@here nicht benutzen');
        if (!can(a, P.ADMIN) && limited(ws, LIMITS.everyone, uid, '@everyone/@here geht nur alle 5 Minuten')) return;
      }
      const now = Date.now();
      Q.editMessage.run(content, now, row.id);
      return broadcast({ op: 'message_update', message: { id: row.id, channel_id: row.channel_id, content, edited: now } });
    }

    case 'delete': {
      const row = Q.messageById.get(toInt(msg.id) || 0);
      if (!row) return;
      if (row.author_id !== uid && !can(a, P.MANAGE_MESSAGES)) return err(ws, 'Nur eigene Nachrichten löschen');
      if (limited(ws, LIMITS.del, uid, 'Zu schnell')) return;
      Q.deleteMessage.run(row.id);
      removeUpload(row.attachment);
      return broadcast({ op: 'message_delete', id: row.id, channel_id: row.channel_id });
    }

    case 'react': {
      const row = Q.messageById.get(toInt(msg.id) || 0);
      if (!row) return;
      if (!REACTIONS.includes(msg.emoji)) return err(ws, 'Unbekannte Reaktion');
      if (timedOut(ws, a)) return;
      if (limited(ws, LIMITS.react, uid, 'Zu schnell')) return;
      const has = Q.hasReaction.get(row.id, msg.emoji, uid);
      if (has) Q.delReaction.run(row.id, msg.emoji, uid); else Q.addReaction.run(row.id, msg.emoji, uid);
      return broadcast({ op: 'reaction', message_id: row.id, channel_id: row.channel_id, emoji: msg.emoji, user_id: uid, added: !has });
    }

    case 'typing': {
      const channelId = toInt(msg.channel);
      if (!channelId || a.timeoutUntil > Date.now() || LIMITS.typing.take(uid)) return;
      return broadcast({ op: 'typing', channel: channelId, user_id: uid });
    }

    case 'screenshot': {
      if (LIMITS.screenshot.take(uid)) return;
      return announce(`📸 ${a.nick} hat versucht, einen Screenshot zu machen`, null, 'warn');
    }

    case 'channel_create': {
      if (!can(a, P.CREATE_CHANNELS) && !can(a, P.MANAGE_CHANNELS)) return err(ws, 'Du darfst keine Channels erstellen');
      if (timedOut(ws, a)) return;
      const name = normalizeChannelName(msg.name);
      if (!name) return err(ws, 'Ungültiger Channel-Name');
      const topic = cleanText(msg.topic ?? '', 200);
      if (topic === null) return err(ws, 'Beschreibung zu lang (max. 200)');
      if (Q.channelCount.get().n >= 100) return err(ws, 'Maximal 100 Channels');
      if (Q.channelByName.get(name)) return err(ws, 'Den Channel gibt es schon');
      if (limited(ws, LIMITS.channel, uid, 'Zu viele Channel-Änderungen')) return;
      const info = Q.insertChannel.run(name, topic, uid, Date.now());
      return broadcast({ op: 'channel_create', channel: { ...Q.channelById.get(Number(info.lastInsertRowid)), last_id: null } });
    }

    case 'channel_update': {
      const ch = Q.channelById.get(toInt(msg.id) || 0);
      if (!ch) return err(ws, 'Channel existiert nicht');
      if (ch.creator_id !== uid && !can(a, P.MANAGE_CHANNELS)) return err(ws, 'Nur der Ersteller oder jemand mit Channel-Rechten darf das');
      const name = msg.name != null ? normalizeChannelName(msg.name) : ch.name;
      if (!name) return err(ws, 'Ungültiger Channel-Name');
      const topic = msg.topic != null ? cleanText(msg.topic, 200) : ch.topic;
      if (topic === null) return err(ws, 'Beschreibung zu lang (max. 200)');
      const dupe = Q.channelByName.get(name);
      if (dupe && dupe.id !== ch.id) return err(ws, 'Den Channel gibt es schon');
      if (limited(ws, LIMITS.channel, uid, 'Zu viele Channel-Änderungen')) return;
      Q.updateChannel.run(name, topic, ch.id);
      return broadcast({ op: 'channel_update', channel: { ...ch, name, topic } });
    }

    case 'channel_delete': {
      const ch = Q.channelById.get(toInt(msg.id) || 0);
      if (!ch) return;
      if (ch.creator_id !== uid && !can(a, P.MANAGE_CHANNELS)) return err(ws, 'Nur der Ersteller oder jemand mit Channel-Rechten darf das');
      if (Q.channelCount.get().n <= 1) return err(ws, 'Der letzte Channel kann nicht gelöscht werden');
      if (limited(ws, LIMITS.channel, uid, 'Zu viele Channel-Änderungen')) return;
      const files = Q.channelAttachments.all(ch.id).map((r) => r.attachment);
      Q.deleteChannel.run(ch.id);
      files.forEach(removeUpload);
      return broadcast({ op: 'channel_delete', id: ch.id });
    }

    case 'nick': return changeNick(ws, a, msg.nick);

    case 'avatar': {
      const u = Q.userById.get(uid);
      let id = null;
      if (msg.id != null) {
        const up = typeof msg.id === 'string' && pendingUploads.get(msg.id);
        if (!up || up.userId !== uid || !/\.(png|jpg|gif|webp)$/.test(msg.id)) return err(ws, 'Bild nicht gefunden – nochmal auswählen');
        id = msg.id;
      }
      if (limited(ws, LIMITS.avatar, uid, 'Profilbild nur 3x pro Minute ändern')) return;
      if (id) pendingUploads.delete(id);
      Q.setAvatar.run(id, uid);
      if (u.avatar && u.avatar !== id) removeUpload(u.avatar);
      return pushUser(uid);
    }

    case 'command': {
      const text = cleanText(msg.text ?? '', 500);
      if (!text || text[0] !== '/') return;
      if (limited(ws, LIMITS.command, uid, 'Zu viele Befehle')) return;
      return runCommand(ws, a, text, toInt(msg.channel));
    }
    default:
  }
}

function changeNick(ws, a, raw) {
  const nick = typeof raw === 'string' ? raw.trim() : '';
  if (!validNick(nick)) return err(ws, 'Nickname: 2–32 Zeichen, nur Buchstaben, Zahlen, _ . -');
  const taken = Q.userByNick.get(nick);
  if (taken && taken.id !== a.id) return err(ws, 'Nickname ist schon vergeben');
  if (limited(ws, LIMITS.nick, a.id, 'Nickname nur 2x pro Minute ändern')) return;
  Q.setNick.run(nick, a.id);
  pushUser(a.id);
}

// ===========================================================================
// Befehle
// ===========================================================================
function findTarget(token) {
  if (!token) return null;
  const u = Q.userByNick.get(token.replace(/^@/, ''));
  return u ? actor(u.id) : null;
}
function parsePerms(spec, current) {
  const parts = spec.toLowerCase().split(/[,\s]+/).filter(Boolean);
  if (!parts.length) return null;
  if (parts.length === 1 && parts[0] === 'none') return 0;
  if (parts.length === 1 && parts[0] === 'all') return ALL_PERMS;
  const bit = (n) => PERM_INFO.find((p) => p[0] === n)?.[1];
  const relative = parts.every((x) => x[0] === '+' || x[0] === '-');
  let perms = relative ? current : 0;
  for (const x of parts) {
    const name = relative ? x.slice(1) : x;
    const b = bit(name);
    if (b === undefined) return { unknown: name };
    if (relative && x[0] === '-') perms &= ~b; else perms |= b;
  }
  return perms;
}
const permNames = (perms) => (perms & P.ADMIN ? 'admin (alles)' : PERM_INFO.filter((p) => perms & p[1]).map((p) => p[0]).join(', ') || 'keine');

function runCommand(ws, a, text, channelId) {
  const parts = text.slice(1).trim().split(/\s+/);
  const cmd = (parts.shift() || '').toLowerCase();
  const need = (perm) => { if (can(a, perm)) return true; err(ws, 'Dafür fehlen dir die Rechte'); return false; };
  const info = (t, kind = 'info') => notice(ws, t, kind, channelId);

  switch (cmd) {
    case 'help': case 'hilfe': {
      const lines = COMMANDS.filter((c) => !c.perm || can(a, c.perm)).map((c) => `${c.usage} — ${c.desc}`);
      return info('Befehle:\n' + lines.join('\n'));
    }
    case 'nick': return changeNick(ws, a, parts.join(' '));
    case 'perms': return info('Rechte-Namen:\n' + PERM_INFO.map((p) => `${p[0]} — ${p[2]}`).join('\n'));
    case 'roles': return info(roleListText());

    case 'timeout': case 'mute': {
      if (!need(P.TIMEOUT)) return;
      const t = findTarget(parts[0]);
      if (!t) return err(ws, 'Nutzer nicht gefunden – /timeout @nick 10m [grund]');
      const ms = parseDuration(parts[1]);
      if (!ms) return err(ws, 'Dauer ungültig – z. B. 30s, 10m, 2h, 1d (max. 28 Tage)');
      if (!canModerate(a, t)) return err(ws, 'Du kannst diese Person nicht moderieren');
      Q.setTimeout.run(Date.now() + ms, t.id);
      pushUser(t.id);
      const reason = parts.slice(2).join(' ').slice(0, 200);
      return announce(`🔇 ${t.nick} ist für ${fmtDuration(ms)} im Timeout${reason ? ' – ' + reason : ''}`, channelId);
    }
    case 'untimeout': case 'unmute': {
      if (!need(P.TIMEOUT)) return;
      const t = findTarget(parts[0]);
      if (!t) return err(ws, 'Nutzer nicht gefunden');
      if (!canModerate(a, t)) return err(ws, 'Du kannst diese Person nicht moderieren');
      Q.setTimeout.run(0, t.id);
      pushUser(t.id);
      return announce(`🔊 ${t.nick} ist nicht mehr im Timeout`, channelId);
    }

    case 'ban': {
      if (!need(P.BAN)) return;
      const t = findTarget(parts[0]);
      if (!t) return err(ws, 'Nutzer nicht gefunden – /ban @nick [grund]');
      if (!canModerate(a, t)) return err(ws, 'Du kannst diese Person nicht bannen');
      const reason = parts.slice(1).join(' ').slice(0, 200);
      Q.addBan.run(t.key, t.id, reason, a.id, Date.now());
      bannedKeys.add(t.key);
      Q.delUserSessions.run(t.id);
      kickUser(t.id, 4003, 'gebannt');
      pushUser(t.id);
      return announce(`🔨 ${t.nick} wurde gebannt${reason ? ' – ' + reason : ''}`, channelId);
    }
    case 'unban': {
      if (!need(P.BAN)) return;
      const u = Q.userByNick.get((parts[0] || '').replace(/^@/, ''));
      if (!u || !bannedKeys.has(u.key)) return err(ws, 'Diese Person ist nicht gebannt – siehe /bans');
      Q.delBan.run(u.key);
      bannedKeys.delete(u.key);
      pushUser(u.id);
      return announce(`✅ ${u.nick} wurde entbannt`, channelId);
    }
    case 'bans': {
      if (!need(P.BAN)) return;
      const rows = Q.allBans.all();
      return info(rows.length ? 'Gebannt:\n' + rows.map((r) => `${r.nick || '(unbekannt)'}${r.reason ? ' – ' + r.reason : ''}`).join('\n') : 'Niemand ist gebannt.');
    }

    case 'whitelist': {
      if (!need(P.WHITELIST)) return;
      if (!parts[0]) return info(`${whitelistKeys.size} IDs per /whitelist freigeschaltet, ${allowedKeys.size} über die Railway-Variable.`);
      if (!/^\d{5,25}$/.test(parts[0])) return err(ws, 'Das ist keine Discord-ID – /whitelist 123456789012345678');
      const key = userKey(parts[0]);
      if (allowedKeys.has(key) || whitelistKeys.has(key) || ownerKeys.has(key)) return info('Diese ID ist schon freigeschaltet.');
      Q.addWhitelist.run(key, a.id, Date.now());
      whitelistKeys.add(key);
      return info(bannedKeys.has(key) ? '✅ Freigeschaltet – aber die Person ist gebannt (erst /unban).' : '✅ ID freigeschaltet. Die Person kann sich jetzt einloggen.', 'success');
    }
    case 'unwhitelist': {
      if (!need(P.WHITELIST)) return;
      if (!/^\d{5,25}$/.test(parts[0] || '')) return err(ws, 'Das ist keine Discord-ID – /unwhitelist 123456789012345678');
      const key = userKey(parts[0]);
      if (ownerKeys.has(key)) return err(ws, 'Owner kann man nicht entfernen');
      if (!whitelistKeys.has(key)) return err(ws, allowedKeys.has(key) ? 'Diese ID steht in der Railway-Variable ALLOWED_DISCORD_IDS – dort entfernen.' : 'Diese ID ist nicht auf der Whitelist.');
      Q.delWhitelist.run(key);
      whitelistKeys.delete(key);
      const u = Q.userByKey.get(key);
      if (u && !isAllowedKey(key)) { Q.delUserSessions.run(u.id); kickUser(u.id, 4001, 'entfernt'); }
      return info('✅ ID von der Whitelist entfernt' + (u ? ` (${u.nick} wurde rausgeworfen).` : '.'), 'success');
    }

    case 'purge': case 'clear': {
      if (!need(P.MANAGE_MESSAGES)) return;
      const ch = Q.channelById.get(channelId || 0);
      if (!ch) return err(ws, 'Kein Channel');
      const n = Number(parts[0]);
      if (!Number.isInteger(n) || n < 1 || n > 100) return err(ws, '/purge <1–100>');
      const rows = Q.lastMessages.all(ch.id, n);
      tx(() => rows.forEach((r) => Q.deleteMessage.run(r.id)));
      rows.forEach((r) => removeUpload(r.attachment));
      broadcast({ op: 'messages_purged', channel_id: ch.id, ids: rows.map((r) => r.id) });
      return announce(`🧹 ${a.nick} hat ${rows.length} Nachrichten gelöscht`, ch.id);
    }
    case 'slowmode': {
      if (!need(P.MANAGE_CHANNELS)) return;
      const ch = Q.channelById.get(channelId || 0);
      const sec = Number(parts[0]);
      if (!ch || !Number.isInteger(sec) || sec < 0 || sec > 21600) return err(ws, '/slowmode <0–21600 Sekunden>');
      Q.setSlowmode.run(sec, ch.id);
      broadcast({ op: 'channel_update', channel: { ...ch, slowmode: sec } });
      return announce(sec ? `🐢 Slowmode: ${sec} s` : '🐇 Slowmode aus', ch.id);
    }

    case 'role': case 'rolle': return roleCommand(ws, a, parts, info, channelId);

    case 'tracker': case 'track': {
      if (!need(P.TRACKER)) return;
      if (!CFG.bsKey) return err(ws, 'Tracker ist noch nicht eingerichtet: BRAWLSTARS_API_KEY fehlt in Railway');
      const tag = normTag(parts[0]);
      if (!tag) return err(ws, 'So geht\'s: /tracker #9CRJP0YGC');
      const ch = Q.channelById.get(channelId || 0);
      if (!ch) return err(ws, 'Kein Channel');
      if (Q.trackerByTagChannel.get(tag, ch.id)) return err(ws, `#${tag} wird hier schon getrackt`);
      if (Q.trackerCount.get().n >= 30) return err(ws, 'Maximal 30 Tracker');
      if (limited(ws, LIMITS.tracker, a.id, 'Zu viele Tracker-Befehle')) return;
      info(`🔎 Suche #${tag} …`);
      addTracker(tag, ch.id, a.id).then(
        (name) => info(`✅ ${name} (#${tag}) wird jetzt in #${ch.name} getrackt. Neue Matches erscheinen automatisch.`, 'success'),
        (e) => err(ws, e.message),
      );
      return;
    }
    case 'deletetracker': case 'deletedtracker': case 'untrack': case 'removetracker': {
      if (!need(P.TRACKER)) return;
      const tag = normTag(parts[0]);
      if (!tag) return err(ws, 'So geht\'s: /deletetracker #9CRJP0YGC');
      const here = Q.trackerByTagChannel.get(tag, channelId || 0);
      const rows = here ? [here] : Q.trackersByTag.all(tag);
      if (!rows.length) return err(ws, `#${tag} wird nicht getrackt – /trackers zeigt alle`);
      rows.forEach((r) => Q.deleteTracker.run(r.id));
      return info(`🗑 Tracker für ${rows[0].name || ''} (#${tag}) entfernt`, 'success');
    }
    case 'trackers': {
      const rows = Q.allTrackers.all();
      if (!rows.length) return info('Keine Tracker. Neu: /tracker #SPIELERTAG');
      return info('Brawl-Stars-Tracker:\n' + rows.map((r) => `${r.name || '?'} (#${r.tag}) → #${r.channel_name}`).join('\n'));
    }
    default:
      return err(ws, `Unbekannter Befehl /${cmd} – /help zeigt alle`);
  }
}

function roleListText() {
  const roles = Q.allRoles.all();
  const lines = roles.map((r) => `${r.position}. ${r.name} (${r.color}) — ${permNames(r.perms)}`);
  lines.push(`@everyone — ${permNames(everyonePerms)}`);
  return 'Rollen (höher = mächtiger):\n' + lines.join('\n');
}

function roleCommand(ws, a, parts, info, channelId) {
  const sub = (parts.shift() || 'list').toLowerCase();
  if (sub === 'list') return info(roleListText());
  if (!can(a, P.MANAGE_ROLES)) return err(ws, 'Dafür fehlen dir die Rechte');
  const getRole = (name) => {
    const r = name && Q.roleByName.get(name.replace(/^@/, ''));
    if (!r) { err(ws, `Rolle "${name || ''}" gibt es nicht – /roles`); return null; }
    if (!canManageRole(a, r)) { err(ws, 'Diese Rolle steht über dir'); return null; }
    return r;
  };
  const save = (r) => { Q.updateRole.run(r.name, r.color, r.perms, r.position, r.id); pushRoles(); };

  switch (sub) {
    case 'create': {
      const name = parts[0];
      if (!name || !ROLE_RE.test(name) || RESERVED.has(name.toLowerCase())) return err(ws, 'Name: 1–24 Zeichen, keine Leerzeichen – /role create Mod #ff0000');
      if (Q.roleByName.get(name)) return err(ws, 'Die Rolle gibt es schon');
      if (Q.allRoles.all().length >= 50) return err(ws, 'Maximal 50 Rollen');
      const color = /^#[0-9a-f]{6}$/i.test(parts[1] || '') ? parts[1].toLowerCase() : ROLE_COLORS[Math.floor(Math.random() * ROLE_COLORS.length)];
      tx(() => { Q.shiftRoles.run(); Q.insertRole.run(name, color, Date.now()); });
      pushRoles();
      return info(`✅ Rolle ${name} erstellt. Rechte: /role perms ${name} ban,timeout … · Vergeben: /role give @nick ${name}`, 'success');
    }
    case 'delete': {
      const r = getRole(parts[0]); if (!r) return;
      const holders = Q.allUserRoles.all().filter((x) => x.role_id === r.id).map((x) => x.user_id);
      Q.deleteRole.run(r.id);
      pushRoles();
      holders.forEach(pushUser);
      return info(`🗑 Rolle ${r.name} gelöscht`, 'success');
    }
    case 'rename': {
      const r = getRole(parts[0]); if (!r) return;
      const name = parts[1];
      if (!name || !ROLE_RE.test(name) || RESERVED.has(name.toLowerCase())) return err(ws, '/role rename <name> <neuer-name>');
      const dupe = Q.roleByName.get(name);
      if (dupe && dupe.id !== r.id) return err(ws, 'Die Rolle gibt es schon');
      save({ ...r, name });
      return info(`✅ ${r.name} heißt jetzt ${name}`, 'success');
    }
    case 'color': case 'farbe': {
      const r = getRole(parts[0]); if (!r) return;
      if (!/^#[0-9a-f]{6}$/i.test(parts[1] || '')) return err(ws, 'Farbe als Hex, z. B. #ff0000');
      save({ ...r, color: parts[1].toLowerCase() });
      return info(`🎨 Farbe von ${r.name} geändert`, 'success');
    }
    case 'perms': case 'rechte': {
      const isEveryone = (parts[0] || '').replace(/^@/, '').toLowerCase() === 'everyone';
      const r = isEveryone ? null : getRole(parts[0]);
      if (!isEveryone && !r) return;
      const spec = parts.slice(1).join(' ');
      if (!spec) return info(`${isEveryone ? '@everyone' : r.name}: ${permNames(isEveryone ? everyonePerms : r.perms)}\nÄndern: /role perms ${isEveryone ? 'everyone' : r.name} ban,timeout · +ban · -ban · all · none`);
      const perms = parsePerms(spec, isEveryone ? everyonePerms : r.perms);
      if (perms === null) return err(ws, 'Keine Rechte angegeben');
      if (typeof perms === 'object') return err(ws, `Unbekanntes Recht "${perms.unknown}" – /perms zeigt alle`);
      if (!a.owner && perms & ~a.perms) return err(ws, 'Du kannst keine Rechte vergeben, die du selbst nicht hast');
      if (isEveryone) {
        everyonePerms = perms;
        Q.setSetting.run('everyone_perms', String(perms));
        pushRoles();
      } else save({ ...r, perms });
      return info(`✅ ${isEveryone ? '@everyone' : r.name}: ${permNames(perms)}`, 'success');
    }
    case 'give': case 'take': {
      const t = findTarget(parts[0]);
      if (!t) return err(ws, `Nutzer nicht gefunden – /role ${sub} @nick <rolle>`);
      const r = getRole(parts[1]); if (!r) return;
      if (t.id !== a.id && !canModerate(a, t)) return err(ws, 'Du kannst diese Person nicht verwalten');
      if (sub === 'give') Q.giveRole.run(t.id, r.id); else Q.takeRole.run(t.id, r.id);
      pushUser(t.id);
      return announce(sub === 'give' ? `🎖 ${t.nick} hat jetzt die Rolle ${r.name}` : `${t.nick} hat die Rolle ${r.name} nicht mehr`, channelId);
    }
    case 'position': case 'rang': {
      const r = getRole(parts[0]); if (!r) return;
      const pos = Number(parts[1]);
      if (!Number.isInteger(pos) || pos < 1 || pos > 1000) return err(ws, '/role position <name> <1–1000>');
      if (!a.owner && pos >= a.top) return err(ws, 'So hoch darfst du die Rolle nicht setzen');
      save({ ...r, position: pos });
      return info(`✅ ${r.name} hat jetzt Rang ${pos}`, 'success');
    }
    default:
      return err(ws, 'Unbekannt – /role create|delete|rename|color|perms|give|take|position|list');
  }
}

// ===========================================================================
// Brawl-Stars-Tracker
// ===========================================================================
const BOT_KEYS = new Set(['bot:brawl']);
let trackerBotId = null;
function ensureTrackerBot() {
  let u = Q.userByKey.get('bot:brawl');
  if (!u) {
    const nick = Q.userByNick.get('BS-Tracker') ? 'BS-Tracker-' + crypto.randomBytes(2).toString('hex') : 'BS-Tracker';
    Q.insertUser.run('bot:brawl', nick, Date.now());
    u = Q.userByKey.get('bot:brawl');
  }
  trackerBotId = u.id;
}
ensureTrackerBot();

function normTag(raw) {
  const t = String(raw || '').toUpperCase().replace(/^#/, '').replace(/O/g, '0');
  return /^[0289PYLQGRJCUV]{3,14}$/.test(t) ? t : null;
}
async function bsFetch(pathname) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const r = await fetch(CFG.bsApi + pathname, { headers: { Authorization: 'Bearer ' + CFG.bsKey, Accept: 'application/json' }, signal: ctrl.signal });
    let data = null;
    try { data = await r.json(); } catch {}
    return { status: r.status, data };
  } finally { clearTimeout(timer); }
}
function bsError(status) {
  if (status === 404) return 'Spieler nicht gefunden – Tag prüfen';
  if (status === 403) return 'Brawl-Stars-API lehnt den Key ab (falscher Key oder falsche IP – siehe README)';
  if (status === 429) return 'Brawl-Stars-API: zu viele Anfragen, gleich nochmal';
  if (status === 503) return 'Brawl Stars hat gerade Wartungspause';
  return 'Brawl-Stars-API nicht erreichbar (' + status + ')';
}
const parseBattleTime = (t) => {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(t || '');
  return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : Date.now();
};
const prettyMode = (m) => String(m || 'Unbekannt').replace(/([a-z])([A-Z0-9])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());
const clip = (v, n = 40) => String(v ?? '').slice(0, n);

function battleEmbed(item, tag, fallbackName) {
  const b = item.battle || {};
  const ev = item.event || {};
  const mapP = (p) => {
    const br = p.brawler || (Array.isArray(p.brawlers) ? p.brawlers[0] : null) || {};
    return { name: clip(p.name, 30), tag: clip(p.tag, 16), brawler: clip(br.name, 24), brawlerId: Number.isInteger(br.id) ? br.id : null, trophies: br.trophies ?? null, power: br.power ?? null,
      me: String(p.tag || '').replace('#', '') === tag, star: !!(b.starPlayer && b.starPlayer.tag === p.tag) };
  };
  let groups = [];
  if (Array.isArray(b.teams)) groups = b.teams.slice(0, 12).map((team, i) => ({ label: `TEAM ${i + 1}`, players: (team || []).slice(0, 5).map(mapP) }));
  else if (Array.isArray(b.players)) groups = [{ label: 'SPIELER', players: b.players.slice(0, 12).map(mapP) }];
  const me = groups.flatMap((g) => g.players).find((p) => p.me);
  const rank = Number.isInteger(b.rank) ? b.rank : null;
  const result = ['victory', 'defeat', 'draw'].includes(b.result) ? b.result : null;
  const trophyChange = Number.isFinite(b.trophyChange) ? b.trophyChange : null;
  let headline = rank != null ? `RANK ${rank}` : result === 'victory' ? 'SIEG' : result === 'defeat' ? 'NIEDERLAGE' : result === 'draw' ? 'UNENTSCHIEDEN' : 'MATCH';
  if (trophyChange != null) headline += ` · ${trophyChange > 0 ? '+' : ''}${trophyChange}`;
  return {
    type: 'brawl', tag, name: me ? me.name : clip(fallbackName, 30), headline, rank, result, trophyChange,
    mode: prettyMode(ev.mode || b.mode), map: clip(ev.map, 40), duration: Number.isFinite(b.duration) ? b.duration : null,
    battleType: clip(b.type, 20), time: parseBattleTime(item.battleTime), groups,
  };
}
function postBattle(channelId, embed) {
  if (!trackerBotId || !Q.channelById.get(channelId)) return;
  const text = `${embed.name} · ${embed.headline}${embed.trophyChange != null ? '🏆' : ''} · ${embed.mode}${embed.map ? ' · ' + embed.map : ''}`;
  const info = Q.insertEmbed.run(channelId, trackerBotId, text, JSON.stringify(embed), Date.now());
  const row = Q.messageById.get(Number(info.lastInsertRowid));
  broadcast({ op: 'message', message: serializeMessage(row) });
}
async function addTracker(tag, channelId, byId) {
  const pl = await bsFetch('/players/%23' + tag);
  if (pl.status !== 200 || !pl.data) throw new Error(bsError(pl.status));
  const name = clip(pl.data.name, 30) || '#' + tag;
  const log = await bsFetch('/players/%23' + tag + '/battlelog');
  const items = log.status === 200 && Array.isArray(log.data?.items) ? log.data.items : [];
  if (Q.trackerByTagChannel.get(tag, channelId)) throw new Error(`#${tag} wird hier schon getrackt`);
  Q.insertTracker.run(tag, channelId, name, items[0]?.battleTime || '', byId, Date.now());
  if (items[0]) postBattle(channelId, battleEmbed(items[0], tag, name)); // letztes Match sofort als Vorschau
  return name;
}
let trackerBusy = false;
let trackerWarned = 0;
async function pollTrackers() {
  if (!CFG.bsKey || trackerBusy) return;
  trackerBusy = true;
  try {
    const rows = Q.allTrackers.all();
    const tags = [...new Set(rows.map((r) => r.tag))];
    for (const tag of tags) {
      let res;
      try { res = await bsFetch('/players/%23' + tag + '/battlelog'); } catch { continue; }
      if (res.status !== 200 || !Array.isArray(res.data?.items)) {
        if (Date.now() - trackerWarned > 30 * 60_000) { trackerWarned = Date.now(); console.error('Tracker:', bsError(res.status)); }
        continue;
      }
      const items = res.data.items;
      for (const t of Q.trackersByTag.all(tag)) {
        const fresh = items.filter((it) => it.battleTime && it.battleTime > t.last_battle).reverse().slice(-5);
        if (!fresh.length) continue;
        Q.setTrackerState.run(t.name, fresh[fresh.length - 1].battleTime, t.id);
        if (!t.last_battle) continue; // erster Lauf: nur merken
        for (const it of fresh) postBattle(t.channel_id, battleEmbed(it, tag, t.name));
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  } catch (e) {
    console.error('Tracker-Fehler:', e.message);
  } finally { trackerBusy = false; }
}
setInterval(pollTrackers, CFG.bsInterval * 1000).unref();

// Tracker für den normalen Discord-Server (/denkotracker, /tokiotracker) – startet nur mit DISCORD_BOT_TOKEN
if (env('DISCORD_BOT_TOKEN')) {
  require('./discord-tracker.js')({
    db, bsFetch, bsError, battleEmbed, normTag,
    hasApiKey: () => !!CFG.bsKey,
    token: env('DISCORD_BOT_TOKEN'),
    apiBase: env('DISCORD_API_URL', 'https://discord.com/api/v10'),
    iconUrl: env('BRAWLER_ICON_URL', 'https://cdn.brawlify.com/brawlers/emoji/{id}.png'),
    interval: CFG.bsInterval,
    slots: [
      { key: 'denko', label: 'Denko', channel: env('DENKO_CHANNEL_ID', '1580293670492577812') },
      { key: 'tokio', label: 'Tokio', channel: env('TOKIO_CHANNEL_ID', '1580293760439287966') },
    ],
  });
}

// ===========================================================================
server.listen(CFG.port, CFG.host, () => {
  console.log(`${CFG.appName} läuft auf http://${CFG.host}:${CFG.port} (öffentlich: ${CFG.publicUrl})`);
  console.log(`Owner: ${ownerKeys.size}, Whitelist: ${allowedKeys.size} (Variable) + ${whitelistKeys.size} (Befehl), Gebannt: ${bannedKeys.size}`);
});
function shutdown() {
  for (const ws of wss.clients) ws.close(1012, 'Neustart');
  server.close(() => { try { db.close(); } catch {} process.exit(0); });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (e) => console.error('Unerwarteter Fehler:', e && e.stack || e));
process.on('unhandledRejection', (e) => console.error('Unerwarteter Fehler:', e && e.stack || e));
