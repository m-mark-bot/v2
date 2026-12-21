'use strict';
/*
  VOX - сервер мессенджера
  Регистрация по коду подтверждения, сообщения, истории, WebRTC-сигналинг.
  Хранение: файл data.json рядом с server.js (замените на настоящую БД для продакшена).
*/

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const SMS_MODE = (process.env.SMS_MODE || 'demo').toLowerCase(); // demo | provider
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = path.join(__dirname, 'data.json');
const CODE_TTL = 5 * 60 * 1000;        // код живет 5 минут
const STORY_TTL = 24 * 60 * 60 * 1000; // история живет сутки

let db = { users: {}, tokens: {}, chats: {}, stories: [] };
const pendingCodes = {};
const sockets = new Map(); // phone -> Set<ws>

function loadDb() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    db = { users: {}, tokens: {}, chats: {}, stories: [], ...parsed };
  } catch (e) { /* первого запуска файла еще нет */ }
}
function saveDb() {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); }
  catch (e) { console.error('Не удалось сохранить базу:', e.message); }
}
loadDb();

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
const chatKey = (a, b) => [a, b].sort().join('|');
const genToken = () => crypto.randomBytes(24).toString('hex');
const genId = () => crypto.randomBytes(8).toString('hex');
function hueFor(phone) { let h = 0; for (const ch of phone) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; }
function publicProfile(u) { return { phone: u.phone, name: u.name, about: u.about || '', hue: u.hue }; }

function sendJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req, limit = 3 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('too-large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await apiRoute(req, res, url);
    return staticRoute(req, res, url);
  } catch (err) {
    if (err.message === 'too-large') return sendJSON(res, 413, { ok: false, error: 'Файл слишком большой' });
    console.error(err);
    sendJSON(res, 500, { ok: false, error: 'Ошибка сервера' });
  }
});

