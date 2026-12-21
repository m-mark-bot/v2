'use strict';
/* VOX — клиент. Регистрация, чаты, истории, звонки WebRTC. */

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = ts => new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

function normPhone(raw) {
  let p = String(raw || '').replace(/[^\d+]/g, '');
  if (!p) return '';
  if (!p.startsWith('+')) {
    if (p.length === 11 && (p[0] === '8' || p[0] === '7')) p = '+7' + p.slice(1);
    else if (p.length === 10) p = '+7' + p;
    else p = '+' + p;
  }
  return p;
}
const store = {
  get: k => localStorage.getItem('vox_' + k),
  set: (k, v) => localStorage.setItem('vox_' + k, v),
  del: k => localStorage.removeItem('vox_' + k)
};

const THEMES = [
  { id: 'space',  name: 'Космос',  sw: 'sw-space'  },
  { id: 'orchid', name: 'Орхидея', sw: 'sw-orchid' },
  { id: 'indigo', name: 'Индиго',  sw: 'sw-indigo' },
  { id: 'neon',   name: 'Неон',    sw: 'sw-neon'   },
  { id: 'aurora', name: 'Аврора',  sw: 'sw-aurora' },
  { id: 'sunset', name: 'Закат',   sw: 'sw-sunset' }
];

let call = null; // активный звонок

const state = {
  token: store.get('token') || null,
  me: null,
  contacts: JSON.parse(store.get('contacts') || '[]'),
  presence: {},
  chats: {},          // phone -> [{from,to,text,ts}]
  unread: {},
  stories: [],
  storyViewer: null,
  storyTimer: null,
  ws: null,
  current: null,
  typingTimer: null,
  pendingPhone: null,
  pendingName: false,
  call: null,
  incoming: null,
  storyBg: 'bg-1',
  storyMedia: null
};

let toastTimer = null;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 2600);
}

async function api(path, opts = {}) {
  const init = {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', 'x-token': state.token || '' }
  };
  if (opts.body) init.body = JSON.stringify(opts.body);
  const res = await fetch('/api' + path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || 'Ошибка ' + res.status);
  return data;
}

function sendWs(obj) { if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify(obj)); }

/* ================= звёзды и тема ================= */

function initStars() {
  const box = $('#stars');
  let html = '';
  for (let i = 0; i < 110; i++) {
    const size = (Math.random() * 2.2 + 0.8).toFixed(1);
    html += '<span class="star" style="left:' + (Math.random() * 100).toFixed(1) + '%;top:' + (Math.random() * 100).toFixed(1) +
      '%;width:' + size + 'px;height:' + size + 'px;animation-delay:' + (Math.random() * 3).toFixed(1) + 's"></span>';
  }
  box.innerHTML = html;
}

function applyTheme(id) {
  if (!THEMES.some(t => t.id === id)) id = 'space';
  document.body.dataset.theme = id;
  store.set('theme', id);
  renderThemes();
}

function renderThemes() {
  const box = $('#themes');
  if (!box) return;
  const active = document.body.dataset.theme;
  box.innerHTML = THEMES.map(t =>
    '<button class="theme-chip ' + (t.id === active ? 'active' : '') + '" data-theme-id="' + t.id + '">' +
    '<div class="swatch ' + t.sw + '"></div><div class="tname">' + t.name + '</div></button>'
  ).join('');
  $$('#themes .theme-chip').forEach(b => b.onclick = () => applyTheme(b.dataset.themeId));
}

/* ================= аватарки ================= */

function hueFor(phone) { let h = 0; for (const ch of phone) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; }
function avaEl(phone, name, cls, id) {
  const initial = (name || phone || '?').trim().charAt(0).toUpperCase();
  const c = cls ? 'ava ' + cls : 'ava';
  const idAttr = id ? 'id="' + id + '" ' : '';
  return '<span ' + idAttr + 'class="' + c + '" style="--h:' + hueFor(phone) + '">' + esc(initial) + '</span>';
}

