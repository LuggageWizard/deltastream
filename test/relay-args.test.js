'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { defaultConfig } = require('../src/config');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const {
  buildFfmpegArgs, buildDestinationUrl, quoteTeeSlave, redact, ingestUrl,
  validateFfmpegPath, escapeTeeOption, slaveOptions, Relay,
} = require('../src/relay');

function cfg(mut) {
  const c = defaultConfig();
  mut(c);
  return c;
}

/**
 * A small re-implementation of how ffmpeg reads a tee list (av_get_token with
 * '|' as separator: backslash escapes, single quotes are literal blocks), so we
 * can check our quoting decodes back to exactly the original URLs.
 */
function ffmpegSplitTee(s) {
  const out = [];
  let cur = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '|') { out.push(cur.trim()); cur = ''; i++; continue; }
    if (ch === '\\') { cur += s[i + 1] ?? ''; i += 2; continue; }
    if (ch === "'") { const end = s.indexOf("'", i + 1); cur += s.slice(i + 1, end); i = end + 1; continue; }
    cur += ch; i++;
  }
  out.push(cur.trim());
  return out;
}

/** Model of ffmpeg's second level: split "[k=v:k2=v2]url" into options + url (values use \ escapes). */
function parseSlave(slave) {
  if (slave[0] !== '[') return { opts: {}, url: slave };
  const opts = {};
  let i = 1;
  while (slave[i] !== ']') {
    let key = '';
    while (slave[i] !== '=') key += slave[i++];
    i++;
    let val = '';
    while (slave[i] !== ':' && slave[i] !== ']') {
      if (slave[i] === '\\') i++;
      val += slave[i++];
    }
    opts[key] = val;
    if (slave[i] === ':') i++;
  }
  return { opts, url: slave.slice(i + 1) };
}

test('URL building joins server and key, handles trailing slash and {stream_key} templates', () => {
  assert.equal(buildDestinationUrl('rtmp://a.rtmp.youtube.com/live2', 'abc'), 'rtmp://a.rtmp.youtube.com/live2/abc');
  assert.equal(buildDestinationUrl('rtmps://x.global-contribute.live-video.net:443/app/', 'sk_1'), 'rtmps://x.global-contribute.live-video.net:443/app/sk_1');
  assert.equal(buildDestinationUrl('rtmp://sea.contribute.live-video.net/app/{stream_key}', 'k'), 'rtmp://sea.contribute.live-video.net/app/k');
});

test('only enabled destinations with a key are included, in a fixed order', () => {
  const c = cfg((c) => {
    c.destinations.youtube = { enabled: true, server: 'rtmp://a.rtmp.youtube.com/live2', key: 'yt' };
    c.destinations.twitch = { enabled: false, server: 'rtmp://live.twitch.tv/app', key: 'tw' };
    c.destinations.kick = { enabled: true, server: 'rtmps://kick.example/app', key: 'kk' };
  });
  const { args, destinations } = buildFfmpegArgs(c);
  assert.deepEqual(destinations.map((d) => d.platform), ['youtube', 'kick']);
  const tee = args[args.length - 1];
  const slaves = ffmpegSplitTee(tee);
  assert.deepEqual(slaves, [
    '[f=flv:onfail=ignore]rtmp://a.rtmp.youtube.com/live2/yt',
    '[f=flv:onfail=ignore:tls_verify=1]rtmps://kick.example/app/kk',
    '[f=flv:onfail=ignore]pipe:1',
  ]);
  // no re-encode, listener mode, tee muxer
  assert.deepEqual(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2), ['-c', 'copy']);
  assert.ok(args.includes('-listen'));
  assert.equal(args[args.indexOf('-i') + 1], 'rtmp://127.0.0.1:1935/live/obs');
  assert.equal(args[args.length - 2], 'tee');
});

test('meter output can be turned off', () => {
  const c = cfg((c) => (c.destinations.twitch = { enabled: true, server: 'rtmp://live.twitch.tv/app', key: 'k' }));
  const slaves = ffmpegSplitTee(buildFfmpegArgs(c, { meter: false }).args.at(-1));
  assert.equal(slaves.length, 1);
});

