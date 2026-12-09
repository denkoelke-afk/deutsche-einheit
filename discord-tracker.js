'use strict';
/*
 * Brawl-Stars-Tracker für den normalen Discord-Server.
 * /denkotracker + /tokiotracker (mehrere Spieler), /stopdenkotracker + /stoptokiotracker.
 * Jeder Tracker funktioniert nur in seinem eigenen Channel und postet nur dorthin.
 * Läuft im selben Prozess wie die Website und startet nur, wenn DISCORD_BOT_TOKEN gesetzt ist.
 */
const { WebSocket } = require('ws');

const MAX_PLAYERS = 10;
const COLORS = { win: 0x22c55e, loss: 0xef4444, neutral: 0xffce00, info: 0xdd0000 };

module.exports = function startDiscordTracker(opts) {
  const { db, bsFetch, bsError, battleEmbed, normTag, hasApiKey, token, slots, interval } = opts;
  const API = (opts.apiBase || 'https://discord.com/api/v10').replace(/\/+$/, '');
  const log = (...a) => console.log('[Discord-Tracker]', ...a);

  db.exec(`CREATE TABLE IF NOT EXISTS dc_trackers (
    id INTEGER PRIMARY KEY AUTOINCREMENT, slot TEXT NOT NULL, tag TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '', last_battle TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL,
    UNIQUE (slot, tag))`);
  const Q = {
    all: db.prepare('SELECT * FROM dc_trackers ORDER BY id'),
    bySlot: db.prepare('SELECT * FROM dc_trackers WHERE slot = ? ORDER BY id'),
    get: db.prepare('SELECT * FROM dc_trackers WHERE slot = ? AND tag = ?'),
    add: db.prepare('INSERT INTO dc_trackers (slot, tag, name, last_battle, created) VALUES (?, ?, ?, ?, ?)'),
    setState: db.prepare('UPDATE dc_trackers SET last_battle = ? WHERE id = ?'),
    clear: db.prepare('DELETE FROM dc_trackers WHERE slot = ?'),
  };

  // ------------------------------------------------------------------ REST
  async function rest(method, path, body, retry = true) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15_000);
    try {
      const r = await fetch(API + path, {
        method, signal: ctrl.signal,
        headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (deutsche-einheit, 1.0)' },
        body: body ? JSON.stringify(body) : undefined,
      });
      let data = null;
      try { data = await r.json(); } catch {}
      if (r.status === 429 && retry) {
        await new Promise((res) => setTimeout(res, Math.min(10, Number(data?.retry_after) || 1) * 1000 + 100));
        return rest(method, path, body, false);
      }
      return { status: r.status, data };
    } finally { clearTimeout(t); }
  }

  // ------------------------------------------------------------------ Brawler-Bilder als App-Emojis
  const ICON_URL = (opts.iconUrl || 'https://cdn.brawlify.com/brawlers/emoji/{id}.png');
  const emojis = new Map(); // brawlerId -> '<:b16000000:123>'
  const emojiFail = new Map(); // brawlerId -> Zeitpunkt des letzten Fehlschlags
  async function loadEmojis() {
    if (!appId) return;
    const r = await rest('GET', `/applications/${appId}/emojis`);
    for (const e of r.data?.items || []) {
      const m = /^b(\d+)$/.exec(e.name || '');
      if (m) emojis.set(Number(m[1]), `<:${e.name}:${e.id}>`);
    }
  }
  async function ensureEmoji(id) {
    if (!id || !appId || emojis.has(id)) return;
    if (Date.now() - (emojiFail.get(id) || 0) < 30 * 60_000) return;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 10_000);
      const img = await fetch(ICON_URL.replace('{id}', id), { signal: ctrl.signal }).finally(() => clearTimeout(t));
      const buf = Buffer.from(await img.arrayBuffer());
      if (!img.ok || buf.length > 250_000) throw new Error('Bild ' + img.status);
      const r = await rest('POST', `/applications/${appId}/emojis`, { name: 'b' + id, image: 'data:image/png;base64,' + buf.toString('base64') });
      if (r.status < 300 && r.data?.id) emojis.set(id, `<:b${id}:${r.data.id}>`);
      else { await loadEmojis(); if (!emojis.has(id)) throw new Error('Upload ' + r.status); }
    } catch (e) {
      emojiFail.set(id, Date.now());
      log('Brawler-Bild', id, 'nicht verfügbar:', e.message);
    }
  }

  // ------------------------------------------------------------------ Embeds
  const esc = (s) => String(s ?? '').replace(/([\\*_`~|])/g, '\\$1');
  const brawlerIcon = (id) => (id ? `https://cdn.brawlify.com/brawlers/borderless/${id}.png` : undefined);
  const fmtDur = (s) => (s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '');

  function matchEmbed(e, slot, trackedTags) {
    const tone = e.result === 'victory' || e.trophyChange > 0 || e.rank === 1 ? 'win' : e.result === 'defeat' || e.trophyChange < 0 ? 'loss' : 'neutral';
    const medal = e.rank === 1 ? '🥇' : e.rank === 2 ? '🥈' : e.rank === 3 ? '🥉' : e.rank != null ? '🏅' : e.result === 'victory' ? '✅' : e.result === 'defeat' ? '❌' : '➖';
    const isTracked = (p) => trackedTags.has(String(p.tag || '').replace('#', ''));
    const all = e.groups.flatMap((g) => g.players);
    const me = all.find((p) => p.me) || all.find(isTracked);
    const ranked = e.rank != null && e.groups.length > 2;
    const fields = e.groups.slice(0, 12).map((g, i) => {
      const mine = g.players.some(isTracked);
      const label = (ranked ? `${['🥇', '🥈', '🥉'][i] || '#' + (i + 1)}  ` : '') + (g.label === 'SPIELER' ? 'Spieler' : `Team ${i + 1}`) + (mine ? '  ◂' : '');
      const lines = g.players.map((p) => {
        const name = isTracked(p) ? `**${esc(p.name)}**` : esc(p.name);
        const stats = [p.trophies != null ? `${p.trophies} 🏆` : null, p.power != null ? `⚡${p.power}` : null].filter(Boolean).join('  ');
        const icon = emojis.get(p.brawlerId) || `\`${(p.brawler || '?').toUpperCase()}\``;
        return `${icon}  ${name}${p.star ? ' ⭐' : ''}${stats ? '  ·  ' + stats : ''}`;
      });
      return { name: label, value: lines.join('\n').slice(0, 1024) || '—', inline: e.groups.length === 2 };
    });
    const sub = [`**${esc(e.mode)}**`, e.map ? esc(e.map) : null, e.duration ? `⏱ ${fmtDur(e.duration)}` : null].filter(Boolean).join('  ·  ');
    return {
      color: COLORS[tone],
      author: { name: `${me ? me.name : e.name}  •  #${e.tag}`, icon_url: brawlerIcon(me && me.brawlerId) },
      title: `${medal}  ${e.headline}${e.trophyChange != null ? ' 🏆' : ''}`,
      description: sub,
      fields,
      footer: { text: `${slot.label}-Tracker  •  Deutsche Einheit` },
      timestamp: new Date(e.time).toISOString(),
    };
  }

  function listEmbed(slot, title, extra) {
    const rows = Q.bySlot.all(slot.key);
    const lines = rows.map((r, i) => `\`${String(i + 1).padStart(2, ' ')}\`  **${esc(r.name || '?')}**  ·  \`#${r.tag}\``);
    const emb = {
      color: COLORS.info,
      title,
      description: lines.length ? lines.join('\n') : '*Keine Spieler*',
      footer: { text: `${rows.length}/${MAX_PLAYERS} Spieler  •  Neue Matches erscheinen automatisch in diesem Channel` },
    };
    if (extra && extra.length) emb.fields = [{ name: 'Nicht hinzugefügt', value: extra.join('\n').slice(0, 1024) }];
    return emb;
  }

  // ------------------------------------------------------------------ Slash-Befehle
  const commands = slots.flatMap((s) => [
    {
      name: `${s.key}tracker`, type: 1, description: `Brawl-Stars-Spieler im ${s.label}-Tracker tracken (mehrere möglich)`,
      options: [1, 2, 3, 4, 5, 6].map((n) => ({
        type: 3, name: `spieler${n}`, required: n === 1, max_length: 60,
        description: n === 1 ? 'Spieler-Tag, z. B. #9CRJP0YGC' : 'Weiterer Spieler-Tag (optional)',
      })),
    },
    { name: `stop${s.key}tracker`, type: 1, description: `${s.label}-Tracker stoppen und alle Spieler entfernen` },
  ]);

  let appId = null;
  async function registerCommands() {
    const app = await rest('GET', '/oauth2/applications/@me');
    if (app.status === 401) throw new Error('DISCORD_BOT_TOKEN ist ungültig');
    appId = app.data?.id;
    if (!appId) throw new Error('Bot-Infos nicht abrufbar (' + app.status + ')');
    await loadEmojis().catch(() => {});
    const guilds = new Set();
    for (const s of slots) {
      const ch = await rest('GET', `/channels/${s.channel}`);
      if (ch.status === 200 && ch.data?.guild_id) guilds.add(ch.data.guild_id);
      else log(`Channel ${s.channel} (${s.label}) nicht erreichbar – ist der Bot auf dem Server und darf den Channel sehen?`);
    }
    if (!guilds.size) {
      log('Bot einladen: https://discord.com/oauth2/authorize?client_id=' + appId + '&scope=bot%20applications.commands&permissions=19456');
      const r = await rest('PUT', `/applications/${appId}/commands`, commands);
      log('Befehle global registriert:', r.status);
      return;
    }
    for (const g of guilds) {
      const r = await rest('PUT', `/applications/${appId}/guilds/${g}/commands`, commands);
      log(`Befehle auf Server ${g} registriert:`, r.status === 200 ? 'ok' : r.status);
    }
  }

  const respond = (i, data, type = 4) => rest('POST', `/interactions/${i.id}/${i.token}/callback`, { type, data: { allowed_mentions: { parse: [] }, ...data } });
  const editReply = (i, data) => rest('PATCH', `/webhooks/${appId}/${i.token}/messages/@original`, { allowed_mentions: { parse: [] }, ...data });

  async function onInteraction(i) {
    if (i.type !== 2 || !i.data) return;
    const name = i.data.name;
    const slot = slots.find((s) => name === `${s.key}tracker` || name === `stop${s.key}tracker`);
    if (!slot) return;
    const channel = i.channel_id || i.channel?.id;
    if (channel !== slot.channel) {
      return respond(i, { flags: 64, content: `❌ Der **${slot.label}-Tracker** geht nur in <#${slot.channel}>.` });
    }
    if (name.startsWith('stop')) {
      const n = Q.bySlot.all(slot.key).length;
      Q.clear.run(slot.key);
      return respond(i, { embeds: [{ color: COLORS.loss, title: `🛑  ${slot.label}-Tracker gestoppt`, description: n ? `${n} Spieler entfernt. Mit \`/${slot.key}tracker\` neu starten.` : 'Es wurde niemand getrackt.' }] });
    }
    if (!hasApiKey()) return respond(i, { flags: 64, content: '❌ Brawl-Stars-API-Key fehlt (BRAWLSTARS_API_KEY in Railway).' });

    const raw = (i.data.options || []).map((o) => String(o.value || '')).join(' ');
    const tags = [...new Set(raw.split(/[\s,;]+/).filter(Boolean))];
    await respond(i, {}, 5); // "Bot denkt nach…" – die Abfrage dauert ein paar Sekunden
    const problems = [];
    for (const rawTag of tags.slice(0, 12)) {
      const tag = normTag(rawTag);
      if (!tag) { problems.push(`\`${esc(rawTag).slice(0, 20)}\` – kein gültiger Tag`); continue; }
      if (Q.get.get(slot.key, tag)) { problems.push(`\`#${tag}\` – wird schon getrackt`); continue; }
      if (Q.bySlot.all(slot.key).length >= MAX_PLAYERS) { problems.push(`\`#${tag}\` – maximal ${MAX_PLAYERS} Spieler`); continue; }
      try {
        const pl = await bsFetch('/players/%23' + tag);
        if (pl.status !== 200 || !pl.data) { problems.push(`\`#${tag}\` – ${bsError(pl.status)}`); continue; }
        const lg = await bsFetch('/players/%23' + tag + '/battlelog');
        const newest = lg.status === 200 && Array.isArray(lg.data?.items) && lg.data.items[0] ? lg.data.items[0].battleTime : '';
        Q.add.run(slot.key, tag, String(pl.data.name || '').slice(0, 30), newest, Date.now());
      } catch {
        problems.push(`\`#${tag}\` – Brawl-Stars-API nicht erreichbar`);
      }
    }
    await editReply(i, { embeds: [listEmbed(slot, `✅  ${slot.label}-Tracker aktiv`, problems)] });
  }

  // ------------------------------------------------------------------ Gateway (Verbindung zu Discord)
  let ws = null;
  let hb = null;
  let seq = null;
  let acked = true;
  let backoff = 2000;
  let stopped = false;
  async function connect() {
    if (stopped) return;
    let url = 'wss://gateway.discord.gg';
    try { const g = await rest('GET', '/gateway/bot'); if (g.data?.url) url = g.data.url; } catch {}
    ws = new WebSocket(url.replace(/\/+$/, '') + '/?v=10&encoding=json');
    const send = (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
    ws.on('message', (raw) => {
      let p;
      try { p = JSON.parse(raw.toString()); } catch { return; }
      if (p.s != null) seq = p.s;
      if (p.op === 10) {
        clearInterval(hb);
        acked = true;
        hb = setInterval(() => {
          if (!acked) { ws.terminate(); return; } // Verbindung hängt -> neu verbinden
          acked = false;
          send({ op: 1, d: seq });
        }, p.d.heartbeat_interval);
        send({ op: 2, d: { token, intents: 0, properties: { os: 'linux', browser: 'deutsche-einheit', device: 'deutsche-einheit' } } });
      } else if (p.op === 11) acked = true;
      else if (p.op === 1) send({ op: 1, d: seq });
      else if (p.op === 7 || p.op === 9) ws.close(4000);
      else if (p.op === 0 && p.t === 'READY') { backoff = 2000; log('verbunden als', p.d?.user?.username); }
      else if (p.op === 0 && p.t === 'INTERACTION_CREATE') onInteraction(p.d).catch((e) => log('Fehler:', e.message));
    });
    ws.on('close', (code) => {
      clearInterval(hb);
      if ([4004, 4010, 4011, 4012, 4013, 4014].includes(code)) { log('Discord hat die Verbindung abgelehnt (Code ' + code + ') – Token prüfen'); return; }
      if (stopped) return;
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 60_000);
    });
    ws.on('error', () => {});
  }

  // ------------------------------------------------------------------ Matches abfragen und posten
  const posted = new Map(); // gleiches Match nicht doppelt posten, wenn zwei getrackte Spieler zusammen spielen
  let busy = false;
  async function poll() {
    if (busy || !hasApiKey()) return;
    busy = true;
    try {
      const rows = Q.all.all();
      for (const tag of [...new Set(rows.map((r) => r.tag))]) {
        let res;
        try { res = await bsFetch('/players/%23' + tag + '/battlelog'); } catch { continue; }
        if (res.status !== 200 || !Array.isArray(res.data?.items)) continue;
        for (const row of Q.all.all().filter((r) => r.tag === tag)) {
          const fresh = res.data.items.filter((it) => it.battleTime && it.battleTime > row.last_battle).reverse().slice(-5);
          if (!fresh.length) continue;
          Q.setState.run(fresh[fresh.length - 1].battleTime, row.id);
          if (!row.last_battle) continue;
          const slot = slots.find((s) => s.key === row.slot);
          if (!slot) continue;
          const tracked = new Set(Q.bySlot.all(slot.key).map((r) => r.tag));
          for (const it of fresh) {
            const e = battleEmbed(it, tag, row.name);
            const sig = slot.key + '|' + it.battleTime + '|' + e.groups.flatMap((g) => g.players.map((p) => p.tag)).sort().join(',');
            if (posted.has(sig)) continue;
            posted.set(sig, Date.now());
            for (const pl of e.groups.flatMap((g) => g.players)) await ensureEmoji(pl.brawlerId);
            const r = await rest('POST', `/channels/${slot.channel}/messages`, { embeds: [matchEmbed(e, slot, tracked)], allowed_mentions: { parse: [] } });
            if (r.status >= 300) log('Posten fehlgeschlagen:', r.status, JSON.stringify(r.data || {}).slice(0, 200));
          }
        }
        await new Promise((r) => setTimeout(r, 400));
      }
      const cutoff = Date.now() - 6 * 60 * 60_000;
      for (const [k, t] of posted) if (t < cutoff) posted.delete(k);
    } catch (e) {
      log('Fehler beim Abfragen:', e.message);
    } finally { busy = false; }
  }

  registerCommands()
    .then(() => connect())
    .catch((e) => log('Start fehlgeschlagen:', e.message));
  const timer = setInterval(poll, interval * 1000);
  timer.unref();
  return { poll, stop() { stopped = true; clearInterval(timer); try { ws && ws.close(); } catch {} } };
};
