// index.js — starts Deltastream. Run with:  npm start
//
// It wires the pieces together:
//   config (your settings) -> relay (ffmpeg) + chat readers -> web server (dashboard)

'use strict';

const { ConfigStore, listSecrets } = require('./config');
const { spawn } = require('node:child_process');
const { Relay, findFfmpeg, checkFfmpeg, writeCaBundle } = require('./relay');
const { ChatManager } = require('./chat');
const { createServer } = require('./server');

const [major] = process.versions.node.split('.').map(Number);
if (major < 20) {
  console.error(`[deltastream] Node.js 20 or newer is needed (you have ${process.versions.node}). See README.`);
  process.exit(1);
}

const store = new ConfigStore();

// Check ffmpeg once at startup. (A custom ffmpeg can only be set with the
// DELTASTREAM_FFMPEG environment variable — see README.)
const ffmpegPath = findFfmpeg();
const ffmpegStatus = checkFfmpeg(ffmpegPath);
const ffmpegInfo = () => ffmpegStatus;

// Trusted certificate list for checking rtmps:// servers (see relay.js).
let caFile;
try {
  caFile = writeCaBundle(store.dataDir);
} catch (err) {
  console.warn(`[deltastream] Could not write the certificate list (${err.message}); rtmps certificate checks may fail.`);
}

const relay = new Relay({
  getConfig: () => store.get(),
  getSecrets: () => listSecrets(store.get()),
  ffmpegPath,
  caFile,
});
const chat = new ChatManager({ getConfig: () => store.get() });
const web = createServer({ store, relay, chat, ffmpegInfo });

// Print relay messages (already scrubbed of keys) so you can see what's happening.
relay.on('log', (line) => {
  if (/^\[relay\]|Slave muxer|failed|error/i.test(line)) console.log(line.startsWith('[') ? line : `[ffmpeg] ${line}`);
});
chat.on('status', (s) => console.log(`[chat:${s.platform}] ${s.state}${s.message ? ' — ' + s.message : ''}`));

async function main() {
  const info = ffmpegInfo();
  if (!info.ok) {
    console.warn(`[deltastream] WARNING: ffmpeg could not be started (${info.error}). Run "npm install" again, or set an ffmpeg path in the dashboard.`);
  } else if (!info.rtmps) {
    console.warn('[deltastream] WARNING: this ffmpeg has no rtmps support, so Kick will not work.');
  }
  let port;
  try {
    port = await web.listen();
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      console.error(`[deltastream] Port ${store.get().web.port} is already in use. Is Deltastream already running in another window?`);
      process.exit(1);
    }
    throw err;
  }
  chat.start();
  const i = store.get().ingest;
  console.log('');
  console.log('  Deltastream is running.');
  console.log(`  Dashboard:     http://localhost:${port}`);
  console.log(`  Chat (3 cols): http://localhost:${port}/chat`);
  console.log(`  Twitch overlay: http://localhost:${port}/overlay/twitch`);
  console.log(`  OBS server:    rtmp://127.0.0.1:${i.port}/${i.app}   (stream key: ${i.key})`);
  console.log('  Press Ctrl+C in this window to quit.');
  console.log('');
  if (!store.get().tlsVerify) {
    console.warn('[deltastream] WARNING: TLS certificate checks are OFF (Advanced settings). Your stream key is still encrypted, but a fake server could receive it.');
  }
  // start.bat sets DELTASTREAM_OPEN=1 so the dashboard opens in your browser,
  // on whatever port is configured.
  if (process.env.DELTASTREAM_OPEN === '1') openBrowser(`http://localhost:${port}`);
}

function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref();
  } catch {
    /* not important */
  }
}

// ---- Clean shutdown: never leave an ffmpeg running in the background.
let shuttingDown = false;
async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[deltastream] shutting down (${reason})…`);
  chat.stop();
  const timer = setTimeout(() => process.exit(0), 4000); // don't hang forever
  try {
    await relay.stop();
    await web.close();
  } finally {
    clearTimeout(timer);
    process.exit(0);
  }
}
process.on('SIGINT', () => shutdown('Ctrl+C')); // Ctrl+C (also works on Windows)
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGHUP', () => shutdown('window closed')); // closing the console window on Windows
process.on('exit', () => relay.killNow()); // last resort
// An unexpected error (for example a chat site sending something odd) must NOT
// take your stream down. Log it and keep going. The relay runs in its own
// ffmpeg process and isn't affected by errors here.
process.on('uncaughtException', (err) => {
  console.error('[deltastream] unexpected error (the app keeps running):', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', (err) => {
  console.error('[deltastream] unexpected error (the app keeps running):', err && err.stack ? err.stack : err);
});

main();
