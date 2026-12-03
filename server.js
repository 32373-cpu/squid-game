// Red Light, Green Light - authoritative game server (Node + ws) with AI bots
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');

const CFG = {
  MIN_PLAYERS: Number(process.env.MIN_PLAYERS || 1), // humans needed to start a round
  MAX_PLAYERS: Number(process.env.MAX_PLAYERS || 20), // human slots
  BOTS: Number(process.env.BOTS ?? 20),                // AI players that fill the field
  INTERMISSION: 10,
  COUNTDOWN: 5,
  ROUND_TIME: 75,
  RESULTS: 6,
  GRACE: 0.8,          // seconds you may keep sliding after the light turns red
  MOVE_TOLERANCE: 0.8, // studs you may drift from your freeze point before you're out
  GREEN: [2, 5],       // seconds
  RED: [2, 4],
  FIELD_W: 60,
  START_Z: 100,
  FINISH_Z: -100,
  LOBBY_DEPTH: 40,
  SAFE_DEPTH: 18,
  SPEED: 9,
};

// ---------------------------------------------------------------- static files
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
};

// Works with the normal layout (public/ folder) AND with a flat repo where every file
// sits in the root (what GitHub's web uploader produces).
const FLAT = !fs.existsSync(path.join(PUBLIC, 'index.html'));
const BASE = FLAT ? __dirname : PUBLIC;
const FLAT_OK = new Set(['.html', '.gltf', '.bin', '.png', '.txt', '.ico']); // never expose server.js etc.

function readFirst(paths, cb) {
  const [p, ...rest] = paths;
  if (!p) return cb(new Error('not found'));
  fs.readFile(p, (err, data) => (err ? readFirst(rest, cb) : cb(null, data, p)));
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (url === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ humans: humanCount(), bots: CFG.BOTS, maxHumans: CFG.MAX_PLAYERS, phase, light }));
  }
  let urlPath;
  try { urlPath = decodeURIComponent(url); } catch { res.writeHead(400); return res.end('Bad request'); }
  if (urlPath === '/') urlPath = '/index.html';
  const ext = path.extname(urlPath);
  const filePath = path.normalize(path.join(BASE, urlPath));
  if (!filePath.startsWith(BASE)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  if (FLAT && !FLAT_OK.has(ext)) {
    res.writeHead(404);
    return res.end('Not found');
  }
  const candidates = [filePath];
  // flat repo: /assets/noob/textures/x.png -> ./x.png
  if (FLAT) candidates.push(path.join(BASE, path.basename(urlPath)));
  readFirst(candidates, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
    if (urlPath.startsWith('/assets/')) headers['Cache-Control'] = 'public, max-age=86400';
    res.writeHead(200, headers);
    res.end(data);
  });
});

// ---------------------------------------------------------------- game state
const wss = new WebSocketServer({ server, maxPayload: 1024 });
const players = new Map(); // id -> player (humans and bots)
let nextId = 1;

let phase = 'waiting'; // waiting | intermission | countdown | running | results
let phaseEnd = 0;
let roundEnd = 0;
let light = 'green';
let lightEnd = 0;
let redGraceEnd = 0;
let anchorsSet = false;
let winners = [];

// shirt colours players can pick (keep in sync with public/index.html)
const COLORS = [0xb6f21a, 0x2f6fed, 0xe0443a, 0x9b59d0, 0xf08a24, 0x1fb5a5, 0xd94f9a, 0xf2f2f2];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rand = ([a, b]) => a + Math.random() * (b - a);

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcast(obj) {
  const msg = JSON.stringify(obj);
  for (const p of players.values()) if (p.ws && p.ws.readyState === 1) p.ws.send(msg);
}
function event(text) {
  broadcast({ t: 'event', text });
}
function humanCount() {
  let n = 0;
  for (const p of players.values()) if (!p.bot) n++;
  return n;
}

