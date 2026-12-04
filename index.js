// DonutSMP bots: 3 Bedrock + 2 Java accounts, one process, one dashboard.
// Each bot only joins and auto-reconnects. Java bots also have optional manual toggles
// (look up / auto-click) that do nothing unless you switch them on in the dashboard.

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Load the two game libraries separately so a problem with one (e.g. native UDP module)
// can't stop the other from working.
let bedrock = null;
let mineflayer = null;
try { bedrock = require('bedrock-protocol'); } catch (e) { console.error('⚠️ bedrock-protocol failed to load:', e.message); }
try { mineflayer = require('mineflayer'); } catch (e) { console.error('⚠️ mineflayer failed to load:', e.message); }

process.on('uncaughtException', (err) => console.error('⚠️ Uncaught Exception:', err && err.stack ? err.stack : err));
process.on('unhandledRejection', (r) => console.error('⚠️ Unhandled Rejection:', r));

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 8080;
// Server address. You can also change it live from the dashboard (Server IP / ports) before pressing Connect.
const target = {
  host: process.env.TARGET_HOST || 'donutsmp.net',
  bedrockPort: parseInt(process.env.BEDROCK_PORT, 10) || 19132,
  javaPort: parseInt(process.env.JAVA_PORT, 10) || 25565
};
function applyTarget(b) {
  if (!b || typeof b !== 'object') return;
  if (typeof b.host === 'string' && /^[a-zA-Z0-9.-]{1,253}$/.test(b.host.trim())) target.host = b.host.trim();
  const bp = parseInt(b.bedrockPort, 10);
  const jp = parseInt(b.javaPort, 10);
  if (bp > 0 && bp < 65536) target.bedrockPort = bp;
  if (jp > 0 && jp < 65536) target.javaPort = jp;
}
// DonutSMP accepts Java 1.20+. mineflayer must support the version you pick.
const MC_VERSION = process.env.MC_VERSION || '1.21.4';
const RAKNET_BACKEND = process.env.RAKNET_BACKEND || ''; // leave empty = default (raknet-native)
const PHYSICS = process.env.PHYSICS === '1';              // Java: 1 = let mineflayer simulate movement (off by default)

const DATA_DIR = process.env.DATA_DIR || '.';             // optional: where Microsoft logins are saved
const DASH_PASSWORD = process.env.DASHBOARD_PASSWORD || '';   // optional: leave unset for an open dashboard

// AUTO_START (optional): all | bedrock | java.  Default: off, you press Connect on the dashboard.
const AUTO = String(process.env.AUTO_START || '0').toLowerCase();
const autoStarts = (type) => AUTO === '1' || AUTO === 'true' || AUTO === 'all' || AUTO === type;

const RECONNECT_BASE_MS = 8000;
const RECONNECT_MAX_MS = 60000;
const KICK_COOLDOWN_MS = 25000;
const ALREADY_ONLINE_COOLDOWN_MS = 45000;
const CONNECT_STUCK_MS = 90000;
const SILENCE_TIMEOUT_MS = 60000;
const STABLE_AFTER_MS = 60000;

