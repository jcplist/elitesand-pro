'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { types } = require('node:util');
const { isPanelUrl } = require('./ai-storage-ipc');
const { createObsInstaller, hasMusicObsKit } = require('./obs-plugin-installer');

const MUSIC_BYTES = 480 * 2 * 2; // 10 ms stereo s16le @ 48 kHz
const MAX_BURST_PACKETS = 10;
const ALLOWED_CMDS = new Set(['info', 'install_plugin', 'reveal_plugin', 'open', 'close', 'status']);

function fail(code, message = code) {
  return { ok: false, error: { code, message } };
}

class MusicBridgeProcess extends EventEmitter {
  constructor({ enginePath, channel = 'music', sampleRate = 48000, spawnImpl = spawn, helloTimeoutMs = 5000, requestTimeoutMs = 5000 }) {
    super();
    this.enginePath = enginePath;
    this.channel = channel;
    this.sampleRate = sampleRate;
    this.spawnImpl = spawnImpl;
    this.helloTimeoutMs = helloTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.child = null;
    this.ready = false;
    this.closing = false;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.lastStatus = null;
    this.helloInfo = null;
  }

  start() {
    if (this.child) return Promise.resolve(this.helloInfo);
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(val);
      };
      const timer = setTimeout(() => {
        this.forceKill();
        done(Object.assign(new Error('music bridge hello timed out'), { code: 'hello_timeout' }));
      }, this.helloTimeoutMs);
      timer.unref?.();

      const args = ['--music-bridge', '--bridge-channel', this.channel, '--bridge-rate', String(this.sampleRate)];
      let child;
      try {
        child = this.spawnImpl(this.enginePath, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        done(Object.assign(new Error(err?.message || 'spawn failed'), { code: 'spawn_failed' }));
        return;
      }
      this.child = child;
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => {
        this.buf += chunk;
        let idx;
        while ((idx = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.type === 'event') {
            if (msg.event === 'hello') {
              this.ready = true;
              this.helloInfo = {
                channel: msg.channel || this.channel,
                sampleRate: Number(msg.sampleRate) || this.sampleRate,
              };
              done(null, this.helloInfo);
              this.emit('hello', this.helloInfo);
            } else if (msg.event === 'fatal') {
              const code = msg.reason || 'fatal';
              const err = Object.assign(new Error(msg.message || code), { code });
              done(err);
              this.emit('fatal', { code, message: msg.message || code });
            } else if (msg.event === 'music_status' && msg.status) {
              this.lastStatus = msg.status;
              this.emit('status', msg.status);
            }
          } else if (msg.type === 'res' && msg.id !== undefined) {
            const p = this.pending.get(msg.id);
            if (!p) continue;
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.ok) p.resolve(msg.result || {});
            else p.reject(Object.assign(new Error(msg.error?.message || 'engine_error'), { code: msg.error?.code || 'engine_error' }));
          }
        }
      });
      child.stderr?.on('data', () => { /* drain stderr so child never blocks */ });
      child.on('error', (err) => {
        this.ready = false;
        done(Object.assign(new Error(err?.message || 'spawn error'), { code: 'spawn_failed' }));
      });
      child.on('exit', (code, signal) => {
        const wasReady = this.ready;
        this.ready = false;
        this.child = null;
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(Object.assign(new Error('music bridge exited'), { code: 'engine_exited' }));
        }
        this.pending.clear();
        if (!settled) {
          done(Object.assign(new Error(`music bridge exited (${code ?? signal})`), { code: 'engine_exited' }));
        }
        this.emit('exit', { code, signal, wasReady, expected: this.closing });
      });
    });
  }

  request(cmd, extra = {}) {
    if (!this.ready || !this.child?.stdin?.writable) {
      return Promise.reject(Object.assign(new Error('music bridge not running'), { code: 'not_running' }));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`music bridge ${cmd} timed out`), { code: 'timeout' }));
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(JSON.stringify({ v: 1, id, cmd, ...extra }) + '\n');
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(Object.assign(new Error(err?.message || 'write failed'), { code: 'write_failed' }));
      }
    });
  }

  sendPcmBase64(b64) {
    if (!this.ready || !this.child?.stdin?.writable || this.child.stdin.writableNeedDrain) return false;
    try {
      this.child.stdin.write(`{"v":1,"cmd":"music_pcm","pcm":"${b64}"}\n`);
      return true;
    } catch {
      return false;
    }
  }

  forceKill() {
    if (!this.child) return;
    try { this.child.stdin?.end(); } catch { /* ignore */ }
    try { this.child.kill(); } catch { /* ignore */ }
  }

  async close() {
    this.closing = true;
    const child = this.child;
    if (!child) return;
    const exited = new Promise((resolve) => {
      if (!this.child) return resolve();
      child.once('exit', () => resolve());
    });
    try {
      if (this.ready && child.stdin?.writable) {
        await Promise.race([
          this.request('shutdown').catch(() => {}),
          new Promise((r) => setTimeout(r, 800)),
        ]);
      }
    } catch { /* ignore */ }
    try { child.stdin?.end(); } catch { /* ignore */ }
    const killTimer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
    }, 600);
    killTimer.unref?.();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1200))]);
    clearTimeout(killTimer);
    this.ready = false;
    this.child = null;
  }
}

