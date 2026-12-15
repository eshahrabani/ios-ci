'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Backend } = require('../lib/backend');
const { DeviceSupportCache } = require('../lib/device-support');
const { SessionController } = require('../lib/session');
const { SettingsStore, defaults, sanitizeSettings } = require('../lib/settings');

const NAME = 'iPhone12,1 26.6.1 (23G83)';
const KEY_ID = 'ABCDE12345';
const ISSUER = '11111111-2222-3333-4444-555555555555';
const PEM = '-----BEGIN PRIVATE KEY-----\nMIIFAKE\n-----END PRIVATE KEY-----\n';

function temporaryDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ios-ci-symbols-'));
}

test('settings keep valid Apple key metadata and drop malformed values', () => {
  const valid = sanitizeSettings({ appleKeyId: KEY_ID, appleIssuerId: ISSUER });
  assert.equal(valid.appleKeyId, KEY_ID);
  assert.equal(valid.appleIssuerId, ISSUER);
  const invalid = sanitizeSettings({ appleKeyId: 'bad', appleIssuerId: 'not-a-uuid' });
  assert.equal(invalid.appleKeyId, '');
  assert.equal(invalid.appleIssuerId, '');
});

test('device support cache commits, reports, and clears archives', () => {
  const directory = temporaryDirectory();
  try {
    const cache = new DeviceSupportCache(directory);
    assert.deepEqual(cache.list(), []);
    const partial = path.join(directory, 'incoming.part');
    fs.writeFileSync(partial, 'archive-bytes');
    const entry = cache.commit(NAME, partial);
    assert.equal(entry.name, NAME);
    assert.equal(entry.bytes, 13);
    assert.equal(cache.has(NAME), true);
    assert.equal(cache.summary().count, 1);
    assert.equal(cache.summary().bytes, 13);
    assert.throws(() => cache.fileFor('../escape'), /invalid DeviceSupport/);
    cache.clear();
    assert.equal(cache.has(NAME), false);
    assert.equal(cache.summary().count, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('backend streams symbols both ways and posts Apple credentials', async () => {
  const directory = temporaryDirectory();
  const received = {};
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(request.url, 'http://localhost');
      if (request.method === 'GET' && url.pathname === '/device-support.tar.gz') {
        assert.equal(url.searchParams.get('name'), NAME);
        response.writeHead(200, { 'Content-Type': 'application/gzip' });
        response.end(Buffer.from('tar-bytes'));
      } else if (request.method === 'POST' && url.pathname === '/device-support') {
        received.symbols = body;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ path: '/tmp/restored', files: 1, bytes: body.length }));
      } else if (request.method === 'POST' && url.pathname === '/apple-setup') {
        received.apple = JSON.parse(body.toString('utf8'));
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ keyId: KEY_ID, issuerId: ISSUER }));
      } else if (request.method === 'GET' && url.pathname === '/device-support') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ entries: [{ name: NAME, ready: true, bytes: 9 }] }));
      } else {
        response.writeHead(404);
        response.end('no');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/?t=token`;
  const backend = new Backend('owner/repo');
  try {
    const status = await backend.deviceSupportStatus(url);
    assert.equal(status.entries[0].ready, true);

    const destination = path.join(directory, 'symbols.tar.gz');
    const downloaded = await backend.downloadDeviceSupport(url, NAME, destination);
    assert.equal(downloaded.sent, 9);
    assert.equal(fs.readFileSync(destination, 'utf8'), 'tar-bytes');

    const uploaded = await backend.uploadDeviceSupport(url, destination, NAME);
    assert.equal(uploaded.bytes, 9);
    assert.equal(received.symbols.toString('utf8'), 'tar-bytes');

    const apple = await backend.appleSetup('127.0.0.1', 'token', {
      keyId: KEY_ID, issuerId: ISSUER, privateKey: PEM, port,
    });
    assert.equal(apple.keyId, KEY_ID);
    assert.deepEqual(received.apple, {
      keyId: KEY_ID, issuerId: ISSUER, privateKey: PEM,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('session restores cached symbols and uploads Apple key before ready', async () => {
  const directory = temporaryDirectory();
  try {
    const store = new SettingsStore(path.join(directory, 'settings.json'));
    const settings = defaults();
    settings.appleKeyId = KEY_ID;
    settings.appleIssuerId = ISSUER;
    store.save(settings);
    fs.writeFileSync(path.join(directory, 'apple-api-key.p8'), PEM, { mode: 0o600 });
    const cache = new DeviceSupportCache(path.join(directory, 'device-support'));
    fs.mkdirSync(cache.directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'incoming'), 'cached-symbols');
    cache.commit(NAME, path.join(directory, 'incoming'));

    const controller = new SessionController({ store, version: 'test' });
    controller.activeRunId = 7;
    controller.session = {
      ...controller.emptySession(30),
      runId: 7,
      url: 'http://127.0.0.1:1/?t=token',
      light: 'starting',
    };
    controller.ip = '127.0.0.1';
    controller.token = 'token';
    const calls = { restore: 0, apple: 0 };
    controller.backend = {
      uploadDeviceSupport: async (_url, archive, name) => {
        calls.restore += 1;
        assert.equal(name, NAME);
        assert.equal(fs.readFileSync(archive, 'utf8'), 'cached-symbols');
        return { path: '/tmp/restored', files: 2, bytes: 100 };
      },
      appleSetup: async (_host, _token, request) => {
        calls.apple += 1;
        assert.equal(request.keyId, KEY_ID);
        assert.equal(request.issuerId, ISSUER);
        assert.equal(request.privateKey, `${PEM.trim()}\n`);
        return { keyId: KEY_ID, issuerId: ISSUER };
      },
      deviceSupportStatus: async () => ({
        entries: [{ name: NAME, ready: true, bytes: 100 }],
      }),
      downloadDeviceSupport: async (_url, name, destination) => {
        assert.ok(name === NAME || name.endsWith('24A1)'));
        fs.writeFileSync(destination, 'downloaded-symbols');
        return { sent: 18 };
      },
    };
    controller.startPrep();
    for (let index = 0; index < 50 && !controller.prep.done; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(controller.prep.done, true);
    assert.equal(calls.restore, 1);
    assert.equal(calls.apple, 1);
    assert.equal(controller.session.deviceSupport.state, 'done');
    assert.equal(controller.session.appleSetup.state, 'done');

    const later = 'iPhone12,1 26.7 (24A1)';
    controller.backend.deviceSupportStatus = async () => ({
      entries: [{ name: later, ready: true, bytes: 18 }],
    });
    await controller.cacheDeviceSupportIfReady();
    assert.equal(controller.deviceSupportCache.has(later), true);
    assert.equal(fs.readFileSync(controller.deviceSupportCache.fileFor(later), 'utf8'),
      'downloaded-symbols');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Apple key save validates the PEM and removes it cleanly', () => {
  const directory = temporaryDirectory();
  try {
    const store = new SettingsStore(path.join(directory, 'settings.json'));
    const controller = new SessionController({ store, version: 'test' });
    const source = path.join(directory, 'AuthKey_ABCDE12345.p8');
    fs.writeFileSync(source, PEM);
    const bad = controller.saveAppleKey({
      keyId: 'short', issuerId: ISSUER, filePath: source,
    });
    assert.equal(bad.ok, false);
    const saved = controller.saveAppleKey({
      keyId: KEY_ID, issuerId: ISSUER, filePath: source,
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.state.settings.appleKeyConfigured, true);
    assert.equal(fs.existsSync(controller.appleKeyFile), true);
    assert.equal(fs.statSync(controller.appleKeyFile).mode & 0o777, 0o600);
    const removed = controller.removeAppleKey();
    assert.equal(removed.ok, true);
    assert.equal(removed.state.settings.appleKeyConfigured, false);
    assert.equal(fs.existsSync(controller.appleKeyFile), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
