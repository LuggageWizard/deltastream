// dashboard.js — the settings + Go Live page.
// Talks to the app through /api/... (always with the X-Deltastream header, which
// the server requires for anything that changes settings or starts the stream).

'use strict';

const $ = (sel) => document.querySelector(sel);
let config = null;
let relay = null;

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Deltastream': '1' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---------- fill the form from the (masked) config
function fillForm(data) {
  config = data.config;
  for (const card of document.querySelectorAll('[data-dest]')) {
    const d = config.destinations[card.dataset.dest];
    card.querySelector('[data-field=enabled]').checked = d.enabled;
    card.querySelector('[data-field=server]').value = d.server;
    const key = card.querySelector('[data-field=key]');
    key.value = '';
    card.querySelector('[data-saved]').textContent = d.keySet ? `saved ${d.key}` : '';
  }
  syncTwitchSelect();
  $('#twitchChannel').value = config.chat.twitch.channel;
  $('#kickChannel').value = config.chat.kick.channel;
  $('#kickChatroom').value = config.chat.kick.chatroomId;
  $('#ytApiKey').value = '';
  $('#ytKeySaved').textContent = config.chat.youtube.apiKeySet ? `saved ${config.chat.youtube.apiKey}` : '';
  $('#ytVideo').value = config.chat.youtube.videoId;
  $('#ytChannel').value = config.chat.youtube.channelId;
  $('#ingestPort').value = config.ingest.port;
  $('#ingestKey').value = config.ingest.key;
  $('#tlsVerify').checked = config.tlsVerify;
  $('#tlsWarn').style.display = config.tlsVerify ? 'none' : 'block';
  $('#obsServer').textContent = `rtmp://127.0.0.1:${config.ingest.port}/${config.ingest.app}`;
  $('#obsKey').textContent = config.ingest.key;
  $('#dataFile').textContent = data.dataFile || 'data/config.json';
  const f = data.ffmpeg || {};
  $('#ffmpegInfo').textContent = f.ok
    ? `ffmpeg OK (${f.version.split(' ')[0]})${f.rtmps ? ', rtmps supported (Kick OK)' : ' — WARNING: no rtmps support, Kick will fail'}`
    : `ffmpeg NOT working: ${f.error || 'unknown'}. Run "npm ci" again (see README).`;
  $('#ffmpegInfo').style.color = f.ok && f.rtmps ? '' : 'var(--bad)';
}

// ---------- collect the form into a settings "patch"
function collectForm() {
  const patch = { destinations: {}, chat: { twitch: {}, kick: {}, youtube: {} }, ingest: {} };
  for (const card of document.querySelectorAll('[data-dest]')) {
    const d = (patch.destinations[card.dataset.dest] = {
      enabled: card.querySelector('[data-field=enabled]').checked,
      server: card.querySelector('[data-field=server]').value,
    });
    const key = card.querySelector('[data-field=key]').value.trim();
    if (key) d.key = key; // empty = keep the saved key
  }
  patch.chat.twitch.channel = $('#twitchChannel').value;
  patch.chat.kick.channel = $('#kickChannel').value;
  patch.chat.kick.chatroomId = $('#kickChatroom').value;
  const yk = $('#ytApiKey').value.trim();
  if (yk) patch.chat.youtube.apiKey = yk;
  patch.chat.youtube.videoId = $('#ytVideo').value;
  patch.chat.youtube.channelId = $('#ytChannel').value;
  patch.ingest.port = Number($('#ingestPort').value) || 1935;
  patch.ingest.key = $('#ingestKey').value || 'obs';
  patch.tlsVerify = $('#tlsVerify').checked;
  return patch;
}

async function save(patch = collectForm()) {
  const msg = $('#saveMsg');
  try {
    const data = await api('POST', '/api/config', patch);
    fillForm(data);
    msg.className = 'msg';
    msg.textContent = data.needsRelayRestart
      ? 'Saved. You are live: press "Retry failed" (or Stop + Go Live) to apply relay changes.'
      : 'Saved.';
  } catch (err) {
    msg.className = 'msg err';
    msg.textContent = 'Save failed: ' + err.message;
  }
}

