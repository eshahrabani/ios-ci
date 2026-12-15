'use strict';
// The session controller: dispatch, poll, ready detection, Git bootstrap, auto-copy.
// It owns all state and pushes snapshots; it never imports Electron.

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Backend, DEFAULT_EXCLUDES, UPLOAD_NAME, humanBytes } = require('./backend');
const { DeviceSupportCache } = require('./device-support');
const { detectPhone } = require('./phone');
const { estimate } = require('./progress');
const { runChecks, resolveIdentity, autoFix, saveSecret } = require('./setup');
const { ARCHES, sanitizeSettings } = require('./settings');

const POLL_MS = 2000;
const NAME_SAFE = /[^A-Za-z0-9._-]+/g;
const APPLE_KEY_ID = /^[A-Za-z0-9]{10}$/;
const APPLE_ISSUER_ID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

function utcNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function idleUpload() {
  return {
    state: 'idle', sent: 0, total: 0, percent: 0, message: '', path: '',
  };
}

function idleGit() {
  return {
    state: 'pending', message: '', name: '', email: '', host: '', login: '', hosts: [],
  };
}

function idlePhone() {
  return {
    present: false, udid: '', name: '', state: 'none', message: '',
  };
}

function idleDeviceSupport() {
  return {
    state: 'idle', name: '', message: '', sent: 0, total: 0, percent: 0,
  };
}

function idleAppleSetup() {
  return { state: 'idle', message: '' };
}

function copyNameFor(directory, name) {
  const explicit = (name || '').trim();
  if (explicit) return explicit;
  return path.basename(directory || '').replace(NAME_SAFE, '-').slice(0, 64);
}

/** Hosts named by the remotes of the folder the user chose to copy. */
function remoteGitHosts(directory) {
  const hosts = new Set();
  if (!directory) return [];
  try {
    const config = fs.readFileSync(path.join(directory, '.git', 'config'), 'utf8');
    for (const match of config.matchAll(/^\s*url\s*=\s*(.+?)\s*$/gmi)) {
      let value = match[1];
      const scp = /^(?:([^/@]+)@)?([^/:\s]+):(.+)$/.exec(value);
      if (scp && !value.includes('://')) {
        value = `ssh://${scp[1] ? `${scp[1]}@` : ''}${scp[2]}/${scp[3]}`;
      }
      try {
        const url = new URL(value);
        if (url.protocol === 'https:' || url.protocol === 'ssh:') {
          hosts.add(url.hostname.toLowerCase());
        }
      } catch {
        // Not a URL; ignore.
      }
    }
  } catch {
    // No .git/config, or it is unreadable.
  }
  return [...hosts];
}

/** Xcode, an installed (not necessarily booted) simulator, Node and Yarn 4. */
function toolchainReady(tools = {}) {
  return Boolean(tools.xcode && tools.ios_runtime && tools.simulator_udid
    && tools.node && /^4\./.test(tools.yarn || ''));
}

function desktopOk(health) {
  return Boolean(health
    && health.alive === true
    && Number(health.frames) > 0
    && Number(health.width) > 0
    && Number(health.height) > 0
    && health.input_ok === true);
}

/** A phase that follows the live desktop, not a possibly stale workflow step. */
function desktopPhase({ light, live, toolchainOk, gitState }) {
  if (!live) return '';
  if (light === 'ready') return 'Desktop ready';
  if (gitState === 'failed') return 'Desktop available · Git credentials failed';
  if (gitState === 'configuring') return 'Configuring Git credentials';
  if (!toolchainOk) return 'Desktop available · finishing setup';
  return 'Desktop available';
}

class SessionController {
  constructor({
    store, version = '', onState = () => {}, onSetupLog = () => {},
    onAuthCode = () => {}, onOpenDesktop = () => {}, openExternal = () => {},
  }) {
    this.store = store;
    this.version = version;
    this.onState = onState;
    this.onSetupLog = onSetupLog;
    this.onAuthCode = onAuthCode;
    this.onOpenDesktop = onOpenDesktop;
    this.openExternal = openExternal;
    this.settings = store.load();
    this.backend = new Backend(this.settings.runnerRepo);
    this.setup = {
      checking: true,
      complete: false,
      checks: [],
      host: '',
      login: '',
      identity: null,
      needs: null,
      fixing: false,
    };
    this.checkCache = null;
    this.detail = null;
    this.ip = null;
    this.token = '';
    this.activeRunId = null;
    this.runs = [];
    this.runsError = '';
    this.polling = false;
    this.pollTimer = null;
    this.pendingCopy = null;
    this.autoCopied = false;
    this.phoneProcess = null;
    this.phoneError = '';
    this.phoneTail = '';
    this.phoneRetryAt = 0;
    this.phoneStatusPath = path.join(os.tmpdir(), `ios-ci-phone-${process.pid}.json`);
    this.configDir = path.dirname(
      store.file || path.join(os.homedir(), '.config', 'ios-ci', 'settings.json'),
    );
    this.deviceSupportCache = new DeviceSupportCache(
      path.join(this.configDir, 'device-support'));
    this.appleKeyFile = path.join(this.configDir, 'apple-api-key.p8');
    this.prep = { started: false, done: false };
    this.deviceSupportChecking = false;
    this.deviceSupportSaving = false;
    this.deviceSupportCheckAt = 0;
    this.deviceSupportSaved = new Set();
    this.session = this.emptySession(this.settings.minutes, this.settings.arch);
  }

