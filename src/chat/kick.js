// chat/kick.js — reads a Kick channel's chat.
//
// IMPORTANT: Kick has no official public chat API for this. Kick's own website
// uses a service called Pusher (a hosted WebSocket service) for chat, and we
// connect the same way. The Pusher app key and the channels API below are
// UNOFFICIAL — Kick can change them at any time and this will stop working.
//
// Steps:
//   1. Find the channel's numeric "chatroom id" — from https://kick.com/api/v2/channels/<slug>,
//      or typed into the dashboard by you (that API is often behind Cloudflare's
//      bot protection and may refuse us).
//   2. Connect to Pusher and subscribe to "chatrooms.<id>.v2".
//   3. Each chat message arrives as an "App\Events\ChatMessageEvent".

'use strict';

const { EventEmitter } = require('node:events');
const WebSocket = require('ws');

// Kick's public Pusher key/cluster as used by kick.com (unofficial; may change).
const KICK_PUSHER_URL =
  'wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679?protocol=7&client=js&version=8.4.0&flash=false';

/** "[emote:37226:KEKW]" tokens inside Kick messages -> text/emote parts. */
function splitKickEmotes(content) {
  const parts = [];
  const re = /\[emote:(\d+):([^\]]*)\]/g;
  let last = 0;
  let m;
  while ((m = re.exec(content))) {
    if (m.index > last) parts.push({ type: 'text', text: content.slice(last, m.index) });
    parts.push({ type: 'emote', name: m[2], url: `https://files.kick.com/emotes/${m[1]}/fullsize` });
    last = re.lastIndex;
  }
  if (last < content.length) parts.push({ type: 'text', text: content.slice(last) });
  return parts;
}

/**
 * Convert one Pusher frame (already JSON-parsed) to Deltastream's common event
 * shape, or null. Note Pusher double-encodes: frame.data is itself a JSON string.
 */
function normalizeKick(frame) {
  if (!frame || typeof frame.event !== 'string') return null;
  if (frame.data == null) return null;
  let data = frame.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== 'object') return null;

  if (frame.event === 'App\\Events\\ChatMessageEvent') {
    const content = String(data.content ?? '');
    const sender = data.sender && typeof data.sender === 'object' ? data.sender : {};
    const ts = Date.parse(data.created_at);
    return {
      type: 'message',
      platform: 'kick',
      id: String(data.id ?? `kick-${Date.now()}-${Math.random()}`),
      user: String(sender.username || sender.slug || 'unknown'),
      userId: String(sender.id ?? sender.username ?? ''),
      color: typeof sender.identity?.color === 'string' ? sender.identity.color : '',
      // Emote tokens become their names in plain text, images in `parts`.
      text: content.replace(/\[emote:\d+:([^\]]*)\]/g, '$1'),
      parts: splitKickEmotes(content),
      action: false,
      // Kick's data is unofficial: never assume its shape (a bad value must not crash us).
      badges: Array.isArray(sender.identity?.badges)
        ? sender.identity.badges.map((b) => (b && typeof b.type === 'string' ? b.type : null)).filter(Boolean)
        : [],
      ts: Number.isFinite(ts) ? ts : Date.now(),
    };
  }
  if (frame.event === 'App\\Events\\MessageDeletedEvent') {
    return { type: 'delete', platform: 'kick', id: String(data.message?.id ?? '') };
  }
  if (frame.event === 'App\\Events\\UserBannedEvent') {
    return { type: 'delete_user', platform: 'kick', userId: String(data.user?.id ?? ''), user: data.user?.username };
  }
  if (frame.event === 'App\\Events\\ChatroomClearEvent') {
    return { type: 'clear', platform: 'kick' };
  }
  return null;
}

/** Look up a channel's chatroom id. Throws a friendly error when Kick blocks us. */
async function fetchChatroomId(slug, fetchImpl = fetch) {
  const url = `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`;
  let res;
  try {
    res = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (Deltastream chat reader)' },
    });
  } catch (err) {
    throw new Error(`Could not reach kick.com (${err.message})`);
  }
  if (!res.ok) {
    throw new Error(
      `kick.com refused the lookup (HTTP ${res.status}; often Cloudflare bot protection). ` +
        'Paste your chatroom id into the dashboard instead.'
    );
  }
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error('kick.com sent back a web page instead of data (likely Cloudflare). Paste your chatroom id instead.');
  }
  const id = body?.chatroom?.id;
  if (!id) throw new Error('kick.com answered but had no chatroom id. Check the channel name or paste the id.');
  return String(id);
}

class KickChat extends EventEmitter {
  constructor({ channel, chatroomId, url = KICK_PUSHER_URL, WebSocketImpl = WebSocket, fetchImpl = fetch }) {
    super();
    this.channel = String(channel || '').trim().toLowerCase();
    this.chatroomId = String(chatroomId || '').trim();
    this.url = url;
    this.WebSocketImpl = WebSocketImpl;
    this.fetchImpl = fetchImpl;
    this.stopped = false;
    this.retryMs = 2000;
  }

  async start() {
    if (!this.chatroomId && !this.channel) {
      this.emit('status', { state: 'not_configured', message: 'Add your Kick channel name (or chatroom id) in the dashboard.' });
      return;
    }
    if (!this.chatroomId) {
      this.emit('status', { state: 'connecting', message: `Looking up chatroom for ${this.channel}…` });
      try {
        this.chatroomId = await fetchChatroomId(this.channel, this.fetchImpl);
      } catch (err) {
        if (!this.stopped) this.emit('status', { state: 'error', message: err.message });
        return;
      }
    }
    this.connect();
  }

  connect() {
    if (this.stopped) return;
    this.emit('status', { state: 'connecting', message: `Connecting to chatroom ${this.chatroomId}…` });
    const ws = new this.WebSocketImpl(this.url, { maxPayload: 1024 * 1024 });
    this.ws = ws;
    ws.on('message', (raw) => {
      // try/catch: a strange message from Kick must never crash the app.
      try {
        this.handleFrame(ws, raw);
      } catch (err) {
        this.emit('status', { state: 'connected', message: `Skipped an unreadable Kick message (${err.message})` });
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

  handleFrame(ws, raw) {
    if (this.stopped) return;
    let frame;
    try {
      frame = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;
    if (frame.event === 'pusher:connection_established') {
      ws.send(JSON.stringify({ event: 'pusher:subscribe', data: { auth: '', channel: `chatrooms.${this.chatroomId}.v2` } }));
    } else if (frame.event === 'pusher_internal:subscription_succeeded') {
      this.retryMs = 2000;
      this.emit('status', { state: 'connected', message: this.channel || `chatroom ${this.chatroomId}` });
    } else if (frame.event === 'pusher:ping') {
      ws.send(JSON.stringify({ event: 'pusher:pong', data: {} })); // keep-alive
    } else if (frame.event === 'pusher:error') {
      this.emit('status', { state: 'error', message: `Pusher error: ${JSON.stringify(frame.data)}` });
    } else {
      const ev = normalizeKick(frame);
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

module.exports = { KickChat, normalizeKick, splitKickEmotes, fetchChatroomId, KICK_PUSHER_URL };
