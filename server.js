const http = require('http');
const { randomInt } = require('crypto');
const PORT = process.env.PORT || 10000;
const rooms = new Map();
const regions = [
  { id: 'europe', name: 'Европа' }, { id: 'america', name: 'Америка' },
  { id: 'asia', name: 'Азия' }, { id: 'international', name: 'Международный' },
  { id: 'tournament', name: 'Турнирный' }
];
function send(res, status, data) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' }); res.end(JSON.stringify(data)); }
function readBody(req) { return new Promise((resolve, reject) => { let raw=''; req.on('data', c => { raw += c; if(raw.length > 1e6) reject(new Error('Body too large')); }); req.on('end', () => { if(!raw) return resolve(null); try { resolve(JSON.parse(raw)); } catch(e) { reject(e); } }); }); }
const server = http.createServer(async (req,res) => {
  if(req.method === 'OPTIONS') return send(res,204,{});
  const url = new URL(req.url, 'http://localhost');
  if(url.pathname === '/health') return send(res,200,{ok:true,service:'Fight Class 3 online',regions});
  if(url.pathname === '/api/servers') return send(res,200,regions.map(r=>({...r,waiting:[...rooms.values()].filter(x=>x.status==='waiting').length,rooms:rooms.size})));
  if(url.pathname === '/api/rooms' && req.method === 'GET') { const out={}; for(const [id,r] of rooms) if(Date.now()-r.createdAt < 20*60*1000 && r.status==='waiting') out[id]=r; return send(res,200,out); }
  if(url.pathname === '/api/rooms' && req.method === 'POST') { const body=await readBody(req); if(!body || !body.offer) return send(res,400,{error:'Не получено предложение WebRTC'}); let id; do{id=String(randomInt(100000,1000000));}while(rooms.has(id)); rooms.set(id,{...body,createdAt:Date.now(),status:'waiting'}); return send(res,201,{name:id}); }
  const m=url.pathname.match(/^\/api\/rooms\/([0-9]{6})(?:\/(answer|guest|status))?$/);
  if(!m) return send(res,404,{error:'Not found'});
  const [,id,part]=m; const room=rooms.get(id); if(!room) return send(res,404,{error:'Комната не найдена или устарела'});
  if(!part && req.method==='GET') return send(res,200,room);
  if(!part && req.method==='DELETE'){rooms.delete(id); return send(res,200,{ok:true});}
  if(part==='answer' && req.method==='GET') return send(res,200,room.answer || null);
  if(part==='answer' && req.method==='PUT'){room.answer=await readBody(req); return send(res,200,{ok:true});}
  if(part==='guest' && req.method==='PUT'){room.guest=await readBody(req); room.status='playing'; return send(res,200,{ok:true});}
  if(part==='status' && req.method==='PUT'){room.status=await readBody(req); return send(res,200,{ok:true});}
  return send(res,405,{error:'Method not allowed'});
});
setInterval(()=>{const cutoff=Date.now()-30*60*1000; for(const [id,r] of rooms) if(Number(r.createdAt||0)<cutoff) rooms.delete(id);},60000).unref();
server.listen(PORT,'0.0.0.0',()=>console.log(`Fight Class 3 server listening on ${PORT}`));