  emptySession(minutes, arch = 'arm64') {
    return {
      runId: null,
      minutes,
      arch,
      url: '',
      light: 'idle',
      percent: 0,
      eta: null,
      phase: '',
      elapsed: 0,
      steps: [],
      health: null,
      tools: {},
      git: idleGit(),
      error: '',
      upload: idleUpload(),
      phone: idlePhone(),
      deviceSupport: idleDeviceSupport(),
      appleSetup: idleAppleSetup(),
    };
  }

  snapshot() {
    const sessions = [];
    for (const [key, entry] of Object.entries(this.settings.sessions || {})) {
      sessions.push({
        runId: Number(key),
        minutes: entry.minutes,
        startedAt: entry.startedAt,
        readyAt: entry.readyAt,
        url: entry.url,
      });
    }
    sessions.sort((a, b) => b.runId - a.runId);
    return {
      version: this.version,
      setup: { ...this.setup },
      settings: {
        runnerRepo: this.settings.runnerRepo,
        minutes: this.settings.minutes,
        arch: this.settings.arch,
        copyDir: this.settings.copyDir,
        copyName: this.settings.copyName,
        excludeDefaults: this.settings.excludeDefaults,
        gitName: this.settings.gitName,
        gitEmail: this.settings.gitEmail,
        appleKeyId: this.settings.appleKeyId || '',
        appleIssuerId: this.settings.appleIssuerId || '',
        appleKeyConfigured: this.appleKeyConfigured(),
      },
      session: {
        ...this.session,
        phone: { ...(this.session.phone || idlePhone()) },
        deviceSupport: { ...(this.session.deviceSupport || idleDeviceSupport()) },
        appleSetup: { ...(this.session.appleSetup || idleAppleSetup()) },
      },
      deviceSupportCache: this.deviceSupportCache.summary(),
      runs: this.runs,
      runsError: this.runsError,
      sessions,
    };
  }

  push() {
    this.onState(this.snapshot());
  }

  persist() {
    try {
      this.settings = this.store.save(this.settings);
    } catch (error) {
      console.error(`could not save settings: ${error.message}`);
    }
  }

  applyChecks(result) {
    this.checkCache = result;
    this.setup = {
      checking: false,
      complete: result.complete,
      checks: result.checks,
      host: result.host,
      login: result.login,
      identity: result.identity || null,
      needs: result.complete ? null : this.setup.needs,
      fixing: false,
    };
  }

  async init() {
    this.push();
    await this.checkSetup();
    const entry = this.settings.lastRunId
      ? this.settings.sessions[String(this.settings.lastRunId)]
      : null;
    if (entry && entry.token) {
      this.activeRunId = this.settings.lastRunId;
      this.token = entry.token;
      this.ip = null;
      this.autoCopied = Boolean(entry.readyAt);
      this.prep = { started: Boolean(entry.readyAt), done: Boolean(entry.readyAt) };
      this.session = {
        ...this.emptySession(entry.minutes || this.settings.minutes,
          entry.arch || this.settings.arch),
        runId: this.activeRunId,
        url: entry.url || '',
        light: entry.readyAt ? 'ready' : 'starting',
        phase: entry.readyAt ? 'Desktop ready' : 'Connecting to your Mac…',
        percent: entry.readyAt ? 100 : 0,
      };
      this.startPolling();
      this.poll();
      this.push();
    }
    await this.refreshRuns();
  }

  async checkSetup() {
    this.setup.checking = true;
    this.push();
    try {
      const result = await runChecks({
        runnerRepo: this.settings.runnerRepo,
        settings: this.settings,
      });
      this.applyChecks(result);
    } catch (error) {
      this.setup = {
        checking: false,
        complete: false,
        checks: [{
          id: 'checks', label: 'Setup checks', required: true, ok: false, detail: error.message,
        }],
        host: '',
        login: '',
        identity: null,
        needs: null,
        fixing: false,
      };
      this.checkCache = null;
    }
    this.push();
    return this.setup;
  }

