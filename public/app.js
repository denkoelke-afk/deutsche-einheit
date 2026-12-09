'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const el = {
    messages: $('messages'), input: $('input'), channelList: $('channelList'), members: $('members'),
    typing: $('typing'), popup: $('popup'), picker: $('reactPicker'), toast: $('toast'), pop: $('userPop'),
  };
  const isTouch = matchMedia('(hover: none), (pointer: coarse)').matches;
  const isMobile = () => matchMedia('(max-width: 860px)').matches;

  // ================================================================ Zustand
  const S = {
    me: null, appName: 'Deutsche Einheit',
    channels: new Map(), users: new Map(), roles: [], everyonePerms: 0, permInfo: [], allPerms: 0, commands: [],
    current: null, msgs: new Map(), done: new Map(), notices: new Map(), loadingOlder: false,
    reactions: [], maxUploadMb: 8, maxVideoMb: 500,
    replyTo: null, attachment: null, uploading: false, editing: null, editDraft: '',
    typing: new Map(), unread: new Set(), mentions: new Map(),
    ws: null, retry: 0, lastTypingSent: 0, lastSent: null, noticeSeq: 0,
    popup: { open: false, items: [], sel: 0, mode: null, start: 0 },
  };
  const P = { ADMIN: 1, MANAGE_CHANNELS: 2, MANAGE_MESSAGES: 4, MANAGE_ROLES: 8, BAN: 16, TIMEOUT: 32, WHITELIST: 64, MENTION_EVERYONE: 128, UPLOAD: 256, CREATE_CHANNELS: 512 };
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  };
  let lastRead = store.get('lastRead', {});
  let picking = false; // Dateiauswahl offen

  // ================================================================ Helfer
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const userOf = (id) => S.users.get(id) || { id, nick: 'unbekannt', online: false, roles: [] };
  const roleById = (id) => S.roles.find((r) => r.id === id);
  const isVideo = (name) => /\.(mp4|webm)$/i.test(name || '');
  const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  function topRole(u) {
    let best = null;
    for (const id of u.roles || []) { const r = roleById(id); if (r && (!best || r.position > best.position)) best = r; }
    return best;
  }
  function nickColor(u) {
    if (u.owner) return '#facc15';
    const r = topRole(u);
    return r ? r.color : `hsl(${(u.id * 137) % 360} 75% 74%)`;
  }
  function permsOf(u) {
    if (!u) return 0;
    if (u.owner) return S.allPerms;
    let p = S.everyonePerms;
    for (const id of u.roles || []) { const r = roleById(id); if (r) p |= r.perms; }
    return p & P.ADMIN ? S.allPerms : p;
  }
  const meUser = () => S.users.get(S.me?.id) || S.me;
  const can = (perm) => (permsOf(meUser()) & perm) === perm;
  const timeoutLeft = () => Math.max(0, (meUser()?.timeout_until || 0) - Date.now());

  function avatar(u, size = '', dot = false) {
    const a = h('div', 'avatar ' + size);
    if (u.avatar) {
      const img = h('img', 'avatar-img');
      img.src = '/uploads/' + encodeURIComponent(u.avatar); img.alt = ''; img.draggable = false; img.loading = 'lazy';
      a.append(img);
    } else {
      a.style.background = `linear-gradient(135deg, hsl(${(u.id * 137) % 360} 70% 55%), hsl(${(u.id * 137 + 60) % 360} 70% 40%))`;
      a.textContent = (u.nick[0] || '?').toUpperCase();
    }
    if (dot) a.append(h('span', 'dot' + (u.online ? ' on' : '')));
    return a;
  }
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  function fmtStamp(ts) {
    const d = new Date(ts); const t = new Date(); const y = new Date(); y.setDate(t.getDate() - 1);
    if (d.toDateString() === t.toDateString()) return 'Heute um ' + fmtTime(ts);
    if (d.toDateString() === y.toDateString()) return 'Gestern um ' + fmtTime(ts);
    return d.toLocaleDateString('de-DE') + ' ' + fmtTime(ts);
  }
  let toastTimer;
  function toast(text, kind = 'error') {
    el.toast.textContent = text;
    el.toast.className = 'toast ' + kind;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, 3800);
  }
  function send(obj) {
    if (!S.ws || S.ws.readyState !== 1) { toast('Nicht verbunden – kurz warten'); return false; }
    S.ws.send(JSON.stringify(obj));
    return true;
  }

  // ================================================================ Markdown (erst escapen, dann formatieren)
  const NICK_RE = /@([\p{L}\p{N}_.-]{2,32})/gu;
  function md(src) {
    let s = esc(src);
    const keep = [];
    const hold = (html) => { keep.push(html); return `\u0000${keep.length - 1}\u0000`; };
    s = s.replace(/```(?:[a-z0-9+-]*\n)?([\s\S]*?)```/g, (_, c) => hold(`<pre><code>${c}</code></pre>`));
    s = s.replace(/`([^`\n]+)`/g, (_, c) => hold(`<code>${c}</code>`));
    s = s.replace(/https?:\/\/[^\s<]*[^\s<.,:;'")\]!?]/g, (u) => hold(`<a href="${u}" target="_blank" rel="noopener noreferrer nofollow">${u}</a>`));
    const nicks = new Map([...S.users.values()].map((u) => [u.nick.toLowerCase(), u]));
    s = s.replace(NICK_RE, (all, name) => {
      let n = name; let tail = '';
      while (n.length >= 2) {
        const low = n.toLowerCase();
        if (low === 'everyone' || low === 'here' || nicks.has(low)) {
          const shown = nicks.has(low) ? nicks.get(low).nick : low;
          return hold(`<span class="mention" data-nick="${esc(shown)}">@${esc(shown)}</span>`) + tail;
        }
        if (!/[.\-]$/.test(n)) break;
        tail = n.slice(-1) + tail; n = n.slice(0, -1);
      }
      return all;
    });
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/__(.+?)__/g, '<u>$1</u>')
      .replace(/\*(.+?)\*/g, '<em>$1</em>').replace(/~~(.+?)~~/g, '<s>$1</s>')
      .replace(/\|\|(.+?)\|\|/g, '<span class="spoiler">$1</span>')
      .replace(/^&gt; (.*)$/gm, '<blockquote>$1</blockquote>').replace(/<\/blockquote>\n<blockquote>/g, '\n').replace(/<\/blockquote>\n/g, '</blockquote>');
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[Number(i)]);
  }
  function mentionsMe(m) {
    if (!S.me || m.author_id === S.me.id) return false;
    if (m.reply && m.reply.author_id === S.me.id) return true;
    const c = m.content || '';
    if (/@(everyone|here)(?![\p{L}\p{N}_-])/iu.test(c)) return true;
    return new RegExp('@' + escRe(meUser().nick) + '(?![\\p{L}\\p{N}_-])', 'iu').test(c);
  }

  // ================================================================ Verbindung
  const setConn = (t, ok) => { $('connState').textContent = t; $('connState').classList.toggle('ok', !!ok); };
  function connect() {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
    S.ws = ws;
    setConn('verbinde…');
    ws.onopen = () => { S.retry = 0; setConn('online', true); };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      try { handle(m); } catch (err) { console.error(err); }
    };
    ws.onclose = (e) => {
      setConn('getrennt');
      if (e.code === 4003) return showBlocker('🔨', 'Du wurdest gebannt', 'Du hast keinen Zugang mehr zu diesem Server.');
      if (e.code === 4001) { location.href = '/'; return; }
      const delay = Math.min(20_000, 800 * 2 ** S.retry++) + Math.random() * 500;
      setTimeout(() => {
        fetch('/api/me', { cache: 'no-store' })
          .then((r) => { if (r.status === 401) location.href = '/'; else connect(); })
          .catch(() => connect());
      }, delay);
    };
  }
  function showBlocker(icon, title, text) {
    $('blockerIcon').textContent = icon;
    $('blockerTitle').textContent = title;
    $('blockerText').textContent = text;
    $('blocker').hidden = false;
  }

  // ================================================================ Server-Events
  function handle(m) {
    switch (m.op) {
      case 'ready': {
        Object.assign(S, {
          me: m.me, appName: m.appName || S.appName, reactions: m.reactions || [], maxUploadMb: m.maxUploadMb || 8,
          maxVideoMb: m.maxVideoMb || 500, roles: m.roles || [], everyonePerms: m.everyonePerms || 0,
          permInfo: m.perms || [], allPerms: m.allPerms || 1023, commands: m.commands || [],
        });
        $('appName').textContent = S.appName;
        document.title = S.appName;
        S.users.clear(); m.users.forEach((u) => S.users.set(u.id, u));
        S.channels.clear(); m.channels.forEach((c) => S.channels.set(c.id, c));
        S.msgs.clear(); S.done.clear(); S.unread.clear(); nodeCache.clear();
        for (const c of S.channels.values()) if (c.last_id && c.last_id > (lastRead[c.id] || 0)) S.unread.add(c.id);
        renderMe(); renderMembers(); updateComposerState();
        const saved = store.get('lastChannel', null);
        selectChannel(S.channels.has(S.current) ? S.current : S.channels.has(saved) ? saved : [...S.channels.keys()][0]);
        break;
      }
      case 'history': {
        const list = S.msgs.get(m.channel) || [];
        S.done.set(m.channel, m.done);
        S.loadingOlder = false;
        if (m.before) {
          const box = el.messages; const prevH = box.scrollHeight; const prevTop = box.scrollTop;
          S.msgs.set(m.channel, [...m.messages, ...list]);
          if (m.channel === S.current) { renderMessages(); box.scrollTop = prevTop + (box.scrollHeight - prevH); }
        } else {
          S.msgs.set(m.channel, m.messages);
          if (m.channel === S.current) {
            renderMessages(); scrollBottom(); markRead();
            if (!m.done && m.messages.length && el.messages.scrollHeight <= el.messages.clientHeight) loadOlder();
          }
        }
        break;
      }
      case 'message': onMessage(m.message); break;
      case 'message_update':
        forEachLoaded((x) => {
          if (x.id === m.message.id) { x.content = m.message.content; x.edited = m.message.edited; }
          if (x.reply && x.reply.id === m.message.id) x.reply.content = m.message.content.slice(0, 120);
        });
        if (S.current === m.message.channel_id) renderMessages();
        break;
      case 'message_delete': removeMessages(m.channel_id, [m.id]); break;
      case 'messages_purged': removeMessages(m.channel_id, m.ids); break;
      case 'reaction': {
        const x = (S.msgs.get(m.channel_id) || []).find((y) => y.id === m.message_id);
        if (!x) break;
        const users = (x.reactions[m.emoji] || []).filter((u) => u !== m.user_id);
        if (m.added) users.push(m.user_id);
        if (users.length) x.reactions[m.emoji] = users; else delete x.reactions[m.emoji];
        if (S.current === m.channel_id) renderMessages();
        break;
      }
      case 'typing':
        if (m.user_id === S.me.id) break;
        if (!S.typing.has(m.channel)) S.typing.set(m.channel, new Map());
        S.typing.get(m.channel).set(m.user_id, Date.now() + 6000);
        renderTyping();
        break;
      case 'user_update': {
        S.users.set(m.user.id, m.user);
        if (m.user.id === S.me.id) { S.me.nick = m.user.nick; renderMe(); updateComposerState(); if (dlgNick.open) renderProfileAvatar(); }
        renderMembers(); renderMessages(); renderHeader();
        if (el.pop.dataset.uid == m.user.id && !el.pop.hidden) openUserPop(m.user.id);
        break;
      }
      case 'roles':
        S.roles = m.roles; S.everyonePerms = m.everyonePerms;
        renderMembers(); renderMessages(); renderHeader(); updateComposerState();
        break;
      case 'channel_create':
        S.channels.set(m.channel.id, m.channel);
        renderChannels();
        if (m.channel.creator_id === S.me.id) selectChannel(m.channel.id);
        break;
      case 'channel_update': {
        const c = S.channels.get(m.channel.id);
        if (c) Object.assign(c, m.channel);
        renderChannels();
        if (S.current === m.channel.id) renderHeader();
        break;
      }
      case 'channel_delete':
        S.channels.delete(m.id); S.msgs.delete(m.id); S.unread.delete(m.id); S.mentions.delete(m.id);
        if (S.current === m.id) { toast('Dieser Channel wurde gelöscht', 'info'); selectChannel([...S.channels.keys()][0]); } else renderChannels();
        updateTitle();
        break;
      case 'notice': addNotice(m.text, m.kind, m.channel); break;
      case 'error':
        toast(m.message || 'Fehler');
        if (S.lastSent && Date.now() - S.lastSent.ts < 3000 && !el.input.value) { el.input.value = S.lastSent.content; autoGrow(); }
        S.lastSent = null;
        break;
    }
  }
  const forEachLoaded = (fn) => { for (const l of S.msgs.values()) l.forEach(fn); };
  function removeMessages(channelId, ids) {
    const set = new Set(ids);
    const list = S.msgs.get(channelId);
    if (list) S.msgs.set(channelId, list.filter((x) => !set.has(x.id)));
    forEachLoaded((x) => { if (x.reply && set.has(x.reply.id)) x.reply = { id: x.reply.id, deleted: true }; });
    if (S.replyTo && set.has(S.replyTo.id)) setReply(null);
    if (set.has(S.editing)) S.editing = null;
    if (S.current === channelId) renderMessages();
  }
  function addNotice(text, kind, channel) {
    const ch = channel && S.channels.has(channel) ? channel : S.current;
    if (!S.notices.has(ch)) S.notices.set(ch, []);
    S.notices.get(ch).push({ id: ++S.noticeSeq, text, kind: kind || 'info', created: Date.now() });
    if (ch === S.current) { const atBottom = isAtBottom(); renderMessages(); if (atBottom) scrollBottom(); }
    if (kind === 'warn' || kind === 'mod') toast(text.split('\n')[0], kind === 'warn' ? 'warn' : 'info');
  }
  function onMessage(msg) {
    const ch = S.channels.get(msg.channel_id);
    if (!ch) return;
    ch.last_id = msg.id;
    S.msgs.get(msg.channel_id)?.push(msg);
    S.typing.get(msg.channel_id)?.delete(msg.author_id);
    renderTyping();
    const mine = msg.author_id === S.me.id;
    if (mine) S.lastSent = null;
    if (msg.channel_id === S.current) {
      const atBottom = isAtBottom();
      renderMessages();
      if (atBottom || mine) scrollBottom();
    }
    if (mine || (msg.channel_id === S.current && !document.hidden)) { if (msg.channel_id === S.current) markRead(); return; }
    S.unread.add(msg.channel_id);
    if (mentionsMe(msg)) { S.mentions.set(msg.channel_id, (S.mentions.get(msg.channel_id) || 0) + 1); notify(msg, ch); }
    renderChannels(); updateTitle();
  }

  // ================================================================ Benachrichtigungen
  let audioCtx = null;
  function beep() {
    try {
      audioCtx ||= new AudioContext();
      const o = audioCtx.createOscillator(); const g = audioCtx.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.08, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.25);
      o.connect(g).connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + 0.25);
    } catch {}
  }
  function notify(msg, ch) {
    beep();
    if (navigator.vibrate) navigator.vibrate(60);
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      const n = new Notification(`${userOf(msg.author_id).nick} in #${ch.name}`, { body: msg.content ? msg.content.slice(0, 140) : '[Datei]', tag: 'ch-' + ch.id, icon: '/static/icon.svg' });
      n.onclick = () => { window.focus(); selectChannel(ch.id); n.close(); };
    } catch {}
  }
  $('btnNotify').onclick = async () => {
    try { audioCtx ||= new AudioContext(); } catch {}
    if (!('Notification' in window)) return toast('Dein Browser kann keine Benachrichtigungen');
    const p = await Notification.requestPermission();
    toast(p === 'granted' ? 'Benachrichtigungen bei Erwähnungen sind an' : 'Benachrichtigungen sind blockiert', p === 'granted' ? 'success' : 'error');
  };
  function updateTitle() {
    let total = 0;
    for (const n of S.mentions.values()) total += n;
    document.title = (total ? `(${total}) ` : S.unread.size ? '• ' : '') + S.appName;
  }

  // ================================================================ Channels
  function selectChannel(id) {
    if (id == null || !S.channels.has(id)) return;
    S.current = id;
    store.set('lastChannel', id);
    S.editing = null;
    setReply(null);
    closeDrawers();
    renderChannels(); renderHeader(); renderTyping();
    nodeCache.clear();
    el.messages.replaceChildren();
    if (!S.msgs.has(id)) {
      S.msgs.set(id, []); S.done.set(id, false);
      el.messages.append(h('div', 'loading-more', 'Lädt…'));
      send({ op: 'history', channel: id });
    } else { renderMessages(); scrollBottom(); markRead(); }
    if (!isTouch) el.input.focus();
  }
  function markRead() {
    const ch = S.channels.get(S.current);
    if (!ch || document.hidden) return;
    if (ch.last_id) { lastRead[ch.id] = ch.last_id; store.set('lastRead', lastRead); }
    S.unread.delete(ch.id); S.mentions.delete(ch.id);
    renderChannels(); updateTitle();
  }
  function renderChannels() {
    el.channelList.replaceChildren(...[...S.channels.values()].map((c) => {
      const li = h('li');
      li.classList.toggle('active', c.id === S.current);
      li.classList.toggle('unread', S.unread.has(c.id) && c.id !== S.current);
      li.append(h('span', 'hash', '#'), h('span', 'ch-name', c.name));
      if (c.slowmode) li.append(h('span', 'ch-flag', '🐢'));
      const n = S.mentions.get(c.id);
      if (n) li.append(h('span', 'badge', n > 99 ? '99+' : String(n)));
      li.onclick = () => selectChannel(c.id);
      return li;
    }));
    $('drawerBadge').hidden = ![...S.mentions.values()].some(Boolean);
  }
  function renderHeader() {
    const c = S.channels.get(S.current);
    if (!c) return;
    $('chName').textContent = c.name;
    $('chTopic').textContent = c.topic || '';
    $('chSlow').hidden = !c.slowmode;
    $('chSlow').textContent = c.slowmode ? `🐢 ${c.slowmode}s` : '';
    $('btnChSettings').hidden = !(c.creator_id === S.me?.id || can(P.MANAGE_CHANNELS));
    $('btnNewChannel').hidden = !(can(P.CREATE_CHANNELS) || can(P.MANAGE_CHANNELS));
    if (!timeoutLeft()) el.input.placeholder = isMobile() ? `Nachricht an #${c.name}` : `Nachricht an #${c.name}  ·  / für Befehle`;
  }

  // Channel-Dialog
  const dlgChannel = $('dlgChannel');
  let editingChannel = null;
  $('btnNewChannel').onclick = () => {
    editingChannel = null;
    $('dlgChannelTitle').textContent = 'Channel erstellen';
    $('chInputName').value = ''; $('chInputTopic').value = '';
    $('btnDeleteChannel').hidden = true;
    dlgChannel.showModal();
  };
  $('btnChSettings').onclick = () => {
    const c = S.channels.get(S.current);
    if (!c) return;
    editingChannel = c.id;
    $('dlgChannelTitle').textContent = 'Channel bearbeiten';
    $('chInputName').value = c.name; $('chInputTopic').value = c.topic || '';
    $('btnDeleteChannel').hidden = false;
    dlgChannel.showModal();
  };
  $('formChannel').onsubmit = (e) => {
    e.preventDefault();
    const name = $('chInputName').value; const topic = $('chInputTopic').value;
    send(editingChannel ? { op: 'channel_update', id: editingChannel, name, topic } : { op: 'channel_create', name, topic });
    dlgChannel.close();
  };
  $('btnDeleteChannel').onclick = () => {
    const c = S.channels.get(editingChannel);
    if (c && confirm(`#${c.name} wirklich löschen? Alle Nachrichten darin sind dann weg.`)) { send({ op: 'channel_delete', id: c.id }); dlgChannel.close(); }
  };
  document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });

  // ================================================================ Nachrichten (DOM wird nur geändert, wo nötig)
  const nodeCache = new Map(); // key -> { el, sig }
  const isAtBottom = () => el.messages.scrollHeight - el.messages.scrollTop - el.messages.clientHeight < 90;
  const scrollBottom = () => { el.messages.scrollTop = el.messages.scrollHeight; };

  function buildItems() {
    const list = S.msgs.get(S.current) || [];
    const notes = S.notices.get(S.current) || [];
    const items = [];
    const c = S.channels.get(S.current);
    if (S.done.get(S.current)) items.push({ key: 'start', sig: 'start:' + (c?.name || ''), make: () => {
      const d = h('div', 'channel-start');
      d.append(h('div', 'start-icon', '#'), h('h2', null, `Willkommen in #${c ? c.name : ''}`), h('p', null, 'Das ist der Anfang des Channels.'));
      return d;
    } });
    else if (list.length) items.push({ key: 'more', sig: 'more', make: () => h('div', 'loading-more', 'Nach oben scrollen für ältere Nachrichten…') });

    let ni = 0;
    let prev = null;
    const pushNotesUntil = (ts) => {
      while (ni < notes.length && notes[ni].created <= ts) {
        const n = notes[ni++];
        items.push({ key: 'n' + n.id, sig: 'n' + n.id, make: () => renderNotice(n) });
        prev = null;
      }
    };
    for (const m of list) {
      pushNotesUntil(m.created);
      const u = userOf(m.author_id);
      const grouped = !!(prev && prev.author_id === m.author_id && !m.reply && m.created - prev.created < 5 * 60_000);
      const sig = JSON.stringify([m.content, m.edited, m.reactions, u.nick, u.avatar, nickColor(u), grouped, S.editing === m.id, m.reply, mentionsMe(m), can(P.MANAGE_MESSAGES)]);
      const pm = prev;
      items.push({ key: 'm' + m.id, sig, make: () => renderMessage(m, pm) });
      prev = m;
    }
    pushNotesUntil(Infinity);
    return items;
  }

  function renderMessages() {
    const box = el.messages;
    const items = buildItems();
    const wanted = new Set(items.map((i) => i.key));
    for (const [k, v] of nodeCache) if (!wanted.has(k)) { v.el.remove(); nodeCache.delete(k); }
    [...box.children].forEach((c) => { if (!c.dataset.key) c.remove(); });
    let cursor = box.firstElementChild;
    for (const it of items) {
      const cached = nodeCache.get(it.key);
      if (cached && cached.sig === it.sig) {
        if (cached.el !== cursor) box.insertBefore(cached.el, cursor);
        else cursor = cursor.nextElementSibling;
        continue;
      }
      const node = it.make();
      node.dataset.key = it.key;
      if (cached) {
        if (cursor === cached.el) cursor = cursor.nextElementSibling;
        cached.el.remove();
      }
      box.insertBefore(node, cursor);
      nodeCache.set(it.key, { el: node, sig: it.sig });
    }
    if (S.editing) {
      const ta = box.querySelector('.edit-box textarea');
      if (ta && document.activeElement !== ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    }
  }

  function renderNotice(n) {
    const d = h('div', 'notice notice-' + n.kind);
    d.append(h('span', 'notice-icon', n.kind === 'error' ? '⚠' : n.kind === 'success' ? '✓' : n.kind === 'warn' ? '📸' : n.kind === 'mod' ? '🛡' : 'ℹ'));
    const body = h('div', 'notice-body');
    body.append(h('div', 'notice-text', n.text), h('div', 'notice-meta', (n.kind === 'mod' || n.kind === 'warn' ? 'System' : 'Nur für dich sichtbar') + ' · ' + fmtTime(n.created)));
    d.append(body);
    return d;
  }

  // Brawl-Stars-Match als Karte (nur textContent – nichts wird als HTML eingefügt)
  function renderBrawl(e) {
    const card = h('div', 'bs-card');
    const tone = e.result === 'victory' || (e.trophyChange > 0) || e.rank === 1 ? 'win' : e.result === 'defeat' || e.trophyChange < 0 ? 'loss' : 'neutral';
    card.classList.add('bs-' + tone);
    card.append(h('div', 'bs-title', `${e.name} • #${e.tag}`));
    const medal = e.rank === 1 ? '🥇' : e.rank === 2 ? '🥈' : e.rank === 3 ? '🥉' : e.rank != null ? '🏅' : e.result === 'victory' ? '✅' : e.result === 'defeat' ? '❌' : '➖';
    card.append(h('div', 'bs-headline', `${medal} ${e.headline}${e.trophyChange != null ? '🏆' : ''}`));
    const meta = [`🎮 ${e.mode}`];
    if (e.map) meta.push(`📍 ${e.map}`);
    if (e.duration) meta.push(`⏱ ${Math.floor(e.duration / 60)}:${String(e.duration % 60).padStart(2, '0')}`);
    meta.push(`🕒 ${fmtTime(e.time)}`);
    card.append(h('div', 'bs-meta', meta.join('  ·  ')));
    if (e.groups && e.groups.length) {
      card.append(h('div', 'bs-section', '👥 SPIELER'));
      const ranked = e.rank != null && e.groups.length > 2;
      e.groups.forEach((g, i) => {
        const gl = h('div', 'bs-group');
        const label = ranked ? `${['🥇', '🥈', '🥉'][i] || '#' + (i + 1)} ${g.label}` : g.label;
        const head = h('div', 'bs-group-label', label);
        if (g.players.some((p) => p.me)) head.classList.add('mine');
        gl.append(head);
        for (const p of g.players) {
          const line = h('div', 'bs-player' + (p.me ? ' me' : ''));
          line.append(h('span', 'bs-dot', '■'), h('strong', 'bs-brawler', (p.brawler || '?').toUpperCase()), h('span', null, ' · ' + p.name));
          if (p.trophies != null) line.append(h('span', 'bs-num', ` · ${p.trophies}🏆`));
          if (p.power != null) line.append(h('span', 'bs-num', ` · ⚡${p.power}`));
          if (p.star) line.append(h('span', 'bs-star', ' ⭐'));
          gl.append(line);
        }
        card.append(gl);
      });
    }
    card.append(h('div', 'bs-footer', `Tracking: #${e.tag} • ${fmtStamp(e.time)}`));
    return card;
  }

  function renderMessage(m, prev) {
    const u = userOf(m.author_id);
    const grouped = prev && prev.author_id === m.author_id && !m.reply && m.created - prev.created < 5 * 60_000;
    const row = h('div', 'msg' + (grouped ? '' : ' first'));
    row.dataset.id = m.id;
    if (mentionsMe(m)) row.classList.add('mentioned');

    if (m.reply) {
      const r = h('div', 'reply-ref');
      r.dataset.action = 'jump'; r.dataset.target = m.reply.id;
      if (m.reply.deleted) r.append(h('em', null, 'Originalnachricht wurde gelöscht'));
      else {
        const ru = userOf(m.reply.author_id);
        const s = h('strong', null, '@' + ru.nick); s.style.color = nickColor(ru);
        r.append(s, h('span', null, m.reply.content || (m.reply.attachment ? '[Datei]' : '')));
      }
      row.append(h('div'), r);
    }
    const gutter = h('div', 'gutter');
    if (grouped) gutter.append(h('span', 'time', fmtTime(m.created)));
    else { const a = avatar(u, 'big'); a.dataset.action = 'user'; a.dataset.uid = u.id; gutter.append(a); }

    const content = h('div', 'content');
    if (!grouped) {
      const head = h('div', 'head');
      const au = h('span', 'author', u.nick);
      au.style.color = nickColor(u); au.dataset.action = 'user'; au.dataset.uid = u.id;
      head.append(au);
      if (u.bot) head.append(h('span', 'tag bot', 'BOT'));
      else if (u.owner) head.append(h('span', 'tag owner', 'OWNER'));
      else { const r = topRole(u); if (r) { const t = h('span', 'tag', r.name); t.style.setProperty('--c', r.color); head.append(t); } }
      head.append(h('span', 'stamp', fmtStamp(m.created)));
      content.append(head);
    }
    if (S.editing === m.id) {
      const box = h('div', 'edit-box');
      const ta = h('textarea');
      ta.rows = Math.min(10, S.editDraft.split('\n').length + 1); ta.maxLength = 2000; ta.value = S.editDraft;
      ta.oninput = () => { S.editDraft = ta.value; };
      ta.onkeydown = (e) => {
        if (e.key === 'Escape') { S.editing = null; renderMessages(); }
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveEdit(m); }
      };
      const hint = h('div', 'small');
      hint.innerHTML = 'Esc zum <a data-action="edit-cancel">Abbrechen</a> • Enter zum <a data-action="edit-save">Speichern</a>';
      box.append(ta, hint);
      content.append(box);
    } else if (m.embed && m.embed.type === 'brawl') {
      content.append(renderBrawl(m.embed));
    } else if (m.content) {
      const body = h('div', 'body');
      body.innerHTML = md(m.content) + (m.edited ? `<span class="edited" title="${esc(fmtStamp(m.edited))}">(bearbeitet)</span>` : '');
      content.append(body);
    }
    if (m.attachment) {
      const a = h('div', 'attachment');
      const src = '/uploads/' + encodeURIComponent(m.attachment);
      if (isVideo(m.attachment)) {
        const v = h('video');
        v.src = src; v.controls = true; v.preload = 'metadata'; v.playsInline = true;
        v.setAttribute('playsinline', ''); v.setAttribute('controlslist', 'nodownload noremoteplayback'); v.disablePictureInPicture = true;
        a.append(v);
      } else {
        const img = h('img');
        img.src = src; img.loading = 'lazy'; img.alt = 'Bild'; img.draggable = false; img.dataset.action = 'open-image';
        a.append(img);
      }
      content.append(a);
    }
    const emojis = Object.keys(m.reactions || {});
    if (emojis.length) {
      const rs = h('div', 'reactions');
      for (const e of emojis) {
        const users = m.reactions[e];
        const b = h('button', 'reaction' + (users.includes(S.me.id) ? ' mine' : ''));
        b.dataset.action = 'react'; b.dataset.emoji = e; b.title = users.map((id) => userOf(id).nick).join(', ');
        b.append(h('span', null, e), h('span', 'count', String(users.length)));
        rs.append(b);
      }
      content.append(rs);
    }
    const actions = h('div', 'actions');
    const btn = (action, label, title) => { const b = h('button', 'icon-btn', label); b.dataset.action = action; b.title = title; b.setAttribute('aria-label', title); return b; };
    actions.append(btn('pick-reaction', '☺', 'Reagieren'), btn('reply', '↩', 'Antworten'));
    if (m.author_id === S.me.id) actions.append(btn('edit', '✎', 'Bearbeiten'));
    if (m.author_id === S.me.id || can(P.MANAGE_MESSAGES)) actions.append(btn('delete', '🗑', 'Löschen'));
    row.append(gutter, content, actions);
    return row;
  }
  const findMsg = (id) => (S.msgs.get(S.current) || []).find((x) => x.id === id);
  function startEdit(m) { S.editing = m.id; S.editDraft = m.content; renderMessages(); }
  function saveEdit(m) {
    const text = S.editDraft.trim();
    if (text !== m.content) {
      if (!text && !m.attachment) { if (confirm('Leere Nachricht – stattdessen löschen?')) send({ op: 'delete', id: m.id }); }
      else send({ op: 'edit', id: m.id, content: text });
    }
    S.editing = null; renderMessages();
    if (!isTouch) el.input.focus();
  }

  el.messages.addEventListener('click', (e) => {
    const spoiler = e.target.closest('.spoiler');
    if (spoiler) { spoiler.classList.add('shown'); return; }
    const mention = e.target.closest('.mention');
    if (mention) { const u = [...S.users.values()].find((x) => x.nick === mention.dataset.nick); if (u) openUserPop(u.id, mention); return; }
    const t = e.target.closest('[data-action]');
    const row = e.target.closest('.msg');
    if (!t) {
      if (isTouch && row) { const open = row.classList.contains('menu-open'); closeMenus(); if (!open) row.classList.add('menu-open'); }
      return;
    }
    const m = row ? findMsg(Number(row.dataset.id)) : null;
    switch (t.dataset.action) {
      case 'reply': if (m) setReply(m); closeMenus(); break;
      case 'edit': if (m) startEdit(m); closeMenus(); break;
      case 'edit-cancel': S.editing = null; renderMessages(); break;
      case 'edit-save': if (m) saveEdit(m); break;
      case 'delete': if (m && (e.shiftKey || confirm('Nachricht wirklich löschen?'))) send({ op: 'delete', id: m.id }); closeMenus(); break;
      case 'react': if (m) send({ op: 'react', id: m.id, emoji: t.dataset.emoji }); break;
      case 'pick-reaction': if (m) openPicker(t, m); break;
      case 'user': openUserPop(Number(t.dataset.uid), t); break;
      case 'open-image': openLightbox(t.src); break;
      case 'jump': {
        const target = el.messages.querySelector(`.msg[data-id="${Number(t.dataset.target)}"]`);
        if (target) { target.scrollIntoView({ block: 'center', behavior: 'smooth' }); target.classList.remove('flash'); void target.offsetWidth; target.classList.add('flash'); }
        else toast('Nachricht ist weiter oben – hochscrollen zum Laden', 'info');
        break;
      }
    }
  });
  const closeMenus = () => el.messages.querySelectorAll('.msg.menu-open').forEach((x) => x.classList.remove('menu-open'));

  function loadOlder() {
    if (S.loadingOlder || S.done.get(S.current)) return;
    const list = S.msgs.get(S.current);
    if (!list || !list.length) return;
    S.loadingOlder = true;
    if (!send({ op: 'history', channel: S.current, before: list[0].id })) S.loadingOlder = false;
    setTimeout(() => { S.loadingOlder = false; }, 5000);
  }
  el.messages.addEventListener('scroll', () => { if (el.messages.scrollTop < 150) loadOlder(); }, { passive: true });

  // Bild-Vollansicht
  function openLightbox(src) {
    const lb = $('lightbox');
    lb.classList.remove('zoomed');
    $('lightboxImg').src = src;
    lb.hidden = false;
    history.pushState({ lightbox: true }, '');
  }
  function closeLightbox(fromHistory) {
    const lb = $('lightbox');
    if (lb.hidden) return;
    lb.hidden = true;
    lb.classList.remove('zoomed');
    $('lightboxImg').removeAttribute('src');
    if (!fromHistory && history.state?.lightbox) history.back();
  }
  $('lightbox').onclick = (e) => {
    if (e.target.id === 'lightboxImg') {
      const lb = $('lightbox');
      const r = e.target.getBoundingClientRect();
      const fx = (e.clientX - r.left) / r.width; const fy = (e.clientY - r.top) / r.height;
      lb.classList.toggle('zoomed');
      if (lb.classList.contains('zoomed')) {
        lb.scrollLeft = fx * lb.scrollWidth - lb.clientWidth / 2;
        lb.scrollTop = fy * lb.scrollHeight - lb.clientHeight / 2;
      }
      return;
    }
    closeLightbox();
  };
  // Zurück-Taste / Wischgeste auf dem Handy schließt das Bild statt die Seite zu verlassen
  window.addEventListener('popstate', () => closeLightbox(true));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLightbox(); });

  // Reaktions-Auswahl
  let pickerFor = null;
  function openPicker(anchor, m) {
    pickerFor = m.id;
    el.picker.replaceChildren(...S.reactions.map((emoji) => {
      const b = h('button', null, emoji);
      b.onclick = () => { send({ op: 'react', id: pickerFor, emoji }); closePicker(); closeMenus(); };
      return b;
    }));
    el.picker.hidden = false;
    if (isMobile()) { el.picker.style.left = ''; el.picker.style.top = ''; return; }
    const r = anchor.getBoundingClientRect();
    const pw = el.picker.offsetWidth; const ph = el.picker.offsetHeight;
    el.picker.style.left = Math.max(8, Math.min(innerWidth - pw - 8, r.right - pw)) + 'px';
    el.picker.style.top = (r.top - ph - 6 > 8 ? r.top - ph - 6 : r.bottom + 6) + 'px';
  }
  function closePicker() { el.picker.hidden = true; pickerFor = null; }

  // ================================================================ Nutzer-Karte (Moderation per Klick)
  function openUserPop(uid, anchor) {
    const u = S.users.get(uid);
    if (!u) return;
    const pop = el.pop;
    pop.dataset.uid = uid;
    pop.replaceChildren();
    const head = h('div', 'pop-head');
    head.append(avatar(u, 'huge', true));
    const nm = h('div', 'pop-name');
    const n = h('strong', null, u.nick); n.style.color = nickColor(u);
    nm.append(n, h('span', 'small', u.online ? 'Online' : 'Offline'));
    head.append(nm);
    pop.append(head);
    const chips = h('div', 'pop-roles');
    if (u.owner) chips.append(h('span', 'role-chip owner', '👑 Owner'));
    for (const id of u.roles || []) { const r = roleById(id); if (r) { const c = h('span', 'role-chip', r.name); c.style.setProperty('--c', r.color); chips.append(c); } }
    if (!chips.childElementCount) chips.append(h('span', 'small', 'Keine Rollen'));
    pop.append(chips);
    if (u.timeout_until > Date.now()) pop.append(h('div', 'pop-warn', `🔇 Im Timeout bis ${fmtTime(u.timeout_until)}`));

    const acts = h('div', 'pop-actions');
    const act = (label, fn, cls = '') => { const b = h('button', 'btn ' + cls, label); b.onclick = () => { fn(); }; acts.append(b); };
    act('@ Erwähnen', () => { insertText('@' + u.nick + ' '); closePop(); });
    const isMe = uid === S.me.id;
    if (!isMe && !u.owner) {
      if (can(P.TIMEOUT)) {
        if (u.timeout_until > Date.now()) act('🔊 Timeout aufheben', () => cmd(`/untimeout @${u.nick}`));
        else {
          const sel = h('select', 'pop-select');
          [['', '🔇 Timeout…'], ['60s', '1 Minute'], ['5m', '5 Minuten'], ['10m', '10 Minuten'], ['1h', '1 Stunde'], ['1d', '1 Tag'], ['7d', '1 Woche']]
            .forEach(([v, t]) => { const o = h('option', null, t); o.value = v; sel.append(o); });
          sel.onchange = () => { if (sel.value) cmd(`/timeout @${u.nick} ${sel.value}`); };
          acts.append(sel);
        }
      }
      if (can(P.BAN)) act('🔨 Bannen', () => { if (confirm(`${u.nick} wirklich bannen?`)) cmd(`/ban @${u.nick}`); }, 'btn-danger');
    }
    if (can(P.MANAGE_ROLES) && S.roles.length) {
      const sel = h('select', 'pop-select');
      const o0 = h('option', null, '🎖 Rolle geben/nehmen…'); o0.value = ''; sel.append(o0);
      for (const r of S.roles) {
        const has = (u.roles || []).includes(r.id);
        const o = h('option', null, (has ? '✓ ' : '＋ ') + r.name); o.value = (has ? 'take ' : 'give ') + r.name; sel.append(o);
      }
      sel.onchange = () => { if (sel.value) { const [sub, name] = sel.value.split(' '); cmd(`/role ${sub} @${u.nick} ${name}`); } };
      acts.append(sel);
    }
    pop.append(acts);
    pop.hidden = false;
    $('popBackdrop').hidden = !isMobile();
    if (isMobile() || !anchor) { pop.style.left = ''; pop.style.top = ''; return; }
    const r = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth; const ph = pop.offsetHeight;
    let left = r.right + 10; if (left + pw > innerWidth - 8) left = Math.max(8, r.left - pw - 10);
    pop.style.left = left + 'px';
    pop.style.top = Math.max(8, Math.min(innerHeight - ph - 8, r.top - 20)) + 'px';
  }
  function closePop() { el.pop.hidden = true; $('popBackdrop').hidden = true; }
  $('popBackdrop').onclick = closePop;
  const cmd = (text) => { send({ op: 'command', text, channel: S.current }); closePop(); };

  document.addEventListener('pointerdown', (e) => {
    if (!el.picker.hidden && !el.picker.contains(e.target) && !e.target.closest('[data-action="pick-reaction"]')) closePicker();
    if (!el.pop.hidden && !el.pop.contains(e.target) && !e.target.closest('[data-action="user"], .member, .mention')) closePop();
    if (isTouch && !e.target.closest('.msg')) closeMenus();
  });

  // ================================================================ Tippen-Anzeige
  function renderTyping() {
    const now = Date.now(); const t = S.typing.get(S.current); const users = [];
    if (t) for (const [uid, exp] of t) { if (exp < now) t.delete(uid); else users.push(userOf(uid)); }
    const key = users.map((u) => u.id + ':' + u.nick + ':' + (u.avatar || '')).join('|');
    if (key === el.typing.dataset.key) return;
    el.typing.dataset.key = key;
    el.typing.classList.toggle('active', users.length > 0);
    renderMembers();
    if (!users.length) { el.typing.replaceChildren(); return; }
    const dots = h('span', 'typing-dots'); dots.append(h('i'), h('i'), h('i'));
    const faces = h('span', 'typing-faces');
    users.slice(0, 3).forEach((u) => faces.append(avatar(u, 'tiny')));
    const text = h('span', 'typing-text');
    const name = (u) => { const b = h('strong', null, u.nick); b.style.color = nickColor(u); return b; };
    if (users.length === 1) text.append(name(users[0]), ' schreibt…');
    else if (users.length <= 3) { users.forEach((u, i) => { if (i) text.append(i === users.length - 1 ? ' und ' : ', '); text.append(name(u)); }); text.append(' schreiben…'); }
    else text.append(h('strong', null, 'Mehrere Leute'), ' schreiben…');
    el.typing.replaceChildren(dots, faces, text);
  }
  setInterval(() => { renderTyping(); updateComposerState(); }, 1000);

  // ================================================================ Mitglieder
  function isTypingAnywhere(uid) {
    const now = Date.now();
    for (const t of S.typing.values()) if ((t.get(uid) || 0) > now) return true;
    return false;
  }
  function renderMembers() {
    const all = [...S.users.values()].filter((u) => !u.banned).sort((a, b) => a.nick.localeCompare(b.nick, 'de', { sensitivity: 'base' }));
    const groups = new Map();
    const add = (key, title, color, u, order) => {
      if (!groups.has(key)) groups.set(key, { title, color, users: [], order });
      groups.get(key).users.push(u);
    };
    for (const u of all) {
      if (u.bot) add('bot', 'Bots', null, u, -0.5);
      else if (!u.online) add('off', 'Offline', null, u, -2);
      else if (u.owner) add('owner', 'Owner', '#facc15', u, 1e9);
      else { const r = topRole(u); if (r) add('r' + r.id, r.name, r.color, u, r.position); else add('on', 'Online', null, u, -1); }
    }
    const frag = document.createDocumentFragment();
    for (const g of [...groups.values()].sort((a, b) => b.order - a.order)) {
      const t = h('h3', null, `${g.title} — ${g.users.length}`);
      if (g.color) t.style.color = g.color;
      frag.append(t);
      for (const u of g.users) {
        const row = h('div', 'member' + (u.online ? '' : ' offline'));
        const name = h('span', 'name', u.nick); name.style.color = nickColor(u);
        row.append(avatar(u, '', true), name);
        if (u.owner) row.append(h('span', 'crown', '👑'));
        if (u.timeout_until > Date.now()) row.append(h('span', 'muted', '🔇'));
        if (isTypingAnywhere(u.id)) row.append(h('span', 'member-typing', '✎'));
        if (S.me && u.id === S.me.id) row.append(h('span', 'you', 'DU'));
        row.onclick = () => openUserPop(u.id, row);
        frag.append(row);
      }
    }
    el.members.replaceChildren(frag);
    $('onlineCount').textContent = all.filter((u) => u.online).length;
  }
  function renderMe() {
    const u = meUser();
    $('meNick').textContent = u.nick;
    $('meNick').style.color = nickColor(u);
    $('meRole').textContent = u.owner ? '👑 Owner' : topRole(u)?.name || 'Mitglied';
    const a = Object.assign(avatar(u, '', true), { id: 'meAvatar', title: 'Profil' });
    a.onclick = openProfile;
    $('meAvatar').replaceWith(a);
  }
  const dlgNick = $('dlgNick');
  function renderProfileAvatar() {
    const u = meUser();
    $('profileAvatar').replaceWith(Object.assign(avatar(u, 'huge'), { id: 'profileAvatar' }));
    $('btnRemoveAvatar').hidden = !u.avatar;
  }
  function openProfile() { $('nickInput').value = meUser()?.nick || ''; renderProfileAvatar(); dlgNick.showModal(); }
  $('btnNick').onclick = openProfile;
  $('formNick').onsubmit = (e) => {
    e.preventDefault();
    const nick = $('nickInput').value.trim();
    if (nick !== meUser().nick) send({ op: 'nick', nick });
    dlgNick.close();
  };
  // Profilbild: quadratisch zuschneiden, verkleinern, hochladen
  async function squareAvatar(file) {
    const bmp = await createImageBitmap(file);
    const side = Math.min(bmp.width, bmp.height);
    const c = document.createElement('canvas'); c.width = c.height = 256;
    c.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 256, 256);
    bmp.close?.();
    const blob = await new Promise((res) => c.toBlob(res, 'image/webp', 0.9));
    return blob || new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
  }
  $('btnPickAvatar').addEventListener('click', () => { picking = true; });
  $('avatarInput').onchange = async (e) => {
    picking = false;
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    if (!/^image\/(png|jpeg|gif|webp)$/.test(f.type)) return toast('Nur Bilder (PNG/JPG/GIF/WEBP)');
    const btn = $('btnPickAvatar');
    btn.classList.add('busy');
    try {
      const id = await uploadBlob(await squareAvatar(f), () => {});
      send({ op: 'avatar', id });
      toast('Profilbild gespeichert', 'success');
    } catch (err) { toast(err.message || 'Upload fehlgeschlagen'); }
    finally { btn.classList.remove('busy'); }
  };
  $('btnRemoveAvatar').onclick = () => send({ op: 'avatar', id: null });
  $('btnLogout').onclick = async () => {
    if (!confirm('Abmelden?')) return;
    try { await fetch('/logout', { method: 'POST' }); } catch {}
    location.href = '/';
  };

  // ================================================================ Layout / Handy
  const backdrop = $('backdrop');
  function openDrawer(which) {
    document.body.classList.toggle('show-sidebar', which === 'sidebar');
    document.body.classList.toggle('show-members', which === 'members');
    backdrop.hidden = !which;
  }
  function closeDrawers() { if (isMobile()) openDrawer(null); }
  backdrop.onclick = () => openDrawer(null);
  $('btnToggleSidebar').onclick = () => openDrawer(document.body.classList.contains('show-sidebar') ? null : 'sidebar');
  $('btnToggleMembers').onclick = () => {
    if (isMobile()) openDrawer(document.body.classList.contains('show-members') ? null : 'members');
    else { document.body.classList.toggle('hide-members'); store.set('hideMembers', document.body.classList.contains('hide-members')); }
  };
  if (store.get('hideMembers', false)) document.body.classList.add('hide-members');

  // Wischgesten: von links -> Channels, nach links -> Mitglieder
  let touch = null;
  document.addEventListener('touchstart', (e) => {
    if (!isMobile() || e.touches.length !== 1) return;
    const t = e.touches[0];
    touch = { x: t.clientX, y: t.clientY, time: Date.now() };
  }, { passive: true });
  document.addEventListener('touchend', (e) => {
    if (!touch || !isMobile()) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - touch.x; const dy = t.clientY - touch.y;
    const quick = Date.now() - touch.time < 600;
    touch = null;
    if (!quick || Math.abs(dx) < 70 || Math.abs(dy) > Math.abs(dx) * 0.6) return;
    if (e.target.closest('textarea, input, video, .composer')) return;
    const b = document.body.classList;
    if (dx > 0) { if (b.contains('show-members')) openDrawer(null); else if (!b.contains('show-sidebar')) openDrawer('sidebar'); }
    else { if (b.contains('show-sidebar')) openDrawer(null); else if (!b.contains('show-members')) openDrawer('members'); }
  }, { passive: true });

  // Kein Zoomen / Ziehen der Seite
  ['gesturestart', 'gesturechange', 'gestureend'].forEach((ev) => document.addEventListener(ev, (e) => e.preventDefault(), { passive: false }));
  document.addEventListener('touchmove', (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
  document.addEventListener('dblclick', (e) => { if (!e.target.closest('textarea, input')) e.preventDefault(); });

  // Höhe exakt an sichtbaren Bereich anpassen (Tastatur auf dem Handy)
  function fitViewport() {
    const vv = window.visualViewport;
    const hgt = vv ? vv.height : innerHeight;
    document.documentElement.style.setProperty('--app-h', hgt + 'px');
    if (vv && vv.offsetTop) window.scrollTo(0, 0);
  }
  fitViewport();
  (window.visualViewport || window).addEventListener('resize', () => { const b = isAtBottom(); fitViewport(); if (b) scrollBottom(); });
  window.visualViewport?.addEventListener('scroll', fitViewport);

  // ================================================================ Screenshot-Schutz
  let shieldTimer = null;
  const shield = (on) => document.body.classList.toggle('shielded', on);
  function screenshotAttempt() {
    shield(true);
    clearTimeout(shieldTimer);
    shieldTimer = setTimeout(() => { if (document.hasFocus()) shield(false); }, 2500);
    try { navigator.clipboard?.writeText(''); } catch {}
    send({ op: 'screenshot' });
  }
  // Am PC wird der Chat unscharf, sobald das Fenster nicht aktiv ist (nicht beim Datei-Auswählen, nicht am Handy)
  const autoShield = () => !isTouch && !picking;
  window.addEventListener('blur', () => { if (autoShield()) shield(true); });
  window.addEventListener('focus', () => { picking = false; clearTimeout(shieldTimer); shieldTimer = setTimeout(() => shield(false), 150); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { if (autoShield()) shield(true); } else { markRead(); setTimeout(() => shield(false), 150); } });
  document.addEventListener('keydown', (e) => {
    const k = e.key;
    if (k === 'PrintScreen' || (e.metaKey && e.shiftKey && ['3', '4', '5', 's', 'S'].includes(k)) || (e.ctrlKey && (k === 'p' || k === 'P'))) {
      if (k !== 'PrintScreen') e.preventDefault();
      screenshotAttempt();
    }
  });
  document.addEventListener('keyup', (e) => { if (e.key === 'PrintScreen') screenshotAttempt(); });
  document.addEventListener('contextmenu', (e) => { if (!e.target.closest('textarea, input')) e.preventDefault(); });
  document.addEventListener('dragstart', (e) => { if (!e.target.closest('textarea, input')) e.preventDefault(); });
  document.addEventListener('copy', (e) => { if (!e.target.closest?.('textarea, input')) e.preventDefault(); });

  // ================================================================ Antworten & Anhänge
  function setReply(m) {
    S.replyTo = m;
    $('replyBar').hidden = !m;
    if (m) { $('replyNick').textContent = userOf(m.author_id).nick; el.input.focus(); }
  }
  $('btnCancelReply').onclick = () => setReply(null);
  function clearAttachment() {
    if (S.attachment?.url) URL.revokeObjectURL(S.attachment.url);
    S.attachment = null;
    $('attachBar').hidden = true;
    $('attachPreview').replaceChildren();
    $('fileInput').value = '';
  }
  $('btnCancelAttach').onclick = clearAttachment;

  async function prepareImage(file) {
    if (file.type === 'image/gif') return file;
    const bmp = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    const max = 4096; const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    const type = file.type === 'image/png' ? 'image/png' : file.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
    const blob = await new Promise((res) => canvas.toBlob(res, type, 0.9));
    if (!blob) throw new Error('Bild konnte nicht gelesen werden');
    return blob;
  }
  function uploadBlob(blob) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/upload');
      xhr.setRequestHeader('Content-Type', blob.type || 'application/octet-stream');
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) $('attachStatus').textContent = `Lädt hoch… ${Math.round((e.loaded / e.total) * 100)} %`; };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch {}
        if (xhr.status === 200 && data.id) resolve(data.id); else reject(new Error(data.error || 'Upload fehlgeschlagen'));
      };
      xhr.onerror = () => reject(new Error('Upload fehlgeschlagen'));
      xhr.send(blob);
    });
  }
  async function uploadFile(file) {
    if (!file) return;
    const video = /^video\/(mp4|webm|quicktime)$/.test(file.type);
    if (!video && !/^image\/(png|jpeg|gif|webp)$/.test(file.type)) return toast('Nur Bilder (PNG/JPG/GIF/WEBP) oder Videos (MP4/MOV/WEBM)');
    if (!can(P.UPLOAD)) return toast('Du darfst keine Dateien senden');
    if (S.uploading) return toast('Warte, bis der andere Upload fertig ist');
    clearAttachment();
    S.uploading = true;
    $('attachBar').hidden = false;
    $('attachStatus').textContent = 'Wird vorbereitet…';
    try {
      const blob = video ? file : await prepareImage(file);
      const max = (video ? S.maxVideoMb : S.maxUploadMb) * 1024 * 1024;
      if (blob.size > max) throw new Error(`${video ? 'Video' : 'Bild'} ist zu groß (max. ${video ? S.maxVideoMb : S.maxUploadMb} MB)`);
      const url = URL.createObjectURL(blob);
      const prev = video ? h('video') : h('img');
      prev.src = url; if (video) { prev.muted = true; prev.playsInline = true; }
      $('attachPreview').replaceChildren(prev);
      const id = await uploadBlob(blob);
      S.attachment = { id, url };
      $('attachStatus').textContent = 'Bereit – Enter zum Senden';
      if (!isTouch) el.input.focus();
    } catch (err) { toast(err.message || 'Upload fehlgeschlagen'); clearAttachment(); }
    finally { S.uploading = false; }
  }
  $('uploadBtn').addEventListener('click', () => { picking = true; });
  $('fileInput').onchange = (e) => { picking = false; uploadFile(e.target.files[0]); };
  el.input.addEventListener('paste', (e) => {
    const f = [...(e.clipboardData?.files || [])].find((x) => /^(image|video)\//.test(x.type));
    if (f) { e.preventDefault(); uploadFile(f); }
  });
  const chatEl = document.querySelector('.chat');
  chatEl.addEventListener('dragover', (e) => { e.preventDefault(); chatEl.classList.add('dropping'); });
  chatEl.addEventListener('dragleave', () => chatEl.classList.remove('dropping'));
  chatEl.addEventListener('drop', (e) => {
    e.preventDefault(); chatEl.classList.remove('dropping');
    const f = [...(e.dataTransfer?.files || [])].find((x) => /^(image|video)\//.test(x.type));
    if (f) uploadFile(f);
  });

  // ================================================================ Eingabe
  function autoGrow() {
    el.input.style.height = 'auto';
    el.input.style.height = Math.min(el.input.scrollHeight, innerHeight * 0.35) + 'px';
  }
  function insertText(text) {
    const i = el.input;
    const start = i.selectionStart ?? i.value.length;
    const before = i.value.slice(0, start);
    const pad = before && !/\s$/.test(before) ? ' ' : '';
    i.value = before + pad + text + i.value.slice(i.selectionEnd ?? start);
    const pos = (before + pad + text).length;
    i.focus(); i.setSelectionRange(pos, pos); autoGrow();
  }
  function updateComposerState() {
    if (!S.me) return;
    const left = timeoutLeft();
    const locked = left > 0;
    el.input.disabled = locked;
    $('composer').classList.toggle('locked', locked);
    if (locked) el.input.placeholder = `🔇 Du bist im Timeout – noch ${Math.ceil(left / 60000)} Min.`;
    else if (el.input.placeholder.startsWith('🔇')) renderHeader();
    $('uploadBtn').hidden = !can(P.UPLOAD);
  }
  function submit() {
    if (S.uploading) return toast('Upload läuft noch…', 'info');
    const content = el.input.value.trim();
    if (!content && !S.attachment) return;
    if (content.length > 2000) return toast('Maximal 2000 Zeichen');
    if (content.startsWith('/') && !S.attachment) {
      if (send({ op: 'command', text: content, channel: S.current })) { el.input.value = ''; autoGrow(); closePopup(); }
      return;
    }
    const ok = send({ op: 'send', channel: S.current, content, reply_to: S.replyTo?.id ?? null, attachment: S.attachment?.id ?? null });
    if (!ok) return;
    S.lastSent = { content, ts: Date.now() };
    el.input.value = ''; autoGrow(); setReply(null);
    if (S.attachment) { URL.revokeObjectURL(S.attachment.url); S.attachment = null; $('attachBar').hidden = true; $('attachPreview').replaceChildren(); $('fileInput').value = ''; }
    closePopup();
  }
  $('composer').onsubmit = (e) => { e.preventDefault(); submit(); };
  el.input.addEventListener('keydown', (e) => {
    if (S.popup.open) {
      if (e.key === 'ArrowDown') { e.preventDefault(); movePopup(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); movePopup(-1); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && S.popup.mode === 'mention')) { e.preventDefault(); pickPopup(S.popup.sel); return; }
      if (e.key === 'Escape') { e.preventDefault(); closePopup(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isTouch) { e.preventDefault(); submit(); return; }
    if (e.key === 'Escape') { if (S.replyTo) setReply(null); else if (S.attachment) clearAttachment(); return; }
    if (e.key === 'ArrowUp' && !el.input.value) {
      const mine = (S.msgs.get(S.current) || []).filter((m) => m.author_id === S.me.id && m.content);
      if (mine.length) { e.preventDefault(); startEdit(mine[mine.length - 1]); }
    }
  });
  el.input.addEventListener('input', () => {
    autoGrow(); updatePopup();
    const now = Date.now();
    if (el.input.value.trim() && !el.input.value.startsWith('/') && now - S.lastTypingSent > 2500 && S.ws?.readyState === 1) {
      S.lastTypingSent = now;
      S.ws.send(JSON.stringify({ op: 'typing', channel: S.current }));
    }
  });
  el.input.addEventListener('click', updatePopup);
  el.input.addEventListener('blur', () => setTimeout(closePopup, 180));

  // Autovervollständigung: /Befehle und @Erwähnungen
  function updatePopup() {
    const pos = el.input.selectionStart;
    const before = el.input.value.slice(0, pos);
    const cm = /^\/([\p{L}\s]*)$/u.exec(before);
    if (cm && before.split(/\s+/).length <= 3) {
      const q = cm[1].toLowerCase().trimStart();
      const items = S.commands.filter((c) => (!c.perm || can(c.perm)) && c.usage.slice(1).toLowerCase().startsWith(q))
        .map((c) => ({ kind: 'cmd', label: c.usage, desc: c.desc, insert: c.usage.split(/\s[<@[#]/)[0].replace(/\s+\S*\|.*$/, '') + ' ' }));
      if (items.length) { S.popup = { open: true, items: items.slice(0, 10), sel: 0, mode: 'cmd', start: 0 }; return renderPopup(); }
    }
    const mm = before.match(/(^|\s)@([\p{L}\p{N}_.-]{0,32})$/u);
    if (mm) {
      const q = mm[2].toLowerCase();
      const items = [];
      if (!before.startsWith('/')) for (const sp of ['everyone', 'here']) if (sp.startsWith(q) && can(P.MENTION_EVERYONE)) items.push({ kind: 'special', nick: sp });
      const users = [...S.users.values()].filter((u) => !u.banned && (u.nick.toLowerCase().startsWith(q) || (q.length >= 2 && u.nick.toLowerCase().includes(q))))
        .sort((a, b) => (b.online - a.online) || a.nick.localeCompare(b.nick));
      items.push(...users.slice(0, 8).map((u) => ({ kind: 'user', user: u, nick: u.nick })));
      if (items.length) { S.popup = { open: true, items, sel: 0, mode: 'mention', start: pos - mm[2].length - 1 }; return renderPopup(); }
    }
    closePopup();
  }
  function renderPopup() {
    el.popup.replaceChildren(...S.popup.items.map((it, i) => {
      const o = h('div', 'opt' + (i === S.popup.sel ? ' sel' : ''));
      if (it.kind === 'cmd') { o.append(h('code', null, it.label), h('span', 'small', it.desc)); }
      else if (it.kind === 'user') { o.append(avatar(it.user), h('span', null, '@' + it.nick)); o.lastChild.style.color = nickColor(it.user); }
      else o.append(h('span', 'avatar sp', '@'), h('span', null, '@' + it.nick), h('span', 'small', it.nick === 'everyone' ? 'alle benachrichtigen' : 'alle, die online sind'));
      o.onpointerdown = (e) => { e.preventDefault(); pickPopup(i); };
      return o;
    }));
    el.popup.hidden = false;
    el.popup.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  }
  function movePopup(d) { const n = S.popup.items.length; S.popup.sel = (S.popup.sel + d + n) % n; renderPopup(); }
  function pickPopup(i) {
    const it = S.popup.items[i];
    if (!it) return closePopup();
    const v = el.input.value; const end = el.input.selectionStart;
    if (it.kind === 'cmd') {
      el.input.value = it.insert + v.slice(end).trimStart();
      el.input.setSelectionRange(it.insert.length, it.insert.length);
    } else {
      const ins = '@' + it.nick + ' ';
      el.input.value = v.slice(0, S.popup.start) + ins + v.slice(end);
      const pos = S.popup.start + ins.length;
      el.input.setSelectionRange(pos, pos);
    }
    closePopup(); autoGrow(); el.input.focus();
    if (it.kind === 'cmd') updatePopup();
  }
  function closePopup() { S.popup.open = false; el.popup.hidden = true; }

  // ================================================================ Start
  connect();
})();
