// relay.js — the "Restream" part.
//
// How it works, in one picture:
//
//    OBS ──(one stream)──▶ ffmpeg (listening on rtmp://127.0.0.1:1935/live/obs)
//                              │  "-c copy" = no re-encoding, just copying the packets
//                              ├──▶ YouTube
//                              ├──▶ Twitch
//                              ├──▶ Kick
//                              └──▶ this app (a copy piped back to Node, only to measure bitrate)
//
// We use ONE ffmpeg process with the "tee" output, which writes the same packets to
// several places. Each place gets "onfail=ignore", so if Kick (say) rejects the
// connection, YouTube and Twitch keep going. See README "Why one ffmpeg?" for the
// trade-offs versus one ffmpeg per destination.

'use strict';

const { spawn, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');

const PLATFORMS = ['youtube', 'twitch', 'kick'];

// ---------------------------------------------------------------- ffmpeg lookup

/**
 * Is `p` a safe ffmpeg path to run? It must be:
 *   - an absolute path on this computer (like C:\ffmpeg\bin\ffmpeg.exe),
 *   - NOT a network path (\\server\share\... — on Windows, just touching one can
 *     leak your login hash to that server),
 *   - a file named ffmpeg or ffmpeg.exe that exists.
 * Returns null if OK, otherwise the reason.
 */
function validateFfmpegPath(p, { platform = process.platform, exists = (f) => fs.statSync(f).isFile() } = {}) {
  const s = String(p || '');
  if (!s) return 'empty path';
  if (/^[\\/]{2}/.test(s)) return 'network (UNC) paths are not allowed';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(s) || (platform === 'win32' && !/^[a-zA-Z]:[\\/]/.test(s))) return 'must be a full local path, e.g. C:\\ffmpeg\\bin\\ffmpeg.exe';
  const base = pathApi.basename(s).toLowerCase();
  if (base !== 'ffmpeg' && base !== 'ffmpeg.exe') return 'the file must be named ffmpeg or ffmpeg.exe';
  try {
    if (!exists(s)) return 'not a file';
  } catch {
    return 'file not found';
  }
  return null;
}

/**
 * Find an ffmpeg executable. Order:
 *   1. the DELTASTREAM_FFMPEG environment variable (if it passes validateFfmpegPath)
 *   2. the copy bundled by the "ffmpeg-static" npm package (downloaded by npm install)
 *   3. plain "ffmpeg" (whatever is on your PATH)
 * There is deliberately NO way to set this from the dashboard: if a web request
 * could choose which program the app runs, a bug in the web checks would let a
 * malicious site run programs on your PC.
 */
function findFfmpeg(env = process.env) {
  const custom = env.DELTASTREAM_FFMPEG;
  if (custom) {
    const problem = validateFfmpegPath(custom);
    if (!problem) return custom;
    console.warn(`[deltastream] Ignoring DELTASTREAM_FFMPEG (${problem}). Using the bundled ffmpeg.`);
  }
  try {
    const p = require('ffmpeg-static');
    if (p) return p;
  } catch {
    /* not installed — fall through */
  }
  return 'ffmpeg';
}

/** Ask ffmpeg whether it works and whether it can do rtmps:// (needed for Kick). */
function checkFfmpeg(ffmpegPath) {
  // spawnSync with an argument ARRAY (no shell) means paths with spaces
  // like "C:\Program Files\ffmpeg\bin\ffmpeg.exe" just work on Windows.
  // timeout: never let a stuck program freeze the app at startup.
  const opts = { encoding: 'utf8', windowsHide: true, timeout: 5000 };
  const v = spawnSync(ffmpegPath, ['-hide_banner', '-version'], opts);
  if (v.error || v.status !== 0) {
    return { ok: false, path: ffmpegPath, error: v.error ? v.error.message : `exit code ${v.status}` };
  }
  const p = spawnSync(ffmpegPath, ['-hide_banner', '-protocols'], opts);
  const protocols = (p.stdout || '').split(/\r?\n/).map((s) => s.trim());
  return {
    ok: true,
    path: ffmpegPath,
    version: (v.stdout.split(/\r?\n/)[0] || '').replace(/^ffmpeg version\s*/, ''),
    rtmps: protocols.includes('rtmps'),
  };
}

