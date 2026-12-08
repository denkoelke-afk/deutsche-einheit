'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const el = {
    messages: $('messages'), input: $('input'), channelList: $('channelList'), members: $('members'),
    typing: $('typing'), mentionPopup: $('mentionPopup'), picker: $('reactPicker'), toast: $('toast'),
  };

  // ------------------------------------------------------------------ Zustand
  const S = {
    me: null,
    appName: 'Deutsche Einheit',
    channels: new Map(),
    users: new Map(),
    current: null,
    msgs: new Map(),      // channelId -> [message]
    done: new Map(),      // channelId -> true wenn ganze History geladen
    loadingOlder: false,
    reactions: [],
    maxUploadMb: 8,
    replyTo: null,        // message
    attachment: null,     // { id, url }
    uploading: false,
    editing: null,        // message id
    editDraft: '',
    typing: new Map(),    // channelId -> Map(userId -> expires)
    unread: new Set(),
    mentions: new Map(),  // channelId -> count
    ws: null,
    retry: 0,
    lastTypingSent: 0,
    lastSent: null,
    mention: { open: false, items: [], sel: 0, start: 0 },
  };

  const store = {
    get(k, def) { try { const v = localStorage.getItem(k); return v === null ? def : JSON.parse(v); } catch { return def; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  };
  let lastRead = store.get('lastRead', {});

  // ------------------------------------------------------------------ Helfer
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const userOf = (id) => S.users.get(id) || { id, nick: 'unbekannt', online: false };
  const color = (id) => `hsl(${(id * 137) % 360} 55% 45%)`;
  const nickIndex = () => {
    const m = new Map();
    for (const u of S.users.values()) m.set(u.nick.toLowerCase(), u);
    return m;
  };

  function avatar(user, big = false, dot = false) {
    const a = document.createElement('div');
    a.className = 'avatar' + (big ? ' big' : '');
    a.style.background = color(user.id);
    a.textContent = (user.nick[0] || '?').toUpperCase();
    if (dot && user.online) { const d = document.createElement('span'); d.className = 'dot'; a.append(d); }
    return a;
  }

  function fmtTime(ts) {
    return new Date(ts).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  }
  function fmtStamp(ts) {
    const d = new Date(ts);
    const today = new Date();
    const yest = new Date(); yest.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return 'Heute um ' + fmtTime(ts);
    if (d.toDateString() === yest.toDateString()) return 'Gestern um ' + fmtTime(ts);
    return d.toLocaleDateString('de-DE') + ' ' + fmtTime(ts);
  }

  let toastTimer;
  function toast(text, ok = false) {
    el.toast.textContent = text;
    el.toast.className = 'toast' + (ok ? ' ok' : '');
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, 4000);
  }

  function send(obj) {
    if (!S.ws || S.ws.readyState !== 1) { toast('Nicht verbunden – versuche es gleich nochmal'); return false; }
    S.ws.send(JSON.stringify(obj));
    return true;
  }

  // ------------------------------------------------------------------ Markdown (sicher: erst escapen, dann formatieren)
  const NICK_RE = /@([\p{L}\p{N}_.-]{2,32})/gu;
  function md(src) {
    let s = esc(src);
    const keep = [];
    const hold = (html) => { keep.push(html); return `\u0000${keep.length - 1}\u0000`; };
    s = s.replace(/```(?:[a-z0-9+-]*\n)?([\s\S]*?)```/g, (_, c) => hold(`<pre><code>${c}</code></pre>`));
    s = s.replace(/`([^`\n]+)`/g, (_, c) => hold(`<code>${c}</code>`));
    s = s.replace(/https?:\/\/[^\s<]*[^\s<.,:;'")\]!?]/g, (u) => hold(`<a href="${u}" target="_blank" rel="noopener noreferrer nofollow">${u}</a>`));
    const nicks = nickIndex();
    s = s.replace(NICK_RE, (all, name) => {
      let n = name;
      let tail = '';
      while (n.length >= 2) {
        const low = n.toLowerCase();
        if (low === 'everyone' || low === 'here' || nicks.has(low)) {
          const shown = nicks.has(low) ? nicks.get(low).nick : low;
          return hold(`<span class="mention" data-nick="${esc(shown)}">@${esc(shown)}</span>`) + tail;
        }
        if (!/[.\-]$/.test(n)) break;
        tail = n.slice(-1) + tail;
        n = n.slice(0, -1);
      }
      return all;
    });
    s = s
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/__(.+?)__/g, '<u>$1</u>')
      .replace(/\*(.+?)\*/g, '<em>$1</em>')
      .replace(/~~(.+?)~~/g, '<s>$1</s>')
      .replace(/\|\|(.+?)\|\|/g, '<span class="spoiler">$1</span>')
      .replace(/^&gt; (.*)$/gm, '<blockquote>$1</blockquote>')
      .replace(/<\/blockquote>\n<blockquote>/g, '\n');
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[Number(i)]);
  }

  function mentionsMe(m) {
    if (!S.me || m.author_id === S.me.id) return false;
    if (m.reply && m.reply.author_id === S.me.id) return true;
    const c = m.content || '';
    if (/@(everyone|here)(?![\p{L}\p{N}_-])/iu.test(c)) return true;
    return new RegExp('@' + escRe(S.me.nick) + '(?![\\p{L}\\p{N}_-])', 'iu').test(c);
  }

  // ------------------------------------------------------------------ Verbindung
  function setConn(text) { $('connState').textContent = text; }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    S.ws = ws;
    setConn('verbinde…');
    ws.onopen = () => { S.retry = 0; setConn('online'); };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      try { handle(m); } catch (err) { console.error(err); }
    };
    ws.onclose = (e) => {
      setConn('getrennt');
      if (e.code === 4001) { location.href = '/'; return; }
      const delay = Math.min(30_000, 1000 * 2 ** S.retry++);
      setTimeout(() => {
        // Prüfen, ob wir überhaupt noch eingeloggt sind
        fetch('/api/me', { cache: 'no-store' })
          .then((r) => { if (r.status === 401) location.href = '/'; else connect(); })
          .catch(() => connect());
      }, delay);
    };
  }

  // ------------------------------------------------------------------ Server-Events
  function handle(m) {
    switch (m.op) {
      case 'ready': {
        S.me = m.me;
        S.appName = m.appName || 'Deutsche Einheit';
        S.reactions = m.reactions || [];
        S.maxUploadMb = m.maxUploadMb || 8;
        $('appName').textContent = S.appName;
        S.users.clear();
        m.users.forEach((u) => S.users.set(u.id, u));
        S.channels.clear();
        m.channels.forEach((c) => S.channels.set(c.id, c));
        S.msgs.clear();
        S.done.clear();
        S.unread.clear();
        for (const c of S.channels.values()) if (c.last_id && c.last_id > (lastRead[c.id] || 0)) S.unread.add(c.id);
        for (const id of S.mentions.keys()) if (!S.channels.has(id)) S.mentions.delete(id);
        renderMe();
        renderMembers();
        const saved = store.get('lastChannel', null);
        const target = S.channels.has(S.current) ? S.current : S.channels.has(saved) ? saved : [...S.channels.keys()][0];
        selectChannel(target);
        break;
      }
      case 'history': {
        const list = S.msgs.get(m.channel) || [];
        if (m.before) {
          const box = el.messages;
          const prevH = box.scrollHeight;
          const prevTop = box.scrollTop;
          S.msgs.set(m.channel, [...m.messages, ...list]);
          S.done.set(m.channel, m.done);
          S.loadingOlder = false;
          if (m.channel === S.current) {
            renderMessages(false);
            box.scrollTop = prevTop + (box.scrollHeight - prevH);
          }
        } else {
          S.msgs.set(m.channel, m.messages);
          S.done.set(m.channel, m.done);
          S.loadingOlder = false;
          if (m.channel === S.current) {
            renderMessages(false);
            scrollBottom();
            markRead();
            // Passt alles auf den Bildschirm? Dann direkt ältere nachladen.
            if (!m.done && m.messages.length && el.messages.scrollHeight <= el.messages.clientHeight) {
              S.loadingOlder = true;
              send({ op: 'history', channel: m.channel, before: m.messages[0].id });
            }
          }
        }
        break;
      }
      case 'message': onMessage(m.message); break;
      case 'message_update': {
        forEachLoaded((msg) => {
          if (msg.id === m.message.id) { msg.content = m.message.content; msg.edited = m.message.edited; }
          if (msg.reply && msg.reply.id === m.message.id) msg.reply.content = m.message.content.slice(0, 120);
        });
        if (S.current === m.message.channel_id) renderMessages(true);
        break;
      }
      case 'message_delete': {
        const list = S.msgs.get(m.channel_id);
        if (list) S.msgs.set(m.channel_id, list.filter((x) => x.id !== m.id));
        forEachLoaded((msg) => { if (msg.reply && msg.reply.id === m.id) msg.reply = { id: m.id, deleted: true }; });
        if (S.replyTo && S.replyTo.id === m.id) setReply(null);
        if (S.editing === m.id) S.editing = null;
        if (S.current === m.channel_id) renderMessages(true);
        break;
      }
      case 'reaction': {
        const msg = (S.msgs.get(m.channel_id) || []).find((x) => x.id === m.message_id);
        if (msg) {
          const users = msg.reactions[m.emoji] || [];
          msg.reactions[m.emoji] = m.added ? [...users.filter((u) => u !== m.user_id), m.user_id] : users.filter((u) => u !== m.user_id);
          if (!msg.reactions[m.emoji].length) delete msg.reactions[m.emoji];
          if (S.current === m.channel_id) renderMessages(true);
        }
        break;
      }
      case 'typing': {
        if (m.user_id === S.me.id) break;
        if (!S.typing.has(m.channel)) S.typing.set(m.channel, new Map());
        S.typing.get(m.channel).set(m.user_id, Date.now() + 6000);
        renderTyping();
        break;
      }
      case 'presence':
      case 'user_update': {
        const old = S.users.get(m.user.id);
        S.users.set(m.user.id, { ...old, ...m.user });
        if (S.me && m.user.id === S.me.id) { S.me.nick = m.user.nick; renderMe(); }
        renderMembers();
        if (m.op === 'user_update') renderMessages(true);
        break;
      }
      case 'channel_create': {
        S.channels.set(m.channel.id, m.channel);
        renderChannels();
        if (m.channel.creator_id === S.me.id) selectChannel(m.channel.id);
        break;
      }
      case 'channel_update': {
        const c = S.channels.get(m.channel.id);
        if (c) Object.assign(c, m.channel);
        renderChannels();
        if (S.current === m.channel.id) renderHeader();
        break;
      }
      case 'channel_delete': {
        S.channels.delete(m.id);
        S.msgs.delete(m.id);
        S.unread.delete(m.id);
        S.mentions.delete(m.id);
        if (S.current === m.id) {
          toast('Dieser Channel wurde gelöscht');
          selectChannel([...S.channels.keys()][0]);
        } else renderChannels();
        updateTitle();
        break;
      }
      case 'error': {
        toast(m.message || 'Fehler');
        // Wenn die Nachricht wegen Rate-Limit nicht ankam: Text zurückholen
        if (S.lastSent && Date.now() - S.lastSent.ts < 3000 && !el.input.value) {
          el.input.value = S.lastSent.content;
          autoGrow();
        }
        S.lastSent = null;
        break;
      }
    }
  }

  function forEachLoaded(fn) {
    for (const list of S.msgs.values()) list.forEach(fn);
  }

  function onMessage(msg) {
    const ch = S.channels.get(msg.channel_id);
    if (!ch) return;
    ch.last_id = msg.id;
    const list = S.msgs.get(msg.channel_id);
    if (list) list.push(msg);
    const t = S.typing.get(msg.channel_id);
    if (t) { t.delete(msg.author_id); renderTyping(); }

    const mine = msg.author_id === S.me.id;
    if (mine) S.lastSent = null;
    const visible = msg.channel_id === S.current && !document.hidden;
    if (msg.channel_id === S.current) {
      const atBottom = isAtBottom();
      renderMessages(true);
      if (atBottom || mine) scrollBottom();
    }
    if (mine) { if (visible) markRead(); return; }
    if (visible) { markRead(); return; }

    S.unread.add(msg.channel_id);
    if (mentionsMe(msg)) {
      S.mentions.set(msg.channel_id, (S.mentions.get(msg.channel_id) || 0) + 1);
      notify(msg, ch);
    }
    renderChannels();
    updateTitle();
  }

  // ------------------------------------------------------------------ Benachrichtigungen
  let audioCtx = null;
  function beep() {
    try {
      audioCtx ||= new AudioContext();
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.08, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.25);
      o.connect(g).connect(audioCtx.destination);
      o.start();
      o.stop(audioCtx.currentTime + 0.25);
    } catch {}
  }
  function notify(msg, ch) {
    beep();
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      const n = new Notification(`${userOf(msg.author_id).nick} in #${ch.name}`, {
        body: msg.content ? msg.content.slice(0, 140) : '[Bild]',
        tag: 'ch-' + ch.id,
        icon: '/static/icon.svg',
      });
      n.onclick = () => { window.focus(); selectChannel(ch.id); n.close(); };
    } catch {}
  }
  $('btnNotify').onclick = async () => {
    try { audioCtx ||= new AudioContext(); } catch {}
    if (!('Notification' in window)) return toast('Dein Browser kann keine Benachrichtigungen');
    const p = await Notification.requestPermission();
    toast(p === 'granted' ? 'Benachrichtigungen bei Erwähnungen sind an' : 'Benachrichtigungen sind blockiert', p === 'granted');
  };

  function updateTitle() {
    let total = 0;
    for (const n of S.mentions.values()) total += n;
    document.title = (total ? `(${total}) ` : S.unread.size ? '• ' : '') + S.appName;
  }

  // ------------------------------------------------------------------ Channels
  function selectChannel(id) {
    if (id == null || !S.channels.has(id)) return;
    S.current = id;
    store.set('lastChannel', id);
    S.editing = null;
    setReply(null);
    document.body.classList.remove('show-sidebar');
    renderChannels();
    renderHeader();
    renderTyping();
    if (!S.msgs.has(id)) {
      S.msgs.set(id, []);
      S.done.set(id, false);
      el.messages.innerHTML = '<div class="loading-more">Lädt…</div>';
      send({ op: 'history', channel: id });
    } else {
      renderMessages(false);
      scrollBottom();
      markRead();
    }
    if (window.matchMedia('(min-width: 801px)').matches) el.input.focus();
  }

  function markRead() {
    const id = S.current;
    const ch = S.channels.get(id);
    if (!ch || document.hidden) return;
    if (ch.last_id) { lastRead[id] = ch.last_id; store.set('lastRead', lastRead); }
    S.unread.delete(id);
    S.mentions.delete(id);
    renderChannels();
    updateTitle();
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) markRead(); });

  function renderChannels() {
    const ul = el.channelList;
    ul.replaceChildren();
    for (const c of S.channels.values()) {
      const li = document.createElement('li');
      li.dataset.id = c.id;
      if (c.id === S.current) li.classList.add('active');
      if (S.unread.has(c.id) && c.id !== S.current) li.classList.add('unread');
      const hash = document.createElement('span');
      hash.textContent = '#';
      const name = document.createElement('span');
      name.className = 'ch-name';
      name.textContent = c.name;
      li.append(hash, name);
      const n = S.mentions.get(c.id);
      if (n) { const b = document.createElement('span'); b.className = 'badge'; b.textContent = n > 99 ? '99+' : n; li.append(b); }
      li.onclick = () => selectChannel(c.id);
      ul.append(li);
    }
  }

  function renderHeader() {
    const c = S.channels.get(S.current);
    if (!c) return;
    $('chName').textContent = c.name;
    $('chTopic').textContent = c.topic || '';
    $('btnChSettings').hidden = !(S.me && (c.creator_id === S.me.id || S.me.admin));
    el.input.placeholder = `Nachricht an #${c.name}`;
  }

  // Channel-Dialog
  const dlgChannel = $('dlgChannel');
  let editingChannel = null;
  $('btnNewChannel').onclick = () => {
    editingChannel = null;
    $('dlgChannelTitle').textContent = 'Channel erstellen';
    $('chInputName').value = '';
    $('chInputTopic').value = '';
    $('btnDeleteChannel').hidden = true;
    dlgChannel.showModal();
  };
  $('btnChSettings').onclick = () => {
    const c = S.channels.get(S.current);
    if (!c) return;
    editingChannel = c.id;
    $('dlgChannelTitle').textContent = 'Channel bearbeiten';
    $('chInputName').value = c.name;
    $('chInputTopic').value = c.topic || '';
    $('btnDeleteChannel').hidden = false;
    dlgChannel.showModal();
  };
  $('formChannel').onsubmit = (e) => {
    e.preventDefault();
    const name = $('chInputName').value;
    const topic = $('chInputTopic').value;
    if (editingChannel) send({ op: 'channel_update', id: editingChannel, name, topic });
    else send({ op: 'channel_create', name, topic });
    dlgChannel.close();
  };
  $('btnDeleteChannel').onclick = () => {
    const c = S.channels.get(editingChannel);
    if (c && confirm(`#${c.name} wirklich löschen? Alle Nachrichten darin sind dann weg.`)) {
      send({ op: 'channel_delete', id: c.id });
      dlgChannel.close();
    }
  };
  document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });

  // ------------------------------------------------------------------ Nachrichten anzeigen
  function isAtBottom() {
    const b = el.messages;
    return b.scrollHeight - b.scrollTop - b.clientHeight < 80;
  }
  function scrollBottom() { el.messages.scrollTop = el.messages.scrollHeight; }

  function renderMessages(keepScroll) {
    const box = el.messages;
    const atBottom = isAtBottom();
    const top = box.scrollTop;
    const list = S.msgs.get(S.current) || [];
    const frag = document.createDocumentFragment();
    const c = S.channels.get(S.current);
    if (S.done.get(S.current)) {
      const start = document.createElement('div');
      start.className = 'channel-start';
      start.innerHTML = `<h2>Willkommen in #${esc(c ? c.name : '')}</h2><div>Das ist der Anfang des Channels.</div>`;
      frag.append(start);
    } else if (list.length) {
      const more = document.createElement('div');
      more.className = 'loading-more';
      more.textContent = 'Nach oben scrollen für ältere Nachrichten…';
      frag.append(more);
    }
    let prev = null;
    for (const m of list) { frag.append(renderMessage(m, prev)); prev = m; }
    box.replaceChildren(frag);
    if (keepScroll) box.scrollTop = atBottom ? box.scrollHeight : top;
    if (S.editing) {
      const ta = box.querySelector('.edit-box textarea');
      if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    }
  }

  function renderMessage(m, prev) {
    const u = userOf(m.author_id);
    const grouped = prev && prev.author_id === m.author_id && !m.reply && m.created - prev.created < 5 * 60_000;
    const row = document.createElement('div');
    row.className = 'msg' + (grouped ? '' : ' first');
    row.dataset.id = m.id;
    if (mentionsMe(m)) row.classList.add('mentioned');

    if (m.reply) {
      const r = document.createElement('div');
      r.className = 'reply-ref';
      r.dataset.action = 'jump';
      r.dataset.target = m.reply.id;
      if (m.reply.deleted) r.innerHTML = '<span><em>Originalnachricht wurde gelöscht</em></span>';
      else {
        const ru = userOf(m.reply.author_id);
        r.innerHTML = `<strong>@${esc(ru.nick)}</strong><span>${esc(m.reply.content || (m.reply.attachment ? '[Bild]' : ''))}</span>`;
      }
      const spacer = document.createElement('div');
      row.append(spacer, r);
    }

    const gutter = document.createElement('div');
    gutter.className = 'gutter';
    if (grouped) {
      const t = document.createElement('span');
      t.className = 'time';
      t.textContent = fmtTime(m.created);
      gutter.append(t);
    } else {
      const a = avatar(u, true);
      a.dataset.action = 'mention-user';
      a.dataset.nick = u.nick;
      gutter.append(a);
    }

    const content = document.createElement('div');
    if (!grouped) {
      const head = document.createElement('div');
      head.className = 'head';
      head.innerHTML = `<span class="author" data-action="mention-user" data-nick="${esc(u.nick)}"></span><span class="stamp">${esc(fmtStamp(m.created))}</span>`;
      head.firstChild.textContent = u.nick;
      head.firstChild.style.color = `hsl(${(u.id * 137) % 360} 70% 70%)`;
      content.append(head);
    }

    if (S.editing === m.id) {
      const box = document.createElement('div');
      box.className = 'edit-box';
      const ta = document.createElement('textarea');
      ta.rows = Math.min(10, S.editDraft.split('\n').length + 1);
      ta.maxLength = 2000;
      ta.value = S.editDraft;
      ta.oninput = () => { S.editDraft = ta.value; };
      ta.onkeydown = (e) => {
        if (e.key === 'Escape') { S.editing = null; renderMessages(true); el.input.focus(); }
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveEdit(m); }
      };
      const hint = document.createElement('div');
      hint.className = 'small';
      hint.innerHTML = 'Esc zum <a data-action="edit-cancel">Abbrechen</a> • Enter zum <a data-action="edit-save">Speichern</a>';
      box.append(ta, hint);
      content.append(box);
    } else if (m.content) {
      const body = document.createElement('div');
      body.className = 'body';
      body.innerHTML = md(m.content) + (m.edited ? `<span class="edited" title="${esc(fmtStamp(m.edited))}">(bearbeitet)</span>` : '');
      content.append(body);
    }

    if (m.attachment) {
      const a = document.createElement('div');
      a.className = 'attachment';
      const img = document.createElement('img');
      img.src = '/uploads/' + encodeURIComponent(m.attachment);
      img.loading = 'lazy';
      img.alt = 'Bild';
      img.dataset.action = 'open-image';
      a.append(img);
      content.append(a);
    }

    const emojis = Object.keys(m.reactions || {});
    if (emojis.length) {
      const rs = document.createElement('div');
      rs.className = 'reactions';
      for (const e of emojis) {
        const users = m.reactions[e];
        const b = document.createElement('button');
        b.className = 'reaction' + (users.includes(S.me.id) ? ' mine' : '');
        b.dataset.action = 'react';
        b.dataset.emoji = e;
        b.title = users.map((id) => userOf(id).nick).join(', ');
        b.innerHTML = `<span>${esc(e)}</span><span class="count">${users.length}</span>`;
        rs.append(b);
      }
      content.append(rs);
    }

    const actions = document.createElement('div');
    actions.className = 'actions';
    const btn = (action, label, title) => `<button class="icon-btn" data-action="${action}" title="${title}" aria-label="${title}">${label}</button>`;
    let html = btn('pick-reaction', '☺', 'Reagieren') + btn('reply', '↩', 'Antworten');
    if (m.author_id === S.me.id) html += btn('edit', '✎', 'Bearbeiten');
    if (m.author_id === S.me.id || S.me.admin) html += btn('delete', '🗑', 'Löschen');
    actions.innerHTML = html;

    row.append(gutter, content, actions);
    return row;
  }

  function findMsg(id) { return (S.msgs.get(S.current) || []).find((x) => x.id === id); }

  function startEdit(m) {
    S.editing = m.id;
    S.editDraft = m.content;
    renderMessages(true);
  }
  function saveEdit(m) {
    const text = S.editDraft.trim();
    if (text !== m.content) {
      if (!text && !m.attachment) { if (confirm('Leere Nachricht – stattdessen löschen?')) send({ op: 'delete', id: m.id }); }
      else send({ op: 'edit', id: m.id, content: text });
    }
    S.editing = null;
    renderMessages(true);
    el.input.focus();
  }

  // Klicks in der Nachrichtenliste
  el.messages.addEventListener('click', (e) => {
    const spoiler = e.target.closest('.spoiler');
    if (spoiler) { spoiler.classList.add('shown'); return; }
    const mention = e.target.closest('.mention');
    if (mention) { insertText('@' + mention.dataset.nick + ' '); return; }
    const t = e.target.closest('[data-action]');
    if (!t) return;
    const row = t.closest('.msg');
    const m = row ? findMsg(Number(row.dataset.id)) : null;
    switch (t.dataset.action) {
      case 'reply': if (m) setReply(m); break;
      case 'edit': if (m) startEdit(m); break;
      case 'edit-cancel': S.editing = null; renderMessages(true); break;
      case 'edit-save': if (m) saveEdit(m); break;
      case 'delete':
        if (m && (e.shiftKey || confirm('Nachricht wirklich löschen?'))) send({ op: 'delete', id: m.id });
        break;
      case 'react': if (m) send({ op: 'react', id: m.id, emoji: t.dataset.emoji }); break;
      case 'pick-reaction': if (m) openPicker(t, m); break;
      case 'mention-user': insertText('@' + t.dataset.nick + ' '); break;
      case 'open-image': window.open(t.src, '_blank', 'noopener'); break;
      case 'jump': {
        const target = el.messages.querySelector(`.msg[data-id="${Number(t.dataset.target)}"]`);
        if (target) {
          target.scrollIntoView({ block: 'center', behavior: 'smooth' });
          target.classList.remove('flash');
          void target.offsetWidth;
          target.classList.add('flash');
        } else toast('Nachricht ist zu weit oben – scroll hoch, um sie zu laden');
        break;
      }
    }
  });

  // Ältere Nachrichten beim Hochscrollen
  el.messages.addEventListener('scroll', () => {
    if (el.messages.scrollTop > 120 || S.loadingOlder || S.done.get(S.current)) return;
    const list = S.msgs.get(S.current);
    if (!list || !list.length) return;
    S.loadingOlder = true;
    if (!send({ op: 'history', channel: S.current, before: list[0].id })) S.loadingOlder = false;
    setTimeout(() => { S.loadingOlder = false; }, 5000);
  });

  // Reaktions-Auswahl
  let pickerFor = null;
  function openPicker(anchor, m) {
    pickerFor = m.id;
    el.picker.replaceChildren(...S.reactions.map((emoji) => {
      const b = document.createElement('button');
      b.textContent = emoji;
      b.onclick = () => { send({ op: 'react', id: pickerFor, emoji }); closePicker(); };
      return b;
    }));
    el.picker.hidden = false;
    const r = anchor.getBoundingClientRect();
    const pw = el.picker.offsetWidth;
    const ph = el.picker.offsetHeight;
    el.picker.style.left = Math.max(8, Math.min(window.innerWidth - pw - 8, r.right - pw)) + 'px';
    el.picker.style.top = (r.top - ph - 6 > 8 ? r.top - ph - 6 : r.bottom + 6) + 'px';
  }
  function closePicker() { el.picker.hidden = true; pickerFor = null; }
  document.addEventListener('mousedown', (e) => {
    if (!el.picker.hidden && !el.picker.contains(e.target) && !e.target.closest('[data-action="pick-reaction"]')) closePicker();
  });

  // ------------------------------------------------------------------ Tippen-Anzeige
  function renderTyping() {
    const now = Date.now();
    const t = S.typing.get(S.current);
    const names = [];
    if (t) for (const [uid, exp] of t) { if (exp < now) t.delete(uid); else names.push(userOf(uid).nick); }
    el.typing.textContent =
      names.length === 0 ? '' :
      names.length === 1 ? `${names[0]} schreibt…` :
      names.length <= 3 ? `${names.join(', ')} schreiben…` : 'Mehrere Leute schreiben…';
  }
  setInterval(renderTyping, 1000);

  // ------------------------------------------------------------------ Mitglieder & eigenes Profil
  function renderMembers() {
    const all = [...S.users.values()].sort((a, b) => a.nick.localeCompare(b.nick, 'de', { sensitivity: 'base' }));
    const on = all.filter((u) => u.online);
    const off = all.filter((u) => !u.online);
    const box = el.members;
    box.replaceChildren();
    const section = (title, users, offline) => {
      if (!users.length) return;
      const h = document.createElement('h3');
      h.textContent = `${title} — ${users.length}`;
      box.append(h);
      for (const u of users) {
        const row = document.createElement('div');
        row.className = 'member' + (offline ? ' offline' : '');
        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = u.nick;
        row.append(avatar(u, false, true), name);
        if (S.me && u.id === S.me.id) { const t = document.createElement('span'); t.className = 'tag'; t.textContent = 'DU'; row.append(t); }
        row.onclick = () => { insertText('@' + u.nick + ' '); document.body.classList.remove('show-members-mobile'); };
        box.append(row);
      }
    };
    section('Online', on, false);
    section('Offline', off, true);
  }

  function renderMe() {
    $('meNick').textContent = S.me.nick + (S.me.admin ? ' (Admin)' : '');
    $('meAvatar').replaceWith(Object.assign(avatar(S.me), { id: 'meAvatar' }));
  }

  const dlgNick = $('dlgNick');
  $('btnNick').onclick = () => { $('nickInput').value = S.me ? S.me.nick : ''; dlgNick.showModal(); };
  $('formNick').onsubmit = (e) => {
    e.preventDefault();
    send({ op: 'nick', nick: $('nickInput').value.trim() });
    dlgNick.close();
  };

  $('btnLogout').onclick = async () => {
    if (!confirm('Abmelden?')) return;
    try { await fetch('/logout', { method: 'POST' }); } catch {}
    location.href = '/';
  };

  // Layout-Schalter
  $('btnToggleMembers').onclick = () => {
    if (window.matchMedia('(max-width: 800px)').matches) document.body.classList.toggle('show-members-mobile');
    else { document.body.classList.toggle('hide-members'); store.set('hideMembers', document.body.classList.contains('hide-members')); }
  };
  $('btnToggleSidebar').onclick = () => document.body.classList.toggle('show-sidebar');
  if (store.get('hideMembers', false)) document.body.classList.add('hide-members');
  el.messages.addEventListener('click', () => document.body.classList.remove('show-sidebar', 'show-members-mobile'), true);

  // ------------------------------------------------------------------ Antworten & Anhänge
  function setReply(m) {
    S.replyTo = m;
    $('replyBar').hidden = !m;
    if (m) { $('replyNick').textContent = userOf(m.author_id).nick; el.input.focus(); }
  }
  $('btnCancelReply').onclick = () => setReply(null);

  function clearAttachment() {
    if (S.attachment && S.attachment.url) URL.revokeObjectURL(S.attachment.url);
    S.attachment = null;
    $('attachBar').hidden = true;
    $('fileInput').value = '';
  }
  $('btnCancelAttach').onclick = clearAttachment;

  // Bilder im Browser neu kodieren: entfernt Metadaten (GPS usw.) und dreht Handyfotos richtig.
  async function prepareImage(file) {
    if (file.type === 'image/gif') return file;
    const bmp = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext('2d').drawImage(bmp, 0, 0);
    bmp.close && bmp.close();
    const type = file.type === 'image/png' ? 'image/png' : file.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
    const blob = await new Promise((res) => canvas.toBlob(res, type, 0.9));
    if (!blob) throw new Error('encode');
    return blob;
  }

  async function uploadFile(file) {
    if (!file) return;
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) return toast('Nur PNG, JPG, GIF oder WEBP');
    if (S.uploading) return toast('Warte, bis das andere Bild hochgeladen ist');
    clearAttachment();
    S.uploading = true;
    $('attachBar').hidden = false;
    $('attachStatus').textContent = 'Wird vorbereitet…';
    $('attachPreview').removeAttribute('src');
    try {
      const blob = await prepareImage(file);
      if (blob.size > S.maxUploadMb * 1024 * 1024) throw new Error(`Bild ist zu groß (max. ${S.maxUploadMb} MB)`);
      const url = URL.createObjectURL(blob);
      $('attachPreview').src = url;
      $('attachStatus').textContent = 'Lädt hoch…';
      const res = await fetch('/api/upload', { method: 'POST', body: blob, headers: { 'Content-Type': blob.type || 'application/octet-stream' } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Upload fehlgeschlagen');
      S.attachment = { id: data.id, url };
      $('attachStatus').textContent = 'Bereit – Enter zum Senden';
      el.input.focus();
    } catch (err) {
      toast(err.message === 'encode' ? 'Bild konnte nicht gelesen werden' : err.message || 'Upload fehlgeschlagen');
      clearAttachment();
    } finally {
      S.uploading = false;
    }
  }
  $('fileInput').onchange = (e) => uploadFile(e.target.files[0]);
  el.input.addEventListener('paste', (e) => {
    const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith('image/'));
    if (f) { e.preventDefault(); uploadFile(f); }
  });
  document.querySelector('.chat').addEventListener('dragover', (e) => e.preventDefault());
  document.querySelector('.chat').addEventListener('drop', (e) => {
    e.preventDefault();
    const f = [...(e.dataTransfer?.files || [])].find((x) => x.type.startsWith('image/'));
    if (f) uploadFile(f);
  });

  // ------------------------------------------------------------------ Eingabe
  function autoGrow() {
    el.input.style.height = 'auto';
    el.input.style.height = Math.min(el.input.scrollHeight, window.innerHeight * 0.4) + 'px';
  }

  function insertText(text) {
    const i = el.input;
    const start = i.selectionStart ?? i.value.length;
    const before = i.value.slice(0, start);
    const pad = before && !/\s$/.test(before) ? ' ' : '';
    i.value = before + pad + text + i.value.slice(i.selectionEnd ?? start);
    const pos = (before + pad + text).length;
    i.focus();
    i.setSelectionRange(pos, pos);
    autoGrow();
  }

  function submit() {
    if (S.uploading) return toast('Bild lädt noch hoch…');
    const content = el.input.value.trim();
    if (!content && !S.attachment) return;
    if (content.length > 2000) return toast('Maximal 2000 Zeichen');
    const ok = send({
      op: 'send',
      channel: S.current,
      content,
      reply_to: S.replyTo ? S.replyTo.id : null,
      attachment: S.attachment ? S.attachment.id : null,
    });
    if (!ok) return;
    S.lastSent = { content, ts: Date.now() };
    el.input.value = '';
    autoGrow();
    setReply(null);
    if (S.attachment) { URL.revokeObjectURL(S.attachment.url); S.attachment = null; $('attachBar').hidden = true; $('fileInput').value = ''; }
    closeMention();
  }

  $('composer').onsubmit = (e) => { e.preventDefault(); submit(); };

  el.input.addEventListener('keydown', (e) => {
    if (S.mention.open) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveMention(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); moveMention(-1); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); pickMention(S.mention.sel); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeMention(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); return; }
    if (e.key === 'Escape') {
      if (S.replyTo) setReply(null);
      else if (S.attachment) clearAttachment();
      return;
    }
    if (e.key === 'ArrowUp' && !el.input.value) {
      const mine = (S.msgs.get(S.current) || []).filter((m) => m.author_id === S.me.id && m.content);
      if (mine.length) { e.preventDefault(); startEdit(mine[mine.length - 1]); }
    }
  });

  el.input.addEventListener('input', () => {
    autoGrow();
    updateMention();
    const now = Date.now();
    if (el.input.value.trim() && now - S.lastTypingSent > 3000 && S.ws && S.ws.readyState === 1) {
      S.lastTypingSent = now;
      S.ws.send(JSON.stringify({ op: 'typing', channel: S.current }));
    }
  });
  el.input.addEventListener('click', updateMention);
  el.input.addEventListener('blur', () => setTimeout(closeMention, 150));

  // @-Autovervollständigung
  function updateMention() {
    const pos = el.input.selectionStart;
    const before = el.input.value.slice(0, pos);
    const match = before.match(/(^|\s)@([\p{L}\p{N}_.-]{0,32})$/u);
    if (!match) return closeMention();
    const q = match[2].toLowerCase();
    const items = [];
    for (const special of ['everyone', 'here']) if (special.startsWith(q)) items.push({ nick: special, special: true });
    const users = [...S.users.values()]
      .filter((u) => u.nick.toLowerCase().startsWith(q) || (q.length >= 2 && u.nick.toLowerCase().includes(q)))
      .sort((a, b) => (b.online - a.online) || a.nick.localeCompare(b.nick));
    items.push(...users.slice(0, 8));
    if (!items.length) return closeMention();
    S.mention = { open: true, items, sel: 0, start: pos - match[2].length - 1 };
    renderMention();
  }
  function renderMention() {
    const box = el.mentionPopup;
    box.replaceChildren(...S.mention.items.map((it, i) => {
      const o = document.createElement('div');
      o.className = 'opt' + (i === S.mention.sel ? ' sel' : '');
      if (!it.special) o.append(avatar(it));
      const n = document.createElement('span');
      n.textContent = '@' + it.nick;
      o.append(n);
      if (it.special) {
        const h = document.createElement('span');
        h.className = 'small';
        h.textContent = it.nick === 'everyone' ? ' – alle benachrichtigen' : ' – alle, die online sind';
        o.append(h);
      }
      o.onmousedown = (e) => { e.preventDefault(); pickMention(i); };
      return o;
    }));
    box.hidden = false;
  }
  function moveMention(d) {
    const n = S.mention.items.length;
    S.mention.sel = (S.mention.sel + d + n) % n;
    renderMention();
  }
  function pickMention(i) {
    const it = S.mention.items[i];
    if (!it) return closeMention();
    const v = el.input.value;
    const end = el.input.selectionStart;
    const ins = '@' + it.nick + ' ';
    el.input.value = v.slice(0, S.mention.start) + ins + v.slice(end);
    const pos = S.mention.start + ins.length;
    el.input.setSelectionRange(pos, pos);
    closeMention();
    autoGrow();
    el.input.focus();
  }
  function closeMention() {
    S.mention.open = false;
    el.mentionPopup.hidden = true;
  }

  // ------------------------------------------------------------------ Start
  connect();
})();