function lobbySpot() {
  return {
    x: (Math.random() - 0.5) * (CFG.FIELD_W - 8),
    z: CFG.START_Z + 8 + Math.random() * (CFG.LOBBY_DEPTH - 16),
  };
}

function teleport(p, x, z) {
  p.x = x;
  p.z = z;
  p.lastT = Date.now();
  if (p.ws) send(p.ws, { t: 'tp', x, z });
}

function setPhase(next, seconds) {
  phase = next;
  phaseEnd = Date.now() + seconds * 1000;
}

// ---------------------------------------------------------------- bots
const BOT_NAMES = [
  'Blockhead', 'NoobSlayer', 'Dash', 'Turbo', 'Pixel', 'Zigzag', 'Rookie', 'Bolt', 'Ghost', 'Sprinter',
  'Biscuit', 'Maverick', 'Nova', 'Rusty', 'Comet', 'Frosty', 'Jinx', 'Tank', 'Echo', 'Wobble',
  'Zippy', 'Chonk', 'Flash', 'Pogo', 'Sunny',
];
function addBot(i) {
  const id = nextId++;
  const s = lobbySpot();
  players.set(id, {
    id, bot: true, ws: null, name: BOT_NAMES[i % BOT_NAMES.length] + (i >= BOT_NAMES.length ? i : ''),
    x: s.x, z: s.z, ry: Math.PI, lastT: Date.now(), status: 'lobby',
    color: COLORS[Math.floor(Math.random() * COLORS.length)], wins: 0, anchor: null,
    speed: CFG.SPEED * (0.55 + Math.random() * 0.4),
    skill: Math.random(),
    resumeAt: 0, redSeenAt: 0, react: 0,
    wx: s.x, wz: s.z, nextWander: 0,
  });
}
for (let i = 0; i < CFG.BOTS; i++) addBot(i);

function updateBots(now, dt) {
  for (const b of players.values()) {
    if (!b.bot) continue;
    if (b.status === 'out' || b.status === 'spec') continue;

    if (b.status === 'racing' && phase === 'running') {
      let go;
      if (light === 'green') {
        if (b.redSeenAt) {
          b.redSeenAt = 0;
          b.resumeAt = now + 150 + Math.random() * 600;
        }
        go = now >= b.resumeAt;
      } else {
        if (!b.redSeenAt) {
          b.redSeenAt = now;
          // low-skill bots react slowly and sometimes get caught
          b.react = 150 + Math.random() * (600 + (1 - b.skill) * 500);
        }
        go = now < b.redSeenAt + b.react;
      }
      if (go) {
        if (Math.random() < 0.03) b.wx = clamp(b.x + (Math.random() - 0.5) * 16, -26, 26);
        const dx = clamp(b.wx - b.x, -1, 1) * b.speed * 0.25 * dt;
        const dz = -b.speed * dt;
        b.x += dx;
        b.z += dz;
        b.ry = Math.atan2(dx, dz);
        afterMove(b);
      }
      continue;
    }

    // idle wandering (lobby, countdown line-up, safe zone)
    if (phase === 'countdown' && b.status === 'racing') continue;
    if (now >= b.nextWander) {
      b.nextWander = now + 1500 + Math.random() * 4000;
      if (b.status === 'safe') {
        b.wx = (Math.random() - 0.5) * (CFG.FIELD_W - 10);
        b.wz = CFG.FINISH_Z - 2 - Math.random() * (CFG.SAFE_DEPTH - 4);
      } else if (Math.random() < 0.6) {
        const s = lobbySpot();
        b.wx = s.x;
        b.wz = s.z;
      } else {
        b.wx = b.x;
        b.wz = b.z;
      }
    }
    const ddx = b.wx - b.x, ddz = b.wz - b.z;
    const d = Math.hypot(ddx, ddz);
    if (d > 0.3) {
      const step = Math.min(d, 3 * dt);
      b.x += (ddx / d) * step;
      b.z += (ddz / d) * step;
      b.ry = Math.atan2(ddx, ddz);
    }
  }
}