/**
 * Write the list of trusted certificate authorities that Node.js ships with
 * (Mozilla's list) to a file ffmpeg can read, so ffmpeg can check that
 * rtmps://a.rtmps.youtube.com really is YouTube. Works the same on Windows.
 */
function writeCaBundle(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'ca-bundle.pem');
  fs.writeFileSync(file, tls.rootCertificates.join('\n') + '\n');
  return file;
}

// ---------------------------------------------------------------- argument building

/** Join a server URL and a stream key: "rtmp://host/app" + "KEY" -> "rtmp://host/app/KEY". */
function buildDestinationUrl(server, key) {
  const s = String(server || '').trim();
  const k = String(key || '').trim();
  // Twitch's ingest list gives templates like "rtmp://sea.../app/{stream_key}".
  if (s.includes('{stream_key}')) return s.replace('{stream_key}', k);
  return s.replace(/\/+$/, '') + '/' + k;
}

/**
 * Quote one tee "slave" so ffmpeg reads it literally.
 * ffmpeg splits the tee list on "|" and treats \ and ' specially. Wrapping the
 * whole thing in single quotes makes everything literal; a ' inside is written
 * as '\'' (close quote, escaped quote, reopen quote) — the same trick shells use.
 */
function quoteTeeSlave(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

/**
 * Escape a value used INSIDE the [option=value:...] part of a tee entry.
 * ffmpeg reads those values with ':' and ']' as separators and '\' as escape,
 * so a Windows path like C:\Users\Me\ca.pem must become C\:\\Users\\Me\\ca.pem.
 * (quoteTeeSlave then wraps the whole entry for the outer level.)
 */
function escapeTeeOption(v) {
  return String(v).replace(/[\\':\[\]|=]/g, (c) => '\\' + c);
}

/** The [..] options for one destination: TLS certificate checks for rtmps://. */
function slaveOptions(url, { tlsVerify = true, caFile } = {}) {
  const opts = ['f=flv', 'onfail=ignore'];
  if (/^rtmps:/i.test(url)) {
    opts.push(`tls_verify=${tlsVerify ? 1 : 0}`);
    if (tlsVerify && caFile) opts.push(`ca_file=${escapeTeeOption(caFile)}`);
  }
  return `[${opts.join(':')}]`;
}

/** Which destinations are switched on AND have what they need. Returns [{platform,url}]. */
function activeDestinations(config) {
  const out = [];
  const problems = [];
  for (const platform of PLATFORMS) {
    const d = config.destinations?.[platform];
    if (!d || !d.enabled) continue;
    if (!d.server) {
      problems.push(`${platform}: no server URL set`);
      continue;
    }
    if (!/^rtmps?:\/\//i.test(d.server)) {
      problems.push(`${platform}: server URL must start with rtmp:// or rtmps://`);
      continue;
    }
    if (!d.key) {
      problems.push(`${platform}: no stream key set`);
      continue;
    }
    out.push({ platform, url: buildDestinationUrl(d.server, d.key) });
  }
  return { destinations: out, problems };
}

/** The local address ffmpeg listens on for OBS. */
function ingestUrl(config) {
  const i = config.ingest || {};
  return `rtmp://127.0.0.1:${i.port || 1935}/${i.app || 'live'}/${i.key || 'obs'}`;
}

/**
 * Build the full ffmpeg argument list. Returned as an array (never a single
 * string run through a shell) so keys with spaces or symbols can't break anything.
 * `opts.meter` adds a last tee slave that pipes a copy to stdout for bitrate measuring.
 * `opts.caFile` is the trusted-certificates file used to verify rtmps:// servers.
 */
function buildFfmpegArgs(config, opts = {}) {
  const { destinations, problems } = activeDestinations(config);
  if (destinations.length === 0) {
    const why = problems.length ? problems.join('; ') : 'no destinations are switched on';
    throw new Error(`Nothing to stream to: ${why}`);
  }
  const tlsVerify = config.tlsVerify !== false;
  const slaves = destinations.map((d) => quoteTeeSlave(slaveOptions(d.url, { tlsVerify, caFile: opts.caFile }) + d.url));
  if (opts.meter !== false) slaves.push(quoteTeeSlave('[f=flv:onfail=ignore]pipe:1'));
  const args = [
    '-hide_banner',
    '-nostdin', // don't read the keyboard (we control it from Node)
    '-nostats', // we measure stats ourselves
    '-loglevel', 'info',
    '-listen', '1', // act as an RTMP *server* that OBS connects to
    '-i', ingestUrl(config),
    '-c', 'copy', // no re-encode: same quality as OBS sends, near-zero CPU
    '-map', '0', // keep every stream (video + audio)
    '-flvflags', 'no_duration_filesize',
    '-f', 'tee',
    slaves.join('|'),
  ];
  return { args, destinations, problems };
}

// ---------------------------------------------------------------- log redaction

/**
 * Remove secrets from a line of ffmpeg output before we show or print it.
 * ffmpeg happily prints full output URLs (with your stream key) in errors,
 * so we (1) replace every known secret and (2) blank out the last path part
 * of any rtmp(s) URL as a safety net.
 */
function redact(line, secrets = []) {
  let out = String(line);
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('***');
  }
  out = out.replace(/(rtmps?:\/\/[^\s'"|\]]*\/)[^\s'"|\]/]+/gi, (m, prefix) =>
    // Only the local OBS address (exactly 127.0.0.1 / localhost) is left visible.
    /^rtmps?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(prefix) ? m : prefix + '***'
  );
  return out;
}

// ---------------------------------------------------------------- the Relay

/**
 * Relay — starts/stops ffmpeg, restarts it if it dies while "Live" is on,
 * and keeps a status object the dashboard can show.
 *
 * Events: 'status' (status object), 'log' (redacted line)
 */
class Relay extends EventEmitter {
  constructor({ getConfig, getSecrets = () => [], ffmpegPath, caFile, spawnFn = spawn } = {}) {
    super();
    this.caFile = caFile;
    this.getConfig = getConfig;
    this.getSecrets = getSecrets;
    this.ffmpegPath = ffmpegPath;
    this.spawnFn = spawnFn;
    this.wantLive = false;
    this.child = null;
    this.restartTimer = null;
    this.backoffMs = 1000;
    this.logLines = [];
    this.resetStatus();
  }

  resetStatus() {
    this.status = {
      live: false, // user pressed Go Live
      state: 'stopped', // stopped | waiting_for_obs | receiving | restarting | error
      message: '',
      startedAt: null, // when OBS data started flowing (for uptime)
      bitrateKbps: 0,
      restarts: 0,
      destinations: {}, // platform -> { state: off|waiting|connecting|live|error, message }
    };
    for (const p of PLATFORMS) this.status.destinations[p] = { state: 'off', message: '' };
  }

  getStatus() {
    const s = structuredClone(this.status);
    s.uptimeSec = s.startedAt ? Math.round((Date.now() - s.startedAt) / 1000) : 0;
    return s;
  }

  getLog() {
    return this.logLines.slice();
  }

  emitStatus() {
    this.emit('status', this.getStatus());
  }

  log(line) {
    const clean = redact(line, this.getSecrets());
    this.logLines.push(clean);
    if (this.logLines.length > 300) this.logLines.shift();
    this.emit('log', clean);
  }

  start() {
    if (this.wantLive) return;
    this.wantLive = true;
    this.backoffMs = 1000;
    this.status.live = true;
    this.status.restarts = 0;
    this.spawnFfmpeg();
  }

  async stop() {
    this.wantLive = false;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    await this.killChild();
    this.resetStatus();
    this.emitStatus();
  }

  /** Restart now (used by the "Retry failed destinations" button). */
  async restart() {
    if (!this.wantLive) return;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const child = this.child;
    this._manualRestart = true;
    await this.killChild();
    this._manualRestart = false;
    if (!this.child && this.wantLive && child) this.spawnFfmpeg();
  }

  killChild() {
    const child = this.child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      let force = null;
      const done = () => {
        clearTimeout(force);
        resolve();
      };
      child.once('exit', done);
      // Ask nicely first; if ffmpeg hasn't quit after 3 s, force it.
      // (On Windows both of these end the process immediately.)
      force = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, 3000);
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    });
  }

  /** Synchronous last-chance kill, used when the whole app is exiting. */
  killNow() {
    this.wantLive = false;
    clearTimeout(this.restartTimer);
    if (this.child) {
      try {
        this.child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }

  spawnFfmpeg() {
    const config = this.getConfig();
    let built;
    try {
      built = buildFfmpegArgs(config, { caFile: this.caFile });
    } catch (err) {
      this.wantLive = false;
      this.resetStatus();
      this.status.state = 'error';
      this.status.message = err.message;
      this.emitStatus();
      return;
    }
    const { args, destinations, problems } = built;
    this.slaveOrder = destinations.map((d) => d.platform);
    this.slaveUrls = destinations.map((d) => d.url);
    this.lastTlsError = '';

    for (const p of PLATFORMS) {
      const enabled = config.destinations?.[p]?.enabled;
      const problem = problems.find((x) => x.startsWith(p + ':'));
      this.status.destinations[p] = problem
        ? { state: 'error', message: problem.slice(p.length + 2) }
        : { state: enabled ? 'waiting' : 'off', message: enabled ? 'Waiting for OBS' : '' };
    }
    this.status.state = 'waiting_for_obs';
    this.status.message = `Waiting for OBS at rtmp://127.0.0.1:${config.ingest.port}/${config.ingest.app}`;
    this.status.startedAt = null;
    this.status.bitrateKbps = 0;
    this.emitStatus();
    this.log(`[relay] starting ffmpeg -> ${this.slaveOrder.join(', ')}`);

    const child = this.spawnFn(this.ffmpegPath || findFfmpeg(), args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true, // no extra black console window on Windows
    });
    this.child = child;
    const spawnedAt = Date.now();

    // --- bitrate meter: count bytes of the copy ffmpeg pipes to us
    let bytesWindow = [];
    child.stdout.on('data', (buf) => {
      const now = Date.now();
      if (!this.status.startedAt) this.onFirstData();
      bytesWindow.push([now, buf.length]);
      while (bytesWindow.length && now - bytesWindow[0][0] > 3000) bytesWindow.shift();
    });
    const meter = setInterval(() => {
      const now = Date.now();
      while (bytesWindow.length && now - bytesWindow[0][0] > 3000) bytesWindow.shift();
      const bytes = bytesWindow.reduce((a, [, n]) => a + n, 0);
      const span = this.status.startedAt ? Math.min(3000, now - this.status.startedAt) : 3000;
      this.status.bitrateKbps = span > 0 ? Math.round((bytes * 8) / span) : 0; // bits/ms == kbit/s
      this.emitStatus();
    }, 1000);

    // --- stderr: ffmpeg's messages. Split into lines and look for clues.
    let partial = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      partial += chunk;
      const lines = partial.split(/\r?\n|\r/);
      partial = lines.pop();
      for (const line of lines) if (line.trim()) this.onStderrLine(line);
    });

    child.on('error', (err) => {
      // e.g. ffmpeg.exe not found
      this.log(`[relay] could not start ffmpeg: ${err.message}`);
      this.status.message = `Could not start ffmpeg: ${err.message}`;
    });

    child.on('exit', (code, signal) => {
      clearInterval(meter);
      if (this.child === child) this.child = null;
      this.log(`[relay] ffmpeg exited (code ${code}${signal ? ', signal ' + signal : ''})`);
      if (!this.wantLive || this._manualRestart) return;

      // OBS stopping its stream also ends ffmpeg — that's normal. Restart quickly
      // so we're ready when OBS reconnects. If ffmpeg keeps dying fast, back off
      // (1s, 2s, 4s … up to 30s) so we don't spin the CPU.
      const ranFor = Date.now() - spawnedAt;
      if (ranFor > 30000) this.backoffMs = 1000;
      const delay = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, 30000);
      this.status.restarts += 1;
      this.status.state = 'restarting';
      this.status.message = `ffmpeg stopped; restarting in ${Math.round(delay / 1000)}s`;
      this.status.startedAt = null;
      this.status.bitrateKbps = 0;
      for (const p of this.slaveOrder) {
        if (this.status.destinations[p].state !== 'error') this.status.destinations[p] = { state: 'waiting', message: 'Restarting' };
      }
      this.emitStatus();
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (this.wantLive && !this.child) this.spawnFfmpeg();
      }, delay);
    });
  }

  setDestError(platform, message) {
    this.status.destinations[platform] = { state: 'error', message: message + ' (press "Retry failed" to reconnect)' };
    this.emitStatus();
  }

  onFirstData() {
    this.status.startedAt = Date.now();
    this.status.state = 'receiving';
    this.status.message = 'Relaying';
    for (const p of this.slaveOrder) {
      const d = this.status.destinations[p];
      if (d.state === 'waiting' || d.state === 'connecting') this.status.destinations[p] = { state: 'live', message: '' };
    }
    this.emitStatus();
  }

  onStderrLine(raw) {
    this.log(raw);
    const line = raw;
    // OBS connected and ffmpeg is reading its stream.
    if (/^Input #0, flv/.test(line)) {
      this.status.state = 'receiving';
      this.status.message = 'OBS connected, opening destinations…';
      for (const p of this.slaveOrder) {
        if (this.status.destinations[p].state === 'waiting') this.status.destinations[p] = { state: 'connecting', message: '' };
      }
      this.emitStatus();
      return;
    }
    // "[tls @ 0x...] Peer certificate failed verification" comes just before the
    // tee line for that destination; remember it to explain the error.
    if (/\[tls @[^\]]*\].*(certificate|verif)/i.test(line)) {
      this.lastTlsError = 'TLS certificate check failed';
      return;
    }
    // "[tee @ 0x...] Slave '[opts]rtmps://host/app/KEY': error opening: Input/output error"
    // We match the (unredacted) URL against our destinations to know which one it is.
    const open = line.match(/Slave '(.*)': error opening: (.*)$/);
    if (open) {
      const i = this.slaveUrls.findIndex((u) => open[1].endsWith(u));
      const platform = this.slaveOrder[i];
      if (platform) {
        const why = [this.lastTlsError, redact(open[2], this.getSecrets())].filter(Boolean).join(': ');
        this.lastTlsError = '';
        this.setDestError(platform, `Could not connect (${why}). Check the server URL and stream key`);
      }
      return;
    }
    // "[tee @ 0x...] Slave muxer #1 failed: Connection refused, continuing with 1/2 slaves."
    const m = line.match(/Slave muxer #(\d+) failed: (.*?)(?:, continuing with.*)?$/);
    if (m) {
      const platform = this.slaveOrder[Number(m[1])];
      const prev = platform && this.status.destinations[platform];
      // Keep the more detailed "Could not connect" message if we already have one.
      if (platform && !(prev.state === 'error' && /^Could not connect/.test(prev.message))) {
        this.setDestError(platform, redact(m[2], this.getSecrets()));
      }
      return;
    }
    // All slaves failed / fatal error lines
    if (/All tee outputs failed|Error opening output|Conversion failed/i.test(line)) {
      this.status.message = redact(line, this.getSecrets());
      this.emitStatus();
    }
  }
}

module.exports = {
  Relay,
  PLATFORMS,
  findFfmpeg,
  checkFfmpeg,
  validateFfmpegPath,
  writeCaBundle,
  escapeTeeOption,
  slaveOptions,
  buildFfmpegArgs,
  buildDestinationUrl,
  quoteTeeSlave,
  activeDestinations,
  ingestUrl,
  redact,
};
