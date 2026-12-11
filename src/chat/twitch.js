// chat/twitch.js — reads a Twitch channel's chat, anonymously and read-only.
//
// Twitch chat is IRC (an old, simple text chat protocol) carried over a WebSocket.
// Logging in as "justinfan" + any number is Twitch's official anonymous read-only
// login: no account, no token, and it can't send messages.

'use strict';

const { EventEmitter } = require('node:events');
const WebSocket = require('ws');

const TWITCH_IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';

// IRC tag values escape some characters; this undoes it.
// See https://ircv3.net/specs/extensions/message-tags#escaping-values
function unescapeTag(v) {
  return v.replace(/\\(.)/g, (_, c) => ({ s: ' ', ':': ';', '\\': '\\', r: '\r', n: '\n' })[c] ?? c).replace(/\\$/, '');
}

/**
 * Parse one raw IRC line into { tags, prefix, command, params }.
 * Example line:
 *   @color=#FF0000;display-name=Bob :bob!bob@bob.tmi.twitch.tv PRIVMSG #chan :hello
 */
function parseIrcLine(line) {
  let rest = line;
  const msg = { tags: {}, prefix: '', command: '', params: [] };
  if (rest.startsWith('@')) {
    const sp = rest.indexOf(' ');
    for (const pair of rest.slice(1, sp).split(';')) {
      const eq = pair.indexOf('=');
      if (eq === -1) msg.tags[pair] = '';
      else msg.tags[pair.slice(0, eq)] = unescapeTag(pair.slice(eq + 1));
    }
    rest = rest.slice(sp + 1);
  }
  if (rest.startsWith(':')) {
    const sp = rest.indexOf(' ');
    msg.prefix = rest.slice(1, sp);
    rest = rest.slice(sp + 1);
  }
  const trailingAt = rest.indexOf(' :');
  let trailing = null;
  if (trailingAt !== -1) {
    trailing = rest.slice(trailingAt + 2);
    rest = rest.slice(0, trailingAt);
  }
  const parts = rest.split(' ').filter(Boolean);
  msg.command = parts.shift() || '';
  msg.params = parts;
  if (trailing !== null) msg.params.push(trailing);
  return msg;
}

/**
 * Split message text into text + emote pieces using Twitch's "emotes" tag,
 * e.g. "25:0-4,12-16/1902:6-10". Positions count Unicode characters (code points),
 * so we use Array.from() which splits emoji correctly.
 */
