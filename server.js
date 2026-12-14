import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 3000);
const REGIONS = ['europe', 'america', 'asia', 'international', 'tournament'];
const regionNames = { europe:'Европа', america:'Америка', asia:'Азия', international:'Международный', tournament:'Турнирный' };
const rooms = new Map();
const queues = new Map(REGIONS.map(r => [r, []]));
const tournaments = new Map();
const sockets = new Map();
const matches = new Map();
const json = (res, code, data) => { res.writeHead(code, {'content-type':'application/json; charset=utf-8','access-control-allow-origin':'*','access-control-allow-headers':'content-type','access-control-allow-methods':'GET,POST,DELETE,OPTIONS'}); res.end(JSON.stringify(data)); };
const readBody = req => new Promise((resolve,reject)=>{let s='';req.on('data',c=>s+=c);req.on('end',()=>{try{resolve(s?JSON.parse(s):{});}catch(e){reject(e);}});req.on('error',reject);});
const safeNick = n => String(n || 'Игрок').trim().replace(/[<>\u0000-\u001f]/g,'').slice(0,20) || 'Игрок';
const publicRoom = r => ({id:r.id,code:r.id,region:r.region,regionName:regionNames[r.region],hostNick:r.hostNick,status:r.status,createdAt:r.createdAt,players:r.players.length});
const newRoomCode = () => { let code; do { code=String(Math.floor(100000+Math.random()*900000)); } while(rooms.has(code)); return code; };
const broadcast = (roomId, payload, except=null) => { for (const [ws, meta] of sockets) if (meta.roomId===roomId && ws!==except && ws.readyState===1) ws.send(JSON.stringify(payload)); };
function makeTournament(region, creator) {
  const id=randomUUID(); const t={id,region,creator:safeNick(creator),status:'waiting',round:1,players:[],rounds:[[],[],[]],createdAt:Date.now()};
  tournaments.set(id,t); return t;
}
function snapshotTournament(t) { return {id:t.id,region:t.region,status:t.status,round:t.round,players:t.players.map(p=>({nick:p.nick,eliminated:!!p.eliminated})),rounds:t.rounds,createdAt:t.createdAt}; }

