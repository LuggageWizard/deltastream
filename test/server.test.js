'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { ConfigStore } = require('../src/config');
const { createServer, twitchIngestList } = require('../src/server');

function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
    });
    req.on('error', reject);
    if (body) req.end(JSON.stringify(body));
    else req.end();
  });
}

test('local API: host/origin/header checks, masking, static files', async (t) => {
  const port = 39000 + Math.floor(Math.random() * 900);
  const store = new ConfigStore(fs.mkdtempSync(path.join(os.tmpdir(), 'ds-srv-')));
  store.update({ web: { port }, destinations: { twitch: { key: 'live_SUPERSECRET_123' } } });
  const relay = Object.assign(new EventEmitter(), {
    started: 0,
    getStatus: () => ({ live: false }),
    getLog: () => [],
    start() { this.started++; },
    stop: async () => {},
    restart: async () => {},
  });
  const chat = Object.assign(new EventEmitter(), { snapshot: () => ({ history: {}, statuses: {} }), restart() {} });
  const web = createServer({ store, relay, chat, ffmpegInfo: { ok: true, version: 'x', rtmps: true } });
  await web.listen();
  t.after(() => web.close());
  const H = { host: `localhost:${port}` };

  let r = await request(port, { path: '/api/config', headers: H });
  assert.equal(r.status, 200);
  assert.ok(!r.body.includes('SUPERSECRET'), 'key must be masked');

  r = await request(port, { path: '/api/config', headers: { host: `evil.example:${port}` } });
  assert.equal(r.status, 403, 'DNS-rebinding host refused');

  r = await request(port, { path: '/api/config', headers: { ...H, origin: 'https://evil.example' } });
  assert.equal(r.status, 403, 'foreign origin refused');

  r = await request(port, { method: 'POST', path: '/api/live/start', headers: H });
  assert.equal(r.status, 403, 'write without X-Deltastream refused');
  assert.equal(relay.started, 0);

  r = await request(port, { method: 'POST', path: '/api/live/start', headers: { ...H, 'x-deltastream': '1', origin: 'https://evil.example' } });
  assert.equal(r.status, 403);

  r = await request(port, { method: 'POST', path: '/api/live/start', headers: { ...H, 'x-deltastream': '1', origin: `http://localhost:${port}` } });
  assert.equal(r.status, 200);
  assert.equal(relay.started, 1);

  r = await request(port, { path: '/', headers: H });
  assert.equal(r.status, 200);
  assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
  for (const p of ['/chat', '/overlay/twitch', '/icon.svg', '/app.css']) {
    assert.equal((await request(port, { path: p, headers: H })).status, 200, p);
  }
  assert.equal((await request(port, { path: '/../data/config.json', headers: H })).status, 404);
  for (const p of ['/CON', '/NUL', '/COM1', '/con.txt', '/overlay.html', '/index.html', '/package.json', '/.env']) {
    assert.equal((await request(port, { path: p, headers: H })).status, 404, p);
  }
  r = await request(port, { method: 'POST', path: '/api/live/start', headers: { ...H, 'x-deltastream': '1', origin: 'null' } });
  assert.equal(r.status, 403, 'Origin: null refused for writes');
  r = await request(port, { method: 'POST', path: '/api/config', headers: { ...H, 'x-deltastream': '1' }, body: { ffmpegPath: 'C:\\evil\\ffmpeg.exe', tlsVerify: false } });
  assert.equal(r.status, 200);
  assert.equal(store.get().ffmpegPath, undefined, 'ffmpeg path not settable via API');
  assert.equal(store.get().tlsVerify, false);
  assert.equal((await request(port, { path: '/%2e%2e%2fdata%2fconfig.json', headers: H })).status, 404);
});

test('twitch ingest list prefers rtmps (url_template_secure)', () => {
  const list = twitchIngestList({
    ingests: [
      { name: 'US West: Seattle', url_template: 'rtmp://sea.example/app/{stream_key}', url_template_secure: 'rtmps://sea.example:443/app/{stream_key}' },
      { name: 'Old', url_template: 'rtmp://old.example/app/{stream_key}' },
      { name: 'Junk', url_template: 'javascript:alert(1)' },
    ],
  });
  assert.deepEqual(list, [
    { name: 'US West: Seattle', server: 'rtmps://sea.example:443/app' },
    { name: 'Old (unencrypted)', server: 'rtmp://old.example/app' },
  ]);
  assert.deepEqual(twitchIngestList(null), []);
});