// ---------------------------------------------------------------- rounds
function startRound() {
  winners = [];
  anchorsSet = false;
  let i = 0;
  for (const p of players.values()) {
    p.status = 'racing';
    p.anchor = null;
    p.redSeenAt = 0;
    const x = ((i % 13) - 6) * 4.2;
    const z = CFG.START_Z + 4 + Math.floor(i / 13) * 4;
    teleport(p, x, z);
    p.wx = x;
    i++;
  }
  setPhase('countdown', CFG.COUNTDOWN);
}

function beginRunning() {
  const now = Date.now();
  phase = 'running';
  roundEnd = now + CFG.ROUND_TIME * 1000;
  light = 'green';
  lightEnd = now + rand(CFG.GREEN) * 1000;
  for (const p of players.values()) if (p.bot) p.resumeAt = now + Math.random() * 700;
}

function eliminate(p, why) {
  if (p.status !== 'racing') return;
  p.status = 'out';
  event(`${p.name} ${why}`);
}

function endRound() {
  for (const p of players.values()) eliminate(p, 'ran out of time!');
  setPhase('results', CFG.RESULTS);
}

function backToLobby() {
  for (const p of players.values()) {
    p.status = 'lobby';
    const s = lobbySpot();
    teleport(p, s.x, s.z);
    p.wx = s.x;
    p.wz = s.z;
  }
  winners = [];
  setPhase(humanCount() >= CFG.MIN_PLAYERS ? 'intermission' : 'waiting', CFG.INTERMISSION);
}

function racingCount() {
  let n = 0;
  for (const p of players.values()) if (p.status === 'racing') n++;
  return n;
}

function tick() {
  const now = Date.now();
  const humans = humanCount();

  if (phase === 'waiting') {
    if (humans >= CFG.MIN_PLAYERS) setPhase('intermission', CFG.INTERMISSION);
  } else if (phase === 'intermission') {
    if (humans < CFG.MIN_PLAYERS) phase = 'waiting';
    else if (now >= phaseEnd) startRound();
  } else if (phase === 'countdown') {
    if (humans === 0) backToLobby();
    else if (now >= phaseEnd) beginRunning();
  } else if (phase === 'running') {
    if (now >= lightEnd) {
      if (light === 'green') {
        light = 'red';
        redGraceEnd = now + CFG.GRACE * 1000;
        anchorsSet = false;
        lightEnd = now + rand(CFG.RED) * 1000;
      } else {
        light = 'green';
        anchorsSet = false;
        for (const p of players.values()) p.anchor = null;
        lightEnd = now + rand(CFG.GREEN) * 1000;
      }
    }
    if (light === 'red' && !anchorsSet && now >= redGraceEnd) {
      anchorsSet = true;
      for (const p of players.values()) if (p.status === 'racing') p.anchor = { x: p.x, z: p.z };
    }
    if (humans === 0 || racingCount() === 0 || now >= roundEnd) endRound();
  } else if (phase === 'results') {
    if (now >= phaseEnd) backToLobby();
  }

  updateBots(now, 0.05);
}

function snapshot() {
  const now = Date.now();
  let until = 0;
  if (phase === 'running') until = roundEnd - now;
  else if (phase === 'intermission' || phase === 'countdown' || phase === 'results') until = phaseEnd - now;
  const list = [];
  for (const p of players.values()) list.push([p.id, p.name, +p.x.toFixed(2), +p.z.toFixed(2), +p.ry.toFixed(2), p.status, p.color, p.wins]);
  return {
    t: 'state', phase, light, until: Math.max(0, Math.ceil(until / 1000)),
    racing: racingCount(), total: players.size, humans: humanCount(),
    players: list, winners: winners.map((p) => p.name),
  };
}