const server=http.createServer(async(req,res)=>{
  if(req.method==='OPTIONS') return json(res,204,{});
  const url=new URL(req.url,'http://localhost'); const path=url.pathname;
  try {
    if(req.method==='GET' && path==='/health') return json(res,200,{ok:true,service:'Fight Class 3 online',regions:REGIONS.map(id=>({id,name:regionNames[id]}))});
    if(req.method==='GET' && path==='/api/servers') return json(res,200,REGIONS.map(id=>({id,name:regionNames[id],waiting:queues.get(id).length,rooms:[...rooms.values()].filter(r=>r.region===id&&r.status==='waiting').length})));
    if(req.method==='GET' && path==='/api/rooms') { const region=url.searchParams.get('region'); return json(res,200,[...rooms.values()].filter(r=>(!region||r.region===region)&&r.status==='waiting').map(publicRoom)); }
    if(req.method==='POST' && path==='/api/rooms') { const b=await readBody(req); if(!REGIONS.includes(b.region)) return json(res,400,{error:'Неизвестный сервер'}); const r={id:newRoomCode(),region:b.region,hostNick:safeNick(b.nick),status:'waiting',players:[safeNick(b.nick)],spectators:[],createdAt:Date.now()}; rooms.set(r.id,r); return json(res,201,publicRoom(r)); }
    if(req.method==='POST' && /^\/api\/rooms\/\d{6}\/join$/.test(path)) { const code=path.split('/')[3],r=rooms.get(code),b=await readBody(req); if(!r)return json(res,404,{error:'Комната не найдена'}); if(r.status!=='waiting'||r.players.length>=2)return json(res,409,{error:'Комната уже заполнена'}); const nick=safeNick(b.nick); r.players.push(nick); r.status='playing'; return json(res,200,{ok:true,code:r.id,hostNick:r.hostNick,players:r.players.length}); }
    if(req.method==='POST' && path==='/api/queue/join') { const b=await readBody(req); if(!REGIONS.includes(b.region)) return json(res,400,{error:'Неизвестный сервер'}); const nick=safeNick(b.nick), q=queues.get(b.region); if(q.some(p=>p.nick.toLowerCase()===nick.toLowerCase())) return json(res,409,{error:'Этот ник уже стоит в очереди'}); const player={id:randomUUID(),nick,joinedAt:Date.now()}; q.push(player); if(q.length>=2){const a=q.shift(),c=q.shift(); const m={id:randomUUID(),region:b.region,players:[a,c],status:'waiting',spectators:[],createdAt:Date.now()};matches.set(m.id,m);return json(res,200,{status:'matched',matchId:m.id,opponent:a.id===player.id?c.nick:a.nick,region:b.region});} return json(res,200,{status:'waiting',ticket:player.id,region:b.region,position:q.length}); }
    if(req.method==='POST' && path==='/api/queue/leave') { const b=await readBody(req); let removed=false; for(const q of queues.values()){const n=q.length;q.splice(0,q.length,...q.filter(p=>p.id!==b.ticket));removed ||= n!==q.length;} return json(res,200,{ok:true,removed}); }
    if(req.method==='POST' && path==='/api/tournaments') { const b=await readBody(req); if(!REGIONS.includes(b.region))return json(res,400,{error:'Неизвестный сервер'}); const t=makeTournament(b.region,b.nick); return json(res,201,snapshotTournament(t)); }
    if(req.method==='GET' && path==='/api/tournaments') return json(res,200,[...tournaments.values()].filter(t=>t.status==='waiting').map(snapshotTournament));
    if(req.method==='POST' && path.startsWith('/api/tournaments/') && path.endsWith('/join')) { const id=path.split('/')[3],t=tournaments.get(id),b=await readBody(req); if(!t)return json(res,404,{error:'Турнир не найден'}); if(t.status!=='waiting')return json(res,409,{error:'Турнир уже начался'}); const nick=safeNick(b.nick); if(t.players.some(p=>p.nick.toLowerCase()===nick.toLowerCase()))return json(res,409,{error:'Ник уже участвует'}); if(t.players.length>=8)return json(res,409,{error:'Турнир заполнен (максимум 8 игроков)'}); t.players.push({id:randomUUID(),nick,eliminated:false}); if(t.players.length===8){t.status='running';t.round=1;t.rounds[0]=Array.from({length:4},(_,i)=>({match:i+1,players:[t.players[i*2].nick,t.players[i*2+1].nick],winner:null}));} return json(res,200,snapshotTournament(t)); }
    if(req.method==='POST' && path.startsWith('/api/tournaments/') && path.endsWith('/result')) { const id=path.split('/')[3],t=tournaments.get(id),b=await readBody(req); if(!t)return json(res,404,{error:'Турнир не найден'}); if(t.status!=='running')return json(res,409,{error:'Турнир ещё не начался'}); if(![1,2,3].includes(Number(b.round)))return json(res,400,{error:'Раунд должен быть 1, 2 или 3'}); const list=t.rounds[Number(b.round)-1]||[]; const match=list.find(m=>m.match===Number(b.match)); if(!match)return json(res,404,{error:'Матч не найден'}); if(!match.players.includes(b.winner))return json(res,400,{error:'Победитель не участвует в этом матче'}); match.winner=b.winner; if(list.length && list.every(m=>m.winner)){ if(t.round===3){t.status='finished';t.champion=list[0].winner;} else {const winners=list.map(m=>m.winner);t.round++;t.rounds[t.round-1]=Array.from({length:winners.length/2},(_,i)=>({match:i+1,players:[winners[i*2],winners[i*2+1]],winner:null}));} } return json(res,200,{...snapshotTournament(t),champion:t.champion||null}); }
    if(req.method==='GET' && path.startsWith('/api/tournaments/')) {const t=tournaments.get(path.split('/')[3]);return t?json(res,200,snapshotTournament(t)):json(res,404,{error:'Турнир не найден'});}
    if(req.method==='POST' && path==='/api/rooms/close') {const b=await readBody(req);rooms.delete(b.roomId);return json(res,200,{ok:true});}
    return json(res,404,{error:'Маршрут не найден'});
  } catch(e) { return json(res,400,{error:e.message||'Ошибка запроса'}); }
});
const wss=new WebSocketServer({server,path:'/ws'});
wss.on('connection',(ws,req)=>{
  const u=new URL(req.url,'http://localhost'); const roomId=u.searchParams.get('room'); const role=u.searchParams.get('role')||'player';
  if(!roomId || (!rooms.has(roomId)&&!matches.has(roomId))){ws.close(1008,'Комната не найдена');return;}
  const room=rooms.get(roomId)||matches.get(roomId); if(role==='spectator'){room.spectators??=[];room.spectators.push(ws);} else {room.players??=[];}
  sockets.set(ws,{roomId,role}); broadcast(roomId,{type:'presence',players:room.players?.length||0,spectators:room.spectators?.length||0},ws);
  ws.on('message',raw=>{let msg;try{msg=JSON.parse(raw.toString());}catch{return;} if(!['input','state','signal','chat','match_start','match_end','hello','welcome','duel_invite','start_match','guest_input','state_sync','elo_result'].includes(msg.type))return; if(role==='spectator'&&['input','state','match_start','start_match','guest_input'].includes(msg.type))return; broadcast(roomId,{...msg,from:role},ws);});
  ws.on('close',()=>{const meta=sockets.get(ws);sockets.delete(ws);if(room.spectators)room.spectators=room.spectators.filter(x=>x!==ws);broadcast(roomId,{type:'presence',players:room.players?.length||0,spectators:room.spectators?.length||0});});
});
server.listen(PORT,'0.0.0.0',()=>console.log(`Fight Class 3 server listening on ${PORT}`));
