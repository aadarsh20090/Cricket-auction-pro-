'use strict';
// CRICKET AUCTION PRO - ONE FILE. Express + Socket.IO, everything in memory. No other local files are required.
// Run: npm install && npm start   (PORT = process.env.PORT || 3000)
// Optional env: ADMIN_PIN  -> if set, only people who enter the PIN can add players/teams, start lots and sell.
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const ADMIN_PIN = String(process.env.ADMIN_PIN || '');

// ───────────────────────────── in-memory auction state ─────────────────────────────
const ROLES = ['Batter', 'Bowler', 'All-rounder', 'Wicketkeeper'];
const COLORS = ['#d4af37', '#1e90ff', '#e63946', '#2ecc71', '#9b59b6', '#ff7f11', '#17c3b2', '#e91e8c', '#8d99ae', '#f4d35e'];
const LIMITS = { teams: 20, players: 500, log: 60 };
const S = {
  teams: [], players: [], log: [], seq: 1,
  settings: { timer: 20, purse: 10000 },          // purse in lakh (10000 = Rs 100 Cr)
  current: null,                                    // { playerId, bid, leader, endsAt }
};
let timer = null;

const id = () => String(S.seq++);
const now = () => Date.now();
const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const int = (v, lo, hi, d) => { const x = Math.floor(Number(v)); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
const increment = bid => (bid < 100 ? 5 : bid < 200 ? 10 : bid < 500 ? 20 : 25);
const teamOf = tid => S.teams.find(t => t.id === tid);
const playerOf = pid => S.players.find(p => p.id === pid);
const money = l => (l >= 100 ? 'Rs ' + (l / 100).toFixed(l % 100 === 0 ? 0 : 2).replace(/0+$/, '').replace(/\.$/, '') + ' Cr' : 'Rs ' + l + ' L');
const nextBid = c => (c.leader ? c.bid + increment(c.bid) : c.bid);

function addLog(text) { S.log.unshift({ t: now(), text }); if (S.log.length > LIMITS.log) S.log.pop(); }

function view() {
  const c = S.current;
  return {
    teams: S.teams, players: S.players, log: S.log.slice(0, 30), settings: S.settings, pin: !!ADMIN_PIN,
    current: c ? { playerId: c.playerId, bid: c.bid, leader: c.leader, nextBid: nextBid(c), endsInMs: Math.max(0, c.endsAt - now()) } : null,
  };
}
function push() { io.emit('state', view()); }
function toast(msg, kind) { io.emit('toast', { msg, kind: kind || 'info' }); }

// ───────────────────────────── auction rules ─────────────────────────────
function arm() {
  if (timer) clearTimeout(timer);
  timer = S.current ? setTimeout(() => finishLot(false), Math.max(0, S.current.endsAt - now())) : null;
}
function startLot(pid) {
  if (S.current) return 'A lot is already running. Finish it first.';
  const p = playerOf(pid);
  if (!p) return 'Player not found.';
  if (p.status === 'sold') return 'This player is already sold.';
  if (S.teams.length < 2) return 'Add at least 2 teams first.';
  p.status = 'live';
  S.current = { playerId: p.id, bid: p.base, leader: null, endsAt: now() + S.settings.timer * 1000 };
  addLog('On the block: ' + p.name + ' (base ' + money(p.base) + ')');
  arm(); push();
  return null;
}
function finishLot(forceUnsold) {
  const c = S.current; if (!c) return 'No lot is running.';
  if (timer) { clearTimeout(timer); timer = null; }
  const p = playerOf(c.playerId), t = c.leader ? teamOf(c.leader) : null;
  S.current = null;
  if (t && !forceUnsold) {
    p.status = 'sold'; p.team = t.id; p.price = c.bid;
    t.purse -= c.bid; t.players.push(p.id);
    addLog('SOLD: ' + p.name + ' to ' + t.name + ' for ' + money(c.bid));
    toast('SOLD! ' + p.name + ' to ' + t.name + ' for ' + money(c.bid), 'sold');
  } else {
    p.status = 'unsold'; p.team = null; p.price = 0;
    addLog('UNSOLD: ' + p.name);
    toast(p.name + ' went UNSOLD', 'unsold');
  }
  push();
  return null;
}
function placeBid(teamId) {
  const c = S.current; if (!c) return 'No lot is running.';
  const t = teamOf(teamId); if (!t) return 'Choose your team first.';
  if (now() >= c.endsAt) return 'Time is up for this lot.';
  if (c.leader === t.id) return 'Your team already holds the highest bid.';
  const need = nextBid(c);
  if (need > t.purse) return t.name + ' does not have enough purse.';
  c.bid = need; c.leader = t.id;
  c.endsAt = Math.max(c.endsAt, now() + Math.min(S.settings.timer, 10) * 1000);   // anti-snipe
  arm();
  addLog(t.name + ' bids ' + money(need));
  push();
  return null;
}

const SAMPLE_TEAMS = ['Mumbai Titans', 'Chennai Lions', 'Delhi Knights', 'Kolkata Royals'];
const SAMPLE_PLAYERS = [
  ['Aarav Sharma', 'Batter', 200], ['Rohan Mehta', 'Bowler', 150], ['Vikram Singh', 'All-rounder', 200], ['Karan Patel', 'Wicketkeeper', 100],
  ['Arjun Nair', 'Batter', 75], ['Dev Malhotra', 'Bowler', 100], ['Imran Khan', 'All-rounder', 150], ['Sam Wilson', 'Batter', 200],
  ['Tom Hughes', 'Bowler', 75], ['Yash Verma', 'Wicketkeeper', 50],
];

// ───────────────────────────── actions (shared by sockets) ─────────────────────────────
const ADMIN_ACTIONS = {
  'team:add'(d) {
    if (S.teams.length >= LIMITS.teams) return 'Team limit reached.';
    const name = clean(d.name, 30); if (!name) return 'Enter a team name.';
    if (S.teams.some(t => t.name.toLowerCase() === name.toLowerCase())) return 'That team already exists.';
    const purse = int(d.purse, 100, 1000000, S.settings.purse);
    S.teams.push({ id: id(), name, color: COLORS[S.teams.length % COLORS.length], purse, startPurse: purse, players: [] });
    addLog('Team added: ' + name); push(); return null;
  },
  'team:remove'(d) {
    const t = teamOf(d.id); if (!t) return 'Team not found.';
    if (t.players.length) return 'This team already bought players.';
    if (S.current && S.current.leader === t.id) return 'This team leads the current bid.';
    S.teams = S.teams.filter(x => x !== t); addLog('Team removed: ' + t.name); push(); return null;
  },
  'player:add'(d) {
    if (S.players.length >= LIMITS.players) return 'Player limit reached.';
    const name = clean(d.name, 40); if (!name) return 'Enter a player name.';
    const role = ROLES.includes(d.role) ? d.role : 'Batter';
    const base = int(d.base, 5, 100000, 50);
    S.players.push({ id: id(), name, role, country: clean(d.country, 20), base, status: 'available', team: null, price: 0 });
    addLog('Player added: ' + name); push(); return null;
  },
  'player:remove'(d) {
    const p = playerOf(d.id); if (!p) return 'Player not found.';
    if (p.status === 'sold' || p.status === 'live') return 'Cannot remove a sold or live player.';
    S.players = S.players.filter(x => x !== p); push(); return null;
  },
  'player:requeue'(d) {
    const p = playerOf(d.id); if (!p || p.status !== 'unsold') return 'Only unsold players can be re-auctioned.';
    p.status = 'available'; addLog(p.name + ' is back in the pool'); push(); return null;
  },
  'lot:start'(d) { return startLot(String(d.id)); },
  'lot:next'() {
    const pool = S.players.filter(p => p.status === 'available');
    if (!pool.length) return 'No available players left.';
    return startLot(pool[Math.floor(Math.random() * pool.length)].id);
  },
  'lot:sold'() { const c = S.current; if (!c) return 'No lot is running.'; if (!c.leader) return 'No bid yet - use UNSOLD.'; return finishLot(false); },
  'lot:unsold'() { return finishLot(true); },
  'settings:update'(d) {
    S.settings.timer = int(d.timer, 5, 120, S.settings.timer);
    if (!S.teams.some(t => t.players.length) && !S.current) S.settings.purse = int(d.purse, 100, 1000000, S.settings.purse);
    push(); return null;
  },
  'sample:load'() {
    if (S.teams.length || S.players.length) return 'Sample data can only be loaded into an empty auction.';
    SAMPLE_TEAMS.forEach(n => ADMIN_ACTIONS['team:add']({ name: n }));
    SAMPLE_PLAYERS.forEach(([name, role, base]) => ADMIN_ACTIONS['player:add']({ name, role, base }));
    return null;
  },
  'auction:reset'() {
    if (timer) { clearTimeout(timer); timer = null; }
    S.teams = []; S.players = []; S.log = []; S.current = null; addLog('Auction reset'); push(); return null;
  },
};

// ───────────────────────────── web server ─────────────────────────────
const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 20000, pingTimeout: 25000, maxHttpBufferSize: 1e5 });
const started = now();