function splitEmotes(text, emotesTag) {
  if (!emotesTag) return [{ type: 'text', text }];
  const chars = Array.from(text);
  const ranges = [];
  for (const group of emotesTag.split('/')) {
    const [id, positions] = group.split(':');
    if (!id || !positions) continue;
    for (const pos of positions.split(',')) {
      const [start, end] = pos.split('-').map(Number);
      if (Number.isInteger(start) && Number.isInteger(end) && end >= start && end < chars.length) {
        ranges.push({ id, start, end });
      }
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  const parts = [];
  let i = 0;
  for (const r of ranges) {
    if (r.start < i) continue; // overlapping (malformed) — skip
    if (r.start > i) parts.push({ type: 'text', text: chars.slice(i, r.start).join('') });
    parts.push({
      type: 'emote',
      name: chars.slice(r.start, r.end + 1).join(''),
      url: `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(r.id)}/default/dark/1.0`,
    });
    i = r.end + 1;
  }
  if (i < chars.length) parts.push({ type: 'text', text: chars.slice(i).join('') });
  return parts;
}

/**
 * Turn a parsed IRC message into Deltastream's common chat-event shape, or null
 * if it isn't something the chat page cares about.
 */
function normalizeTwitch(msg) {
  if (msg.command === 'PRIVMSG') {
    let text = msg.params[1] ?? '';
    let action = false;
    // "/me waves" arrives as \x01ACTION waves\x01
    const am = text.match(/^\u0001ACTION (.*)\u0001$/);
    if (am) {
      text = am[1];
      action = true;
    }
    const login = msg.prefix.split('!')[0];
    const ts = Number(msg.tags['tmi-sent-ts']);
    return {
      type: 'message',
      platform: 'twitch',
      id: msg.tags.id || `tw-${ts}-${login}`,
      user: msg.tags['display-name'] || login,
      userId: msg.tags['user-id'] || login,
      color: msg.tags.color || '',
      text,
      parts: splitEmotes(text, msg.tags.emotes),
      action,
      badges: (msg.tags.badges || '').split(',').filter(Boolean).map((b) => b.split('/')[0]),
      ts: Number.isFinite(ts) ? ts : Date.now(),
    };
  }
  // A moderator deleted one message
  if (msg.command === 'CLEARMSG') {
    return { type: 'delete', platform: 'twitch', id: msg.tags['target-msg-id'] };
  }
  // Timeout/ban (with a user) or "/clear" (no user)
  if (msg.command === 'CLEARCHAT') {
    const user = msg.params[1];
    return user
      ? { type: 'delete_user', platform: 'twitch', userId: msg.tags['target-user-id'] || user, user }
      : { type: 'clear', platform: 'twitch' };
  }
  return null;
}

class TwitchChat extends EventEmitter {
  constructor({ channel, url = TWITCH_IRC_URL, WebSocketImpl = WebSocket }) {
    super();
    this.channel = String(channel || '').trim().replace(/^#/, '').toLowerCase();
    // Twitch names are 1–25 letters, digits or underscores. Checking this also
    // stops anything sneaky (like line breaks) being sent to the chat server.
    this.validChannel = /^[a-z0-9_]{1,25}$/.test(this.channel);
    this.url = url;
    this.WebSocketImpl = WebSocketImpl;
    this.stopped = false;
    this.retryMs = 2000;
  }

  start() {
    if (!this.channel) {
      this.emit('status', { state: 'not_configured', message: 'Add your Twitch channel name in the dashboard.' });
      return;
    }
    if (!this.validChannel) {
      this.emit('status', { state: 'error', message: 'That is not a valid Twitch channel name (letters, numbers and _ only).' });
      return;
    }
    this.connect();
  }

  connect() {
    if (this.stopped) return;
    this.emit('status', { state: 'connecting', message: `Connecting to #${this.channel}…` });
    const ws = new this.WebSocketImpl(this.url, { maxPayload: 1024 * 1024 });
    this.ws = ws;
    ws.on('open', () => {
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send('PASS SCHMOOPIIE'); // any value works for anonymous logins
      ws.send(`NICK justinfan${Math.floor(10000 + Math.random() * 80000)}`);
      ws.send(`JOIN #${this.channel}`);
    });
    ws.on('message', (data) => {
      if (this.stopped) return;
      // try/catch: a strange message must never crash the app.
      try {
        this.handleData(ws, data);
      } catch (err) {
        this.emit('status', { state: 'connected', message: `Skipped an unreadable Twitch message (${err.message})` });
      }
    });
    ws.on('error', (err) => this.emit('status', { state: 'error', message: err.message }));
    ws.on('close', () => {
      if (this.stopped) return;
      const wait = this.retryMs;
      this.retryMs = Math.min(this.retryMs * 2, 60000);
      this.emit('status', { state: 'reconnecting', message: `Disconnected, retrying in ${wait / 1000}s` });
      this.timer = setTimeout(() => this.connect(), wait);
    });
  }

  handleData(ws, data) {
    for (const line of data.toString().split('\r\n')) {
      if (!line) continue;
      if (line.startsWith('PING')) {
        ws.send(line.replace('PING', 'PONG')); // keep-alive, or Twitch disconnects us
        continue;
      }
      const msg = parseIrcLine(line);
      if (msg.command === 'JOIN' || msg.command === 'ROOMSTATE') {
        this.retryMs = 2000;
        this.emit('status', { state: 'connected', message: `#${this.channel}` });
      } else if (msg.command === 'RECONNECT') {
        ws.close(); // Twitch asks us to reconnect (server maintenance)
      } else if (msg.command === 'NOTICE' && /Login|authentication/i.test(msg.params[1] || '')) {
        this.emit('status', { state: 'error', message: msg.params[1] });
      }
      const ev = normalizeTwitch(msg);
      if (ev) this.emit('event', ev);
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

module.exports = { TwitchChat, parseIrcLine, normalizeTwitch, splitEmotes, unescapeTag };