/* ================= авторизация ================= */

function showStep(id) {
  $$('.auth-step').forEach(s => s.classList.add('hidden'));
  $(id).classList.remove('hidden');
}
function authError(msg) { const e = $('#auth-err'); if (msg) { e.textContent = msg; e.classList.remove('hidden'); } else e.classList.add('hidden'); }

async function requestCode() {
  try {
    authError('');
    const phone = normPhone($('#phone-input').value);
    if (!/^\+\d{7,15}$/.test(phone)) return authError('Введите корректный номер, например +79001234567');
    state.pendingPhone = phone;
    const r = await api('/request-code', { method: 'POST', body: { phone } });
    showStep('#step-code');
    if (r.demoCode) {
      $('#code-hint').textContent = 'Демо-режим: код ' + r.demoCode + ' (при настоящих СМС он придёт на телефон)';
      $('#code-hint').classList.remove('hidden');
    }
    $('#code-input').focus();
  } catch (e) { authError(e.message); }
}

async function verifyCode(name) {
  try {
    authError('');
    const code = $('#code-input').value.trim();
    if (code.length !== 4) return authError('Введите 4 цифры кода');
    const r = await api('/verify', { method: 'POST', body: { phone: state.pendingPhone, code, name: name || null } });
    if (r.needName) {
      state.pendingName = true;
      showStep('#step-name');
      $('#name-input').focus();
      return;
    }
    finishLogin(r);
  } catch (e) { authError(e.message); }
}

function finishLogin(r) {
  state.token = r.token;
  state.me = r.profile;
  store.set('token', r.token);
  enterApp();
}

async function enterApp() {
  $('#auth').classList.add('hidden');
  $('#main').classList.remove('hidden');
  if (!state.me) {
    try { state.me = (await api('/me')).profile; } catch (e) { return logout(); }
  }
  renderMe();
  connectWs();
  await loadStories();
  renderChats();
  renderContacts();
  applyTheme(store.get('theme') || 'space');
  if (!state.storyPoller) state.storyPoller = setInterval(loadStories, 60000);
}

function logout() {
  store.del('token');
  if (state.ws) state.ws.close();
  location.reload();
}

/* ================= WebSocket ================= */

function connectWs() {
  if (state.ws) { try { state.ws.onclose = null; state.ws.close(); } catch (e) {} }
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  const ws = new WebSocket(proto + location.host + '/ws');
  state.ws = ws;
  ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: state.token }));
  ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch (err) { return; } handleWs(m); };
  ws.onclose = () => { if (state.token) setTimeout(connectWs, 2500); };
}

function handleWs(m) {
  switch (m.type) {
    case 'presence': {
      state.presence = {};
      (m.online || []).forEach(p => state.presence[p] = true);
      renderChats(); renderContacts(); updateChatHeader();
      break;
    }
    case 'msg': {
      if (m.from === (state.me && state.me.phone)) break;
      if (!state.chats[m.from]) state.chats[m.from] = [];
      state.chats[m.from].push({ from: m.from, text: m.text, ts: m.ts });
      if (state.current === m.from) {
        appendMsgEl({ from: m.from, text: m.text, ts: m.ts }, false);
        sendWs({ type: 'seen', to: m.from });
      } else {
        state.unread[m.from] = (state.unread[m.from] || 0) + 1;
      }
      renderChats();
      break;
    }
    case 'typing': {
      if (state.current === m.from) {
        const el = $('#chat-status');
        el.textContent = 'печатает…';
        el.classList.add('typing');
        clearTimeout(state.typingTimer);
        state.typingTimer = setTimeout(updateChatHeader, 2500);
      }
      break;
    }
    case 'seen': break;
    case 'call': handleCallSignal(m); break;
  }
}

/* ================= главный экран ================= */

