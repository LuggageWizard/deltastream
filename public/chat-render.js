// chat-render.js — shared by the chat page and the overlay.
// Builds the HTML for one chat line using DOM methods (never innerHTML with
// chat text), so a viewer can't inject code by typing <script> into chat.

'use strict';

// Twitch users without a chosen color get one of these, picked from their name.
const FALLBACK_COLORS = ['#ff7f50', '#1e90ff', '#00ff7f', '#9acd32', '#ff69b4', '#daa520', '#5f9ea0', '#d2691e', '#b22222', '#8a2be2'];
function colorFor(msg) {
  if (msg.color) return msg.color;
  let h = 0;
  for (const c of msg.user || '') h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return FALLBACK_COLORS[h % FALLBACK_COLORS.length];
}

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** Build a DOM element for one message. opts: { time: bool, badges: bool } */
function renderLine(msg, opts = {}) {
  const line = document.createElement('div');
  line.className = 'line' + (msg.action ? ' action' : '');
  line.dataset.id = msg.id;
  line.dataset.user = msg.userId;

  if (opts.time !== false) {
    const t = document.createElement('span');
    t.className = 'time';
    t.textContent = formatTime(msg.ts);
    line.append(t);
  }
  if (msg.superChat) {
    const s = document.createElement('span');
    s.className = 'superchat';
    s.textContent = msg.superChat;
    line.append(s);
  }
  if (opts.badges !== false) {
    for (const b of msg.badges || []) {
      if (!['broadcaster', 'moderator', 'owner', 'vip', 'subscriber', 'member'].includes(b)) continue;
      const el = document.createElement('span');
      el.className = 'badge';
      el.textContent = b === 'broadcaster' || b === 'owner' ? 'host' : b === 'subscriber' ? 'sub' : b;
      line.append(el);
    }
  }
  const user = document.createElement('span');
  user.className = 'user';
  user.style.color = colorFor(msg);
  user.textContent = msg.user + (msg.action ? '' : ':');
  line.append(user);

  const text = document.createElement('span');
  text.className = 'text';
  for (const part of msg.parts || [{ type: 'text', text: msg.text }]) {
    if (part.type === 'emote' && /^https:\/\//.test(part.url)) {
      const img = document.createElement('img');
      img.className = 'emote';
      img.src = part.url;
      img.alt = part.name;
      img.title = part.name;
      img.onerror = () => img.replaceWith(document.createTextNode(part.name));
      text.append(img);
    } else {
      text.append(document.createTextNode(part.text ?? part.name ?? ''));
    }
  }
  line.append(text);
  return line;
}

/** Open the app's WebSocket and reconnect automatically if the app restarts. */
function connectSocket(onMessage, onState) {
  let retry = 1000;
  function open() {
    const ws = new WebSocket(`ws://${location.host}/ws`);
    ws.onopen = () => {
      retry = 1000;
      onState && onState(true);
    };
    ws.onmessage = (e) => {
      try {
        onMessage(JSON.parse(e.data));
      } catch (err) {
        console.error(err);
      }
    };
    ws.onclose = () => {
      onState && onState(false);
      setTimeout(open, retry);
      retry = Math.min(retry * 2, 10000);
    };
  }
  open();
}
