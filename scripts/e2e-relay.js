// e2e-relay.js — end-to-end test of the relay, entirely on this computer.
//
//   npm run test:e2e
//
// What it does (no real Twitch/YouTube/Kick involved):
//   1. Starts 3 fake "platforms": ffmpeg processes listening on local ports.
//      The "Kick" one is reached over rtmps:// (TLS): ffmpeg can't *listen* on
//      rtmps, so a tiny Node TLS server with a throwaway self-signed certificate
//      decrypts and forwards to a plain rtmp sink. (Needs openssl; otherwise
//      the Kick-like sink falls back to plain rtmp.)
//   2. Starts Deltastream's Relay pointed at those fake platforms, with stream
//      keys full of special characters.
//   3. Pushes a generated test video+audio stream into the relay, like OBS would.
//   4. Checks every fake platform receives frames, kills one, and checks the
//      other two keep receiving.
//   5. Ends the stream and checks the relay auto-restarts and accepts a new one.
//   6. TLS certificate checks: the Kick-like rtmps server is trusted only because
//      we hand the relay its certificate as the CA file (stored in a folder whose
//      name has spaces and a colon). Then we switch to the normal public CA list
//      and check the relay REFUSES the self-signed server while others keep going.

'use strict';

const { spawn, spawnSync } = require('node:child_process');
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defaultConfig, listSecrets } = require('../src/config');
const { Relay, findFfmpeg, writeCaBundle } = require('../src/relay');

const FFMPEG = findFfmpeg();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

// A fake platform: an ffmpeg RTMP(S) server that throws the video away but
// reports how many frames it received.
function startSink(name, url, extraArgs = []) {
  const p = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-nostats', '-progress', 'pipe:1', ...extraArgs, '-listen', '1', '-i', url, '-f', 'null', '-'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(p);
  const sink = { name, proc: p, frames: 0, stderr: '', alive: true };
  p.stdout.on('data', (d) => {
    const m = String(d).match(/frame=(\d+)/g);
    if (m) sink.frames = Number(m[m.length - 1].split('=')[1]);
  });
  p.stderr.on('data', (d) => (sink.stderr += d));
  p.on('exit', () => (sink.alive = false));
  return sink;
}