function renderMe() {
  const me = state.me;
  $('#me-ava').textContent = (me.name || 'V').charAt(0).toUpperCase();
  $('#me-ava').style.setProperty('--h', hueFor(me.phone));
  $('#me-ava-big').textContent = (me.name || 'V').charAt(0).toUpperCase();
  $('#me-ava-big').style.setProperty('--h', hueFor(me.phone));
  $('#me-name').textContent = me.name;
  $('#me-phone').textContent = me.phone;
}

function contactName(phone) {
  const c = state.contacts.find(c => c.phone === phone);
  if (c && c.name) return c.name;
  return phone;
}

function lastMessage(phone) {
  const arr = state.chats[phone];
  return arr && arr.length ? arr[arr.length - 1] : null;
}

function renderChats() {
  const box = $('#tab-chats');
  const rows = [];
  for (const c of state.contacts) {
    const lm = lastMessage(c.phone);
    rows.push({ phone: c.phone, name: c.name, lm, ts: lm ? lm.ts : 0 });
  }
  // сообщения от тех, кого нет в контактах
  for (const phone of Object.keys(state.chats)) {
    if (!state.contacts.some(c => c.phone === phone) && state.chats[phone].length) {
      const lm = lastMessage(phone);
      rows.push({ phone, name: lm && lm.fromName ? lm.fromName : phone, lm, ts: lm ? lm.ts : 0 });
    }
  }
  rows.sort((a, b) => b.ts - a.ts);
  if (!rows.length) {
    box.innerHTML = '<div class="empty">Пока тихо.<br>Добавьте контакт — и начните разговор.</div>';
    return;
  }
  box.innerHTML = rows.map(r => {
    const online = state.presence[r.phone];
    const unread = state.unread[r.phone] || 0;
    return '<button class="row glass" data-open="' + esc(r.phone) + '">' +
      avaEl(r.phone, r.name, '') +
      '<div class="mid"><div class="rname"><span class="dot ' + (online ? '' : 'off') + '"></span>' + esc(r.name) + '</div>' +
      '<div class="rtext">' + (r.lm ? esc(r.lm.text) : 'Нет сообщений') + '</div></div>' +
      (unread ? '<span class="unread">' + unread + '</span>' : '') +
      '<div class="rtime">' + (r.lm ? fmtTime(r.lm.ts) : '') + '</div></button>';
  }).join('');
  $$('#tab-chats [data-open]').forEach(b => b.onclick = () => openChat(b.dataset.open));
}

function renderContacts() {
  const box = $('#contacts-list');
  if (!state.contacts.length) {
    box.innerHTML = '<div class="empty">Контактов пока нет.<br>Добавьте номер — так вы найдёте тех, кто уже в VOX.</div>';
    return;
  }
  box.innerHTML = state.contacts.map(c => {
    const registered = c.registered !== false;
    const online = state.presence[c.phone];
    return '<div class="row glass">' +
      avaEl(c.phone, c.name, '') +
      '<div class="mid"><div class="rname">' + esc(c.name) + (registered ? ' <span class="badge-v">в VOX</span>' : '') + '</div>' +
      '<div class="rtext">' + esc(c.phone) + (registered ? (online ? ' · онлайн' : ' · не в сети') : ' · не зарегистрирован') + '</div></div>' +
      '<div class="acts">' +
      (registered ? '<button class="icon-btn" data-msg="' + esc(c.phone) + '" title="Написать">' +
        '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6l-4 4V6a2 2 0 0 1 2-2z" fill="currentColor"/></svg></button>' : '') +
      '<button class="icon-btn" data-del="' + esc(c.phone) + '" title="Удалить">' +
        '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M6 7h12l-1 13H7L6 7zm3-4h6l1 2h4v2H2V5h4l1-2z" fill="currentColor"/></svg></button>' +
      '</div></div>';
  }).join('');
  $$('#contacts-list [data-msg]').forEach(b => b.onclick = () => { switchTab('chats'); openChat(b.dataset.msg); });
  $$('#contacts-list [data-del]').forEach(b => b.onclick = () => {
    state.contacts = state.contacts.filter(c => c.phone !== b.dataset.del);
    store.set('contacts', JSON.stringify(state.contacts));
    renderContacts(); renderChats();
  });
}