async function apiRoute(req, res, url) {
  const p = url.pathname;

  if (req.method === 'POST' && p === '/api/request-code') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const phone = normPhone(body.phone);
    if (!/^\+\d{7,15}$/.test(phone)) return sendJSON(res, 400, { ok: false, error: 'Введите корректный номер' });
    const code = String(Math.floor(1000 + Math.random() * 9000));
    pendingCodes[phone] = { code, expires: Date.now() + CODE_TTL };
    if (SMS_MODE === 'demo') {
      console.log('=== VOX DEMO · код для ' + phone + ': ' + code + ' ===');
      return sendJSON(res, 200, { ok: true, demoCode: code });
    }
    // --- НАСТОЯЩИЕ СМС: подключите провайдера здесь (подробности в README) ---
    // Пример: await smsProvider.send(phone, 'VOX: код ' + code);
    console.log('=== VOX · код для ' + phone + ': ' + code + ' (SMS_MODE=provider, отправка не настроена) ===');
    return sendJSON(res, 200, { ok: true, demoCode: code });
  }

  if (req.method === 'POST' && p === '/api/verify') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const phone = normPhone(body.phone);
    const code = String(body.code || '').trim();
    const rec = pendingCodes[phone];
    if (!rec || rec.expires < Date.now()) return sendJSON(res, 400, { ok: false, error: 'Код устарел, запросите новый' });
    if (rec.code !== code) return sendJSON(res, 400, { ok: false, error: 'Неверный код' });
    if (!body.name && !db.users[phone]) return sendJSON(res, 200, { ok: true, needName: true });
    const name = String(body.name || '').trim().slice(0, 40) || 'Пользователь';
    if (!db.users[phone]) db.users[phone] = { phone, name, about: '', hue: hueFor(phone), regAt: Date.now() };
    const token = genToken();
    db.tokens[token] = phone;
    saveDb();
    delete pendingCodes[phone];
    return sendJSON(res, 200, { ok: true, token, profile: publicProfile(db.users[phone]) });
  }

  const me = db.tokens[req.headers['x-token']];
  if (!me) return sendJSON(res, 401, { ok: false, error: 'Требуется вход' });

  if (req.method === 'GET' && p === '/api/me') {
    return sendJSON(res, 200, { ok: true, profile: publicProfile(db.users[me]) });
  }

  if (req.method === 'POST' && p === '/api/profile') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const u = db.users[me];
    if (body.name) u.name = String(body.name).trim().slice(0, 40) || u.name;
    if (body.about !== undefined) u.about = String(body.about).trim().slice(0, 140);
    saveDb();
    return sendJSON(res, 200, { ok: true, profile: publicProfile(u) });
  }

  if (req.method === 'GET' && p === '/api/lookup') {
    const phones = String(url.searchParams.get('phones') || '').split(',').map(normPhone).filter(Boolean);
    const registered = {};
    for (const ph of phones) if (db.users[ph]) registered[ph] = publicProfile(db.users[ph]);
    return sendJSON(res, 200, { ok: true, registered });
  }

  if (req.method === 'GET' && p === '/api/history') {
    const peer = normPhone(url.searchParams.get('peer'));
    if (!peer) return sendJSON(res, 400, { ok: false, error: 'Нет адресата' });
    return sendJSON(res, 200, { ok: true, messages: db.chats[chatKey(me, peer)] || [] });
  }

  if (req.method === 'GET' && p === '/api/stories') {
    const now = Date.now();
    const list = db.stories.filter(s => now - s.ts < STORY_TTL).slice(-100);
    return sendJSON(res, 200, {
      ok: true,
      stories: list.map(s => ({ ...s, name: (db.users[s.phone] || {}).name || s.phone }))
    });
  }

  if (req.method === 'POST' && p === '/api/story') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const type = body.type === 'image' ? 'image' : 'text';
    if (type === 'text' && !String(body.text || '').trim()) return sendJSON(res, 400, { ok: false, error: 'Пустая история' });
    if (type === 'image' && typeof body.media !== 'string') return sendJSON(res, 400, { ok: false, error: 'Нет фото' });
    const story = {
      id: genId(),
      phone: me,
      type,
      text: String(body.text || '').slice(0, 300),
      media: type === 'image' ? String(body.media).slice(0, 2000000) : '',
      bg: String(body.bg || 'bg-1'),
      ts: Date.now()
    };
    db.stories.push(story);
    if (db.stories.length > 300) db.stories = db.stories.slice(-300);
    saveDb();
    return sendJSON(res, 200, { ok: true, id: story.id });
  }

  sendJSON(res, 404, { ok: false, error: 'Не найдено' });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function staticRoute(req, res, url) {
  let p = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Не найдено');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

// ---------------- WebSocket: доставка сообщений и звонки ----------------

const wss = new WebSocketServer({ server, path: '/ws' });

function deliver(phone, obj) {
  const set = sockets.get(phone);
  if (!set) return false;
  const data = JSON.stringify(obj);
  let ok = false;
  for (const ws of set) if (ws.readyState === 1) { ws.send(data); ok = true; }
  return ok;
}
function broadcastPresence() {
  const online = [...sockets.keys()];
  const data = JSON.stringify({ type: 'presence', online });
  for (const set of sockets.values()) for (const ws of set) if (ws.readyState === 1) ws.send(data);
}

wss.on('connection', (ws) => {
  let phone = null;
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch (e) { return; }

    if (m.type === 'auth') {
      const p = db.tokens[m.token];
      if (!p) { ws.send(JSON.stringify({ type: 'auth-error' })); return; }
      phone = p;
      if (!sockets.has(p)) sockets.set(p, new Set());
      sockets.get(p).add(ws);
      ws.send(JSON.stringify({ type: 'auth-ok' }));
      broadcastPresence();
      return;
    }
    if (!phone) return;

    if (m.type === 'msg') {
      const to = normPhone(m.to);
      const text = String(m.text || '').slice(0, 4000);
      if (!db.users[to] || !text) return;
      const msg = { from: phone, to, text, ts: Date.now() };
      const key = chatKey(phone, to);
      if (!db.chats[key]) db.chats[key] = [];
      db.chats[key].push(msg);
      saveDb();
      deliver(to, { type: 'msg', from: phone, text, ts: msg.ts, fromName: (db.users[phone] || {}).name });
      deliver(phone, { type: 'msg-sent', to, ts: msg.ts });
    } else if (m.type === 'typing') {
      deliver(normPhone(m.to), { type: 'typing', from: phone });
    } else if (m.type === 'call' && m.data) {
      deliver(normPhone(m.to), { type: 'call', from: phone, fromName: (db.users[phone] || {}).name, data: m.data });
    } else if (m.type === 'seen') {
      deliver(normPhone(m.to), { type: 'seen', from: phone });
    }
  });

  ws.on('close', () => {
    if (!phone) return;
    const set = sockets.get(phone);
    if (set) { set.delete(ws); if (!set.size) sockets.delete(phone); }
    broadcastPresence();
  });
});

server.listen(PORT, () => {
  console.log('');
  console.log('  VOX · сервер запущен');
  console.log('  Откройте в браузере: http://localhost:' + PORT);
  console.log('  Режим СМС: ' + SMS_MODE + (SMS_MODE === 'demo' ? ' (код виден на экране и в консоли)' : ''));
  console.log('');
});