setInterval(tick, 50);
setInterval(() => {
  if (humanCount() > 0) broadcast(snapshot());
}, 100);

// ---------------------------------------------------------------- movement checks
function afterMove(p) {
  if (phase !== 'running' || p.status !== 'racing') return;
  if (p.z <= CFG.FINISH_Z) {
    p.status = 'safe';
    p.anchor = null;
    p.wins += 1;
    winners.push(p);
    event(`${p.name} made it across!`);
  } else if (light === 'red' && p.anchor) {
    if (Math.hypot(p.x - p.anchor.x, p.z - p.anchor.z) > CFG.MOVE_TOLERANCE) eliminate(p, 'moved on red!');
  }
}

function onPos(p, m) {
  if (typeof m.x !== 'number' || typeof m.z !== 'number' || !isFinite(m.x) || !isFinite(m.z)) return;
  if (p.status === 'out') return;
  const now = Date.now();
  const dt = clamp((now - p.lastT) / 1000, 0.01, 0.5);
  p.lastT = now;

  // Limit speed (basic anti-teleport)
  let dx = m.x - p.x;
  let dz = m.z - p.z;
  const d = Math.hypot(dx, dz);
  const max = CFG.SPEED * 1.6 * dt + 0.3;
  if (d > max) {
    dx *= max / d;
    dz *= max / d;
  }
  let nx = p.x + dx;
  let nz = p.z + dz;

  // Bounds depend on status
  const hw = CFG.FIELD_W / 2 - 1.5;
  nx = clamp(nx, -hw, hw);
  const zMaxLobby = CFG.START_Z + CFG.LOBBY_DEPTH - 2;
  if (p.status === 'racing') nz = clamp(nz, phase === 'running' ? CFG.FINISH_Z - 3 : CFG.START_Z + 2, zMaxLobby);
  else if (p.status === 'safe') nz = clamp(nz, CFG.FINISH_Z - CFG.SAFE_DEPTH, CFG.FINISH_Z + 0.5);
  else nz = clamp(nz, CFG.START_Z + 2, zMaxLobby);

  p.x = nx;
  p.z = nz;
  if (typeof m.ry === 'number' && isFinite(m.ry)) p.ry = m.ry;
  afterMove(p);
}

function cleanName(raw) {
  const s = String(raw || '').replace(/[^\p{L}\p{N} _\-]/gu, '').trim().slice(0, 14);
  return s || 'Player' + Math.floor(Math.random() * 900 + 100);
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  let player = null;
  let msgCount = 0;
  const rateTimer = setInterval(() => (msgCount = 0), 1000);

  ws.on('message', (raw) => {
    if (++msgCount > 60) return; // rate limit
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.t === 'join' && !player) {
      if (humanCount() >= CFG.MAX_PLAYERS) {
        send(ws, { t: 'full' });
        return ws.close();
      }
      const id = nextId++;
      const s = lobbySpot();
      const inRound = phase === 'running' || phase === 'countdown';
      const color = COLORS.includes(m.color) ? m.color : COLORS[id % COLORS.length];
      player = {
        id, bot: false, ws, name: cleanName(m.name), x: s.x, z: s.z, ry: Math.PI, lastT: Date.now(),
        status: inRound ? 'spec' : 'lobby', color, wins: 0, anchor: null,
      };
      players.set(id, player);
      send(ws, { t: 'welcome', id, cfg: CFG, x: s.x, z: s.z });
      event(`${player.name} joined`);
    } else if (m.t === 'pos' && player) {
      onPos(player, m);
    }
  });

  ws.on('close', () => {
    clearInterval(rateTimer);
    if (player) {
      players.delete(player.id);
      event(`${player.name} left`);
    }
  });
  ws.on('error', () => {});
});

// keep connections alive through Render's proxy and drop dead sockets
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log(`Red Light, Green Light running on port ${PORT} (${CFG.BOTS} bots)`));