test('keys with special characters survive ffmpeg tee parsing exactly', () => {
  const weird = [`a|b`, `it's`, `back\\slash`, `[brackets]`, `colon:eq=semi;`, `sp ace`, `''quote|pipe\\'`, `ünïcödé✓`];
  for (const key of weird) {
    const c = cfg((c) => {
      c.destinations.twitch = { enabled: true, server: 'rtmp://live.twitch.tv/app', key };
      c.destinations.youtube = { enabled: true, server: 'rtmp://a.rtmp.youtube.com/live2', key: 'plain' };
    });
    const slaves = ffmpegSplitTee(buildFfmpegArgs(c).args.at(-1));
    assert.equal(slaves[0], '[f=flv:onfail=ignore]rtmp://a.rtmp.youtube.com/live2/plain', key);
    assert.equal(slaves[1], `[f=flv:onfail=ignore]rtmp://live.twitch.tv/app/${key}`, key);
  }
  assert.equal(quoteTeeSlave("a'b"), "'a'\\''b'");
});

test('args are an array (no shell), so nothing is interpreted by cmd.exe', () => {
  const c = cfg((c) => (c.destinations.twitch = { enabled: true, server: 'rtmp://live.twitch.tv/app', key: '& del C:\\ "x"' }));
  const { args } = buildFfmpegArgs(c);
  assert.ok(Array.isArray(args) && args.every((a) => typeof a === 'string'));
});

test('helpful errors when nothing can be streamed', () => {
  assert.throws(() => buildFfmpegArgs(defaultConfig()), /no destinations are switched on/);
  const noKey = cfg((c) => (c.destinations.youtube.enabled = true));
  assert.throws(() => buildFfmpegArgs(noKey), /youtube: no stream key/);
  const kickNoUrl = cfg((c) => (c.destinations.kick = { enabled: true, server: '', key: 'k' }));
  assert.throws(() => buildFfmpegArgs(kickNoUrl), /kick: no server URL/);
  const badScheme = cfg((c) => (c.destinations.kick = { enabled: true, server: 'https://kick.com', key: 'k' }));
  assert.throws(() => buildFfmpegArgs(badScheme), /must start with rtmp/);
});

test('custom ingest port/key', () => {
  const c = cfg((c) => (c.ingest = { port: 1940, app: 'live', key: 'mykey' }));
  assert.equal(ingestUrl(c), 'rtmp://127.0.0.1:1940/live/mykey');
});

test('redact removes stream keys from ffmpeg log lines', () => {
  const line = "[tee @ 0x1] Slave '[f=flv:onfail=ignore]rtmp://live.twitch.tv/app/live_123_SECRET': error opening: I/O error";
  const r = redact(line, ['live_123_SECRET']);
  assert.ok(!r.includes('live_123_SECRET'));
  const r2 = redact("Output #0, tee, to '[f=flv]rtmps://abc.global-contribute.live-video.net:443/app/sk_us-west-2_UNKNOWN|x'", []);
  assert.ok(!r2.includes('sk_us-west-2_UNKNOWN'), r2);
  assert.ok(redact('Input #0, flv, from rtmp://127.0.0.1:1935/live/obs').includes('/live/obs'));
});

test('defaults use encrypted rtmps ingest for YouTube and Twitch', () => {
  const c = defaultConfig();
  assert.equal(c.destinations.youtube.server, 'rtmps://a.rtmps.youtube.com:443/live2');
  assert.equal(c.destinations.twitch.server, 'rtmps://live.twitch.tv:443/app');
  assert.equal(c.tlsVerify, true);
});

test('rtmps outputs get tls_verify=1 + ca_file (Windows path with spaces/colon survives both escaping levels)', () => {
  const caFile = "C:\\Users\\Some One\\deltastream\\data\\ca-bundle.pem";
  const c = cfg((c) => {
    c.destinations.youtube = { enabled: true, server: 'rtmps://a.rtmps.youtube.com:443/live2', key: "k|e'y" };
    c.destinations.twitch = { enabled: true, server: 'rtmp://live.twitch.tv/app', key: 'plain' };
  });
  const slaves = ffmpegSplitTee(buildFfmpegArgs(c, { caFile }).args.at(-1)).map(parseSlave);
  assert.deepEqual(slaves[0].opts, { f: 'flv', onfail: 'ignore', tls_verify: '1', ca_file: caFile });
  assert.equal(slaves[0].url, "rtmps://a.rtmps.youtube.com:443/live2/k|e'y");
  assert.deepEqual(slaves[1].opts, { f: 'flv', onfail: 'ignore' }, 'plain rtmp gets no TLS options');
  for (const weird of ['a:b', 'x]y', "q'uote", 'back\\slash', 'p|ipe', 'e=q']) {
    assert.equal(parseSlave(`[ca_file=${escapeTeeOption(weird)}]u`).opts.ca_file, weird);
  }
});

