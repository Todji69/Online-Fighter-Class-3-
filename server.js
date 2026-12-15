const http = require('http');
const { randomInt } = require('crypto');

const PORT = process.env.PORT || 10000;
const SHEETS_URL = process.env.FC3_SHEETS_URL || '';
const SHEETS_SECRET = process.env.FC3_SHEETS_SECRET || '';
const rooms = new Map();
const processedMatches = new Set();
const regions = [
  { id: 'europe', name: 'Европа' },
  { id: 'america', name: 'Америка' },
  { id: 'asia', name: 'Азия' },
  { id: 'international', name: 'Международный' },
  { id: 'tournament', name: 'Турнирный' }
];

function send(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1e6) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve(null);
      try { resolve(JSON.parse(raw)); }
      catch (error) { reject(error); }
    });
    req.on('error', reject);
  });
}

function playerId(nickname) {
  return String(nickname || '').trim().toLowerCase();
}

async function sheetsRequest(method, data) {
  if (!SHEETS_URL || !SHEETS_SECRET) {
    const error = new Error('Не настроено подключение Google Таблицы на сервере.');
    error.status = 503;
    throw error;
  }
  const options = { method, redirect: 'follow' };
  if (method !== 'GET') {
    options.headers = { 'Content-Type': 'text/plain;charset=utf-8' };
    options.body = JSON.stringify({ ...data, secret: SHEETS_SECRET });
  }
  const response = await fetch(SHEETS_URL, options);
  const text = await response.text();
  let result;
  try { result = JSON.parse(text); }
  catch { throw new Error('Google Apps Script вернул не JSON. Проверьте URL и публикацию Web App.'); }
  if (!response.ok) throw new Error(`Google Apps Script: HTTP ${response.status}`);
  if (result.success === false) throw new Error(result.error || 'Ошибка Google Таблицы');
  return result;
}

async function registerPlayer(nickname) {
  const nick = String(nickname || '').trim().slice(0, 32);
  if (!nick) throw new Error('Не указан ник игрока');
  return sheetsRequest('POST', { action: 'register', id: playerId(nick), nickname: nick });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  const url = new URL(req.url, 'http://localhost');

  try {
    if (url.pathname === '/health') {
      return send(res, 200, { ok: true, service: 'Fight Class 3 online', regions });
    }

    if (url.pathname === '/api/servers') {
      return send(res, 200, regions.map(region => ({
        ...region,
        waiting: [...rooms.values()].filter(room => room.status === 'waiting').length,
        rooms: rooms.size
      })));
    }

    if (url.pathname === '/api/leaderboard' && req.method === 'GET') {
      const result = await sheetsRequest('GET');
      return send(res, 200, { players: Array.isArray(result.players) ? result.players : [] });
    }

    if (url.pathname === '/api/rooms' && req.method === 'GET') {
      const out = {};
      for (const [id, room] of rooms) {
        if (Date.now() - room.createdAt < 20 * 60 * 1000 && room.status === 'waiting') out[id] = room;
      }
      return send(res, 200, out);
    }

    if (url.pathname === '/api/rooms' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.offer) return send(res, 400, { error: 'Не получено предложение WebRTC' });
      let id;
      do { id = String(randomInt(100000, 1000000)); } while (rooms.has(id));
      rooms.set(id, { ...body, createdAt: Date.now(), status: 'waiting' });
      return send(res, 201, { name: id });
    }

    if (url.pathname === '/api/rating/result' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.roomId || !body.p1Nick || !body.p2Nick || typeof body.p1Won !== 'boolean') {
        return send(res, 400, { error: 'Некорректные данные матча' });
      }
      const room = rooms.get(String(body.roomId));
      if (!room) return send(res, 404, { error: 'Комната не найдена или устарела' });
      const p1 = String(body.p1Nick).trim();
      const p2 = String(body.p2Nick).trim();
      const hostNick = String(room.hostNick || room.nick || '').trim();
      const guestNick = String(room.guest && room.guest.nick || '').trim();
      if (!hostNick || !guestNick || playerId(p1) !== playerId(hostNick) || playerId(p2) !== playerId(guestNick)) {
        return send(res, 403, { error: 'Игроки матча не совпадают с участниками комнаты' });
      }
      const matchKey = `${body.roomId}:${playerId(p1)}:${playerId(p2)}`;
      if (processedMatches.has(matchKey)) return send(res, 200, { success: true, alreadyProcessed: true });

      await registerPlayer(p1);
      await registerPlayer(p2);
      const winnerId = playerId(body.p1Won ? p1 : p2);
      const loserId = playerId(body.p1Won ? p2 : p1);
      const result = await sheetsRequest('POST', { action: 'match', winnerId, loserId });
      processedMatches.add(matchKey);
      return send(res, 200, { success: true, eloChange: result.eloChange });
    }

    const match = url.pathname.match(/^\/api\/rooms\/([0-9]{6})(?:\/(answer|guest|status))?$/);
    if (!match) return send(res, 404, { error: 'Not found' });
    const [, id, part] = match;
    const room = rooms.get(id);
    if (!room) return send(res, 404, { error: 'Комната не найдена или устарела' });

    if (!part && req.method === 'GET') return send(res, 200, room);
    if (!part && req.method === 'DELETE') {
      rooms.delete(id);
      for (const key of processedMatches) if (key.startsWith(`${id}:`)) processedMatches.delete(key);
      return send(res, 200, { ok: true });
    }
    if (part === 'answer' && req.method === 'GET') return send(res, 200, room.answer || null);
    if (part === 'answer' && req.method === 'PUT') {
      room.answer = await readBody(req);
      return send(res, 200, { ok: true });
    }
    if (part === 'guest' && req.method === 'PUT') {
      room.guest = await readBody(req);
      room.status = 'playing';
      return send(res, 200, { ok: true });
    }
    if (part === 'status' && req.method === 'PUT') {
      room.status = await readBody(req);
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: 'Method not allowed' });
  } catch (error) {
    console.error('Request error:', error);
    return send(res, error.status || 500, { error: error.message || 'Внутренняя ошибка сервера' });
  }
});

setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, room] of rooms) {
    if (Number(room.createdAt || 0) < cutoff) {
      rooms.delete(id);
      for (const key of processedMatches) if (key.startsWith(`${id}:`)) processedMatches.delete(key);
    }
  }
}, 60000).unref();

server.listen(PORT, '0.0.0.0', () => console.log(`Fight Class 3 server listening on ${PORT}`));