// ---------- Twitch ingest dropdown
function syncTwitchSelect() {
  const sel = $('#twitchIngest');
  const server = config.destinations.twitch.server;
  if (![...sel.options].some((o) => o.value === server)) {
    const o = new Option(`Custom: ${server}`, server);
    sel.add(o);
  }
  sel.value = server;
}
$('#twitchIngest').addEventListener('change', (e) => {
  document.querySelector('[data-dest=twitch] [data-field=server]').value = e.target.value;
});
$('#loadIngests').addEventListener('click', async () => {
  const msg = document.querySelector('[data-dest=twitch] [data-msg]');
  try {
    const { ingests } = await api('GET', '/api/twitch-ingests');
    const sel = $('#twitchIngest');
    for (const i of ingests) if (![...sel.options].some((o) => o.value === i.server)) sel.add(new Option(i.name, i.server));
    msg.textContent = `Loaded ${ingests.length} servers. Pick the one closest to you, then Save.`;
  } catch (err) {
    msg.textContent = err.message;
  }
});

// ---------- buttons
for (const card of document.querySelectorAll('[data-dest]')) {
  card.querySelector('[data-clear]').addEventListener('click', () => {
    if (!confirm('Remove the saved stream key?')) return;
    save({ destinations: { [card.dataset.dest]: { key: null } } });
  });
}
$('#ytKeyClear').addEventListener('click', () => {
  if (confirm('Remove the saved YouTube API key?')) save({ chat: { youtube: { apiKey: null } } });
});
$('#saveBtn').addEventListener('click', () => save());
$('#tlsVerify').addEventListener('change', (e) => ($('#tlsWarn').style.display = e.target.checked ? 'none' : 'block'));
$('#chatRestart').addEventListener('click', async () => {
  await api('POST', '/api/chat/restart');
  $('#chatMsg').textContent = 'Chats reconnecting…';
});
$('#liveBtn').addEventListener('click', async () => {
  const btn = $('#liveBtn');
  btn.disabled = true;
  try {
    if (relay && relay.live) await api('POST', '/api/live/stop');
    else {
      await save(); // make sure what's on screen is what we stream with
      await api('POST', '/api/live/start');
    }
  } catch (err) {
    $('#relayMsg').textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});
$('#retryBtn').addEventListener('click', () => api('POST', '/api/live/retry').catch((e) => ($('#relayMsg').textContent = e.message)));

// ---------- live status
function fmtUptime(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
let uptimeBase = null;
function showRelay(r) {
  relay = r;
  const btn = $('#liveBtn');
  btn.textContent = r.live ? 'Stop' : 'Go Live';
  btn.className = (r.live ? 'danger' : 'primary') + ' big';
  $('#retryBtn').disabled = !r.live;
  $('#relayState').textContent = r.state.replace(/_/g, ' ');
  $('#bitrate').textContent = `${r.bitrateKbps} kbps`;
  $('#restarts').textContent = r.restarts;
  uptimeBase = r.startedAt ? r.startedAt : null;
  $('#relayMsg').textContent = r.message || '';
  $('#relayMsg').className = 'msg' + (r.state === 'error' ? ' err' : '');
  for (const [p, d] of Object.entries(r.destinations)) {
    const card = document.querySelector(`[data-dest=${p}]`);
    if (!card) continue;
    const pill = card.querySelector('[data-pill]');
    pill.className = 'pill ' + d.state;
    pill.textContent = d.state;
    card.querySelector('[data-msg]').textContent = d.message || '';
  }
}
setInterval(() => {
  $('#uptime').textContent = uptimeBase ? fmtUptime(Math.round((Date.now() - uptimeBase) / 1000)) : '0:00:00';
}, 1000);

function showChatStatus(platform, s) {
  const pill = document.querySelector(`[data-chatpill=${platform}]`);
  if (!pill) return;
  pill.className = 'pill ' + s.state;
  pill.textContent = s.state.replace(/_/g, ' ');
  pill.title = s.message || '';
}

function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'hello') {
      showRelay(m.relay);
      for (const [p, s] of Object.entries(m.chat.statuses)) showChatStatus(p, s);
    } else if (m.type === 'relay') showRelay(m.relay);
    else if (m.type === 'chat_status') showChatStatus(m.status.platform, m.status);
  };
  ws.onclose = () => {
    $('#relayState').textContent = 'app offline';
    setTimeout(connect, 2000);
  };
}

async function refreshLog() {
  if (!document.querySelector('details').open) return;
  const { lines } = await api('GET', '/api/log').catch(() => ({ lines: [] }));
  const pre = $('#log');
  pre.textContent = lines.join('\n');
  pre.scrollTop = pre.scrollHeight;
}
setInterval(refreshLog, 2000);

api('GET', '/api/config').then(fillForm).catch((e) => ($('#saveMsg').textContent = e.message));
connect();