function switchTab(tab) {
  $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
  $('#tab-chats').classList.toggle('hidden', tab !== 'chats');
  $('#tab-contacts').classList.toggle('hidden', tab !== 'contacts');
}

/* ================= чат ================= */

async function openChat(phone) {
  state.current = phone;
  state.unread[phone] = 0;
  $('#chat-screen').classList.remove('hidden');
  updateChatHeader();
  $('#messages').innerHTML = '<div class="empty">Загрузка…</div>';
  try {
    const r = await api('/history?peer=' + encodeURIComponent(phone));
    state.chats[phone] = r.messages || [];
    $('#messages').innerHTML = state.chats[phone].map(m => msgHtml(m)).join('');
    scrollBottom();
  } catch (e) {
    $('#messages').innerHTML = '<div class="empty">Не удалось загрузить переписку</div>';
  }
  $('#msg-input').focus();
}

function updateChatHeader() {
  if (!state.current) return;
  const phone = state.current;
  const c = state.contacts.find(c => c.phone === phone);
  const name = c && c.name ? c.name : phone;
  $('#chat-name').textContent = name;
  $('#chat-ava').outerHTML = avaEl(phone, name, '', 'chat-ava');
  const online = state.presence[phone];
  $('#chat-status').textContent = online ? 'онлайн' : (c && c.registered === false ? 'не зарегистрирован' : 'не в сети');
}

function msgHtml(m) {
  const mine = m.from === state.me.phone;
  return '<div class="bubble ' + (mine ? 'me' : 'peer') + '">' + esc(m.text) + '<span class="t">' + fmtTime(m.ts) + '</span></div>';
}
function appendMsgEl(m, mine) {
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.insertAdjacentHTML('beforeend', msgHtml(m));
  if (nearBottom || mine) scrollBottom();
}
function scrollBottom() { const box = $('#messages'); box.scrollTop = box.scrollHeight; }

function sendMsg() {
  const input = $('#msg-input');
  const text = input.value.trim();
  if (!text || !state.current) return;
  const ts = Date.now();
  const peer = state.current;
  if (!state.chats[peer]) state.chats[peer] = [];
  state.chats[peer].push({ from: state.me.phone, text, ts });
  appendMsgEl({ from: state.me.phone, text, ts }, true);
  sendWs({ type: 'msg', to: peer, text });
  input.value = '';
  renderChats();
}

/* ================= контакты ================= */

async function saveContact() {
  const phone = normPhone($('#ct-phone').value);
  const name = $('#ct-name').value.trim();
  if (!/^\+\d{7,15}$/.test(phone)) { $('#ct-hint').textContent = 'Введите корректный номер'; return; }
  if (!name) { $('#ct-hint').textContent = 'Введите имя'; return; }
  $('#ct-hint').textContent = '';
  try {
    const r = await api('/lookup?phones=' + encodeURIComponent(phone));
    const reg = r.registered && r.registered[phone];
    state.contacts.push({ phone, name: reg ? (reg.name || name) : name, registered: !!reg });
    store.set('contacts', JSON.stringify(state.contacts));
    closeModal('modal-contact');
    renderContacts(); renderChats();
    if (reg) toast('Найден в VOX: ' + (reg.name || name));
    else toast('Сохранено. Пригласите: ' + location.origin);
  } catch (e) { $('#ct-hint').textContent = e.message; }
}

/* ================= истории ================= */

async function loadStories() {
  try {
    const r = await api('/stories');
    state.stories = r.stories || [];
  } catch (e) { state.stories = []; }
  renderStoriesRow();
}

function isSeen(id) { return store.get('seen_' + id) === '1'; }