app.get('/health', (req, res) => res.json({ ok: true, uptimeSec: Math.round((now() - started) / 1000), teams: S.teams.length, players: S.players.length }));
app.get('/', (req, res) => { res.set('Content-Type', 'text/html; charset=utf-8'); res.send(PAGE); });

io.on('connection', socket => {
  socket.data.admin = !ADMIN_PIN;                     // open mode when no PIN is configured
  socket.emit('state', view());
  socket.emit('role', { admin: socket.data.admin, pin: !!ADMIN_PIN });
  let bucket = 20, last = now();
  const guard = () => { const n = now(); bucket = Math.min(20, bucket + (n - last) / 1000 * 10); last = n; if (bucket < 1) return false; bucket -= 1; return true; };

  socket.on('admin:login', (d, cb) => {
    if (!guard()) return;
    const ok = !ADMIN_PIN || String((d && d.pin) || '') === ADMIN_PIN;
    socket.data.admin = ok;
    socket.emit('role', { admin: ok, pin: !!ADMIN_PIN });
    if (typeof cb === 'function') cb({ ok, error: ok ? null : 'Wrong PIN.' });
  });
  socket.on('bid', (d, cb) => {
    if (!guard()) return;
    const err = placeBid(String((d && d.teamId) || ''));
    if (typeof cb === 'function') cb({ ok: !err, error: err });
  });
  for (const name of Object.keys(ADMIN_ACTIONS)) {
    socket.on(name, (d, cb) => {
      if (!guard()) return;
      let err;
      if (!socket.data.admin) err = 'Only the auctioneer can do this. Tap "Auctioneer" and log in.';
      else { try { err = ADMIN_ACTIONS[name](d && typeof d === 'object' ? d : {}); } catch (e) { console.error(e); err = 'Server error.'; } }
      if (typeof cb === 'function') cb({ ok: !err, error: err || null });
    });
  }
});

