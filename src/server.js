// server.js — the local web server: dashboard, chat page, overlay, and a small API.
//
// Security basics (this server controls your stream keys, so we're careful):
//   * It listens on 127.0.0.1 only, so other computers on your network can't reach it.
//   * It checks the "Host" header, so a malicious website can't trick your browser
//     into talking to it under another name (a trick called "DNS rebinding").
//   * It checks the "Origin" header, so other websites open in your browser can't
//     call the API or read the chat socket.
//   * Requests that change things must carry the header "X-Deltastream: 1". Normal
//     web pages on other sites can't add custom headers to cross-site requests
//     without the server's permission, which we never give.
//   * Stream keys are only ever sent to the browser masked ("••••a1b2").

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer } = require('ws');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

// Friendly page addresses -> files in public/
const PAGES = {
  '/': 'index.html',
  '/chat': 'chat.html',
};

// The ONLY files the server will hand out. An explicit list is safer than
// "anything in public/": it also blocks odd Windows names like /CON or /NUL.
const STATIC_FILES = new Set([
  'app.css',
  'chat-render.js',
  'chat.js',
  'dashboard.js',
  'icon.svg',
  'icon-256.png',
]);

function allowedHosts(port) {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
}
function allowedOrigins(port) {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}

/** Returns an error string if the request should be refused, else null. */
function checkRequest(req, port, { requireHeader = false, allowNullOrigin = true } = {}) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!allowedHosts(port).has(host)) return 'bad host';
  const origin = req.headers.origin;
  // OBS docks/browser sources and typing the URL send no Origin or "null" for some
  // navigations; real cross-site requests always send their site's origin.
  if (origin === 'null' && (!allowNullOrigin || requireHeader)) return 'bad origin';
  if (origin && origin !== 'null' && !allowedOrigins(port).has(origin.toLowerCase())) return 'bad origin';
  if (requireHeader && req.headers['x-deltastream'] !== '1') return 'missing X-Deltastream header';
  return null;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveFile(res, file, extraHeaders = {}) {
  const full = path.join(PUBLIC_DIR, file);
  // Refuse anything that tries to escape public/ (e.g. "/../data/config.json")
  if (!full.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    });
    res.end(data);
  });
}

/**
 * Turn Twitch's public ingest list into dropdown entries. Prefers the encrypted
 * rtmps:// address (url_template_secure); servers that only offer plain rtmp://
 * are listed with "(unencrypted)" so you can tell.
 */
function twitchIngestList(body) {
  const out = [];
  for (const i of (body && body.ingests) || []) {
    const secure = String(i.url_template_secure || '');
    const plain = String(i.url_template || '');
    const strip = (u) => u.replace(/\/?\{stream_key\}$/, '');
    if (/^rtmps:\/\//i.test(secure)) out.push({ name: String(i.name || ''), server: strip(secure) });
    else if (/^rtmp:\/\//i.test(plain)) out.push({ name: `${i.name} (unencrypted)`, server: strip(plain) });
  }
  return out;
}

function createServer({ store, relay, chat, ffmpegInfo, fetchImpl = fetch }) {
  const port = store.get().web.port;
  const ffmpeg = () => (typeof ffmpegInfo === 'function' ? ffmpegInfo() : ffmpegInfo);

  async function handleApi(req, res, url) {
    const isWrite = req.method !== 'GET';
    const problem = checkRequest(req, port, { requireHeader: isWrite });
    if (problem) return sendJson(res, 403, { error: problem });

    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case 'GET /api/config':
        return sendJson(res, 200, { config: store.masked(), ffmpeg: ffmpeg(), dataFile: store.file });

      case 'POST /api/config': {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        const before = JSON.stringify(store.get().chat);
        store.update(body);
        if (JSON.stringify(store.get().chat) !== before) chat.restart();
        const needsRelayRestart = relay.getStatus().live;
        return sendJson(res, 200, { config: store.masked(), ffmpeg: ffmpeg(), needsRelayRestart });
      }

      case 'GET /api/status':
        return sendJson(res, 200, { relay: relay.getStatus(), chat: chat.snapshot().statuses });

      case 'GET /api/log':
        return sendJson(res, 200, { lines: relay.getLog() });

      case 'POST /api/live/start':
        relay.start();
        return sendJson(res, 200, { relay: relay.getStatus() });

      case 'POST /api/live/stop':
        await relay.stop();
        return sendJson(res, 200, { relay: relay.getStatus() });

      case 'POST /api/live/retry':
        await relay.restart();
        return sendJson(res, 200, { relay: relay.getStatus() });

      case 'POST /api/chat/restart':
        chat.restart();
        return sendJson(res, 200, { ok: true });

      case 'GET /api/twitch-ingests': {
        // Twitch's public list of ingest servers (no login needed). Optional helper.
        try {
          const r = await fetchImpl('https://ingest.twitch.tv/ingests');
          const body = await r.json();
          return sendJson(res, 200, { ingests: twitchIngestList(body) });
        } catch (err) {
          return sendJson(res, 502, { error: `Could not load Twitch ingest list (${err.message})` });
        }
      }

      default:
        return sendJson(res, 404, { error: 'unknown API route' });
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      handleApi(req, res, url).catch((err) => sendJson(res, 500, { error: err.message }));
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    if (checkRequest(req, port)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Forbidden (unexpected Host header)');
      return;
    }
    if (url.pathname === '/') {
      // The dashboard can start your stream, so don't allow other sites to embed it.
      return serveFile(res, PAGES['/'], { 'Content-Security-Policy': "frame-ancestors 'none'" });
    }
    if (PAGES[url.pathname]) return serveFile(res, PAGES[url.pathname]);
    if (/^\/overlay\/(twitch|youtube|kick)\/?$/.test(url.pathname)) return serveFile(res, 'overlay.html');
    if (url.pathname === '/favicon.ico') return serveFile(res, 'icon.svg');
    // Static files: only the allow-listed ones
    if (STATIC_FILES.has(url.pathname.slice(1))) return serveFile(res, url.pathname.slice(1));
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  });

  // ---- WebSocket: pushes chat messages + status to the pages, live.
  // maxPayload: the pages never send big messages, so refuse anything large.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws' || checkRequest(req, port, { allowNullOrigin: false })) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: 'hello', chat: chat.snapshot(), relay: relay.getStatus() }));
    });
  });
  const broadcast = (obj) => {
    const data = JSON.stringify(obj);
    for (const client of wss.clients) if (client.readyState === 1) client.send(data);
  };
  chat.on('event', (ev) => broadcast({ type: 'chat', event: ev }));
  chat.on('status', (s) => broadcast({ type: 'chat_status', status: s }));
  let lastRelay = 0;
  relay.on('status', (s) => {
    // At most ~2 updates per second to the pages
    const now = Date.now();
    if (now - lastRelay < 400 && s.state === 'receiving') return;
    lastRelay = now;
    broadcast({ type: 'relay', relay: s });
  });

  return {
    server,
    wss,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        // 127.0.0.1 = this computer only.
        server.listen(port, '127.0.0.1', () => resolve(server.address().port));
      });
    },
    close() {
      for (const c of wss.clients) c.terminate();
      return new Promise((r) => server.close(() => r()));
    },
  };
}

module.exports = { createServer, checkRequest, twitchIngestList, STATIC_FILES };