function renderStoriesRow() {
  const row = $('#stories-row');
  const mine = state.stories.filter(s => s.phone === state.me.phone);
  const groups = {};
  for (const s of state.stories) {
    if (s.phone === state.me.phone) continue;
    if (!groups[s.phone]) groups[s.phone] = [];
    groups[s.phone].push(s);
  }
  let html = '<button class="story-ring" id="my-story-btn">' +
    '<div class="ring mine-add"><div class="ring-inner">' + (mine.length ? avaEl(state.me.phone, state.me.name, '') : '<span class="plus-big">+</span>') + '</div></div>' +
    '<span class="cap">Моя история</span></button>';
  for (const phone of Object.keys(groups)) {
    const unseen = groups[phone].some(s => !isSeen(s.id));
    const name = contactName(phone);
    html += '<button class="story-ring" data-story="' + esc(phone) + '">' +
      '<div class="ring ' + (unseen ? '' : 'seen') + '">' + avaEl(phone, name, '') + '</div>' +
      '<span class="cap">' + esc(name) + '</span></button>';
  }
  row.innerHTML = html;
  $('#my-story-btn').onclick = () => {
    if (mine.length) openStories(state.me.phone);
    else openModal('modal-story');
  };
  $$('#stories-row [data-story]').forEach(b => b.onclick = () => openStories(b.dataset.story));
}

async function postStory() {
  const text = $('#story-text').value.trim();
  const type = state.storyMedia ? 'image' : 'text';
  if (!text && !state.storyMedia) { toast('Добавьте текст или фото'); return; }
  try {
    await api('/story', { method: 'POST', body: { type, text, media: state.storyMedia, bg: state.storyBg } });
    closeModal('modal-story');
    $('#story-text').value = '';
    state.storyMedia = null;
    await loadStories();
    toast('История опубликована');
  } catch (e) { toast(e.message); }
}

function openStories(phone) {
  const list = state.stories.filter(s => s.phone === phone).sort((a, b) => a.ts - b.ts);
  if (!list.length) return;
  state.storyViewer = { phone, list, idx: 0 };
  $('#story-viewer').classList.remove('hidden');
  showStory(0);
}

function clearStoryTimer() { if (state.storyTimer) { clearTimeout(state.storyTimer); state.storyTimer = null; } }

function showStory(idx) {
  const v = state.storyViewer;
  if (!v) return;
  if (idx < 0) idx = 0;
  if (idx >= v.list.length) { closeStories(); return; }
  v.idx = idx;
  const s = v.list[idx];
  clearStoryTimer();
  const name = s.phone === state.me.phone ? 'Ваша история' : (contactName(s.phone) || s.name);
  $('#story-name').textContent = name;
  $('#story-time').textContent = fmtTime(s.ts);
  $('#story-ava').outerHTML = avaEl(s.phone, name, '', 'story-ava');
  const body = $('#story-content');
  if (s.type === 'image') {
    body.className = 'story-content';
    body.innerHTML = '<img src="' + esc(s.media) + '" alt="история">';
  } else {
    body.className = 'story-content ' + s.bg;
    body.style.color = '#fff';
    body.textContent = s.text;
  }
  $('#story-progress').innerHTML = v.list.map((_, i) =>
    '<div class="seg ' + (i < idx ? 'done' : '') + (i === idx ? ' run' : '') + '"><div class="fill"></div></div>'
  ).join('');
  store.set('seen_' + s.id, '1');
  state.storyTimer = setTimeout(() => showStory(idx + 1), 5000);
  if (s.phone !== state.me.phone) renderStoriesRow();
}

function closeStories() {
  clearStoryTimer();
  state.storyViewer = null;
  $('#story-viewer').classList.add('hidden');
  renderStoriesRow();
}

/* ================= звонки WebRTC ================= */

const RTC_CFG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' }
    // Для сетей с строгим NAT добавьте TURN (см. README):
    // { urls: 'turn:ваш-turn-хост:3478', username: 'user', credential: 'pass' }
  ]
};