  async autoFix(only) {
    this.setup.fixing = true;
    this.setup.needs = null;
    this.push();
    const emit = (item) => {
      if (item.code) this.onAuthCode({ code: item.code, url: item.url });
      if (item.text) this.onSetupLog({ text: item.text });
    };
    try {
      const result = await autoFix({
        runnerRepo: this.settings.runnerRepo,
        settings: this.settings,
        emit,
        openExternal: this.openExternal,
        only,
      });
      this.applyChecks(result);
      this.setup.needs = result.needs || null;
      this.setup.fixing = false;
    } catch (error) {
      this.setup.fixing = false;
      this.setup.needs = null;
      this.onSetupLog({ text: error.message });
    }
    this.push();
    return this.setup;
  }

  async fixCheck(id) {
    const setup = await this.autoFix(id);
    const row = (setup.checks || []).find((check) => check.id === id);
    return { ok: Boolean(row && row.ok), error: row && !row.ok ? setup.needs : undefined };
  }

  async saveSecret(value) {
    this.setup.fixing = true;
    this.push();
    try {
      const result = await saveSecret({ runnerRepo: this.settings.runnerRepo, value });
      this.applyChecks(result);
      this.setup.fixing = false;
      this.setup.needs = null;
      this.push();
      return { ok: true };
    } catch (error) {
      this.setup.fixing = false;
      this.push();
      return { ok: false, error: error.message };
    }
  }

  saveSettings(partial) {
    const previousRepo = this.settings.runnerRepo;
    this.settings = sanitizeSettings({ ...this.settings, ...partial });
    this.persist();
    if (this.settings.runnerRepo !== previousRepo) {
      this.backend = new Backend(this.settings.runnerRepo);
      this.checkCache = null;
      this.checkSetup();
    }
    this.push();
    return this.snapshot();
  }

  appleKeyConfigured() {
    return Boolean(APPLE_KEY_ID.test(this.settings.appleKeyId || '')
      && APPLE_ISSUER_ID.test(this.settings.appleIssuerId || '')
      && fs.existsSync(this.appleKeyFile));
  }

  /** Save an App Store Connect team API key in the app's private config folder. */
  saveAppleKey({ keyId, issuerId, filePath } = {}) {
    const cleanKey = String(keyId || '').trim();
    const cleanIssuer = String(issuerId || '').trim();
    const source = String(filePath || '').trim();
    if (!APPLE_KEY_ID.test(cleanKey)) {
      return { ok: false, error: 'Key ID must be the 10-character App Store Connect key ID' };
    }
    if (!APPLE_ISSUER_ID.test(cleanIssuer)) {
      return { ok: false, error: 'Issuer ID must be the App Store Connect issuer UUID' };
    }
    let contents = '';
    try {
      if (source) {
        const stat = fs.statSync(source);
        if (!stat.isFile() || stat.size > 16384) {
          return { ok: false, error: 'Choose a .p8 private key file under 16 KiB' };
        }
        contents = fs.readFileSync(source, 'utf8');
      } else if (fs.existsSync(this.appleKeyFile)
          && this.settings.appleKeyId === cleanKey) {
        contents = fs.readFileSync(this.appleKeyFile, 'utf8');
      } else {
        return { ok: false, error: 'Choose your AuthKey_XXXXXXXXXX.p8 file' };
      }
    } catch (error) {
      return { ok: false, error: `Could not read the .p8 key: ${error.message}` };
    }
    if (!contents.trimStart().startsWith('-----BEGIN PRIVATE KEY-----')
        || !contents.includes('-----END PRIVATE KEY-----')
        || contents.includes('\0')) {
      return { ok: false, error: 'That file is not an App Store Connect .p8 private key' };
    }
    try {
      fs.mkdirSync(path.dirname(this.appleKeyFile), { recursive: true, mode: 0o700 });
      const temporary = path.join(
        path.dirname(this.appleKeyFile),
        `.apple-key-${process.pid}-${Date.now()}.tmp`,
      );
      try {
        fs.writeFileSync(temporary, `${contents.trim()}\n`, { mode: 0o600 });
        fs.chmodSync(temporary, 0o600);
        fs.renameSync(temporary, this.appleKeyFile);
      } catch (error) {
        try {
          fs.unlinkSync(temporary);
        } catch {
          // Already gone.
        }
        throw error;
      }
    } catch (error) {
      return { ok: false, error: `Could not store the Apple key: ${error.message}` };
    }
    this.settings = sanitizeSettings({
      ...this.settings,
      appleKeyId: cleanKey,
      appleIssuerId: cleanIssuer,
    });
    this.persist();
    this.push();
    return { ok: true, state: this.snapshot() };
  }

  removeAppleKey() {
    try {
      fs.unlinkSync(this.appleKeyFile);
    } catch {
      // Already absent.
    }
    this.settings = sanitizeSettings({
      ...this.settings,
      appleKeyId: '',
      appleIssuerId: '',
    });
    this.persist();
    this.push();
    return { ok: true, state: this.snapshot() };
  }