test('tlsVerify=false turns verification off and drops ca_file', () => {
  assert.equal(slaveOptions('rtmps://x/app', { tlsVerify: false, caFile: '/ca.pem' }), '[f=flv:onfail=ignore:tls_verify=0]');
  const c = cfg((c) => {
    c.tlsVerify = false;
    c.destinations.kick = { enabled: true, server: 'rtmps://k.example/app', key: 'k' };
  });
  const s = parseSlave(ffmpegSplitTee(buildFfmpegArgs(c, { caFile: '/ca.pem' }).args.at(-1))[0]);
  assert.equal(s.opts.tls_verify, '0');
  assert.equal(s.opts.ca_file, undefined);
});

test('redact: only the exact local host is exempt', () => {
  assert.ok(!redact('rtmp://127.0.0.1.evil.com/app/SECRETKEY1').includes('SECRETKEY1'));
  assert.ok(!redact('rtmp://localhost.evil.com:1935/app/SECRETKEY2').includes('SECRETKEY2'));
  assert.ok(!redact('rtmp://evil.com/127.0.0.1/SECRETKEY3').includes('SECRETKEY3'));
  assert.ok(redact('rtmp://localhost:1935/live/obs').includes('/live/obs'));
});

test('validateFfmpegPath: only existing local absolute ffmpeg(.exe), never UNC', () => {
  const yes = () => true;
  const win = { platform: 'win32', exists: yes };
  assert.equal(validateFfmpegPath('C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe', win), null);
  assert.match(validateFfmpegPath('\\\\attacker\\share\\ffmpeg.exe', win), /UNC/);
  assert.match(validateFfmpegPath('//attacker/share/ffmpeg.exe', win), /UNC/);
  assert.match(validateFfmpegPath('ffmpeg.exe', win), /full local path/);
  assert.match(validateFfmpegPath('\\ffmpeg.exe', win), /full local path/);
  assert.match(validateFfmpegPath('C:\\Windows\\System32\\cmd.exe', win), /named ffmpeg/);
  assert.match(validateFfmpegPath('C:\\x\\ffmpeg.exe', { platform: 'win32', exists: () => false }), /not a file/);
  assert.equal(validateFfmpegPath('/usr/bin/ffmpeg', { platform: 'linux', exists: yes }), null);
  assert.match(validateFfmpegPath('/bin/sh', { platform: 'linux', exists: yes }), /named ffmpeg/);
  assert.match(validateFfmpegPath('/nope/ffmpeg', { platform: 'linux' }), /not found/);
});

test('config API cannot set an ffmpeg path', () => {
  const { ConfigStore } = require('../src/config');
  const os = require('node:os'), fs = require('node:fs'), path = require('node:path');
  const store = new ConfigStore(fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ff-')));
  store.update({ ffmpegPath: '\\\\evil\\share\\ffmpeg.exe' });
  assert.equal(store.get().ffmpegPath, undefined);
  assert.ok(!('ffmpegPath' in store.masked()));
});

test('status parsing: "Slave ... error opening" marks that destination (with TLS reason), redacted', async () => {
  const c = cfg((c) => {
    c.destinations.youtube = { enabled: true, server: 'rtmps://a.rtmps.youtube.com:443/live2', key: 'YTSECRETKEY' };
    c.destinations.twitch = { enabled: true, server: 'rtmps://live.twitch.tv:443/app', key: 'TWSECRETKEY' };
  });
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() { this.emit('exit', null, 'SIGTERM'); } });
  const relay = new Relay({ getConfig: () => c, getSecrets: () => ['YTSECRETKEY', 'TWSECRETKEY'], ffmpegPath: 'ffmpeg', spawnFn: () => child });
  relay.start();
  child.stderr.write("[tls @ 0x1] Peer certificate failed verification\n");
  child.stderr.write("[tee @ 0x2] Slave '[f=flv:onfail=ignore:tls_verify=1]rtmps://live.twitch.tv:443/app/TWSECRETKEY': error opening: Input/output error\n");
  child.stderr.write('[tee @ 0x2] Slave muxer #1 failed: Input/output error, continuing with 1/2 slaves.\n');
  await new Promise((r) => setImmediate(r));
  const st = relay.getStatus();
  assert.equal(st.destinations.twitch.state, 'error');
  assert.match(st.destinations.twitch.message, /Could not connect \(TLS certificate check failed: Input\/output error\)/);
  assert.notEqual(st.destinations.youtube.state, 'error');
  assert.ok(!relay.getLog().join('\n').includes('SECRETKEY'));
  await relay.stop();
});