// Accounts. Emails are only labels / token-cache keys. Override from env to keep them out of your repo:
//   BEDROCK_ACCOUNTS="a@outlook.com,b@outlook.com,c@outlook.com"   JAVA_ACCOUNTS="d@outlook.com,e@outlook.com"
function accounts(envName, defaults) {
  const list = (process.env[envName] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return defaults.map((d, i) => list[i] || d);
}
const bedrockNames = accounts('BEDROCK_ACCOUNTS', ['bedrock.bot1@outlook.com', 'bedrock.bot2@outlook.com', 'bedrock.bot3@outlook.com']);
const javaNames = accounts('JAVA_ACCOUNTS', ['java.bot1@outlook.com', 'java.bot2@outlook.com']);

// Outgoing Java packets that report position/rotation are never sent (the server can't reject movement we don't send).
const BLOCKED_MOVEMENT_PACKETS = new Set([
  'position', 'position_look', 'look', 'flying',
  'move_player_pos', 'move_player_pos_rot', 'move_player_rot', 'move_player_status_only'
]);

// ---------------------------------------------------------------------------
// Bot objects
// phase: offline | connecting | login | online | waiting
// ---------------------------------------------------------------------------
function makeBot(id, type, label, username, folder) {
  fs.mkdirSync(folder, { recursive: true });
  return {
    id, type, label, username, folder,
    enabled: false, phase: 'offline', handle: null, gen: 0,
    loginData: null, connectStartedAt: 0, lastPacketAt: 0, sawPacket: false, onlineSince: 0,
    attempts: 0, nextAttemptAt: 0, kickUntil: 0, reconnectTimer: null, lastEvent: '',
    // Java-only manual controls (kept across reconnects)
    wantLook: false, wantClick: false, clickMs: 1000, slot: 1, clicks: 0,
    yawDeg: 0, seq: 0, mc: null, rawWrite: null, lookTimer: null, clickTimer: null, applyTimer: null
  };
}

const bots = [];
bedrockNames.forEach((u, i) => bots.push(makeBot(`b${i + 1}`, 'bedrock', `Bedrock Bot ${i + 1}`, u, path.join(DATA_DIR, 'bedrock-profiles', `bot${i + 1}`))));
javaNames.forEach((u, i) => bots.push(makeBot(`j${i + 1}`, 'java', `Java Bot ${i + 1}`, u, path.join(DATA_DIR, 'java-profiles', `bot${i + 1}`))));

const log = (bot, msg) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${bot.label}: ${msg}`);

// ---------------------------------------------------------------------------
// Live dashboard push (Server-Sent Events)
// ---------------------------------------------------------------------------
const sseClients = new Set();
let pushScheduled = false;

function statusText(bot) {
  return { online: 'Online', login: 'Awaiting Login', connecting: 'Connecting...', waiting: 'Reconnecting' }[bot.phase] || 'Offline';
}

function snapshot() {
  const now = Date.now();
  return {
    now,
    target: { host: target.host, bedrockPort: target.bedrockPort, javaPort: target.javaPort, version: MC_VERSION },
    bots: bots.map((b) => ({
      id: b.id,
      type: b.type,
      label: b.label,
      username: b.username,
      phase: b.phase,
      status: statusText(b),
      uptimeSec: b.phase === 'online' ? Math.floor((now - b.onlineSince) / 1000) : null,
      retryInSec: b.phase === 'waiting' ? Math.max(0, Math.ceil((b.nextAttemptAt - now) / 1000)) : null,
      attempts: b.attempts,
      lastEvent: b.lastEvent,
      lookUp: b.wantLook,
      click: b.wantClick,
      clickMs: b.clickMs,
      slot: b.slot,
      clicks: b.clicks,
      verification_uri: b.loginData ? b.loginData.verification_uri : null,
      user_code: b.loginData ? b.loginData.user_code : null
    }))
  };
}

function push() {
  if (pushScheduled) return;
  pushScheduled = true;
  setTimeout(() => {
    pushScheduled = false;
    if (sseClients.size === 0) return;
    const data = `data: ${JSON.stringify(snapshot())}\n\n`;
    for (const res of sseClients) {
      try { res.write(data); } catch (e) { sseClients.delete(res); }
    }
  }, 30);
}
setInterval(push, 1000);

// ---------------------------------------------------------------------------
// Java manual controls (only run while the toggle is ON)
// ---------------------------------------------------------------------------
function sendLook(bot, pitchDeg) {
  if (!bot.mc || bot.phase !== 'online' || !bot.rawWrite) return;
  try {
    bot.rawWrite('look', {
      yaw: Number.isFinite(bot.yawDeg) ? bot.yawDeg : 0,
      pitch: pitchDeg,
      onGround: true,
      flags: { onGround: true, hasHorizontalCollision: false }
    });
    if (bot.mc.entity) bot.mc.entity.pitch = (-pitchDeg * Math.PI) / 180; // mineflayer: +pitch = up
  } catch (e) {
    log(bot, `look failed: ${e.message}`);
  }
}

function clickOnce(bot) {
  const mc = bot.mc;
  if (!mc || bot.phase !== 'online') return;
  try {
    const block = typeof mc.blockAtCursor === 'function' ? mc.blockAtCursor(5) : null;
    if (block) {
      mc._client.write('block_place', {
        hand: 0,
        location: block.position,
        direction: Number.isInteger(block.face) ? block.face : 0,
        cursorX: 0.5, cursorY: 0.5, cursorZ: 0.5,
        insideBlock: false,
        worldBorderHit: false,
        sequence: ++bot.seq
      });
      mc.swingArm('right');
    } else {
      mc.activateItem(); // right-click in the air
    }
    bot.clicks++;
  } catch (e) {
    log(bot, `click failed: ${e.message}`);
  }
}

function stopActions(bot) {
  clearInterval(bot.lookTimer); bot.lookTimer = null;
  clearInterval(bot.clickTimer); bot.clickTimer = null;
  clearTimeout(bot.applyTimer); bot.applyTimer = null;
}

function applyControls(bot) {
  stopActions(bot);
  if (bot.type !== 'java' || bot.phase !== 'online' || !bot.mc) return;
  if (bot.wantLook) {
    sendLook(bot, -90);
    bot.lookTimer = setInterval(() => sendLook(bot, -90), 5000); // a server teleport can reset the view
  }
  if (bot.wantClick) {
    try { bot.mc.setQuickBarSlot(Math.min(8, Math.max(0, bot.slot - 1))); } catch (e) {}
    bot.clickTimer = setInterval(() => clickOnce(bot), bot.clickMs);
  }
}

// ---------------------------------------------------------------------------
// Game clients (one small adapter per edition; both report through the same hooks)
// ---------------------------------------------------------------------------
function createBedrock(bot, hooks) {
  if (!bedrock) throw new Error('bedrock-protocol is not available on this host');
  const client = bedrock.createClient({
    host: target.host,
    port: target.bedrockPort,
    username: bot.username,
    offline: false,
    connectTimeout: 60000,
    ...(RAKNET_BACKEND ? { raknetBackend: RAKNET_BACKEND } : {}),
    profilesFolder: bot.folder,
    onMsaCode: hooks.msaCode
  });

  client.on('packet', hooks.packet);
  client.on('session', hooks.session);
  client.on('spawn', hooks.spawn); // only the real spawn counts as Online
  client.on('kick', (reason) => {
    let text;
    if (typeof reason === 'string') text = reason;
    else if (reason && reason.message) text = reason.message;
    else text = JSON.stringify(reason);
    hooks.kicked(text);
  });
  client.on('error', (err) => {
    const msg = err && err.message ? err.message : String(err);
    if (!msg.includes('Invalid tag') && !msg.includes('Read error for undefined')) hooks.error(msg);
  });
  client.on('close', () => hooks.closed('connection closed'));

  return {
    send(text, asChat) {
      if (asChat) {
        client.queue('text', {
          type: 'chat', needs_translation: false, source_name: text, xuid: '',
          platform_chat_id: '', filtered_message: text, message: text
        });
      } else {
        client.queue('command_request', {
          command: text,
          origin: { type: 'player', uuid: '', request_id: '', player_entity_id: client.entityId || 0 },
          internal: false,
          version: 'latest'
        });
      }
    },
    close() {
      try {
        client.removeAllListeners();
        client.on('error', () => {});
        client.close();
      } catch (e) {}
    }
  };
}

function readableJavaReason(reason) {
  let text = typeof reason === 'string' ? reason : JSON.stringify(reason);
  try { // chat components come as JSON or as the newer NBT-style structure
    const raw = typeof reason === 'string' ? reason : JSON.stringify(reason);
    const parts = [];
    const re = /"(?:translate|text)"\s*:\s*(?:\{\s*"type"\s*:\s*"string"\s*,\s*"value"\s*:\s*)?"((?:[^"\\]|\\.)*)"/g;
    let m;
    while ((m = re.exec(raw))) parts.push(m[1]);
    const readable = parts.join(' ').trim();
    if (readable) text = readable;
  } catch (e) {}
  return text;
}

function createJava(bot, hooks) {
  if (!mineflayer) throw new Error('mineflayer is not available on this host');
  const mc = mineflayer.createBot({
    host: target.host,
    port: target.javaPort,
    username: bot.username,
    auth: 'microsoft',
    version: MC_VERSION,
    profilesFolder: bot.folder,
    checkTimeoutInterval: 60000,
    onMsaCode: hooks.msaCode
  });
  bot.mc = mc;

  const applyPhysics = () => { try { mc.physicsEnabled = PHYSICS; } catch (e) {} };
  applyPhysics();

  if (mc._client && typeof mc._client.write === 'function') {
    const origWrite = mc._client.write.bind(mc._client);
    bot.rawWrite = origWrite;
    if (!PHYSICS) {
      mc._client.write = (name, params) => {
        if (BLOCKED_MOVEMENT_PACKETS.has(name)) return;
        return origWrite(name, params);
      };
    }
    mc._client.on('packet', hooks.packet);
    mc._client.on('position', (p) => { if (p && Number.isFinite(p.yaw)) bot.yawDeg = p.yaw; });
  }

  mc.on('login', () => { applyPhysics(); hooks.session(); });
  mc.on('respawn', applyPhysics);
  mc.on('spawn', () => { applyPhysics(); hooks.spawn(); });
  mc.on('kicked', (reason) => hooks.kicked(readableJavaReason(reason)));
  mc.on('error', (err) => hooks.error(err && err.message ? err.message : String(err)));
  mc.on('end', (reason) => hooks.closed(reason ? `connection closed (${reason})` : 'connection closed'));

  return {
    send(text) { mc.chat(text); }, // mineflayer sends "/commands" as commands automatically
    close() {
      try {
        mc.removeAllListeners();
        mc.on('error', () => {});
        if (mc._client) {
          mc._client.removeAllListeners();
          mc._client.on('error', () => {});
        }
        mc.end();
      } catch (e) {}
      bot.mc = null;
      bot.rawWrite = null;
    }
  };
}

// ---------------------------------------------------------------------------
// Connection lifecycle (shared by both editions)
// ---------------------------------------------------------------------------
function teardown(bot) {
  stopActions(bot);
  if (bot.handle) {
    const h = bot.handle;
    bot.handle = null;
    h.close();
  }
  bot.mc = null;
  bot.rawWrite = null;
  bot.loginData = null;
}

// Called when a connection dies for ANY reason; schedules the next attempt if the bot is enabled.
function handleDown(bot, gen, reason) {
  if (bot.gen !== gen || bot.phase === 'waiting' || bot.phase === 'offline') return;

  teardown(bot);
  bot.lastEvent = reason;
  log(bot, `down: ${reason}`);

  if (/banned/i.test(reason)) {
    bot.enabled = false;
    bot.phase = 'offline';
    log(bot, '🚫 looks like a ban - auto-reconnect stopped for this bot.');
    push();
    return;
  }
  if (!bot.enabled) {
    bot.phase = 'offline';
    push();
    return;
  }

  bot.attempts++;
  const now = Date.now();
  const backoff = Math.min(RECONNECT_BASE_MS * 2 ** Math.min(bot.attempts - 1, 4), RECONNECT_MAX_MS);
  const delay = Math.max(backoff, bot.kickUntil - now);

  bot.phase = 'waiting';
  bot.nextAttemptAt = now + delay;
  clearTimeout(bot.reconnectTimer);
  bot.reconnectTimer = setTimeout(() => connect(bot), delay);
  log(bot, `reconnecting in ${Math.round(delay / 1000)}s (attempt ${bot.attempts})`);
  push();
}

function connect(bot) {
  if (!bot.enabled) return;

  clearTimeout(bot.reconnectTimer);
  bot.reconnectTimer = null;
  teardown(bot);

  const gen = ++bot.gen;
  const alive = () => bot.gen === gen;
  bot.phase = 'connecting';
  bot.connectStartedAt = Date.now();
  bot.lastPacketAt = Date.now();
  bot.sawPacket = false;
  bot.nextAttemptAt = 0;
  const port = bot.type === 'java' ? target.javaPort : target.bedrockPort;
  log(bot, `connecting to ${target.host}:${port} (${bot.type})...`);
  push();

  const hooks = {
    packet() {
      if (!alive()) return;
      bot.sawPacket = true;
      bot.lastPacketAt = Date.now();
    },
    msaCode(data) {
      if (!alive()) return;
      bot.loginData = {
        verification_uri: data.verification_uri || 'https://www.microsoft.com/link',
        user_code: data.user_code
      };
      bot.phase = 'login';
      console.log(`\n=== MICROSOFT LOGIN FOR ${bot.label} (${bot.username}) ===`);
      console.log(`🔗 Link: ${bot.loginData.verification_uri}`);
      console.log(`🔢 Code: ${bot.loginData.user_code}`);
      console.log('======================================================\n');
      push();
    },
    session() {
      if (!alive()) return;
      bot.loginData = null;
      if (bot.phase === 'login') bot.phase = 'connecting';
      bot.connectStartedAt = Date.now();
      push();
    },
    spawn() {
      if (!alive() || bot.phase === 'online') return;
      bot.phase = 'online';
      bot.onlineSince = Date.now();
      bot.lastPacketAt = Date.now();
      bot.loginData = null;
      bot.lastEvent = '';
      log(bot, `✅ spawned on ${target.host}:${port}`);
      if (bot.type === 'java' && (bot.wantLook || bot.wantClick)) {
        clearTimeout(bot.applyTimer);
        bot.applyTimer = setTimeout(() => { if (alive()) applyControls(bot); }, 4000); // let chunks/teleports settle
      }
      push();
    },
    kicked(text) {
      if (!alive()) return;
      text = String(text).replace(/\s*\n\s*/g, ' | ').trim();
      // "already online" = the server still holds an old session; give it time to expire
      bot.kickUntil = Date.now() + (/already (online|connected|logged)/i.test(text) ? ALREADY_ONLINE_COOLDOWN_MS : KICK_COOLDOWN_MS);
      bot.lastEvent = `Kicked: ${text}`;
      log(bot, `⚠️ kicked: ${text}`);
      if (bot.type === 'java' && /invalid_player_movement/i.test(text) && bot.wantLook) {
        bot.wantLook = false; // don't loop on a rotation the server dislikes
        bot.lastEvent += ' (Look up switched off)';
        log(bot, 'Look up switched off because the server rejected it.');
      }
      setTimeout(() => handleDown(bot, gen, `Kicked: ${text}`), 3000); // safety net; 'close/end' normally follows
    },
    error(msg) {
      if (!alive()) return;
      log(bot, `❌ error: ${msg}`);
      bot.lastEvent = `Error: ${msg}`;
      push();
    },
    closed(reason) {
      handleDown(bot, gen, bot.lastEvent && bot.lastEvent.startsWith('Kicked') ? bot.lastEvent : reason);
    }
  };

  try {
    bot.handle = bot.type === 'java' ? createJava(bot, hooks) : createBedrock(bot, hooks);
  } catch (err) {
    handleDown(bot, gen, `failed to start: ${err.message}`);
  }
}

function requestConnect(bot) {
  bot.enabled = true;
  bot.kickUntil = 0;
  if (bot.handle) return; // already connecting / online
  bot.attempts = 0;
  connect(bot);
}

function requestDisconnect(bot) {
  bot.enabled = false;
  bot.gen++; // ignore every pending event from the old connection
  clearTimeout(bot.reconnectTimer);
  bot.reconnectTimer = null;
  teardown(bot);
  bot.phase = 'offline';
  bot.attempts = 0;
  bot.kickUntil = 0;
  bot.lastEvent = '';
  log(bot, '🛑 disconnected, auto-reconnect paused.');
  push();
}

// Watchdog: catches "zombie" connections that never report a close
setInterval(() => {
  const now = Date.now();
  for (const bot of bots) {
    if (!bot.enabled || !bot.handle) continue;
    if (bot.phase === 'connecting' && now - bot.connectStartedAt > CONNECT_STUCK_MS) {
      handleDown(bot, bot.gen, 'connect timeout');
    } else if (bot.phase === 'online') {
      if (bot.sawPacket && now - bot.lastPacketAt > SILENCE_TIMEOUT_MS) {
        handleDown(bot, bot.gen, `no packets from server for ${Math.round((now - bot.lastPacketAt) / 1000)}s`);
      } else if (bot.attempts > 0 && now - bot.onlineSince > STABLE_AFTER_MS) {
        bot.attempts = 0;
      }
    }
  }
}, 3000);

// ---------------------------------------------------------------------------
// HTTP: password, API, dashboard
// ---------------------------------------------------------------------------
const app = express();

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
app.use((req, res, next) => {
  if (!DASH_PASSWORD) return next();
  const h = req.headers.authorization || '';
  if (h.startsWith('Basic ')) {
    const decoded = Buffer.from(h.slice(6), 'base64').toString();
    const pw = decoded.slice(decoded.indexOf(':') + 1);
    if (crypto.timingSafeEqual(sha(pw), sha(DASH_PASSWORD))) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Bot dashboard"');
  res.status(401).send('Authentication required');
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.get('/events', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders();
  res.write('retry: 2000\n\n');
  res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

app.get('/status', (req, res) => res.json(snapshot()));

const findBot = (id) => bots.find((b) => b.id === id);

app.post('/bot/:id/options', (req, res) => {
  const bot = findBot(req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  if (bot.type !== 'java') return res.status(400).json({ error: 'Only Java bots have these controls' });
  const b = req.body || {};
  if (typeof b.lookUp === 'boolean') {
    const was = bot.wantLook;
    bot.wantLook = b.lookUp;
    if (was && !b.lookUp) sendLook(bot, 0); // level the view again
  }
  if (typeof b.click === 'boolean') bot.wantClick = b.click;
  if ([500, 1000, 2000, 5000].includes(b.clickMs)) bot.clickMs = b.clickMs;
  if (Number.isInteger(b.slot) && b.slot >= 1 && b.slot <= 9) bot.slot = b.slot;
  applyControls(bot);
  push();
  res.json({ success: true });
});

app.post('/bot/:id/:action', (req, res) => {
  const bot = findBot(req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  if (req.params.action === 'connect') { applyTarget(req.body); requestConnect(bot); }
  else if (req.params.action === 'disconnect') requestDisconnect(bot);
  else return res.status(400).json({ error: 'Invalid action' });
  res.json({ success: true });
});

// /group/all|bedrock|java/connect|disconnect
app.post('/group/:type/:action', (req, res) => {
  const { type, action } = req.params;
  if (!['all', 'bedrock', 'java'].includes(type)) return res.status(400).json({ error: 'Invalid group' });
  const group = bots.filter((b) => type === 'all' || b.type === type);
  if (action === 'connect') {
    applyTarget(req.body);
    group.forEach((bot, idx) => {
      bot.enabled = true; // show intent immediately
      setTimeout(() => { if (bot.enabled) requestConnect(bot); }, idx * 5000); // stagger logins
    });
  } else if (action === 'disconnect') {
    group.forEach(requestDisconnect);
  } else {
    return res.status(400).json({ error: 'Invalid action' });
  }
  push();
  res.json({ success: true });
});

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>DonutSMP Multi-Bot Dashboard</title>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Poppins:wght@400;600;800&display=swap');

    body { margin:0; padding:30px; font-family:'Poppins', sans-serif; color:#fff; text-align:center; min-height:100vh; overflow-x:hidden; background-color:#080c14; }

    /* Animated mesh-gradient background */
    .mesh-bg { position:fixed; top:0; left:0; width:100vw; height:100vh; z-index:-1; background-color:#080c14; overflow:hidden; }
    .blob { position:absolute; filter:blur(90px); opacity:.6; animation:floatBlob 14s ease-in-out infinite alternate; }
    .blob-1 { width:550px; height:550px; background:#38bdf8; top:-15%; left:-10%; animation-duration:16s; }
    .blob-2 { width:600px; height:600px; background:#f43f5e; bottom:-20%; right:-10%; animation-duration:20s; animation-delay:-4s; }
    .blob-3 { width:450px; height:450px; background:#10b981; top:25%; left:40%; animation-duration:12s; animation-delay:-2s; opacity:.5; }
    @keyframes floatBlob {
      0% { transform:translate(0px,0px) scale(1); }
      50% { transform:translate(90px,70px) scale(1.2); }
      100% { transform:translate(-70px,-50px) scale(.85); }
    }

    h1 { color:#f8fafc; font-weight:800; font-size:2.6rem; margin:0 0 5px 0; text-shadow:0 0 25px rgba(56,189,248,.5); letter-spacing:-.5px; }
    p.subtitle { color:#94a3b8; font-size:1.05rem; margin:0 0 26px 0; }

    .banner { background:rgba(127,29,29,.85); border:1px solid #f87171; color:#fecaca; padding:10px 14px; border-radius:10px; margin:0 auto 18px auto; max-width:640px; font-size:.9rem; }

    .config-bar { background:rgba(15,23,42,.65); backdrop-filter:blur(16px); padding:14px 24px; border-radius:14px; max-width:700px; margin:0 auto 20px auto; display:flex; justify-content:space-around; flex-wrap:wrap; gap:12px; border:1px solid rgba(255,255,255,.12); box-shadow:0 10px 30px rgba(0,0,0,.4); font-size:.9rem; }
    .config-bar input { background:rgba(15,23,42,.8); border:1px solid #475569; color:#38bdf8; padding:6px 12px; border-radius:8px; font-weight:600; outline:none; width:130px; text-align:center; font-family:inherit; }
    .config-bar input.small { width:70px; }

    .global-btns { margin:20px 0 10px 0; }
    .btn-global-connect { background:linear-gradient(135deg,#22c55e,#16a34a); color:#fff; padding:12px 26px; font-size:.95rem; margin-right:12px; border-radius:10px; border:none; font-weight:600; box-shadow:0 6px 20px rgba(34,197,94,.4); }
    .btn-global-disconnect { background:linear-gradient(135deg,#ef4444,#dc2626); color:#fff; padding:12px 26px; font-size:.95rem; border-radius:10px; border:none; font-weight:600; box-shadow:0 6px 20px rgba(239,68,68,.4); }

    .sec { max-width:1150px; margin:34px auto 0 auto; text-align:left; }
    .sec-head { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; margin-bottom:14px; }
    .sec-head h2 { margin:0; font-size:1.3rem; color:#f8fafc; }
    .cnt { color:#94a3b8; font-size:.85rem; font-weight:400; margin-left:10px; }
    .sec-btns { display:flex; gap:10px; }
    .sec-btns button { padding:8px 14px; font-size:.8rem; }

    .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(300px,1fr)); gap:20px; }
    .card { background:rgba(30,41,59,.6); backdrop-filter:blur(16px); padding:22px; border-radius:16px; border:1px solid rgba(255,255,255,.1); text-align:left; box-shadow:0 12px 30px rgba(0,0,0,.4); display:flex; flex-direction:column; justify-content:space-between; transition:transform .25s ease, box-shadow .25s ease, border-color .25s ease; }
    .card:hover { transform:translateY(-5px); box-shadow:0 20px 40px rgba(56,189,248,.25); border-color:rgba(56,189,248,.5); }
    .card h3 { margin-top:0; margin-bottom:6px; color:#f8fafc; font-size:1.2rem; }
    .card p { margin:6px 0 10px 0; font-size:.82rem; color:#94a3b8; word-break:break-all; }
    .detail { color:#94a3b8; font-size:.76rem; min-height:1.1em; margin-bottom:8px; word-break:break-word; }

    .login-box { background:rgba(15,23,42,.85); padding:12px; margin:12px 0; border-radius:10px; border:1px solid #38bdf8; font-size:.78rem; }
    .login-row { display:flex; align-items:center; justify-content:space-between; margin-top:8px; gap:8px; }
    .login-box a { color:#38bdf8; font-weight:bold; text-decoration:underline; }
    .login-code { color:#f43f5e; font-size:1rem; font-weight:bold; background:#1e293b; padding:2px 8px; border-radius:6px; display:inline-block; letter-spacing:1px; }
    .btn-copy { background:#38bdf8; color:#080c14; padding:4px 10px; font-size:.75rem; border-radius:6px; font-weight:bold; cursor:pointer; border:none; white-space:nowrap; transition:background .2s; }
    .btn-copy:hover { background:#0ea5e9; }

    button { padding:10px 16px; cursor:pointer; border:none; border-radius:10px; font-weight:600; font-size:.85rem; font-family:inherit; transition:filter .2s, transform .1s; }
    button:active { transform:scale(.95); }
    .btn-connect { background:#22c55e; color:#fff; flex:1; box-shadow:0 4px 12px rgba(34,197,94,.3); }
    .btn-connect:hover { background:#16a34a; }
    .btn-disconnect { background:#ef4444; color:#fff; flex:1; box-shadow:0 4px 12px rgba(239,68,68,.3); }
    .btn-disconnect:hover { background:#dc2626; }
    .btn-row { display:flex; gap:10px; margin-top:12px; }

    .ctl { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:10px; padding-top:12px; border-top:1px solid rgba(255,255,255,.1); }
    .ctl button { background:rgba(15,23,42,.8); border:1px solid #475569; color:#cbd5e1; padding:7px 10px; font-size:.78rem; }
    .ctl button.on { background:#0e7490; border-color:#22d3ee; color:#fff; }
    .ctl label { color:#94a3b8; font-size:.74rem; display:flex; align-items:center; gap:4px; }
    .ctl select { background:rgba(15,23,42,.8); color:#e2e8f0; border:1px solid #475569; border-radius:6px; padding:4px; font-size:.76rem; font-family:inherit; }

    .status-online { color:#4ade80; font-weight:bold; text-shadow:0 0 10px rgba(74,222,128,.4); }
    .status-offline { color:#f87171; font-weight:bold; }
    .status-awaiting { color:#fbbf24; font-weight:bold; }
    .status-connecting { color:#38bdf8; font-weight:bold; }
  </style>
</head>
<body>
  <div class="mesh-bg"><div class="blob blob-1"></div><div class="blob blob-2"></div><div class="blob blob-3"></div></div>

  <h1>⚡ DonutSMP Multi-Bot Dashboard</h1>
  <p class="subtitle">3 Bedrock + 2 Java accounts • Auto-reconnect • Live status</p>

  <div class="banner" id="banner" hidden>Lost connection to the controller — statuses may be out of date. Retrying...</div>

  <div class="config-bar">
    <div>Server IP: <input type="text" id="serverIp" value="donutsmp.net"></div>
    <div>Bedrock port: <input type="text" id="bedrockPort" class="small" value="19132"></div>
    <div>Java port: <input type="text" id="javaPort" class="small" value="25565"></div>
  </div>

  <div class="global-btns">
    <button class="btn-global-connect" id="all-on">Connect All Accounts</button>
    <button class="btn-global-disconnect" id="all-off">Disconnect All Accounts</button>
  </div>

  <div class="sec">
    <div class="sec-head">
      <h2>Bedrock<span class="cnt" id="cnt-bedrock"></span></h2>
      <div class="sec-btns">
        <button class="btn-connect" id="bedrock-on">Connect Bedrock</button>
        <button class="btn-disconnect" id="bedrock-off">Disconnect Bedrock</button>
      </div>
    </div>
    <div class="grid" id="grid-bedrock"></div>
  </div>

  <div class="sec">
    <div class="sec-head">
      <h2>Java<span class="cnt" id="cnt-java"></span></h2>
      <div class="sec-btns">
        <button class="btn-connect" id="java-on">Connect Java</button>
        <button class="btn-disconnect" id="java-off">Disconnect Java</button>
      </div>
    </div>
    <div class="grid" id="grid-java"></div>
  </div>

  <script>
    var banner = document.getElementById('banner');
    var cards = {};
    var lastMsg = Date.now();
    var cfgInit = false;

    function el(tag, cls, text) {
      var e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    }
    function cfg() {
      return {
        host: document.getElementById('serverIp').value.trim(),
        bedrockPort: document.getElementById('bedrockPort').value.trim(),
        javaPort: document.getElementById('javaPort').value.trim()
      };
    }
    function act(url) {
      return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg()) });
    }
    function opts(id, body) {
      return fetch('/bot/' + id + '/options', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    }
    function mkSelect(values, fmtFn, onChange) {
      var sel = document.createElement('select');
      values.forEach(function (v) { var o = document.createElement('option'); o.value = v; o.textContent = fmtFn(v); sel.appendChild(o); });
      sel.onchange = function () { onChange(parseInt(sel.value, 10)); };
      return sel;
    }
    function fmt(sec) {
      var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
      return (h ? h + 'h ' : '') + (h || m ? m + 'm ' : '') + s + 's';
    }
    function showCopied(btn) {
      var original = btn.innerText;
      btn.innerText = 'Copied!'; btn.style.background = '#22c55e'; btn.style.color = '#fff';
      setTimeout(function () { btn.innerText = original; btn.style.background = '#38bdf8'; btn.style.color = '#080c14'; }, 2000);
    }
    function fallbackCopy(text, btn) {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed';
      document.body.appendChild(ta); ta.focus(); ta.select();
      try { document.execCommand('copy'); showCopied(btn); } catch (err) {}
      document.body.removeChild(ta);
    }
    function copyText(text, btn) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { showCopied(btn); }).catch(function () { fallbackCopy(text, btn); });
      } else { fallbackCopy(text, btn); }
    }

    function build(bot) {
      var card = el('div', 'card');
      var top = el('div', '');
      top.appendChild(el('h3', '', bot.label));
      var p = el('p', '', bot.username);
      p.appendChild(document.createElement('br'));
      p.appendChild(document.createTextNode('Status: '));
      var status = el('span', 'status-offline', 'Offline');
      p.appendChild(status);
      top.appendChild(p);
      var detail = el('div', 'detail', '');
      var login = el('div', '');
      top.appendChild(detail); top.appendChild(login);
      card.appendChild(top);

      var c = { status: status, detail: detail, login: login, loginKey: '', state: { look: false, click: false } };

      var bottom = el('div', '');
      if (bot.type === 'java') {
        var ctl = el('div', 'ctl');
        c.lookBtn = el('button', '', 'Look up: OFF');
        c.clickBtn = el('button', '', 'Auto-click: OFF');
        c.lookBtn.onclick = function () { opts(bot.id, { lookUp: !c.state.look }); };
        c.clickBtn.onclick = function () { opts(bot.id, { click: !c.state.click }); };
        c.slotSel = mkSelect([1,2,3,4,5,6,7,8,9], function (v) { return 'Slot ' + v; }, function (v) { opts(bot.id, { slot: v }); });
        c.msSel = mkSelect([500,1000,2000,5000], function (v) { return (v / 1000) + 's'; }, function (v) { opts(bot.id, { clickMs: v }); });
        var l1 = el('label', '', 'Hotbar '); l1.appendChild(c.slotSel);
        var l2 = el('label', '', 'Every '); l2.appendChild(c.msSel);
        ctl.appendChild(c.lookBtn); ctl.appendChild(c.clickBtn); ctl.appendChild(l1); ctl.appendChild(l2);
        bottom.appendChild(ctl);
      }
      var row = el('div', 'btn-row');
      var on = el('button', 'btn-connect', 'Connect');
      var off = el('button', 'btn-disconnect', 'Disconnect');
      on.onclick = function () { act('/bot/' + bot.id + '/connect'); };
      off.onclick = function () { act('/bot/' + bot.id + '/disconnect'); };
      row.appendChild(on); row.appendChild(off);
      bottom.appendChild(row);
      card.appendChild(bottom);

      document.getElementById('grid-' + bot.type).appendChild(card);
      return c;
    }

    function render(s) {
      if (!cfgInit) {
        cfgInit = true;
        document.getElementById('serverIp').value = s.target.host;
        document.getElementById('bedrockPort').value = s.target.bedrockPort;
        document.getElementById('javaPort').value = s.target.javaPort;
      }
      var totals = { bedrock: [0, 0], java: [0, 0] };
      s.bots.forEach(function (b) {
        totals[b.type][1]++;
        if (b.phase === 'online') totals[b.type][0]++;
        var c = cards[b.id] || (cards[b.id] = build(b));

        var text = b.status;
        if (b.phase === 'online' && b.uptimeSec !== null) text += ' • ' + fmt(b.uptimeSec);
        if (b.phase === 'waiting') text += ' in ' + b.retryInSec + 's';
        c.status.textContent = text;
        c.status.className = b.phase === 'online' ? 'status-online'
          : b.phase === 'connecting' ? 'status-connecting'
          : (b.phase === 'login' || b.phase === 'waiting') ? 'status-awaiting' : 'status-offline';

        var d = b.lastEvent ? 'Last: ' + b.lastEvent.slice(0, 160) : '';
        if (b.attempts > 0 && b.phase !== 'online') d += (d ? ' • ' : '') + 'retries: ' + b.attempts;
        c.detail.textContent = d;

        if (b.type === 'java') {
          c.state.look = b.lookUp; c.state.click = b.click;
          c.lookBtn.textContent = 'Look up: ' + (b.lookUp ? 'ON' : 'OFF');
          c.lookBtn.className = b.lookUp ? 'on' : '';
          c.clickBtn.textContent = 'Auto-click: ' + (b.click ? 'ON (' + b.clicks + ')' : 'OFF');
          c.clickBtn.className = b.click ? 'on' : '';
          if (document.activeElement !== c.slotSel) c.slotSel.value = String(b.slot);
          if (document.activeElement !== c.msSel) c.msSel.value = String(b.clickMs);
        }

        var key = b.verification_uri ? b.verification_uri + '|' + b.user_code : '';
        if (key !== c.loginKey) {
          c.loginKey = key;
          c.login.textContent = '';
          if (key) {
            var box = el('div', 'login-box');
            box.appendChild(el('div', '', '🔑 Login Required:'));
            var r1 = el('div', 'login-row');
            var a = el('a', '', '🔗 Open Microsoft Link'); a.href = b.verification_uri; a.target = '_blank';
            var cb1 = el('button', 'btn-copy', 'Copy Link'); cb1.onclick = function () { copyText(b.verification_uri, cb1); };
            r1.appendChild(a); r1.appendChild(cb1);
            var r2 = el('div', 'login-row');
            var code = el('span', '', 'Code: '); code.appendChild(el('span', 'login-code', b.user_code));
            var cb2 = el('button', 'btn-copy', 'Copy Code'); cb2.onclick = function () { copyText(b.user_code, cb2); };
            r2.appendChild(code); r2.appendChild(cb2);
            box.appendChild(r1); box.appendChild(r2);
            c.login.appendChild(box);
          }
        }
      });
      document.getElementById('cnt-bedrock').textContent = totals.bedrock[0] + '/' + totals.bedrock[1] + ' online';
      document.getElementById('cnt-java').textContent = totals.java[0] + '/' + totals.java[1] + ' online';
    }

    ['all', 'bedrock', 'java'].forEach(function (g) {
      document.getElementById(g + '-on').onclick = function () { act('/group/' + g + '/connect'); };
      document.getElementById(g + '-off').onclick = function () { act('/group/' + g + '/disconnect'); };
    });

    var es = new EventSource('/events');
    es.onmessage = function (e) { lastMsg = Date.now(); banner.hidden = true; render(JSON.parse(e.data)); };
    es.onerror = function () { banner.hidden = false; };
    setInterval(function () { if (Date.now() - lastMsg > 5000) banner.hidden = false; }, 1000);
  </script>
</body>
</html>
`;

app.get('/', (req, res) => res.send(PAGE));

// ---------------------------------------------------------------------------
// Optional Discord control. Off unless DISCORD_TOKEN is set.
//   !cmd <target> <command>      target = all | bedrock | java | b1 b2 b3 | j1 j2
//   e.g.  !cmd all /home        !cmd j1 home        !cmd bedrock welcome (sends plain chat)
// Only the Discord user IDs listed in DISCORD_ALLOWED_USERS can use it (comma separated).
// Use a DIFFERENT Discord bot token than your other project, or both projects will answer every message.
// ---------------------------------------------------------------------------
function startDiscord() {
  const token = process.env.DISCORD_TOKEN;
  if (!token) return;

  let Discord;
  try { Discord = require('discord.js'); } catch (e) { console.error('⚠️ discord.js is not installed:', e.message); return; }

  const prefix = process.env.DISCORD_PREFIX || '!cmd';
  const allowed = (process.env.DISCORD_ALLOWED_USERS || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!allowed.length) console.warn('⚠️ DISCORD_ALLOWED_USERS is empty: Discord commands stay locked until you set it.');

  const client = new Discord.Client({
    intents: [Discord.GatewayIntentBits.Guilds, Discord.GatewayIntentBits.GuildMessages, Discord.GatewayIntentBits.MessageContent]
  });

  client.on('ready', () => console.log(`🤖 Discord controller logged in as ${client.user.tag}`));

  client.on('messageCreate', (message) => {
    if (message.author.bot) return;
    const content = message.content.trim();
    if (content !== prefix && !content.startsWith(prefix + ' ')) return;

    if (!allowed.length) return message.reply('🔒 Discord control is locked. Set DISCORD_ALLOWED_USERS to your Discord user ID.');
    if (!allowed.includes(message.author.id)) return message.reply('⛔ You are not allowed to control these bots.');

    const args = content.slice(prefix.length).trim().split(/\s+/);
    if (args.length < 2 || !args[0]) return message.reply(`❌ Use: \`${prefix} <all|bedrock|java|b1|b2|b3|j1|j2> <command>\``);

    const who = args[0].toLowerCase();
    let text = args.slice(1).join(' ').trim();
    const asChat = text.toLowerCase() === 'welcome'; // plain chat message, not a command
    if (!asChat && !text.startsWith('/')) text = '/' + text;

    const targets = bots.filter((b) => (who === 'all' || b.type === who || b.id === who) && b.phase === 'online' && b.handle);
    if (!targets.length) return message.reply(`❌ No online bot matches \`${who}\`.`);

    const sent = [];
    targets.forEach((bot) => {
      try { bot.handle.send(text, asChat); sent.push(bot.id); } catch (e) { log(bot, `discord send failed: ${e.message}`); }
    });
    console.log(`💬 Discord ${message.author.tag}: ${text} -> ${sent.join(', ')}`);
    message.reply(`✅ Sent \`${text}\` to ${sent.length} bot(s): ${sent.join(', ') || 'none'}`);
  });

  client.login(token).catch((e) => console.error('❌ Discord login failed:', e.message));
}

// Railway sends SIGTERM on every redeploy: leave the server cleanly so accounts aren't stuck "already online".
function shutdown(sig) {
  console.log(`${sig} received, disconnecting bots...`);
  bots.forEach((b) => { try { requestDisconnect(b); } catch (e) {} });
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🌐 DonutSMP dashboard running on http://localhost:${PORT} (${bots.length} bots)`);
  const auto = bots.filter((b) => autoStarts(b.type));
  if (auto.length) console.log(`▶️ AUTO_START=${AUTO}: connecting ${auto.length} bot(s)...`);
  auto.forEach((bot, idx) => setTimeout(() => requestConnect(bot), idx * 5000));
  startDiscord();
});