  clearDeviceSupportCache() {
    this.deviceSupportCache.clear();
    this.push();
    return { ok: true, state: this.snapshot() };
  }

  prepMessage() {
    const deviceSupport = this.session.deviceSupport || idleDeviceSupport();
    const apple = this.session.appleSetup || idleAppleSetup();
    if (deviceSupport.state === 'restoring') {
      return deviceSupport.message || 'Restoring iPhone symbols';
    }
    if (apple.state === 'configuring') {
      return apple.message || 'Installing Apple signing key';
    }
    return '';
  }

  startPrep() {
    if (this.prep.started) return;
    this.prep.started = true;
    const tasks = [];
    const local = detectPhone();
    const cached = local.present ? this.deviceSupportCache.list() : [];
    if (cached.length) tasks.push(this.restoreDeviceSupport(cached));
    if (this.appleKeyConfigured()) tasks.push(this.uploadAppleKey());
    if (!tasks.length) {
      this.prep.done = true;
      return;
    }
    Promise.allSettled(tasks).then(() => {
      this.prep.done = true;
      if (this.activeRunId) this.poll();
      else this.push();
    });
  }

  async restoreDeviceSupport(entries) {
    try {
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        if (!this.activeRunId || !this.session.url) return;
        this.session.deviceSupport = {
          state: 'restoring',
          name: entry.name,
          message: `Restoring iPhone symbols (${index + 1}/${entries.length})`,
          sent: 0,
          total: 0,
          percent: 0,
        };
        this.push();
        let lastPush = 0;
        const result = await this.backend.uploadDeviceSupport(
          this.session.url,
          entry.path,
          entry.name,
          (sent, total) => {
            const percent = total ? Math.min(99, Math.floor((sent / total) * 100)) : 0;
            this.session.deviceSupport = {
              state: 'restoring',
              name: entry.name,
              message: `Restoring iPhone symbols (${index + 1}/${entries.length}) · ${humanBytes(sent)}`,
              sent,
              total,
              percent,
            };
            if (Date.now() - lastPush >= 200) {
              lastPush = Date.now();
              this.push();
            }
          },
        );
        this.session.deviceSupport = {
          state: 'done',
          name: entry.name,
          message: `Restored iPhone symbols · ${humanBytes(result.bytes || 0)}`,
          sent: result.bytes || 0,
          total: result.bytes || 0,
          percent: 100,
        };
        this.push();
      }
    } catch (error) {
      this.session.deviceSupport = {
        state: 'failed',
        name: '',
        message: `Symbols restore failed: ${error.message}`,
        sent: 0,
        total: 0,
        percent: 0,
      };
      this.push();
    }
  }

  async uploadAppleKey() {
    this.session.appleSetup = {
      state: 'configuring',
      message: 'Installing Apple signing key',
    };
    this.push();
    try {
      const privateKey = fs.readFileSync(this.appleKeyFile, 'utf8');
      const result = await this.backend.appleSetup(this.ip, this.token, {
        keyId: this.settings.appleKeyId,
        issuerId: this.settings.appleIssuerId,
        privateKey,
      });
      this.session.appleSetup = {
        state: 'done',
        message: `Apple signing key ${result.keyId} installed`,
      };
    } catch (error) {
      this.session.appleSetup = { state: 'failed', message: error.message };
    }
    this.push();
  }

  async cacheDeviceSupportIfReady() {
    if (this.deviceSupportChecking || this.deviceSupportSaving || !this.session.url) return;
    this.deviceSupportChecking = true;
    try {
      const status = await this.backend.deviceSupportStatus(this.session.url);
      const entries = Array.isArray(status.entries) ? status.entries : [];
      for (const entry of entries) {
        if (!entry || entry.ready !== true || !entry.name) continue;
        if (this.deviceSupportCache.has(entry.name)) continue;
        if (this.deviceSupportSaved.has(entry.name)) continue;
        if (!this.activeRunId || !this.session.url) return;
        let destination;
        try {
          destination = this.deviceSupportCache.fileFor(entry.name);
        } catch {
          continue;
        }
        this.deviceSupportSaving = true;
        this.session.deviceSupport = {
          state: 'saving',
          name: entry.name,
          message: 'Saving iPhone symbols for future sessions',
          sent: 0,
          total: 0,
          percent: 0,
        };
        this.push();
        let lastPush = 0;
        try {
          this.deviceSupportCache.ensure();
          const result = await this.backend.downloadDeviceSupport(
            this.session.url,
            entry.name,
            destination,
            (sent) => {
              this.session.deviceSupport = {
                state: 'saving',
                name: entry.name,
                message: `Saving iPhone symbols · ${humanBytes(sent)}`,
                sent,
                total: 0,
                percent: 0,
              };
              if (Date.now() - lastPush >= 250) {
                lastPush = Date.now();
                this.push();
              }
            },
          );
          this.deviceSupportSaved.add(entry.name);
          this.session.deviceSupport = {
            state: 'cached',
            name: entry.name,
            message: `iPhone symbols cached · ${humanBytes(result.sent || 0)}`,
            sent: result.sent || 0,
            total: result.sent || 0,
            percent: 100,
          };
        } catch (error) {
          this.deviceSupportCheckAt = Date.now() + 60_000;
          this.session.deviceSupport = {
            state: 'failed',
            name: entry.name,
            message: `Symbols cache failed: ${error.message}`,
            sent: 0,
            total: 0,
            percent: 0,
          };
        } finally {
          this.deviceSupportSaving = false;
          this.push();
        }
      }
    } catch {
      this.deviceSupportCheckAt = Date.now() + 30_000;
    } finally {
      this.deviceSupportChecking = false;
    }
  }

  // -- phone bridge -----------------------------------------------------------

  /** Stop any bridge process and remove its local status file. */
  stopPhoneBridge() {
    this.phoneError = '';
    this.phoneTail = '';
    this.phoneRetryAt = 0;
    const child = this.phoneProcess;
    this.phoneProcess = null;
    if (child) {
      child.__stopping = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Already gone.
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }, 2500);
      if (timer.unref) timer.unref();
    }
    try {
      fs.unlinkSync(this.phoneStatusPath);
    } catch {
      // Never created.
    }
  }

  /** Start the host-side USB NCM bridge once the remote desktop is reachable. */
  ensurePhoneBridge() {
    if (this.phoneProcess || !this.ip || !this.token) return;
    if (Date.now() < this.phoneRetryAt) return;
    const local = detectPhone();
    if (!local.present) return;
    const script = path.join(__dirname, '..', 'bin', 'phone-bridge.py');
    let child;
    try {
      child = spawn('python3', [
        script,
        '--host', this.ip,
        '--port', '6081',
        '--status-file', this.phoneStatusPath,
      ], {
        env: { ...process.env, IOS_CI_PHONE_TOKEN: this.token },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (error) {
      this.phoneError = error.message;
      this.phoneRetryAt = Date.now() + 5000;
      return;
    }
    this.phoneProcess = child;
    this.phoneError = '';
    this.phoneTail = '';
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        const lines = String(chunk).trim().split('\n').filter(Boolean);
        if (lines.length) this.phoneTail = lines[lines.length - 1].slice(-240);
      });
    }
    child.on('error', (error) => {
      if (this.phoneProcess !== child) return;
      this.phoneProcess = null;
      this.phoneError = error.message;
      this.phoneRetryAt = Date.now() + 5000;
    });
    child.on('exit', (code, signal) => {
      if (this.phoneProcess !== child) return;
      this.phoneProcess = null;
      if (child.__stopping) return;
      const tail = this.phoneTail ? `: ${this.phoneTail}` : '';
      this.phoneError = signal
        ? `iPhone bridge stopped (${signal})${tail}`
        : `iPhone bridge exited (${code})${tail}`;
      this.phoneRetryAt = Date.now() + 5000;
    });
  }

  /** Combine local USB presence with the VM's feth bridge and Xcode state. */
  refreshPhoneState(remotePhone) {
    const local = detectPhone();
    const phone = {
      present: local.present,
      udid: local.udid || '',
      name: local.name || '',
      state: 'none',
      message: '',
    };
    if (local.present) {
      const remoteConnected = Boolean(remotePhone && remotePhone.connected === true);
      if (this.session.light === 'ended' || !this.session.runId) {
        phone.state = 'waiting';
        phone.message = 'Starts with the next session';
      } else if (!this.session.url || this.session.light === 'starting') {
        phone.state = 'waiting';
        phone.message = 'Starts with the desktop';
      } else if (this.phoneError) {
        phone.state = 'error';
        phone.message = this.phoneError;
      } else if (remoteConnected) {
        phone.state = 'connected';
        phone.message = '';
      } else if (this.phoneProcess) {
        phone.state = 'starting';
        phone.message = 'connecting…';
      } else {
        phone.state = 'waiting';
        phone.message = 'waiting for bridge';
      }
    }
    this.session.phone = phone;
  }

  dispose() {
    this.stopPolling();
    this.stopPhoneBridge();
  }

  // -- dispatch and polling ---------------------------------------------------

  async start({ minutes, arch, copyDir, copyName, excludeDefaults } = {}) {
    const mins = Number(minutes);
    if (!Number.isInteger(mins) || mins < 1 || mins > 300) {
      return { ok: false, error: 'the session must be 1-300 whole minutes' };
    }
    const runnerArch = arch === undefined ? this.settings.arch : arch;
    if (!ARCHES.includes(runnerArch)) {
      return { ok: false, error: 'the VM must be arm64 or x64' };
    }
    const directory = typeof copyDir === 'string' ? copyDir.trim() : '';
    const name = copyNameFor(directory, copyName);
    if (directory) {
      if (name === '.' || name === '..' || !UPLOAD_NAME.test(name)) {
        return { ok: false, error: 'the copy name may only use letters, digits, dot, dash, underscore (1-64 characters)' };
      }
      let isDirectory = false;
      try {
        isDirectory = fs.statSync(directory).isDirectory();
      } catch {
        isDirectory = false;
      }
      if (!isDirectory) return { ok: false, error: `${directory} is not a directory` };
    }

    this.settings = sanitizeSettings({
      ...this.settings,
      minutes: mins,
      arch: runnerArch,
      copyDir: directory,
      copyName: name,
      excludeDefaults: excludeDefaults !== false,
    });
    this.persist();

    const checks = await runChecks({
      runnerRepo: this.settings.runnerRepo,
      settings: this.settings,
    });
    this.applyChecks(checks);
    this.push();
    if (!checks.complete) return { ok: false, needsSetup: true };

    this.stopPhoneBridge();
    this.token = crypto.randomBytes(32).toString('base64url');
    const hash = crypto.createHash('sha256').update(this.token).digest('hex');
    this.activeRunId = null;
    this.detail = null;
    this.ip = null;
    this.autoCopied = false;
    this.prep = { started: false, done: false };
    this.deviceSupportChecking = false;
    this.deviceSupportSaving = false;
    this.deviceSupportCheckAt = 0;
    this.deviceSupportSaved.clear();
    this.pendingCopy = directory && name
      ? { dir: directory, name, excludeDefaults: this.settings.excludeDefaults }
      : null;
    this.session = {
      ...this.emptySession(mins, runnerArch),
      light: 'starting',
      phase: 'Starting',
    };
    this.push();
    this.dispatchAndWatch(mins, hash, runnerArch);
    return { ok: true };
  }

  async dispatchAndWatch(minutes, hash, arch = 'arm64') {
    const token = this.token;
    try {
      const runId = await this.backend.dispatch(minutes, hash, arch);
      if (this.token !== token) return;         // superseded by another start
      this.activeRunId = runId;
      this.session.runId = runId;
      this.settings.sessions[String(runId)] = {
        token,
        minutes,
        arch,
        startedAt: utcNow(),
        readyAt: '',
        url: '',
      };
      this.settings.lastRunId = runId;
      this.persist();
      this.startPolling();
      this.push();
      this.poll();
    } catch (error) {
      this.session.light = 'idle';
      this.session.phase = '';
      this.session.error = error.message;
      this.push();
    }
  }

  startPolling() {
    this.stopPolling();
    this.pollTimer = setInterval(() => {
      this.poll();
    }, POLL_MS);
    if (this.pollTimer.unref) this.pollTimer.unref();
  }

  stopPolling() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  async poll() {
    const runId = this.activeRunId;
    if (!runId || this.polling) return;
    this.polling = true;
    try {
      const [runsResult, detailResult, ipResult] = await Promise.allSettled([
        this.backend.runs(20),
        this.backend.runDetail(runId),
        this.ip ? Promise.resolve(this.ip) : this.backend.tailnetPeer(runId),
      ]);
      if (this.activeRunId !== runId) return;

      if (runsResult.status === 'fulfilled') {
        this.runs = runsResult.value;
        this.runsError = '';
      } else {
        this.runsError = runsResult.reason.message;
      }
      if (detailResult.status === 'fulfilled') {
        this.detail = detailResult.value;
      }
      if (ipResult.status === 'fulfilled' && ipResult.value) this.ip = ipResult.value;

      if (this.detail && this.detail.status === 'completed') {
        this.finishSession(this.detail.conclusion);
        return;
      }

      let health = null;
      if (this.ip) health = await this.backend.probe(this.ip, this.token);
      if (this.activeRunId !== runId) return;
      if (health) {
        this.session.health = health;
        this.session.tools = health.tools || {};
      }
      const effective = health || this.session.health;
      const tools = this.session.tools || {};
      const gitState = this.session.git.state;
      const isDesktopOk = desktopOk(effective);
      const toolchainOk = toolchainReady(tools);
      const gitOk = tools.git_auth === true;

      if (this.ip) {
        this.session.url = `http://${this.ip}:6080/?t=${encodeURIComponent(this.token)}`;
      }

      if (isDesktopOk && toolchainOk && !this.prep.started
          && this.session.light !== 'ready') {
        this.startPrep();
      }
      const prepPending = this.prep.started && !this.prep.done;

      if (isDesktopOk && toolchainOk && !gitOk
          && gitState !== 'configuring' && gitState !== 'failed') {
        this.configureGit();
      }

      let light = 'starting';
      if (isDesktopOk && toolchainOk && gitOk && !prepPending) {
        light = 'ready';
      } else if (isDesktopOk && !prepPending
        && ((effective.input_checked && !effective.input_ok)
          || !toolchainOk || gitState === 'failed')) {
        light = 'amber';
      }

      const wasReady = this.session.light === 'ready';
      this.session.light = light;

      const result = estimate(this.detail || {}, { now: Date.now() / 1000, ready: light === 'ready' });
      this.session.percent = result.percent;
      this.session.eta = result.eta;
      this.session.phase = result.phase;
      this.session.elapsed = result.elapsed;
      this.session.steps = result.steps;
      const livePhase = desktopPhase({
        light,
        live: isDesktopOk,
        toolchainOk,
        gitState: this.session.git.state,
      });
      if (prepPending) {
        this.session.phase = this.prepMessage() || 'Preparing iPhone symbols';
      } else if (livePhase) {
        this.session.phase = livePhase;
      }
      if (light === 'ready') {
        this.session.percent = 100;
        this.session.eta = 0;
        this.session.phase = 'Desktop ready';
      }

      const entry = this.settings.sessions[String(runId)];
      if (entry && this.session.url) entry.url = this.session.url;

      if (light === 'ready' && !wasReady) {
        if (entry) {
          entry.readyAt = entry.readyAt || utcNow();
          entry.url = this.session.url;
        }
        const previous = this.session.git;
        const hosts = previous.hosts && previous.hosts.length
          ? previous.hosts
          : (Array.isArray(tools.git_hosts)
            ? tools.git_hosts.map((host) => ({ host }))
            : []);
        this.session.git = {
          state: 'configured',
          message: '',
          name: tools.git_name || previous.name || '',
          email: tools.git_email || previous.email || '',
          host: tools.git_host || previous.host || '',
          login: tools.git_login || previous.login || '',
          hosts,
        };
        this.persist();
        this.onOpenDesktop({ url: this.session.url });
        this.autoCopy();
      }
      if (light === 'ready' && this.session.url) this.ensurePhoneBridge();
      this.refreshPhoneState(effective && effective.phone);
      if (light === 'ready' && this.session.url && effective && effective.phone
          && effective.phone.connected === true) {
        const now = Date.now();
        if (!this.deviceSupportChecking && !this.deviceSupportSaving
            && now - this.deviceSupportCheckAt >= 8000) {
          this.deviceSupportCheckAt = now;
          this.cacheDeviceSupportIfReady();
        }
      }
      this.push();
    } catch (error) {
      this.session.error = error.message;
      this.push();
    } finally {
      this.polling = false;
    }
  }

  async gitCredentials(checks) {
    const ghHost = String(checks.host || this.setup.host || 'github.com').toLowerCase();
    const found = new Map();
    let ghLogin = checks.login || '';
    try {
      const token = await this.backend.ghToken(ghHost);
      if (token) {
        found.set(ghHost, { host: ghHost, username: 'x-access-token', token });
      }
    } catch {
      // Fall through to the local Git credential for the same host.
    }
    const candidates = new Set(['gitlab.com', ghHost]);
    for (const host of remoteGitHosts(this.settings.copyDir)) candidates.add(host);
    for (const host of candidates) {
      if (found.has(host)) continue;
      let credential = null;
      try {
        credential = await this.backend.gitCredential(host);
      } catch {
        credential = null;
      }
      if (credential) {
        found.set(host, {
          host,
          username: credential.username,
          token: credential.password,
        });
      }
    }
    if (!found.size) {
      throw new Error(
        'no local HTTPS Git credential was found for GitHub or GitLab; '
        + 'sign in or store one with git credential',
      );
    }
    return {
      credentials: [...found.values()],
      githubHost: found.has(ghHost) ? ghHost : '',
      login: ghLogin,
    };
  }

  async configureGit() {
    if (this.session.git.state === 'configuring') return;
    this.session.git = { ...this.session.git, state: 'configuring', message: '' };
    this.push();
    try {
      let checks = this.checkCache;
      if (!checks) {
        checks = await runChecks({ runnerRepo: this.settings.runnerRepo, settings: this.settings });
        this.applyChecks(checks);
      }
      const identity = checks.identity
        || await resolveIdentity({ settings: this.settings, backend: this.backend, host: checks.host });
      if (!identity.name || !identity.email) {
        throw new Error('the Git identity is incomplete; set it in Settings');
      }
      if (!this.ip) throw new Error('the desktop address is not known yet');
      const local = await this.gitCredentials(checks);
      const response = await this.backend.gitSetup(this.ip, this.token, {
        name: identity.name,
        email: identity.email,
        credentials: local.credentials,
        githubHost: local.githubHost,
      });
      const hosts = Array.isArray(response.hosts) ? response.hosts : [];
      const primary = hosts.find((entry) => entry.host === local.githubHost) || hosts[0] || {};
      this.session.git = {
        state: 'configured',
        message: '',
        name: response.name || identity.name,
        email: response.email || identity.email,
        host: response.host || primary.host || local.credentials[0].host,
        login: response.login || primary.login || local.login || '',
        hosts,
      };
      // Re-read /stats so the light reflects the server's new tool facts.
      this.session.health = null;
      this.push();
      this.poll();
    } catch (error) {
      this.session.git = {
        ...this.session.git,
        state: 'failed',
        message: error.message,
      };
      this.push();
    }
  }

  async retryGit() {
    if (this.session.git.state !== 'failed') return { ok: true };
    this.session.git = { ...this.session.git, state: 'pending', message: '' };
    this.push();
    await this.poll();
    return { ok: true };
  }

  finishSession(conclusion) {
    const runId = this.activeRunId;
    this.stopPolling();
    this.stopPhoneBridge();
    this.prep = { started: true, done: true };
    this.deviceSupportChecking = false;
    this.deviceSupportSaving = false;
    this.session.light = 'ended';
    this.session.phase = `Session ended — ${conclusion || 'cancelled'}`;
    this.session.eta = null;
    const entry = runId ? this.settings.sessions[String(runId)] : null;
    if (entry && this.session.url) entry.url = this.session.url;
    this.activeRunId = null;
    this.settings.lastRunId = null;
    const local = detectPhone();
    this.session.phone = {
      ...idlePhone(),
      present: local.present,
      udid: local.udid || '',
      name: local.name || '',
      state: local.present ? 'waiting' : 'none',
      message: local.present ? 'Starts with the next session' : '',
    };
    this.persist();
    this.push();
    this.refreshRuns();
  }

  async refresh() {
    await this.refreshRuns();
    await this.checkSetup();
    if (this.activeRunId) {
      await this.poll();
    } else {
      this.push();
    }
    return this.snapshot();
  }

  async refreshRuns() {
    try {
      this.runs = await this.backend.runs(20);
      this.runsError = '';
    } catch (error) {
      this.runsError = error.message;
    }
    this.push();
  }

  async cancel(runId) {
    const id = Number(runId);
    if (!Number.isInteger(id) || id <= 0) return { ok: false };
    try {
      await this.backend.cancel(id);
    } catch (error) {
      return { ok: false, error: error.message };
    }
    if (id === this.activeRunId) {
      await this.poll();
    } else {
      await this.refreshRuns();
    }
    return { ok: true };
  }

  // -- copy -------------------------------------------------------------------

  async copy({ src, name, excludeDefaults } = {}) {
    const directory = (src || this.settings.copyDir || '').trim();
    const target = copyNameFor(directory, name || this.settings.copyName);
    if (!this.session.url) {
      return { ok: false, error: 'the session is not ready yet' };
    }
    const excludes = excludeDefaults === false ? [] : DEFAULT_EXCLUDES;
    this.session.upload = {
      state: 'uploading', sent: 0, total: 0, percent: 0, message: '', path: '',
    };
    this.push();
    let lastPush = 0;
    try {
      const result = await this.backend.upload(
        this.session.url,
        directory,
        target,
        excludes,
        (sent, total) => {
          const now = Date.now();
          this.session.upload = {
            state: 'uploading',
            sent,
            total,
            percent: total ? Math.round((sent / total) * 100) : 0,
            message: `${humanBytes(sent)} of ${humanBytes(total)}`,
            path: '',
          };
          if (now - lastPush >= 120) {
            lastPush = now;
            this.push();
          }
        },
      );
      this.session.upload = {
        state: 'done',
        sent: result.sent || this.session.upload.total,
        total: result.sent || this.session.upload.total,
        percent: 100,
        message: `${result.files || result.count || 0} files · ${humanBytes(result.bytes || 0)}`,
        path: result.path || '',
      };
      this.push();
      return { ok: true, result };
    } catch (error) {
      this.session.upload = {
        state: 'failed',
        sent: this.session.upload.sent,
        total: this.session.upload.total,
        percent: this.session.upload.percent,
        message: error.message,
        path: '',
      };
      this.push();
      return { ok: false, error: error.message };
    }
  }

  autoCopy() {
    if (this.autoCopied || !this.pendingCopy) return;
    this.autoCopied = true;
    const pending = this.pendingCopy;
    this.copy({
      src: pending.dir,
      name: pending.name,
      excludeDefaults: pending.excludeDefaults,
    }).catch((error) => {
      this.session.upload = {
        ...this.session.upload, state: 'failed', message: error.message,
      };
      this.push();
    });
  }
}

module.exports = {
  SessionController, desktopOk, desktopPhase, toolchainReady, utcNow,
};