function startTimer() {
  if (!call || call.startTs) return;
  call.startTs = Date.now();
  call.timerInt = setInterval(() => {
    const s = Math.floor((Date.now() - call.startTs) / 1000);
    $('#call-timer').textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }, 1000);
}

function setCallStatus(t) { $('#call-status').textContent = t; }

function showCallUI(statusText) {
  setCallStatus(statusText);
  $('#call-timer').textContent = '';
  const c = state.contacts.find(c => c.phone === call.peer);
  const name = c && c.name ? c.name : call.peer;
  $('#call-name').textContent = name;
$('#call-ava').outerHTML = avaEl(call.peer, name, 'huge', 'call-ava');
  $('#call-screen').classList.remove('hidden');
  $('#volume-panel').classList.add('hidden');
  if (call.video && call.stream) {
    const lv = $('#local-video');
    lv.srcObject = call.stream;
    lv.classList.remove('hidden');
  } else {
    $('#local-video').classList.add('hidden');
  }
  if (call.video) {
    $('#call-ava-wrap').style.display = 'none';
    $('#call-name').style.display = 'none';
  } else {
    $('#call-ava-wrap').style.display = '';
    $('#call-name').style.display = '';
  }
}

function hideCallUI() {
  $('#call-screen').classList.add('hidden');
  $('#call-media').innerHTML = '';
  $('#local-video').classList.add('hidden');
}

function createPeer(peer, video, role, stream) {
  const pc = new RTCPeerConnection(RTC_CFG);
  call = { peer, video, role, pc, stream, startTs: null, timerInt: null, remoteEl: null, micOn: true, camOn: true };
  stream.getTracks().forEach(t => pc.addTrack(t, stream));
  pc.onicecandidate = e => {
    if (e.candidate) sendWs({ type: 'call', to: peer, data: { kind: 'ice', candidate: e.candidate } });
  };
  pc.ontrack = e => {
    const stream0 = e.streams[0];
    const el = document.createElement(call.video ? 'video' : 'audio');
    el.srcObject = stream0;
    el.autoplay = true;
    el.playsInline = true;
    el.volume = 0.8;
    if (call.video) { el.className = 'remote-video'; el.muted = false; }
    else el.style.display = 'none';
    $('#call-media').innerHTML = '';
    $('#call-media').appendChild(el);
    call.remoteEl = el;
    startTimer();
    setCallStatus('Соединено');
  };
  pc.onconnectionstatechange = () => {
    if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) endCall(false);
  };
}

async function startCall(peer, video) {
  if (call) return toast('Уже идёт вызов');
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: video ? { facingMode: 'user' } : false });
  } catch (e) { return toast('Нет доступа к микрофону или камере'); }
  createPeer(peer, video, 'caller', stream);
  try {
    const offer = await call.pc.createOffer();
    await call.pc.setLocalDescription(offer);
    sendWs({ type: 'call', to: peer, data: { kind: 'offer', sdp: offer.sdp, video } });
    showCallUI('Вызов…');
  } catch (e) {
    endCall(false);
    toast('Не удалось начать вызов');
  }
}

async function handleCallSignal(m) {
  const d = m.data || {};
  if (d.kind === 'offer') {
    if (call) { sendWs({ type: 'call', to: m.from, data: { kind: 'end' } }); return; }
    state.incoming = { from: m.from, sdp: d.sdp, video: !!d.video };
    const c = state.contacts.find(c => c.phone === m.from);
    const name = (c && c.name) || m.fromName || m.from;
    $('#in-name').textContent = name;
    $('#in-ava').outerHTML = avaEl(m.from, name, 'huge', 'in-ava');
    $('#incoming').classList.remove('hidden');
    return;
  }
  if (!call || call.peer !== m.from) return;
  if (d.kind === 'answer') {
    await call.pc.setRemoteDescription({ type: 'answer', sdp: d.sdp }).catch(() => {});
    (call.pendingIce || []).forEach(c => call.pc.addIceCandidate(c).catch(() => {}));
    call.pendingIce = [];
    setCallStatus('Соединение…');
  } else if (d.kind === 'ice') {
    if (call.pc.remoteDescription) call.pc.addIceCandidate(d.candidate).catch(() => {});
    else call.pendingIce = (call.pendingIce || []).concat(d.candidate);
  } else if (d.kind === 'end') {
    endCall(true);
  }
}

