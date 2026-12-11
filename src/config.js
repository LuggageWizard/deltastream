// config.js — loads and saves Deltastream's settings (stream keys, channel names, toggles).
//
// Where the settings live:
//   By default: <project folder>/data/config.json
//   You can move it by setting the environment variable DELTASTREAM_DATA_DIR.
//   The data/ folder is listed in .gitignore so your keys never end up on GitHub.
//
// Secrets (stream keys, API keys) are NEVER sent back to the browser in full.
// The dashboard only ever sees a masked version like "••••a1b2".

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_DATA_DIR = path.join(__dirname, '..', 'data');

// Every setting the app knows about, with its default value.
// If you add a new setting, add it here too.
function defaultConfig() {
  return {
    web: { port: 3939 },
    // Where OBS sends its stream. OBS uses: Server rtmp://127.0.0.1:1935/live, Key obs
    ingest: { port: 1935, app: 'live', key: 'obs' },
    // Check the platforms' TLS certificates on rtmps:// destinations (recommended).
    // Only turn off if your ffmpeg build can't verify certificates (see README).
    // (A custom ffmpeg can only be chosen with the DELTASTREAM_FFMPEG environment
    // variable, never through the web page, so a web request can't make the app run a program.)
    tlsVerify: true,
    destinations: {
      // Encrypted (rtmps://) ingest by default, so your stream key isn't sent in plain text.
      youtube: {
        enabled: false,
        server: 'rtmps://a.rtmps.youtube.com:443/live2',
        key: '',
      },
      twitch: {
        enabled: false,
        server: 'rtmps://live.twitch.tv:443/app',
        key: '',
      },
      kick: {
        enabled: false,
        // Kick gives every account its own "Stream URL" (rtmps://....). Paste it from
        // your Kick dashboard; there is deliberately no default here.
        server: '',
        key: '',
      },
    },
    chat: {
      twitch: { channel: '' },
      kick: { channel: '', chatroomId: '' },
      youtube: { apiKey: '', videoId: '', channelId: '' },
    },
  };
}

// Paths (dotted) of every field that is a secret and must be masked.
const SECRET_FIELDS = [
  'destinations.youtube.key',
  'destinations.twitch.key',
  'destinations.kick.key',
  'chat.youtube.apiKey',
];

function getPath(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setPath(obj, dotted, value) {
  const keys = dotted.split('.');
  const last = keys.pop();
  const target = keys.reduce((o, k) => (o[k] ??= {}), obj);
  target[last] = value;
}

// Deep-merge `src` into `dst`, but only for keys that exist in the defaults.
// This means a typo or junk in config.json can't add weird fields.
function mergeKnown(dst, src) {
  if (!src || typeof src !== 'object') return dst;
  for (const key of Object.keys(dst)) {
    if (!(key in src)) continue;
    const d = dst[key];
    const s = src[key];
    if (d && typeof d === 'object' && !Array.isArray(d)) {
      mergeKnown(d, s);
    } else if (typeof d === 'boolean') {
      dst[key] = Boolean(s);
    } else if (typeof d === 'number') {
      const n = Number(s);
      if (Number.isFinite(n)) dst[key] = n;
    } else if (typeof s === 'string') {
      dst[key] = s.trim();
    }
  }
  return dst;
}

/** Turn "abcdef123456" into "••••3456" (or just "••••" for short values, "" when empty). */
function maskSecret(value) {
  if (!value) return '';
  const s = String(value);
  if (s.length <= 8) return '••••';
  return '••••' + s.slice(-4);
}

/** A copy of the config that is safe to show in the browser: secrets replaced by masks. */
function maskConfig(config) {
  const copy = structuredClone(config);
  for (const field of SECRET_FIELDS) {
    const v = getPath(copy, field);
    setPath(copy, field, maskSecret(v));
    setPath(copy, field + 'Set', Boolean(v)); // so the UI knows whether a key is saved
  }
  return copy;
}

/** Every secret value currently in the config (used to scrub them out of log lines). */
function listSecrets(config) {
  return SECRET_FIELDS.map((f) => getPath(config, f)).filter((v) => typeof v === 'string' && v.length >= 4);
}

class ConfigStore {
  constructor(dataDir = process.env.DELTASTREAM_DATA_DIR || DEFAULT_DATA_DIR) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'config.json');
    this.config = this.load();
  }

  load() {
    const cfg = defaultConfig();
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      mergeKnown(cfg, JSON.parse(raw));
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Don't print the file contents (it contains keys) — just the problem.
        console.warn(`[config] Could not read ${this.file} (${err.message}). Using defaults.`);
      }
    }
    return cfg;
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    // Write to a temp file first, then rename: if the PC crashes mid-write,
    // you keep the old file instead of a half-written one.
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get() {
    return this.config;
  }

  masked() {
    return maskConfig(this.config);
  }

  /**
   * Apply a partial update from the dashboard.
   * Secret fields follow special rules so masked values never overwrite real keys:
   *   - missing, "" or a masked value ("••••...")  -> keep the saved key
   *   - null                                        -> delete the saved key
   *   - any other string                            -> replace the saved key
   */
  update(patch) {
    if (!patch || typeof patch !== 'object') return this.config;
    const next = structuredClone(this.config);
    const incoming = structuredClone(patch);
    for (const field of SECRET_FIELDS) {
      const v = getPath(incoming, field);
      if (v === null) {
        setPath(incoming, field, '');
      } else if (v === undefined || v === '' || (typeof v === 'string' && v.startsWith('••••'))) {
        setPath(incoming, field, getPath(this.config, field));
      }
    }
    mergeKnown(next, incoming);
    this.config = next;
    this.save();
    return this.config;
  }
}

module.exports = { ConfigStore, defaultConfig, maskSecret, maskConfig, listSecrets, SECRET_FIELDS };
