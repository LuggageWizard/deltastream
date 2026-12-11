'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { parseIrcLine, normalizeTwitch, splitEmotes, unescapeTag } = require('../src/chat/twitch');
const { normalizeKick, splitKickEmotes, fetchChatroomId, KickChat } = require('../src/chat/kick');
const { normalizeYouTube, parseVideoId, YouTubeChat } = require('../src/chat/youtube');
const { ChatManager } = require('../src/chat');

const fx = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');

// ---------------- Twitch
const ircLines = fx('twitch-irc.txt').split('\n').filter(Boolean);

test('twitch: parses PRIVMSG with tags, display-name, color, emotes', () => {
  const ev = normalizeTwitch(parseIrcLine(ircLines[0]));
  assert.equal(ev.type, 'message');
  assert.equal(ev.platform, 'twitch');
  assert.equal(ev.user, 'LuggageWizard');
  assert.equal(ev.color, '#1E90FF');
  assert.equal(ev.text, 'hello Kappa world');
  assert.equal(ev.ts, 1765440000000);
  assert.deepEqual(ev.badges, ['broadcaster', 'subscriber']);
  assert.deepEqual(ev.parts.map((p) => p.type), ['text', 'emote', 'text']);
  assert.equal(ev.parts[1].name, 'Kappa');
  assert.match(ev.parts[1].url, /emoticons\/v2\/25\//);
});

test('twitch: /me ACTION, empty color, login fallback', () => {
  const ev = normalizeTwitch(parseIrcLine(ircLines[1]));
  assert.equal(ev.action, true);
  assert.equal(ev.text, 'waves at chat');
  assert.equal(ev.color, '');
  assert.equal(ev.user, 'viewer_1');
});

test('twitch: escaped tag values and emoji-safe emote positions', () => {
  const ev = normalizeTwitch(parseIrcLine(ircLines[2]));
  assert.equal(ev.user, 'Emoji Fan');
  assert.equal(ev.text, '😀😀 Kappa :) semi;colon'); // text after " :" keeps colons
  const emote = ev.parts.find((p) => p.type === 'emote');
  assert.equal(emote.name, 'Kappa');
  assert.equal(unescapeTag('a\\sb\\:c\\\\d'), 'a b;c\\d');
});

test('twitch: moderation events', () => {
  assert.deepEqual(normalizeTwitch(parseIrcLine(ircLines[3])), { type: 'delete', platform: 'twitch', id: 'aaa-111' });
  assert.deepEqual(normalizeTwitch(parseIrcLine(ircLines[4])), { type: 'delete_user', platform: 'twitch', userId: '43', user: 'emojifan' });
  assert.deepEqual(normalizeTwitch(parseIrcLine(ircLines[5])), { type: 'clear', platform: 'twitch' });
});

test('twitch: non-chat lines are ignored; parser handles prefix/params', () => {
  const ping = parseIrcLine(ircLines[6]);
  assert.equal(ping.command, 'PING');
  assert.equal(normalizeTwitch(parseIrcLine(ircLines[7])), null);
  assert.deepEqual(splitEmotes('abc', ''), [{ type: 'text', text: 'abc' }]);
  assert.deepEqual(splitEmotes('abc', '1:5-9'), [{ type: 'text', text: 'abc' }], 'out-of-range emote ignored');
});

// ---------------- Kick
const kickFrames = JSON.parse(fx('kick-pusher.json'));

test('kick: chat message normalization with emote tokens', () => {
  const ev = normalizeKick(kickFrames[0]);
  assert.equal(ev.type, 'message');
  assert.equal(ev.platform, 'kick');
  assert.equal(ev.user, 'KickViewer');
  assert.equal(ev.userId, '555');
  assert.equal(ev.color, '#E9113C');
  assert.equal(ev.text, 'gg KEKW nice');
  assert.deepEqual(ev.badges, ['subscriber']);
  assert.equal(ev.ts, Date.parse('2026-12-11T07:00:00+00:00'));
  assert.deepEqual(ev.parts.map((p) => p.type), ['text', 'emote', 'text']);
  assert.equal(ev.parts[1].url, 'https://files.kick.com/emotes/37226/fullsize');
});

test('kick: delete/ban/clear, protocol frames and bad data', () => {
  assert.deepEqual(normalizeKick(kickFrames[1]), { type: 'delete', platform: 'kick', id: '9f1c2d3e-0000-4000-8000-000000000001' });
  assert.equal(normalizeKick(kickFrames[2]).type, 'delete_user');
  assert.equal(normalizeKick(kickFrames[2]).userId, '555');
  assert.deepEqual(normalizeKick(kickFrames[3]), { type: 'clear', platform: 'kick' });
  assert.equal(normalizeKick(kickFrames[4]), null);
  assert.equal(normalizeKick(kickFrames[5]), null);
  assert.equal(normalizeKick(null), null);
  assert.deepEqual(splitKickEmotes('plain'), [{ type: 'text', text: 'plain' }]);
});

test('kick: chatroom lookup success and Cloudflare failure (mocked fetch, no network)', async () => {
  const ok = async () => ({ ok: true, json: async () => ({ chatroom: { id: 1234567 } }) });
  assert.equal(await fetchChatroomId('someone', ok), '1234567');
  const cf = async () => ({ ok: false, status: 403, json: async () => ({}) });
  await assert.rejects(fetchChatroomId('someone', cf), /Cloudflare/);
  const html = async () => ({ ok: true, json: async () => { throw new Error('bad'); } });
  await assert.rejects(fetchChatroomId('someone', html), /chatroom id/);
});

test('kick: KickChat subscribes and emits messages over a fake socket', async () => {
  class FakeWS extends EventEmitter {
    constructor() { super(); this.sent = []; FakeWS.last = this; }
    send(s) { this.sent.push(JSON.parse(s)); }
    close() {}
  }
  const kc = new KickChat({ chatroomId: '1234567', WebSocketImpl: FakeWS });
  const events = [];
  const statuses = [];
  kc.on('event', (e) => events.push(e));
  kc.on('status', (s) => statuses.push(s.state));
  await kc.start();
  const ws = FakeWS.last;
  ws.emit('message', JSON.stringify({ event: 'pusher:connection_established', data: '{}' }));
  assert.deepEqual(ws.sent[0], { event: 'pusher:subscribe', data: { auth: '', channel: 'chatrooms.1234567.v2' } });
  ws.emit('message', JSON.stringify({ event: 'pusher_internal:subscription_succeeded', data: '{}' }));
  ws.emit('message', JSON.stringify(kickFrames[0]));
  ws.emit('message', JSON.stringify({ event: 'pusher:ping', data: {} }));
  assert.equal(ws.sent[1].event, 'pusher:pong');
  assert.equal(events.length, 1);
  assert.ok(statuses.includes('connected'));
  kc.stop();
});

// ---------------- YouTube
const ytBody = JSON.parse(fx('youtube-messages.json'));

test('youtube: message normalization', () => {
  const [a, b, del, end] = ytBody.items.map(normalizeYouTube);
  assert.equal(a.type, 'message');
  assert.equal(a.platform, 'youtube');
  assert.equal(a.user, 'YT Viewer');
  assert.equal(a.text, 'first! <b>not html</b>');
  assert.deepEqual(a.badges, ['moderator', 'member']);
  assert.equal(a.ts, Date.parse('2026-12-11T07:00:00.000Z'));
  assert.equal(b.superChat, '$5.00');
  assert.deepEqual(del, { type: 'delete', platform: 'youtube', id: 'yt-msg-1' });
  assert.equal(end, null);
});

test('youtube: video id parsing from links', () => {
  assert.equal(parseVideoId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1'), 'dQw4w9WgXcQ');
  assert.equal(parseVideoId('https://youtube.com/live/dQw4w9WgXcQ?feature=share'), 'dQw4w9WgXcQ');
  assert.equal(parseVideoId('https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseVideoId('nope'), '');
});

test('youtube: not configured without an API key', () => {
  const yt = new YouTubeChat({ apiKey: '' });
  let st;
  yt.on('status', (s) => (st = s));
  yt.start();
  assert.equal(st.state, 'not_configured');
});

test('youtube: finds liveChatId, polls, respects pollingIntervalMillis/min gap, handles quota (mocked)', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/videos?')) return { ok: true, json: async () => ({ items: [{ liveStreamingDetails: { activeLiveChatId: 'LC1' } }] }) };
    if (url.includes('/liveChat/messages?') && !url.includes('pageToken')) return { ok: true, json: async () => ytBody };
    return { ok: false, status: 403, json: async () => ({ error: { message: 'quota', errors: [{ reason: 'quotaExceeded' }] } }) };
  };
  const yt = new YouTubeChat({ apiKey: 'KEY123', videoId: 'https://youtu.be/dQw4w9WgXcQ', fetchImpl, minPollMs: 20 });
  const events = [];
  const statuses = [];
  yt.on('event', (e) => events.push(e));
  yt.on('status', (s) => statuses.push(s));
  yt.start();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(events.filter((e) => e.type === 'message').length, 2);
  assert.match(calls[1], /liveChatId=LC1/);
  assert.equal(yt.pageToken, 'GO1');
  // the next poll is scheduled using max(pollingIntervalMillis=2500, min) → not yet happened
  assert.equal(calls.length, 2);
  yt.stop();
  // Direct error-path check
  const yt2 = new YouTubeChat({ apiKey: 'KEY123', videoId: 'dQw4w9WgXcQ', fetchImpl });
  let last;
  yt2.on('status', (s) => (last = s));
  yt2.liveChatId = 'LC1';
  yt2.pageToken = 'x';
  await yt2.poll();
  assert.equal(last.state, 'error');
  assert.match(last.message, /quota/i);
  yt2.stop();
});

// ---------------- ChatManager
test('chat manager keeps history and applies deletes', () => {
  class Fake extends EventEmitter { start() {} stop() {} }
  const readers = { twitch: new Fake(), kick: new Fake(), youtube: new Fake() };
  const cm = new ChatManager({
    getConfig: () => ({}),
    factories: { twitch: () => readers.twitch, kick: () => readers.kick, youtube: () => readers.youtube },
  });
  cm.start();
  readers.kick.emit('event', normalizeKick(kickFrames[0]));
  assert.equal(cm.snapshot().history.kick.length, 1);
  readers.kick.emit('event', normalizeKick(kickFrames[2])); // ban user 555
  assert.equal(cm.snapshot().history.kick.length, 0);
  readers.twitch.emit('status', { state: 'connected', message: '#x' });
  assert.equal(cm.snapshot().statuses.twitch.state, 'connected');
  cm.stop();
});

test('twitch: TwitchChat logs in anonymously, joins, answers PING, emits messages (local fake server)', async () => {
  const { WebSocketServer } = require('ws');
  const { TwitchChat } = require('../src/chat/twitch');
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  const received = [];
  wss.on('connection', (sock) => {
    sock.on('message', (m) => {
      const line = String(m);
      received.push(line);
      if (line.startsWith('JOIN')) {
        sock.send(':justinfan!justinfan@justinfan.tmi.twitch.tv JOIN #luggagewizard\r\nPING :tmi.twitch.tv\r\n' + ircLines[0] + '\r\n');
      }
    });
  });
  const tc = new TwitchChat({ channel: '#LuggageWizard', url: `ws://127.0.0.1:${wss.address().port}` });
  const events = [];
  let connected = false;
  tc.on('event', (e) => events.push(e));
  tc.on('status', (s) => s.state === 'connected' && (connected = true));
  tc.start();
  for (let i = 0; i < 50 && !(events.length && received.some((l) => l.startsWith('PONG'))); i++) await new Promise((r) => setTimeout(r, 20));
  tc.stop();
  wss.close();
  assert.ok(received.some((l) => /^NICK justinfan\d+$/.test(l)), 'anonymous justinfan login');
  assert.ok(received.includes('JOIN #luggagewizard'), 'channel lowercased, # stripped');
  assert.ok(received.includes('PONG :tmi.twitch.tv'));
  assert.ok(connected);
  assert.equal(events[0].user, 'LuggageWizard');
});

test('kick: odd badge data never throws (non-array, null items, missing type)', () => {
  const mk = (identity) => ({ event: 'App\\Events\\ChatMessageEvent', data: JSON.stringify({ id: 1, content: 'hi', sender: { id: 2, username: 'u', identity } }) });
  assert.deepEqual(normalizeKick(mk({ badges: 'subscriber' })).badges, []);
  assert.deepEqual(normalizeKick(mk({ badges: { type: 'x' } })).badges, []);
  assert.deepEqual(normalizeKick(mk({ badges: [null, 5, { type: 7 }, { type: 'vip' }] })).badges, ['vip']);
  assert.equal(normalizeKick(mk(null)).color, '');
  assert.equal(normalizeKick({ event: 'App\\Events\\ChatMessageEvent', data: JSON.stringify({ content: 'x', sender: 'str' }) }).user, 'unknown');
  assert.equal(normalizeKick({ event: 'App\\Events\\ChatMessageEvent', data: 'null' }), null);
});

test('kick + twitch: socket handlers swallow bad input instead of crashing the process', async () => {
  class FakeWS extends EventEmitter {
    constructor() { super(); this.sent = []; FakeWS.last = this; }
    send(s) { this.sent.push(s); }
    close() {}
  }
  const kc = new KickChat({ chatroomId: '1', WebSocketImpl: FakeWS });
  await kc.start();
  const kws = FakeWS.last;
  assert.doesNotThrow(() => kws.emit('message', 'null'));
  assert.doesNotThrow(() => kws.emit('message', '42'));
  assert.doesNotThrow(() => kws.emit('message', JSON.stringify({ event: 'App\\Events\\ChatMessageEvent', data: { sender: { identity: { badges: 'bad' } } } })));
  kc.stop();
  const { TwitchChat } = require('../src/chat/twitch');
  const tc = new TwitchChat({ channel: 'abc', WebSocketImpl: FakeWS });
  tc.start();
  const tws = FakeWS.last;
  tws.emit('open');
  assert.doesNotThrow(() => tws.emit('message', Buffer.from('@bad :x PRIVMSG\r\n@=;=; :::\r\n')));
  tc.stop();
});

test('twitch: invalid channel names (CRLF injection) are refused before JOIN', () => {
  const { TwitchChat } = require('../src/chat/twitch');
  let created = 0;
  class FakeWS extends EventEmitter { constructor() { super(); created++; } send() {} close() {} }
  for (const bad of ['abc\r\nPRIVMSG #x :hi', 'a b', 'x'.repeat(26), 'ümlaut']) {
    const tc = new TwitchChat({ channel: bad, WebSocketImpl: FakeWS });
    let st;
    tc.on('status', (s) => (st = s));
    tc.start();
    assert.equal(st.state, 'error', bad);
  }
  assert.equal(created, 0, 'no connection opened');
  assert.equal(new TwitchChat({ channel: '#Luggage_Wizard1' }).validChannel, true);
});

test('chat manager ignores late events from readers replaced by a restart', () => {
  class Fake extends EventEmitter { start() {} stop() {} }
  const made = [];
  const f = () => { const r = new Fake(); made.push(r); return r; };
  const cm = new ChatManager({ getConfig: () => ({}), factories: { twitch: f, kick: f, youtube: f } });
  cm.start();
  const oldYouTube = made[2];
  cm.restart();
  const seen = [];
  cm.on('event', (e) => seen.push(e));
  oldYouTube.emit('event', normalizeYouTube(ytBody.items[0])); // late poll result
  assert.equal(seen.length, 0);
  assert.equal(cm.snapshot().history.youtube.length, 0);
  made[5].emit('event', normalizeYouTube(ytBody.items[0]));
  assert.equal(seen.length, 1);
  cm.stop();
});

test('youtube: results arriving after stop() are dropped', async () => {
  let release;
  const fetchImpl = () => new Promise((r) => (release = () => r({ ok: true, json: async () => ytBody })));
  const yt = new YouTubeChat({ apiKey: 'K', videoId: 'dQw4w9WgXcQ', fetchImpl });
  const events = [];
  yt.on('event', (e) => events.push(e));
  yt.liveChatId = 'LC1';
  const p = yt.poll();
  yt.stop();
  release();
  await p;
  assert.equal(events.length, 0);
});