async function acceptCall() {
  const m = state.incoming;
  if (!m) return;
  state.incoming = null;
  $('#incoming').classList.add('hidden');
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: m.video ? { facingMode: 'user' } : false });
  } catch (e) {
    sendWs({ type: 'call', to: m.from, data: { kind: 'end' } });
    return toast('Нет доступа к микрофону или камере');
  }
  createPeer(m.from, m.video, 'answerer', stream);
  try {
    await call.pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
    (call.pendingIce || []).forEach(c => call.pc.addIceCandidate(c).catch(() => {}));
    call.pendingIce = [];
    const answer = await call.pc.createAnswer();
    await call.pc.setLocalDescription(answer);
    sendWs({ type: 'call', to: m.from, data: { kind: 'answer', sdp: answer.sdp } });
    showCallUI('Соединение…');
  } catch (e) {
    endCall(false);
    toast('Не удалось принять вызов');
  }
}

function declineCall() {
  const m = state.incoming;
  if (!m) return;
  state.incoming = null;
  $('#incoming').classList.add('hidden');
  sendWs({ type: 'call', to: m.from, data: { kind: 'end' } });
}

function endCall(remoteEnded) {
  if (!call) return;
  const c = call;
  call = null;
  if (!remoteEnded) sendWs({ type: 'call', to: c.peer, data: { kind: 'end' } });
  try { c.pc.close(); } catch (e) {}
  if (c.stream) c.stream.getTracks().forEach(t => t.stop());
  if (c.timerInt) clearInterval(c.timerInt);
  hideCallUI();
}

/* ================= модалки ================= */

function openModal(id) { $('#' + id).classList.remove('hidden'); }
function closeModal(id) { $('#' + id).classList.add('hidden'); }

function openQr() {
  const link = location.origin + '/?add=' + encodeURIComponent(state.me.phone);
  $('#qr-img').src = 'https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=' + encodeURIComponent(link);
  $('#qr-phone').textContent = state.me.phone;
  openModal('modal-qr');
}

async function saveProfile() {
  const name = $('#pf-name').value.trim();
  const about = $('#pf-about').value.trim();
  if (!name) { toast('Введите имя'); return; }
  try {
    const r = await api('/profile', { method: 'POST', body: { name, about } });
    state.me = r.profile;
    renderMe();
    renderContacts(); renderChats();
    closeModal('modal-profile');
    toast('Профиль обновлён');
  } catch (e) { toast(e.message); }
}

/* ================= события ================= */

