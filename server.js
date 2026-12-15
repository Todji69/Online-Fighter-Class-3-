const http = require('http');
const { randomInt } = require('crypto');
const PORT = process.env.PORT || 10000;
const rooms = new Map();
const processedMatches = new Set();
const regions = [
  { id: 'europe', name: 'Европа' }, { id: 'america', name: 'Америка' },
  { id: 'asia', name: 'Азия' }, { id: 'international', name: 'Международный' },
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
    req.on('data', c => {
      raw += c;
      if (raw.length > 1e6) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      if (!raw) return resolve(null);
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}
function cleanNick(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 24);
}
function playerId(nick) {
  return cleanNick(nick).toLocaleLowerCase('ru-RU');
}
async function sheetsRequest(method, payload) {
  const endpoint = process.env.FC3_SHEETS_URL;
  const secret = process.env.FC3_SHEETS_SECRET;
  if (!endpoint || !secret) throw new Error('Не настроено подключение Google Таблицы на сервере.');
  const response = await fetch(endpoint, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify({ ...payload, secret }) : undefined,
    redirect: 'follow'
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('Google Таблица вернула некорректный ответ.'); }
  if (!response.ok || data.success === false) throw new Error(data.error || `Google Таблица: HTTP ${response.status}`);
  return data;
}
async function registerSheetPlayer(nick) {
  return sheetsRequest('POST', { action: 'register', id: playerId(nick), nickname: nick });
}
async function getLeaderboard() {
  const data = await sheetsRequest('GET');
  const players = Array.isArray(data.players) ? data.players : [];
  return players.map(p => ({
    nick: cleanNick(p.nickname || p.nick || 'Игрок'),
    elo: Number(p.elo) || 1200,
    wins: Number(p.wins) || 0,
    losses: Number(p.losses) || 0
  })).sort((a, b) => b.elo - a.elo || a.nick.localeCompare(b.nick, 'ru'));
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/health' && req.method === 'GET')
      return send(res, 200, { ok: true, service: 'Fight Class 3 online', regions });

    if (url.pathname === '/api/leaderboard' && req.method === 'GET') {
      const players = await getLeaderboard();
      return send(res, 200, { players });
    }

    if (url.pathname === '/api/rating/result' && req.method === 'POST') {
      const body = await readBody(req);
      const roomId = String(body && body.roomId || '');
      const room = rooms.get(roomId);
      if (!room || room.status !== 'playing' || !room.guest)
        return send(res, 400, { error: 'Матч не найден или ещё не начался.' });
      if (processedMatches.has(roomId))
        return send(res, 200, { ok: true, duplicate: true, players: await getLeaderboard() });

      const hostNick = cleanNick(room.hostNick);
      const guestNick = cleanNick(room.guest.nick);
      const p1Nick = cleanNick(body && body.p1Nick);
      const p2Nick = cleanNick(body && body.p2Nick);
      const same = (a, b) => playerId(a) === playerId(b);
      const validPair = (same(p1Nick, hostNick) && same(p2Nick, guestNick)) ||
                        (same(p1Nick, guestNick) && same(p2Nick, hostNick));
      if (!hostNick || !guestNick || same(hostNick, guestNick) || !validPair)
        return send(res, 403, { error: 'Имена игроков не совпадают с участниками лобби.' });

      const winnerNick = body.p1Won ? p1Nick : p2Nick;
      const loserNick = body.p1Won ? p2Nick : p1Nick;
      await registerSheetPlayer(hostNick);
      await registerSheetPlayer(guestNick);
      const result = await sheetsRequest('POST', {
        action: 'match', winnerId: playerId(winnerNick), loserId: playerId(loserNick)
      });
      processedMatches.add(roomId);
      return send(res, 200, { ok: true, eloChange: result.eloChange, players: await getLeaderboard() });
    }

    if (url.pathname === '/api/servers' && req.method === 'GET')
      return send(res, 200, regions.map(r => ({ ...r,
        waiting: [...rooms.values()].filter(x => x.status === 'waiting').length,
        rooms: rooms.size
      })));

    if (url.pathname === '/api/rooms' && req.method === 'GET') {
      const out = {};
      for (const [id, r] of rooms)
        if (Date.now() - r.createdAt < 20 * 60 * 1000 && r.status === 'waiting') out[id] = r;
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

    const m = url.pathname.match(/^\/api\/rooms\/([0-9]{6})(?:\/(answer|guest|status))?$/);
    if (!m) return send(res, 404, { error: 'Not found' });
    const [, id, part] = m;
    const room = rooms.get(id);
    if (!room) return send(res, 404, { error: 'Комната не найдена или устарела' });
    if (!part && req.method === 'GET') return send(res, 200, room);
    if (!part && req.method === 'DELETE') { rooms.delete(id); return send(res, 200, { ok: true }); }
    if (part === 'answer' && req.method === 'GET') return send(res, 200, room.answer || null);
    if (part === 'answer' && req.method === 'PUT') { room.answer = await readBody(req); return send(res, 200, { ok: true }); }
    if (part === 'guest' && req.method === 'PUT') { room.guest = await readBody(req); room.status = 'playing'; return send(res, 200, { ok: true }); }
    if (part === 'status' && req.method === 'PUT') { room.status = await readBody(req); return send(res, 200, { ok: true }); }
    return send(res, 405, { error: 'Method not allowed' });
  } catch (error) {
    console.error(error);
    return send(res, 500, { error: error.message || 'Внутренняя ошибка сервера' });
  }
});

setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, r] of rooms) if (Number(r.createdAt || 0) < cutoff) {
    rooms.delete(id);
    processedMatches.delete(id);
  }
}, 60000).unref();
server.listen(PORT, '0.0.0.0', () => console.log(`Fight Class 3 server listening on ${PORT}`));