function createMusicBridgeHost({
  shellRoot,
  resourcesPath,
  packagedResourceIntegrity,
  platform = process.platform,
  channel = 'music',
  exists = fs.existsSync,
  now = () => performance.now(),
  reveal = (file) => require('electron').shell.showItemInFolder(file),
  makeInstaller = createObsInstaller,
  createProcess = (options) => new MusicBridgeProcess(options),
  onStatus = () => {},
} = {}) {
  const engineDir = resourcesPath
    ? path.join(resourcesPath, 'tools', 'vocal')
    : path.join(shellRoot, 'native', 'audio-engine', 'bin');
  const enginePath = path.join(engineDir, platform === 'win32' ? 'elitesand-vocal-engine.exe' : 'elitesand-vocal-engine');
  const kit = resourcesPath
    ? path.join(engineDir, 'obs')
    : path.join(shellRoot, 'native', 'audio-engine', 'obs-bridge', 'windows', 'out');
  const installerCmd = path.join(kit, 'install-plugin.cmd');
  const obs = makeInstaller(kit);

  const bundled = (file) => (!resourcesPath ||
    Object.hasOwn(packagedResourceIntegrity?.files || {}, path.relative(resourcesPath, file).split(path.sep).join('/'))) && exists(file);
  const supported = platform === 'win32';
  const hasEngine = () => bundled(enginePath);
  const hasInstaller = () => supported && hasMusicObsKit(kit, bundled);

  let proc = null;
  let queue = Promise.resolve();
  let generation = 0;
  let pcmCredit = MAX_BURST_PACKETS;
  let lastPcmMs = 0;
  let lastStatus = null;

  function emitStatus(extra = {}) {
    try {
      onStatus({
        running: Boolean(proc?.ready),
        channel,
        ...(lastStatus || {}),
        ...extra,
      });
    } catch { /* ignore */ }
  }

  async function releaseProc() {
    const old = proc;
    proc = null;
    lastStatus = null;
    if (old) await old.close();
    emitStatus({ running: false, obsConnected: false });
  }

  async function execute(cmd) {
    if (cmd === 'info') {
      const installer = hasInstaller();
      const engine = hasEngine();
      const pluginState = installer ? await obs.state().catch(() => 'unavailable') : 'missing';
      let status = lastStatus;
      if (proc?.ready) {
        try {
          status = await proc.request('music_status');
          lastStatus = status;
        } catch { /* keep cached */ }
      }
      return {
        ok: true,
        result: {
          supported,
          available: supported && engine && installer,
          engine,
          installer,
          channel,
          pluginState,
          running: Boolean(proc?.ready),
          status: status || { running: false, obsConnected: false, channel },
        },
      };
    }
    if (cmd === 'reveal_plugin') {
      if (!hasInstaller()) return fail('plugin_missing', '找不到 Windows 版聲嶼 OBS 外掛安裝檔。');
      reveal(installerCmd);
      return { ok: true, result: {} };
    }
    if (cmd === 'open') {
      if (!supported) return fail('unsupported', '目前僅支援 Windows 桌面版');
      if (!hasEngine()) return fail('engine_missing', '找不到音訊橋接引擎');
      if (!proc?.ready) {
        await releaseProc();
        const instance = createProcess({ enginePath, channel, sampleRate: 48000 });
        instance.on('status', (st) => {
          if (proc !== instance) return;
          lastStatus = st;
          emitStatus(st);
        });
        instance.on('exit', ({ expected }) => {
          if (proc !== instance) return;
          proc = null;
          lastStatus = null;
          emitStatus({ running: false, obsConnected: false, unexpectedExit: !expected });
        });
        try {
          await instance.start();
        } catch (err) {
          await instance.close().catch(() => {});
          return fail(err?.code || 'engine_error', err?.message || '無法啟動 OBS 伴奏橋接');
        }
        proc = instance;
        pcmCredit = MAX_BURST_PACKETS;
        lastPcmMs = now();
      }
      let status = lastStatus;
      try {
        status = await proc.request('music_status');
        lastStatus = status;
      } catch { /* ignore */ }
      emitStatus(status || {});
      return { ok: true, result: { channel, sampleRate: status?.sampleRate || 48000, status: status || {} } };
    }
    if (cmd === 'close') {
      await releaseProc();
      return { ok: true, result: {} };
    }
    if (cmd === 'status') {
      if (!proc?.ready) {
        return { ok: true, result: { running: false, obsConnected: false, channel } };
      }
      try {
        const status = await proc.request('music_status');
        lastStatus = status;
        return { ok: true, result: status };
      } catch (err) {
        return fail(err?.code || 'engine_error', err?.message || '無法讀取伴奏橋接狀態');
      }
    }
    return fail('bad_request', '無效的伴奏橋接指令');
  }

  function invoke(cmd) {
    if (!ALLOWED_CMDS.has(cmd)) return Promise.resolve(fail('bad_request', '無效的伴奏橋接指令'));
    if (cmd === 'install_plugin') {
      if (!hasInstaller()) return Promise.resolve(fail('plugin_missing', '此版本未附 OBS 外掛安裝檔。'));
      return obs.install().then((pluginState) => ({ ok: true, result: { pluginState } }));
    }
    if (cmd === 'close') generation++;
    const epoch = generation;
    queue = queue.then(async () => {
      if (epoch !== generation && cmd !== 'close') return fail('cancelled');
      const reply = await execute(cmd);
      if (epoch !== generation && cmd !== 'close') return fail('cancelled');
      return reply;
    });
    return queue;
  }

  function sendPcm(pcm) {
    if (!proc?.ready) return false;
    const isValidBuffer = (types.isArrayBuffer(pcm) || (types.isUint8Array(pcm) && types.isArrayBuffer(pcm.buffer)))
      && pcm.byteLength === MUSIC_BYTES;
    if (!isValidBuffer) return false;
    const t = now();
    pcmCredit = Math.min(MAX_BURST_PACKETS, pcmCredit + (t - lastPcmMs) / 9);
    lastPcmMs = t;
    if (pcmCredit < 1) return false;
    const buf = types.isArrayBuffer(pcm) ? Buffer.from(pcm) : Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    if (!proc.sendPcmBase64(buf.toString('base64'))) return false;
    pcmCredit--;
    return true;
  }

  return {
    invoke,
    sendPcm,
    close: () => invoke('close'),
    active: () => Boolean(proc),
  };
}

function registerMusicBridgeIpc({ ipcMain, window, host, port, canAccess }) {
  const isTrustedEvent = (event) => canAccess()
    && !window.isDestroyed?.()
    && event?.sender === window.webContents
    && event.senderFrame
    && event.senderFrame === window.webContents.mainFrame
    && isPanelUrl(event.senderFrame.url, port);

  ipcMain.handle('elitesand:music-bridge', (event, cmd) => {
    if (!isTrustedEvent(event)) return fail('forbidden');
    return host.invoke(cmd);
  });

  ipcMain.on('elitesand:music-bridge-pcm', (event, pcm) => {
    if (!isTrustedEvent(event)) return;
    host.sendPcm(pcm);
  });

  const stop = () => { if (host.active()) void host.close(); };
  window.webContents.on('render-process-gone', stop);
  window.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) stop();
  });
  window.on('closed', stop);
}

module.exports = {
  MUSIC_BYTES,
  MusicBridgeProcess,
  createMusicBridgeHost,
  registerMusicBridgeIpc,
};