server.listen(PORT, '0.0.0.0', () => console.log('Cricket Auction Pro running on port ' + PORT + (ADMIN_PIN ? ' (admin PIN enabled)' : ' (open admin mode)')));

// ───────────────────────────── the web page (served at /) ─────────────────────────────
const PAGE = String.raw`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Cricket Auction Pro</title>
<style>
:root{--bg:#070d24;--bg2:#0b1636;--card:rgba(255,255,255,.06);--line:rgba(255,255,255,.14);--gold:#d4af37;--gold2:#f6dc7a;--blue:#1e90ff;--red:#ff4d5e;--green:#2ecc71;--mut:rgba(255,255,255,.62)}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;background:var(--bg);color:#fff;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:16px;overflow-x:hidden}
body{background:radial-gradient(1200px 600px at 50% -10%,#14275c 0%,var(--bg) 60%);min-height:100vh;padding:0 0 calc(24px + env(safe-area-inset-bottom))}
header{position:sticky;top:0;z-index:5;display:flex;gap:8px;align-items:center;padding:calc(10px + env(safe-area-inset-top)) max(14px,env(safe-area-inset-right)) 10px max(14px,env(safe-area-inset-left));background:rgba(7,13,36,.92);backdrop-filter:blur(8px);border-bottom:1px solid var(--line)}
h1{font-size:clamp(13px,4.2vw,18px);margin:0;flex:1;color:var(--gold2);letter-spacing:0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dot{width:10px;height:10px;border-radius:50%;background:var(--red)}.dot.on{background:var(--green)}
main{max-width:1100px;margin:0 auto;padding:12px max(14px,env(safe-area-inset-right)) 0 max(14px,env(safe-area-inset-left));display:grid;gap:12px;grid-template-columns:minmax(0,1fr)}
@media(min-width:860px){main{grid-template-columns:minmax(0,1.1fr) minmax(0,.9fr)}.wide{grid-column:1/-1}}
section{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px;min-width:0}
h2{margin:0 0 10px;font-size:16px;color:var(--gold2);display:flex;align-items:center;gap:8px;flex-wrap:wrap}
button,input,select{font:inherit;color:#fff;min-height:46px;border-radius:12px;border:1px solid var(--line);background:rgba(255,255,255,.08);padding:8px 12px;max-width:100%}
select option{color:#000}
button{cursor:pointer;font-weight:700;background:rgba(255,255,255,.1)}
button:active{transform:scale(.97)}button:disabled{opacity:.4}
button.gold{background:var(--gold);color:#04081a;border-color:var(--gold2)}button.blue{background:var(--blue);border-color:#5cb3ff}
button.red{background:#8b1a2b;border-color:var(--red)}button.small{min-height:36px;padding:4px 10px;font-size:14px}
input,select{width:100%}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.row>*{flex:1 1 120px;min-width:0}.row>.fit{flex:0 0 auto}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}
.mut{color:var(--mut);font-size:14px}.pill{display:inline-block;padding:2px 9px;border-radius:99px;font-size:12px;font-weight:700;border:1px solid var(--line);white-space:nowrap}
.pill.available{color:var(--blue)}.pill.sold{color:var(--green)}.pill.unsold{color:var(--red)}.pill.live{color:var(--gold2);border-color:var(--gold)}
.lot{text-align:center}
.lot .name{font-size:clamp(22px,6vw,34px);font-weight:800;overflow-wrap:anywhere}
.lot .bid{font-size:clamp(28px,9vw,48px);font-weight:900;color:var(--gold2)}
.lot .tm{font-size:clamp(15px,4.4vw,20px);font-weight:800;min-height:26px}
.timer{font-size:clamp(26px,8vw,40px);font-weight:900;font-variant-numeric:tabular-nums}.timer.low{color:var(--red);animation:blink 1s infinite}
@keyframes blink{50%{opacity:.45}}
.bigbid{width:100%;min-height:64px;font-size:20px;margin-top:8px}
.team{border:1px solid var(--line);border-radius:12px;padding:10px;border-left:6px solid var(--c)}
.team .t{display:flex;gap:8px;justify-content:space-between;align-items:center;flex-wrap:wrap}.team b{overflow-wrap:anywhere}
.squad{margin:6px 0 0;padding-left:18px;font-size:14px;color:var(--mut)}.squad li{overflow-wrap:anywhere}
.prow{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:9px 0;border-bottom:1px solid var(--line)}
.prow:last-child{border:0}.prow .l{flex:1 1 160px;min-width:0}.prow .l b{overflow-wrap:anywhere}.prow .acts{display:flex;gap:6px;flex-wrap:wrap}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px}.tabs button{min-height:38px;padding:4px 12px;font-size:14px}.tabs button.on{background:var(--gold);color:#04081a}
.log{max-height:220px;overflow:auto;font-size:14px;color:var(--mut)}.log div{padding:3px 0;border-bottom:1px dashed var(--line);overflow-wrap:anywhere}
#toast{position:fixed;left:50%;top:calc(64px + env(safe-area-inset-top));transform:translateX(-50%);max-width:92vw;z-index:20;padding:12px 18px;border-radius:14px;font-weight:800;text-align:center;display:none;border:2px solid var(--gold);background:#10204a;box-shadow:0 8px 30px #000a}
#toast.sold{background:#0e4d2a;border-color:var(--green);font-size:20px}#toast.unsold{background:#4d0e1a;border-color:var(--red)}#toast.err{background:#4d0e1a;border-color:var(--red)}
.hidden{display:none!important}
</style></head><body>
<header><h1>CRICKET AUCTION PRO</h1><span class="mut" id="conn" style="font-size:12px">connecting...</span><span class="dot" id="dot"></span><button class="small" id="adminBtn">Auctioneer</button></header>
<div id="toast"></div>
<main>
  <section class="wide lot" id="lotBox"></section>

  <section id="teamsBox"><h2>Teams</h2><div id="teams" class="grid2"></div>
    <div id="teamForm" class="hidden" style="margin-top:12px"><div class="row"><input id="tName" placeholder="Team name" maxlength="30"><input id="tPurse" type="number" inputmode="numeric" placeholder="Purse in Lakh (blank = default)"><button class="gold fit" id="tAdd">Add team</button></div></div></section>

  <section id="playersBox"><h2>Player list</h2>
    <div class="tabs" id="tabs"></div><div id="players"></div>
    <div id="playerForm" class="hidden" style="margin-top:12px"><div class="row"><input id="pName" placeholder="Player name" maxlength="40"><select id="pRole"></select></div>
      <div class="row" style="margin-top:8px"><input id="pCountry" placeholder="Country (optional)" maxlength="20"><input id="pBase" type="number" inputmode="numeric" placeholder="Base price in Lakh (e.g. 50 or 200)"><button class="gold fit" id="pAdd">Add player</button></div></div></section>

  <section class="wide hidden" id="adminBox"><h2>Auctioneer tools</h2>
    <div class="row"><label class="mut fit">Bid timer (s)</label><input id="sTimer" type="number" inputmode="numeric" style="max-width:110px"><label class="mut fit">Default purse (Lakh)</label><input id="sPurse" type="number" inputmode="numeric" style="max-width:150px"><button class="blue fit" id="sSave">Save</button></div>
    <div class="row" style="margin-top:8px"><button id="sample">Load sample data</button><button id="csv">Download results (CSV)</button><button class="red" id="reset">Reset everything</button></div></section>

  <section class="wide"><h2>Live feed</h2><div class="log" id="log"></div></section>
</main>
<script src="/socket.io/socket.io.js"></script>
<script>
(function(){
var ROLES=['Batter','Bowler','All-rounder','Wicketkeeper'];
var st=null, admin=false, pinNeeded=false, tab='all', endsAt=0, myTeam='';
try{ myTeam=localStorage.getItem('cap_team')||''; }catch(e){}
var $=function(i){return document.getElementById(i);};
function h(tag,attrs,kids){var e=document.createElement(tag);if(attrs)for(var k in attrs){if(k==='class')e.className=attrs[k];else if(k==='style')e.style.cssText=attrs[k];else if(k.indexOf('on')===0)e.addEventListener(k.slice(2),attrs[k]);else e.setAttribute(k,attrs[k]);}
 (kids||[]).forEach(function(c){if(c==null)return;e.appendChild(typeof c==='string'?document.createTextNode(c):c);});return e;}
function money(l){if(l>=100){var c=l/100;return 'Rs '+(c%1===0?c:c.toFixed(2).replace(/0+$/,'').replace(/\.$/,''))+' Cr';}return 'Rs '+l+' L';}
function team(id){return st.teams.filter(function(t){return t.id===id;})[0];}
function player(id){return st.players.filter(function(p){return p.id===id;})[0];}
var tt=null;
function toast(msg,kind){var t=$('toast');t.className=kind||'';t.textContent=msg;t.style.display='block';clearTimeout(tt);tt=setTimeout(function(){t.style.display='none';},kind==='sold'?5000:3200);}
var socket=io({transports:['websocket','polling']});
socket.on('connect',function(){$('dot').className='dot on';$('conn').textContent='live';});
socket.on('disconnect',function(){$('dot').className='dot';$('conn').textContent='reconnecting...';});
socket.on('state',function(s){st=s;endsAt=s.current?Date.now()+s.current.endsInMs:0;render();});
socket.on('role',function(r){admin=r.admin;pinNeeded=r.pin;$('adminBtn').textContent=admin?'Auctioneer ON':'Auctioneer';if(st)render();});
socket.on('toast',function(t){toast(t.msg,t.kind);});
function send(ev,data){socket.emit(ev,data||{},function(r){if(r&&!r.ok)toast(r.error||'Failed','err');});}

$('adminBtn').onclick=function(){
  if(admin){toast('You are the auctioneer');return;}
  var pin=pinNeeded?prompt('Auctioneer PIN'):'';
  if(pinNeeded&&pin===null)return;
  socket.emit('admin:login',{pin:pin},function(r){if(!r.ok)toast(r.error,'err');});
};
$('tAdd').onclick=function(){send('team:add',{name:$('tName').value,purse:$('tPurse').value});$('tName').value='';};
$('pAdd').onclick=function(){send('player:add',{name:$('pName').value,role:$('pRole').value,country:$('pCountry').value,base:$('pBase').value});$('pName').value='';};
$('sSave').onclick=function(){send('settings:update',{timer:$('sTimer').value,purse:$('sPurse').value});};
$('sample').onclick=function(){send('sample:load');};
$('reset').onclick=function(){if(confirm('Delete ALL teams, players and results?'))send('auction:reset');};
$('csv').onclick=function(){
  var rows=[['Player','Role','Base (Lakh)','Status','Team','Price (Lakh)']];
  st.players.forEach(function(p){var t=p.team?team(p.team):null;rows.push([p.name,p.role,p.base,p.status,t?t.name:'',p.price]);});
  var csv=rows.map(function(r){return r.map(function(c){return '"'+String(c).replace(/"/g,'""')+'"';}).join(',');}).join('\n');
  var a=document.createElement('a');a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));a.download='auction_results.csv';a.click();
};
ROLES.forEach(function(r){$('pRole').appendChild(h('option',{value:r},[r]));});

function renderLot(){
  var box=$('lotBox');box.innerHTML='';
  box.appendChild(h('h2',{style:'justify-content:center'},['LIVE BIDDING']));
  var c=st.current;
  if(!c){
    box.appendChild(h('div',{class:'mut',style:'margin:8px 0'},['No player on the block right now.']));
    if(admin){
      var sel=h('select',{id:'pick'});var pool=st.players.filter(function(p){return p.status==='available';});
      pool.forEach(function(p){sel.appendChild(h('option',{value:p.id},[p.name+' ('+p.role+', '+money(p.base)+')']));});
      box.appendChild(h('div',{class:'row'},[sel,h('button',{class:'gold fit',onclick:function(){if(sel.value)send('lot:start',{id:sel.value});}},['Start this lot']),h('button',{class:'blue fit',onclick:function(){send('lot:next');}},['Random next'])]));
    }
    return;
  }
  var p=player(c.playerId), lt=c.leader?team(c.leader):null;
  box.appendChild(h('div',{class:'name'},[p?p.name:'?']));
  box.appendChild(h('div',{class:'mut'},[p?(p.role+(p.country?' | '+p.country:'')+' | Base '+money(p.base)):'']));
  box.appendChild(h('div',{class:'bid'},[money(c.bid)]));
  box.appendChild(h('div',{class:'tm',style:lt?'color:'+lt.color:''},[lt?('Highest: '+lt.name):'No bids yet']));
  box.appendChild(h('div',{class:'timer',id:'timer'},['--']));
  var mine=h('select',{id:'myTeam'});mine.appendChild(h('option',{value:''},['-- Bid as (choose your team) --']));
  st.teams.forEach(function(t){var o=h('option',{value:t.id},[t.name+' (purse '+money(t.purse)+')']);if(t.id===myTeam)o.selected=true;mine.appendChild(o);});
  mine.onchange=function(){myTeam=mine.value;try{localStorage.setItem('cap_team',myTeam);}catch(e){}render();};
  box.appendChild(mine);
  var can=myTeam&&team(myTeam)&&c.leader!==myTeam;
  box.appendChild(h('button',{class:'gold bigbid',id:'bidBtn',onclick:function(){if(!myTeam){toast('Choose your team first','err');return;}send('bid',{teamId:myTeam});}},[c.leader===myTeam?'YOU HOLD THE HIGHEST BID':'BID '+money(c.nextBid)]));
  if(!can)$('bidBtn').disabled=!!myTeam&&c.leader===myTeam;
  if(admin)box.appendChild(h('div',{class:'row',style:'margin-top:8px'},[h('button',{class:'blue',onclick:function(){send('lot:sold');}},['SOLD']),h('button',{class:'red',onclick:function(){send('lot:unsold');}},['UNSOLD'])]));
}
function renderTeams(){
  var box=$('teams');box.innerHTML='';
  if(!st.teams.length)box.appendChild(h('div',{class:'mut'},['No teams yet.'+(admin?' Add one below.':'')]));
  st.teams.forEach(function(t){
    var sq=h('ul',{class:'squad'});t.players.forEach(function(pid){var p=player(pid);if(p)sq.appendChild(h('li',{},[p.name+' - '+money(p.price)]));});
    var top=h('div',{class:'t'},[h('b',{},[t.name]),h('span',{class:'pill'},[t.players.length+' players'])]);
    var kids=[top,h('div',{class:'mut'},['Purse left: '+money(t.purse)])];
    if(t.players.length)kids.push(sq);
    if(admin&&!t.players.length)kids.push(h('button',{class:'small red',style:'margin-top:6px',onclick:function(){send('team:remove',{id:t.id});}},['Remove']));
    box.appendChild(h('div',{class:'team',style:'--c:'+t.color},kids));
  });
}
function renderPlayers(){
  var tabs=$('tabs');tabs.innerHTML='';
  var counts={all:st.players.length};['available','sold','unsold'].forEach(function(k){counts[k]=st.players.filter(function(p){return p.status===k;}).length;});
  [['all','All'],['available','Available'],['sold','Sold'],['unsold','Unsold']].forEach(function(x){tabs.appendChild(h('button',{class:tab===x[0]?'on':'',onclick:function(){tab=x[0];renderPlayers();}},[x[1]+' ('+counts[x[0]]+')']));});
  var box=$('players');box.innerHTML='';
  var list=st.players.filter(function(p){return tab==='all'||p.status===tab||(tab==='available'&&p.status==='live');});
  if(!list.length)box.appendChild(h('div',{class:'mut'},['No players here.']));
  list.forEach(function(p){
    var t=p.team?team(p.team):null;
    var info=p.role+(p.country?' | '+p.country:'')+' | Base '+money(p.base)+(t?' | '+t.name+' '+money(p.price):'');
    var acts=h('div',{class:'acts'});
    if(admin&&p.status==='available'&&!st.current)acts.appendChild(h('button',{class:'small blue',onclick:function(){send('lot:start',{id:p.id});}},['Bid']));
    if(admin&&p.status==='unsold')acts.appendChild(h('button',{class:'small',onclick:function(){send('player:requeue',{id:p.id});}},['Re-auction']));
    if(admin&&(p.status==='available'||p.status==='unsold'))acts.appendChild(h('button',{class:'small red',onclick:function(){send('player:remove',{id:p.id});}},['Delete']));
    box.appendChild(h('div',{class:'prow'},[h('div',{class:'l'},[h('b',{},[p.name]),h('div',{class:'mut'},[info])]),h('span',{class:'pill '+p.status},[p.status.toUpperCase()]),acts]));
  });
}
function renderLog(){var l=$('log');l.innerHTML='';st.log.forEach(function(x){l.appendChild(h('div',{},[new Date(x.t).toLocaleTimeString()+'  '+x.text]));});}
function render(){
  if(!st)return;
  $('teamForm').classList.toggle('hidden',!admin);$('playerForm').classList.toggle('hidden',!admin);$('adminBox').classList.toggle('hidden',!admin);
  if(admin){var a=document.activeElement;if(a!==$('sTimer'))$('sTimer').value=st.settings.timer;if(a!==$('sPurse'))$('sPurse').value=st.settings.purse;}
  renderLot();renderTeams();renderPlayers();renderLog();tick();
}
function tick(){
  var el=$('timer');if(!el||!st||!st.current)return;
  var left=Math.max(0,endsAt-Date.now()),s=Math.ceil(left/1000);
  el.textContent=s+' s';el.className='timer'+(s<=5?' low':'');
}
setInterval(tick,250);
})();
</script></body></html>`;
