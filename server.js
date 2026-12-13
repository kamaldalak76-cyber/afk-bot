const http = require('http');
const fs = require('fs');
const path = require('path');
const mineflayer = require('mineflayer');

const PORT = process.env.PORT || 3000;
const WEB_PASSWORD = process.env.WEB_PASSWORD || '';
const REJOIN_MS = 3 * 60 * 1000;   // leave and rejoin every 3 minutes
const FALLBACK_VERSION = '26.1';   // used when the server is newer than the bot library
const RETRY_MS = 15 * 1000;        // wait before joining again (avoids "throttled" kicks)

let config = null;                 // not null = bot is switched on
let bot = null;
let status = 'Off';
let logs = [];
let cycleTimer, retryTimer;

function log(msg) {
  const line = new Date().toISOString().slice(11, 19) + ' UTC  ' + msg;
  console.log(line);
  logs.push(line);
  if (logs.length > 60) logs.shift();
}

function connect() {
  if (!config) return;
  const { name, host, port, password } = config;
  status = 'Joining...';
  log(`Joining ${host}:${port} as ${name}`);

  let current;
  try {
    current = mineflayer.createBot({ host, port, username: name, auth: 'offline', version: config.version || false });
  } catch (e) {
    log('Could not start: ' + e.message);
    checkVersion(e.message);
    return scheduleRetry();
  }
  bot = current;
  const timers = [];
  const sent = {};
  let spawned = false;

  const later = (ms, fn) => timers.push(setTimeout(() => { if (bot === current) fn(); }, ms));

  function auth(type) {
    if (!password || sent[type]) return;
    sent[type] = true;
    current.chat(type === 'register' ? `/register ${password} ${password}` : `/login ${password}`);
    log('Sent /' + type);
  }

  current.on('messagestr', (text) => {
    if (/\/register\b/i.test(text)) later(800, () => auth('register'));
    else if (/\/login\b/i.test(text)) later(800, () => auth('login'));
  });

  current.on('spawn', () => {
    if (spawned) return;
    spawned = true;
    status = 'Online (AFK)';
    log('Joined the server');
    // fallback for servers whose login message is not normal chat
    later(5000, () => auth('register'));
    later(7000, () => auth('login'));
    clearTimeout(cycleTimer);
    cycleTimer = setTimeout(() => {
      log('3 minutes passed, rejoining');
      current.quit();
    }, REJOIN_MS);
  });

  current.on('resourcePack', () => current.acceptResourcePack());
  current.on('kicked', (reason) => log('Kicked: ' + (typeof reason === 'string' ? reason : JSON.stringify(reason))));
  current.on('error', (e) => {
    log('Error: ' + e.message);
    checkVersion(e.message);
    // some connection errors never fire "end"
    later(5000, () => { current.end(); finish(); });
  });

  let finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    timers.forEach(clearTimeout);
    if (bot !== current) return;
    clearTimeout(cycleTimer);
    bot = null;
    scheduleRetry();
  }
  current.on('end', (why) => { log('Disconnected: ' + why); finish(); });

  // give up on a join that hangs
  later(60000, () => { if (!spawned) { log('Join timed out'); current.end(); finish(); } });
}

function checkVersion(message) {
  if (config && !config.version && /unsupported protocol|not supported|no data available/i.test(message)) {
    config.version = FALLBACK_VERSION;
    log('Server version is too new, trying ' + FALLBACK_VERSION + ' (server needs ViaVersion/ViaBackwards)');
  }
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  if (!config) return;
  status = 'Waiting to rejoin...';
  retryTimer = setTimeout(connect, RETRY_MS);
}

function stop() {
  config = null;
  clearTimeout(cycleTimer);
  clearTimeout(retryTimer);
  const old = bot;
  bot = null;
  if (old) { try { old.quit(); old.end(); } catch (e) {} }
  status = 'Off';
}

function start({ name, server, password }) {
  name = String(name || '').trim();
  password = String(password || '').trim();
  const [host, portText] = String(server || '').trim().split(':');
  const port = portText ? Number(portText) : 25565;
  if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) return 'Name must be 3-16 letters, numbers or _';
  if (!/^[A-Za-z0-9.\-]+$/.test(host || '')) return 'Enter a valid server IP';
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'Invalid port';
  if (password && !/^\S{6,30}$/.test(password)) return 'Login password: 6-30 characters, no spaces';
  stop();
  config = { name, host, port, password };
  connect();
  return null;
}

function send(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/ping') return res.end('ok');
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
  }
  if (req.method !== 'POST') return send(res, 404, { error: 'Not found' });

  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 2000) req.destroy(); });
  req.on('end', () => {
    let data;
    try { data = JSON.parse(body) || {}; } catch (e) { return send(res, 400, { error: 'Bad request' }); }
    if (!WEB_PASSWORD) return send(res, 500, { error: 'Set WEB_PASSWORD in your host settings first' });
    if (data.webPassword !== WEB_PASSWORD) {
      return setTimeout(() => send(res, 401, { error: 'Wrong website password' }), 1000);
    }
    if (req.url === '/start') {
      const error = start(data);
      if (error) return send(res, 400, { error });
    } else if (req.url === '/stop') {
      stop();
      log('Turned off');
    } else if (req.url !== '/status') {
      return send(res, 404, { error: 'Not found' });
    }
    send(res, 200, { status, on: !!config, logs });
  });
}).listen(PORT, () => {
  console.log('Website running on port ' + PORT);
  // optional: turn the bot on automatically after the host restarts
  if (process.env.BOT_NAME && process.env.SERVER) {
    const error = start({ name: process.env.BOT_NAME, server: process.env.SERVER, password: process.env.BOT_PASSWORD });
    if (error) log(error);
  }
});

process.on('uncaughtException', (e) => {
  log('Crash caught: ' + e.message);
  checkVersion(e.message);
  if (bot) { try { bot.end(); } catch (x) {} bot = null; }
  scheduleRetry();
});