function bindEvents() {
  // авторизация
  $('#btn-code').onclick = requestCode;
  $('#btn-verify').onclick = () => verifyCode(null);
  $('#btn-back-phone').onclick = () => { showStep('#step-phone'); authError(''); };
  $('#btn-finish').onclick = () => verifyCode($('#name-input').value.trim());
  $('#btn-back-code').onclick = () => showStep('#step-code');
  $('#phone-input').addEventListener('keydown', e => { if (e.key === 'Enter') requestCode(); });
  $('#code-input').addEventListener('keydown', e => { if (e.key === 'Enter') verifyCode(null); });
  $('#name-input').addEventListener('keydown', e => { if (e.key === 'Enter') verifyCode($('#name-input').value.trim()); });

  // табы
  $$('.tab').forEach(t => t.onclick = () => switchTab(t.dataset.tab));
  $('#btn-add-contact').onclick = () => { $('#ct-hint').textContent = ''; openModal('modal-contact'); };

  // чат
  $('#btn-back').onclick = () => { state.current = null; $('#chat-screen').classList.add('hidden'); renderChats(); };
  $('#btn-send').onclick = sendMsg;
  $('#msg-input').addEventListener('keydown', e => { if (e.key === 'Enter') sendMsg(); });
  let typingSent = 0;
  $('#msg-input').addEventListener('input', () => {
    if (Date.now() - typingSent > 1800) { typingSent = Date.now(); sendWs({ type: 'typing', to: state.current }); }
  });
  $('#btn-call-audio').onclick = () => startCall(state.current, false);
  $('#btn-call-video').onclick = () => startCall(state.current, true);
  $('#chat-peer-box').onclick = () => {};

  // настройки
  $('#btn-settings').onclick = () => { renderThemes(); openModal('modal-settings'); };
  $('#btn-close-settings').onclick = () => closeModal('modal-settings');
  $('#btn-show-qr').onclick = openQr;
  $('#btn-close-qr').onclick = () => closeModal('modal-qr');
  $('#btn-edit-profile').onclick = () => {
    $('#pf-name').value = state.me.name || '';
    $('#pf-about').value = state.me.about || '';
    closeModal('modal-settings');
    openModal('modal-profile');
  };
  $('#btn-save-profile').onclick = saveProfile;
  $('#btn-close-profile').onclick = () => closeModal('modal-profile');
  $('#btn-logout').onclick = logout;

  // контакт
  $('#btn-save-contact').onclick = saveContact;
  $('#btn-close-contact').onclick = () => closeModal('modal-contact');

  // история
  $('#btn-post-story').onclick = postStory;
  $('#btn-close-story').onclick = () => closeModal('modal-story');
  $$('#story-bgs .bg-chip[data-bg]').forEach(b => b.onclick = () => {
    state.storyBg = b.dataset.bg; state.storyMedia = null;
    $$('#story-bgs .bg-chip').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
  });
  $('#bg-photo').onclick = () => $('#story-file').click();
  $('#story-file').onchange = e => {
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 1.4 * 1024 * 1024) { toast('Фото слишком большое (до 1.4 МБ)'); return; }
    const reader = new FileReader();
    reader.onload = () => {
      state.storyMedia = reader.result;
      $$('#story-bgs .bg-chip').forEach(x => x.classList.remove('active'));
      $('#bg-photo').classList.add('active');
    };
    reader.readAsDataURL(f);
  };

  // просмотр историй
  $('#btn-close-story-viewer').onclick = closeStories;
  $('#story-prev').onclick = () => showStory(state.storyViewer ? state.storyViewer.idx - 1 : 0);
  $('#story-next').onclick = () => showStory(state.storyViewer ? state.storyViewer.idx + 1 : 0);

  // звонок
  $('#btn-end').onclick = () => endCall(false);
  $('#btn-mic').onclick = () => {
    if (!call) return;
    call.micOn = !call.micOn;
    call.stream.getAudioTracks().forEach(t => t.enabled = call.micOn);
    $('#btn-mic').classList.toggle('off', !call.micOn);
  };
  $('#btn-cam').onclick = () => {
    if (!call || !call.video) return;
    call.camOn = !call.camOn;
    call.stream.getVideoTracks().forEach(t => t.enabled = call.camOn);
    $('#btn-cam').classList.toggle('off', !call.camOn);
  };
  $('#btn-vol').onclick = () => $('#volume-panel').classList.toggle('hidden');
  $('#volume-slider').oninput = e => { if (call && call.remoteEl) call.remoteEl.volume = e.target.value / 100; };

  // входящий
  $('#btn-accept').onclick = acceptCall;
  $('#btn-decline').onclick = declineCall;
}

/* ================= старт ================= */

(function init() {
  initStars();
  applyTheme(store.get('theme') || 'space');
  bindEvents();
  if (state.token) {
    enterApp().catch(() => {});
  }
})();
