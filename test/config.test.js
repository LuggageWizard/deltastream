'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore, maskSecret, listSecrets } = require('../src/config');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'deltastream-test-'));
}

test('defaults load when no config file exists', () => {
  const store = new ConfigStore(tmpDir());
  const c = store.get();
  assert.equal(c.web.port, 3939);
  assert.equal(c.ingest.port, 1935);
  assert.equal(c.destinations.youtube.server, 'rtmps://a.rtmps.youtube.com:443/live2');
  assert.equal(c.destinations.twitch.server, 'rtmps://live.twitch.tv:443/app');
  assert.equal(c.destinations.kick.server, '', 'Kick ingest must not be hardcoded');
});

test('save then load round-trips (folder with spaces)', () => {
  const dir = path.join(tmpDir(), 'My Folder With Spaces');
  const a = new ConfigStore(dir);
  a.update({ destinations: { twitch: { enabled: true, key: 'live_123_abcDEF' } }, chat: { twitch: { channel: 'luggagewizard' } } });
  const b = new ConfigStore(dir);
  assert.equal(b.get().destinations.twitch.enabled, true);
  assert.equal(b.get().destinations.twitch.key, 'live_123_abcDEF');
  assert.equal(b.get().chat.twitch.channel, 'luggagewizard');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(b.file).mode & 0o777, 0o600, 'config file is private to the user');
  }
});

test('unknown fields and bad types are ignored; corrupt file falls back to defaults', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ evil: 1, web: { port: 'abc' }, destinations: { kick: { enabled: 'yes' } } }));
  const s = new ConfigStore(dir);
  assert.equal(s.get().evil, undefined);
  assert.equal(s.get().web.port, 3939);
  assert.equal(s.get().destinations.kick.enabled, true);
  fs.writeFileSync(path.join(dir, 'config.json'), '{ not json');
  const warn = console.warn;
  let warned = '';
  console.warn = (m) => (warned += m);
  const s2 = new ConfigStore(dir);
  console.warn = warn;
  assert.equal(s2.get().web.port, 3939);
  assert.match(warned, /Could not read/);
});

test('maskSecret hides all but the last 4 characters', () => {
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret('short'), '••••');
  assert.equal(maskSecret('abcdefghijkl1234'), '••••1234');
});

test('masked() never contains a full secret', () => {
  const store = new ConfigStore(tmpDir());
  const secrets = { yt: 'yyyy-zzzz-1111-2222-3333', tw: 'live_99999_SECRETsecret', kk: 'sk_us-west-2_ABCDEFGH', api: 'AIzaSyFAKEFAKEFAKE1234' };
  store.update({
    destinations: { youtube: { key: secrets.yt }, twitch: { key: secrets.tw }, kick: { key: secrets.kk } },
    chat: { youtube: { apiKey: secrets.api } },
  });
  const json = JSON.stringify(store.masked());
  for (const s of Object.values(secrets)) assert.ok(!json.includes(s), `leaked ${s}`);
  const m = store.masked();
  assert.equal(m.destinations.twitch.key, '••••cret');
  assert.equal(m.destinations.twitch.keySet, true);
  assert.equal(m.destinations.kick.keySet, true);
  assert.deepEqual(new Set(listSecrets(store.get())), new Set(Object.values(secrets)));
});

test('update: empty or masked key keeps the saved key, null removes it', () => {
  const store = new ConfigStore(tmpDir());
  store.update({ destinations: { youtube: { key: 'original-key-value' } } });
  store.update({ destinations: { youtube: { key: '' } } });
  assert.equal(store.get().destinations.youtube.key, 'original-key-value');
  store.update({ destinations: { youtube: { key: '••••alue', enabled: true } } });
  assert.equal(store.get().destinations.youtube.key, 'original-key-value');
  assert.equal(store.get().destinations.youtube.enabled, true);
  store.update({ chat: { twitch: { channel: 'x' } } }); // patch without destinations
  assert.equal(store.get().destinations.youtube.key, 'original-key-value');
  store.update({ destinations: { youtube: { key: null } } });
  assert.equal(store.get().destinations.youtube.key, '');
});
