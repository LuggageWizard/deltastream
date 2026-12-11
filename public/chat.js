// chat.js — the 3-column chat page.
// Auto-scroll rule: if you're at the bottom, new messages keep you at the bottom.
// If you scroll up to read something, we stop moving and show "New messages ↓".

'use strict';

const MAX_LINES = 300; // older lines are removed so the page stays fast
const STATE_LABELS = {
  connected: 'connected',
  connecting: 'connecting…',
  reconnecting: 'reconnecting…',
  waiting: 'waiting',
  not_configured: 'not configured',
  error: 'error',
  stopped: '',
};

const columns = {};
for (const col of document.querySelectorAll('.chat-col')) {
  const platform = col.dataset.platform;
  const list = col.querySelector('.chat-list');
  const jump = col.querySelector('.jump');
  const c = { col, list, jump, status: col.querySelector('.status'), stick: true };
  list.addEventListener('scroll', () => {
    // "Near the bottom" = within 40px, so tiny layout shifts don't unstick us.
    c.stick = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    if (c.stick) jump.classList.remove('show');
  });
  jump.addEventListener('click', () => {
    c.stick = true;
    list.scrollTop = list.scrollHeight;
    jump.classList.remove('show');
  });
  columns[platform] = c;
}

function setEmptyNote(c, text) {
  let note = c.list.querySelector('.chat-empty');
  if (!text) return note && note.remove();
  if (!note) {
    note = document.createElement('div');
    note.className = 'chat-empty';
    c.list.prepend(note);
  }
  note.textContent = text;
}

function setStatus(platform, s) {
  const c = columns[platform];
  if (!c) return;
  c.status.textContent = STATE_LABELS[s.state] ?? s.state;
  c.status.title = s.message || '';
  const hasLines = c.list.querySelector('.line');
  if (!hasLines && s.message && s.state !== 'connected') setEmptyNote(c, s.message);
  else if (!hasLines && s.state === 'connected') setEmptyNote(c, 'Connected. Waiting for messages…');
}

function addMessage(msg) {
  const c = columns[msg.platform];
  if (!c) return;
  setEmptyNote(c, '');
  c.list.append(renderLine(msg));
  while (c.list.children.length > MAX_LINES) c.list.firstElementChild.remove();
  if (c.stick) c.list.scrollTop = c.list.scrollHeight;
  else c.jump.classList.add('show');
}

function handleEvent(ev) {
  const c = columns[ev.platform];
  if (!c) return;
  if (ev.type === 'message') return addMessage(ev);
  // Moderation: remove deleted messages / banned users' messages
  const sel =
    ev.type === 'delete' ? `.line[data-id="${CSS.escape(ev.id || '')}"]` :
    ev.type === 'delete_user' ? `.line[data-user="${CSS.escape(ev.userId || '')}"]` :
    ev.type === 'clear' ? '.line' : null;
  if (sel) c.list.querySelectorAll(sel).forEach((el) => el.remove());
}

connectSocket(
  (m) => {
    if (m.type === 'hello') {
      for (const c of Object.values(columns)) c.list.replaceChildren();
      for (const [platform, s] of Object.entries(m.chat.statuses)) setStatus(platform, s);
      for (const list of Object.values(m.chat.history)) list.forEach(addMessage);
    } else if (m.type === 'chat') handleEvent(m.event);
    else if (m.type === 'chat_status') setStatus(m.status.platform, m.status);
  },
  (up) => {
    if (!up) for (const c of Object.values(columns)) c.status.textContent = 'app offline';
  }
);