function startSource(url, seconds) {
  const p = spawn(
    FFMPEG,
    [
      '-hide_banner', '-loglevel', 'error', '-re',
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', String(seconds),
      '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '2500k', '-maxrate', '2500k', '-bufsize', '5000k',
      '-g', '60', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k',
      '-f', 'flv', url,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  children.push(p);
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  p.done = new Promise((r) => p.on('exit', (code) => r({ code, err })));
  return p;
}

async function main() {
  console.log(`ffmpeg: ${FFMPEG}`);
  // Folder name with spaces AND a colon, to prove the ca_file escaping works.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), process.platform === 'win32' ? 'deltastream e2e ' : 'deltastream e2e: '));

  // Self-signed cert for the fake rtmps (Kick-like) server
  let tlsArgs = null;
  const cert = path.join(tmp, 'cert.pem');
  const key = path.join(tmp, 'key.pem');
  const ssl = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { encoding: 'utf8' });
  if (ssl.status === 0) tlsArgs = true;
  else console.log('openssl not found: the Kick-like sink will use plain rtmp');

  // Keys with characters that would break naive command building.
  const keys = { youtube: "yt|key'with[special]:chars", twitch: 'live_123 space\\back', kick: 'sk_us-west-2_é&%$#' };
  const sinks = {
    youtube: startSink('youtube', 'rtmp://127.0.0.1:19351/live2/sink'),
    twitch: startSink('twitch', 'rtmp://127.0.0.1:19352/app/sink'),
    kick: startSink('kick', `rtmp://127.0.0.1:${tlsArgs ? 19363 : 19353}/app/sink`),
  };
  let tlsConnections = 0;
  if (tlsArgs) {
    // TLS front door on 19353 -> plain rtmp sink on 19363
    const front = tls.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, (secure) => {
      tlsConnections++;
      const plain = net.connect(19363, '127.0.0.1');
      secure.pipe(plain).pipe(secure);
      const end = () => { secure.destroy(); plain.destroy(); };
      secure.on('error', end); plain.on('error', end); secure.on('close', end); plain.on('close', end);
    });
    front.listen(19353, '127.0.0.1');
    children.push({ kill: () => front.close() });
  }

  const config = defaultConfig();
  config.ingest = { port: 19350, app: 'live', key: 'obs' };
  config.destinations = {
    youtube: { enabled: true, server: 'rtmp://127.0.0.1:19351/live2', key: keys.youtube },
    twitch: { enabled: true, server: 'rtmp://127.0.0.1:19352/app', key: keys.twitch },
    kick: { enabled: true, server: `${tlsArgs ? 'rtmps' : 'rtmp'}://127.0.0.1:19353/app/`, key: keys.kick },
  };
  config.tlsVerify = true;
  const relay = new Relay({ getConfig: () => config, getSecrets: () => listSecrets(config), caFile: tlsArgs ? cert : undefined });
  relay.start();
  await sleep(1000);
  check('relay waits for OBS', relay.getStatus().state === 'waiting_for_obs', relay.getStatus().state);

  console.log('\n-- pushing a 22 s test stream (1280x720 30fps H.264 2500k + AAC) into rtmp://127.0.0.1:19350/live/obs');
  const src = startSource('rtmp://127.0.0.1:19350/live/obs', 22);
  await sleep(7000);
  const st1 = relay.getStatus();
  for (const s of Object.values(sinks)) check(`${s.name} sink receiving frames`, s.frames > 0, `frames=${s.frames}`);
  check('all destinations show "live"', Object.values(st1.destinations).every((d) => d.state === 'live'), JSON.stringify(Object.fromEntries(Object.entries(st1.destinations).map(([k, v]) => [k, v.state]))));
  check('bitrate is measured', st1.bitrateKbps > 500, `${st1.bitrateKbps} kbps`);

  // The sinks warn when the stream name differs from what they listen on;
  // their message shows the exact key that arrived — proof the quoting worked.
  const arrived = sinks.youtube.stderr.match(/Unexpected stream (.*?), expecting/);
  if (arrived) check('special-character key arrived intact at sink', arrived[1] === keys.youtube, arrived[1]);

  if (tlsArgs) check('kick path used rtmps with certificate verification (tls_verify=1 + ca_file)', tlsConnections > 0 && sinks.kick.frames > 0, `${tlsConnections} TLS connection(s), ca_file in "${path.basename(tmp)}"`);
  const relayPid = relay.child && relay.child.pid;
  console.log('\n-- killing the YouTube sink (simulating YouTube dropping the connection)');
  const before = { twitch: sinks.twitch.frames, kick: sinks.kick.frames };
  sinks.youtube.proc.kill('SIGKILL');
  await sleep(6000);
  const st2 = relay.getStatus();
  check('relay ffmpeg still running (same process)', relay.child && relay.child.pid === relayPid);
  check('twitch sink still receiving after youtube died', sinks.twitch.frames > before.twitch + 60, `${before.twitch} -> ${sinks.twitch.frames}`);
  check('kick sink still receiving after youtube died', sinks.kick.frames > before.kick + 60, `${before.kick} -> ${sinks.kick.frames}`);
  check('youtube marked as error', st2.destinations.youtube.state === 'error', st2.destinations.youtube.message);
  check('twitch/kick still live', st2.destinations.twitch.state === 'live' && st2.destinations.kick.state === 'live');

  const res = await src.done;
  check('test source finished cleanly', res.code === 0, res.err.trim().split('\n').pop() || 'exit 0');

  console.log('\n-- stream ended (like pressing Stop Streaming in OBS); checking auto-restart');
  await sleep(2500);
  const st3 = relay.getStatus();
  check('relay restarted and waits for OBS again', st3.restarts >= 1 && st3.state === 'waiting_for_obs', `restarts=${st3.restarts}, state=${st3.state}`);

  // Bring the twitch sink back and stream again: the restarted relay should forward.
  const sink2 = startSink('twitch#2', 'rtmp://127.0.0.1:19352/app/sink');
  await sleep(500);
  // Negative TLS test: trust only the public CA list (what the real app uses).
  // The self-signed "Kick" server must now be refused.
  if (tlsArgs) relay.caFile = writeCaBundle(path.join(tmp, 'public-cas'));
  const tlsBefore = tlsConnections;
  await relay.restart(); // reconnect destinations ("Retry failed" button)
  await sleep(800);
  const src2 = startSource('rtmp://127.0.0.1:19350/live/obs', 6);
  await sleep(5000);
  const st4 = relay.getStatus();
  check('second stream relayed after restart', sink2.frames > 0 && st4.bitrateKbps > 0, `frames=${sink2.frames}, ${st4.bitrateKbps} kbps`);
  if (tlsArgs) {
    check(
      'untrusted rtmps server refused by certificate check (others unaffected)',
      tlsConnections > tlsBefore && st4.destinations.kick.state === 'error' && /TLS certificate/.test(st4.destinations.kick.message) && st4.destinations.twitch.state === 'live',
      st4.destinations.kick.message
    );
  }
  await src2.done;

  const log = relay.getLog().join('\n');
  const leaked = Object.values(keys).filter((k) => log.includes(k));
  check('no stream key appears in the relay log', leaked.length === 0, leaked.join(', '));

  await relay.stop();
  check('relay stopped, no ffmpeg child left', !relay.child);
}

main()
  .catch((err) => {
    console.error(err);
    results.push({ ok: false });
  })
  .finally(() => {
    for (const c of children) {
      try {
        c.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} checks passed`);
    process.exit(failed ? 1 : 0);
  });
