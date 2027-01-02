'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createObsInstaller, hasObsKit, hasMusicObsKit } = require('../electron/obs-plugin-installer');
const { MUSIC_BYTES, createMusicBridgeHost, registerMusicBridgeIpc } = require('../electron/music-bridge-ipc');

const LOCALES = ['zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'zh-CN', 'es-ES'];

function writeFile(filePath, content = 'bin') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function writePluginTree(baseDir, pluginName, suffix = '') {
  const files = [
    `bin/64bit/${pluginName}.dll`,
    ...LOCALES.map(loc => `data/locale/${loc}.ini`),
  ];
  const hashes = [];
  for (const rel of files) {
    const full = path.join(baseDir, rel);
    const data = Buffer.from(`${pluginName}:${rel}:${suffix}`);
    writeFile(full, data);
    hashes.push(`${createHash('sha256').update(data).digest('hex')}  ${full}`);
  }
  return hashes;
}

test('obs-plugin-installer requires both vocal and music plugins when bundled and flags legacy vocal-only installs for update', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-music-installer-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const kit = path.join(tmp, 'kit');
  const programData = path.join(tmp, 'ProgramData');
  writeFile(path.join(kit, 'install-plugin.cmd'), '@echo off\n');
  writeFile(path.join(kit, 'install-plugin.ps1'), '# stub\n');
  writePluginTree(path.join(kit, 'obs-plugin', 'elitesand-vocal-bridge'), 'elitesand-vocal-bridge', 'v2');
  writePluginTree(path.join(kit, 'obs-plugin', 'elitesand-music-bridge'), 'elitesand-music-bridge', 'v2');

  assert.equal(hasObsKit(kit, fs.existsSync), true);
  assert.equal(hasMusicObsKit(kit, fs.existsSync), true);

  const env = { ProgramData: programData, SystemRoot: 'C:\\Windows' };
  const obs = createObsInstaller(kit, {
    env,
    run: async () => {
      for (const name of ['elitesand-vocal-bridge', 'elitesand-music-bridge']) {
        const dst = path.join(programData, 'obs-studio', 'plugins', name);
        const hashes = writePluginTree(dst, name, 'v2');
        const manifest = path.join(dst, 'data', 'install-manifest.txt');
        writeFile(manifest, ['# test manifest', ...hashes, `manifest  ${manifest}`].join('\n'));
      }
    },
  });

  // Neither installed yet -> absent
  assert.equal(await obs.state(), 'absent');

  // Legacy user with only vocal plugin installed -> different (prompts 1-click update)
  const vocalDst = path.join(programData, 'obs-studio', 'plugins', 'elitesand-vocal-bridge');
  const vocalHashes = writePluginTree(vocalDst, 'elitesand-vocal-bridge', 'v2');
  const vocalManifest = path.join(vocalDst, 'data', 'install-manifest.txt');
  writeFile(vocalManifest, ['# legacy', ...vocalHashes, `manifest  ${vocalManifest}`].join('\n'));
  assert.equal(await obs.state(), 'different');

  // One-click install puts both plugins in place -> installed
  assert.equal(await obs.install(), 'installed');
  assert.equal(await obs.state(), 'installed');
});

test('music-bridge-ipc enforces fixed commands, sender checks, PCM packet size/credit, and lifecycle cleanup', async () => {
  const sentPcm = [];
  let closedCount = 0;
  let clockMs = 1000;
  const statusEvents = [];

  class FakeProcess extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.ready = false;
    }
    async start() {
      this.ready = true;
      return { channel: this.opts.channel, sampleRate: 48000 };
    }
    async request(cmd) {
      if (cmd === 'music_status') {
        return { running: this.ready, obsConnected: true, sampleRate: 48000, obsRate: 48000, packets: sentPcm.length };
      }
      return {};
    }
    sendPcmBase64(b64) {
      sentPcm.push(b64);
      return true;
    }
    async close() {
      if (this.ready) {
        this.ready = false;
        closedCount++;
      }
    }
  }

  let latestProc = null;
  const host = createMusicBridgeHost({
    shellRoot: '/fake/root',
    platform: 'win32',
    exists: () => true,
    now: () => clockMs,
    makeInstaller: () => ({ state: async () => 'installed', install: async () => 'installed' }),
    createProcess: (opts) => { latestProc = new FakeProcess(opts); return latestProc; },
    onStatus: (st) => statusEvents.push(st),
  });

  // Unknown command rejected
  const bad = await host.invoke('exec_arbitrary');
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'bad_request');

  // Info works without spawning child process
  const info = await host.invoke('info');
  assert.equal(info.ok, true);
  assert.equal(info.result.available, true);
  assert.equal(info.result.pluginState, 'installed');
  assert.equal(info.result.running, false);
  assert.equal(host.active(), false);

  // Open starts bridge process on channel "music"
  const opened = await host.invoke('open');
  assert.equal(opened.ok, true);
  assert.equal(opened.result.channel, 'music');
  assert.equal(host.active(), true);

  // PCM rejects malformed sizes and accepts exact 1920-byte ArrayBuffer
  assert.equal(host.sendPcm(new ArrayBuffer(100)), false);
  assert.equal(host.sendPcm('not-a-buffer'), false);
  const validBuf = new ArrayBuffer(MUSIC_BYTES);
  assert.equal(host.sendPcm(validBuf), true);
  assert.equal(sentPcm.length, 1);
  assert.equal(sentPcm[0].length, 2560);

  // Burst credit protects child pipe against runaway renderer spam
  for (let i = 0; i < 20; i++) host.sendPcm(validBuf);
  assert.equal(sentPcm.length, 10);
  clockMs += 100;
  assert.equal(host.sendPcm(validBuf), true);

  // IPC sender boundary rejects untrusted frame and cleans up on navigation
  let handleCb = null;
  let pcmCb = null;
  const webContents = new EventEmitter();
  webContents.mainFrame = { url: 'http://127.0.0.1:3000/panel' };
  const fakeWindow = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false });
  let allowed = true;
  registerMusicBridgeIpc({
    ipcMain: {
      handle(ch, cb) { assert.equal(ch, 'elitesand:music-bridge'); handleCb = cb; },
      on(ch, cb) { assert.equal(ch, 'elitesand:music-bridge-pcm'); pcmCb = cb; },
    },
    window: fakeWindow,
    host,
    port: 3000,
    canAccess: () => allowed,
  });

  const denied = await handleCb({ sender: webContents, senderFrame: { url: 'https://evil.example/' } }, 'status');
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'forbidden');

  const okStatus = await handleCb({ sender: webContents, senderFrame: webContents.mainFrame }, 'status');
  assert.equal(okStatus.ok, true);
  assert.equal(okStatus.result.obsConnected, true);

  clockMs += 20;
  const before = sentPcm.length;
  pcmCb({ sender: webContents, senderFrame: { url: 'https://evil.example/' } }, validBuf);
  assert.equal(sentPcm.length, before);
  pcmCb({ sender: webContents, senderFrame: webContents.mainFrame }, validBuf);
  assert.equal(sentPcm.length, before + 1);

  // Main-frame navigation closes the music bridge process cleanly
  webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  await new Promise(r => setImmediate(r));
  assert.equal(closedCount, 1);
  assert.equal(host.active(), false);
  assert.ok(statusEvents.length >= 2);
});

test('preload ElitesandShell.musicBridge guards installPlugin with userActivation', async () => {
  const preloadSrc = fs.readFileSync(path.join(__dirname, '../electron/preload.js'), 'utf8');
  const calls = [];
  let active = false;
  let exposed = null;
  vm.runInNewContext(preloadSrc, {
    process: { platform: 'win32', isMainFrame: true },
    globalThis: { navigator: { userActivation: { get isActive() { return active; } } } },
    require: () => ({
      contextBridge: { exposeInMainWorld(k, v) { if (k === 'ElitesandShell') exposed = v; } },
      ipcRenderer: {
        invoke: (...a) => { calls.push(['invoke', ...a]); return Promise.resolve({ ok: true }); },
        send: (...a) => { calls.push(['send', ...a]); },
        on() {},
        removeListener() {},
      },
    }),
  });
  assert.ok(exposed?.musicBridge);
  const blocked = await exposed.musicBridge.installPlugin();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'forbidden');
  assert.equal(calls.length, 0);

  active = true;
  const ok = await exposed.musicBridge.installPlugin();
  assert.equal(ok.ok, true);
  assert.deepEqual(calls[0], ['invoke', 'elitesand:music-bridge', 'install_plugin']);
});

test('app-playback OBS Direct mode bypasses HTMLAudioElement, taps dualStreamGain via AudioWorklet, and fallback enables inaudible keep-alive', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../public/js/app-playback.js'), 'utf8').replace(/\r\n/g, '\n');
  const slice = (from, to) => {
    const s = src.indexOf(from);
    const e = src.indexOf(to, s + from.length);
    assert.ok(s >= 0 && e > s, `missing slice ${from}`);
    return src.slice(s, e);
  };

  const sentPcm = [];
  let bridgeOpens = 0;
  let bridgeCloses = 0;
  let audioPlays = 0;
  let workletModules = 0;
  let keepAliveStarts = 0;
  let keepAliveStops = 0;
  let createdWorklet = null;
  const outputs = [{ kind: 'audiooutput', deviceId: 'headphones', label: 'Headphones' },
                   { kind: 'audiooutput', deviceId: 'vbcable', label: 'CABLE Input' }];

  const makeNode = () => ({
    gain: { value: 1 },
    delayTime: { value: 0, setTargetAtTime() {} },
    outputs: new Set(),
    connect(to) { this.outputs.add(to); },
    disconnect(to) { if (to) this.outputs.delete(to); else this.outputs.clear(); },
  });

  const stCtx = {
    sinkId: '',
    state: 'running',
    sampleRate: 48000,
    currentTime: 0,
    destination: makeNode(),
    audioWorklet: { addModule: async () => { workletModules++; } },
    setSinkId: async function (id) { this.sinkId = id; },
    resume: async () => {},
    createGain: makeNode,
    createDelay: makeNode,
    createMediaStreamDestination: () => ({ stream: { getTracks: () => [] } }),
    createBuffer: (ch, len) => {
      const data = Array.from({ length: ch }, () => new Float32Array(len));
      return { getChannelData: i => data[i], _data: data };
    },
    createBufferSource: () => ({
      buffer: null,
      loop: false,
      connect() {},
      disconnect() {},
      start() { keepAliveStarts++; },
      stop() { keepAliveStops++; },
    }),
  };

  class FakeWorkletNode {
    constructor(ctx, name) {
      this.ctx = ctx;
      this.name = name;
      this.port = {
        onmessage: null,
        postMessage(m) { this.lastMsg = m; },
        close() { this.closed = true; },
      };
      createdWorklet = this;
    }
    connect() {}
    disconnect() {}
  }

  const fakeAudioEl = {
    sinkId: '',
    paused: true,
    srcObject: null,
    addEventListener() {},
    pause() { this.paused = true; },
    async setSinkId(id) { this.sinkId = id; },
    async play() { this.paused = false; audioPlays++; },
  };

  const sandbox = {
    stCtx,
    stGain: makeNode(),
    vocalsDelay: null,
    stInitChain: () => true,
    dualStreamDelay: null,
    dualHeadphoneDelay: null,
    dualStreamGain: null,
    dualHeadphoneGain: null,
    dualStreamMediaDest: null,
    dualStreamAudioEl: null,
    dualMusicBridgeTap: null,
    dualMusicBridgeModules: new WeakMap(),
    dualStreamKeepAlive: null,
    dualRoutingWired: false,
    dualAudioModeEnabled: true,
    dualHeadphoneDeviceId: 'headphones',
    dualStreamDeviceId: 'obs-bridge:music',
    dualHeadphoneVolume: 1,
    dualStreamVolume: 1,
    dualSyncOffsetMs: 0,
    dualSinkGeneration: 0,
    dualSinkApplyChain: Promise.resolve(false),
    dualSinkReadyPromise: null,
    dualSinkPendingKey: '',
    dualSinkAppliedKey: '',
    desktopRouting: true,
    routeFailure: null,
    outputFault: null,
    lastDualSinkError: null,
    isPlaying: true,
    Audio: function () { return fakeAudioEl; },
    AudioWorkletNode: FakeWorkletNode,
    navigator: { mediaDevices: { enumerateDevices: async () => outputs } },
    rememberAudioOutputLabels() {},
    recordDualSinkError() {},
    reportOutputFault() {},
    notifyPracticePlayback() {},
    stopDualAudioClickTest() {},
    applyDualSyncOffset() {},
    globalThis: {
      ElitesandShell: {
        musicBridge: {
          open: async () => { bridgeOpens++; return { ok: true, result: { channel: 'music', sampleRate: 48000 } }; },
          close: async () => { bridgeCloses++; return { ok: true }; },
          sendPcm: (buf) => sentPcm.push(buf),
          onStatus: () => () => {},
        },
      },
    },
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox.globalThis;
  vm.createContext(sandbox);
  vm.runInContext(
    slice('  function distinctSinkIds()', '  const currentEntryUsesSingleOutput') +
    slice('  function ensureDualAudioRouting()', '  // 送給觀眾的歌聲因修音而變晚時'),
    sandbox,
  );
  // 1. OBS Direct mode: connects worklet, opens music bridge, does NOT touch <audio>.play()
  const okObs = await sandbox.ensureDualAudioReady();
  assert.equal(okObs, true);
  assert.equal(bridgeOpens, 1);
  assert.equal(workletModules, 1);
  assert.equal(audioPlays, 0);
  assert.equal(keepAliveStarts, 0);
  assert.equal(sandbox.currentSinksMatch(), true);
  assert.ok(createdWorklet && createdWorklet.name === 'exclusive-music');

  // PCM from worklet flows directly to musicBridge.sendPcm
  const sampleBuf = new ArrayBuffer(MUSIC_BYTES);
  createdWorklet.port.onmessage({ data: sampleBuf });
  assert.equal(sentPcm.length, 1);
  assert.equal(sentPcm[0], sampleBuf);

  // 2. Switching to regular VB-Cable device stops OBS bridge tap, starts -100 dB keep-alive, and plays <audio>
  sandbox.dualStreamDeviceId = 'vbcable';
  const okCable = await sandbox.applyDualDeviceSinks({ force: true });
  assert.equal(okCable, true);
  assert.equal(bridgeCloses, 1);
  assert.equal(audioPlays, 1);
  assert.equal(keepAliveStarts, 1);
  assert.equal(fakeAudioEl.sinkId, 'vbcable');

  // 3. Turning dual routing off cleans up keep-alive cleanly
  sandbox.wireDualRouting(false);
  assert.equal(keepAliveStops, 1);
});

test('all 6 locales define every OBS Direct Dual Audio i18n key', () => {
  const i18nSrc = fs.readFileSync(path.join(__dirname, '../public/js/i18n.js'), 'utf8');
  const keys = [
    'dualAudio.introMain',
    'dualAudio.introBold',
    'dualAudio.introTail',
    'dualAudio.obsDirectOption',
    'dualAudio.obsInstallPlugin',
    'dualAudio.obsUpdatePlugin',
    'dualAudio.obsRevealPlugin',
    'dualAudio.obsRefreshStatus',
    'dualAudio.obsUsageHint',
    'dualAudio.obsStatusNotInstalled',
    'dualAudio.obsStatusNeedsUpdate',
    'dualAudio.obsStatusPermission',
    'dualAudio.obsStatusConnected',
    'dualAudio.obsStatusWaitingObs',
    'dualAudio.obsStatusReady',
    'dualAudio.obsInstallSuccess',
    'dualAudio.obsInstallObsOpen',
    'dualAudio.obsInstallDenied',
    'dualAudio.obsInstallFailed',
    'help.dualAudio.obsWay',
  ];
  for (const key of keys) {
    const idx = i18nSrc.indexOf(`'${key}':`);
    assert.ok(idx > 0, `missing i18n key: ${key}`);
    const lineEnd = i18nSrc.indexOf('\n', idx);
    const line = i18nSrc.slice(idx, lineEnd);
    const arr = vm.runInNewContext(line.slice(line.indexOf('[')).replace(/,\s*$/, ''));
    assert.equal(Array.isArray(arr) && arr.length, 6, `${key} must have 6 locale entries`);
    for (const text of arr) {
      assert.ok(typeof text === 'string' && text.trim().length > 0, `${key} has empty translation`);
    }
  }
});

test('#dual-audio-obs-panel does not use .field-hint so Settings Slim keeps install button visible', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../public/css/panel.css'), 'utf8');
  const start = html.indexOf('id="dual-audio-obs-panel"');
  assert.ok(start > 0, 'missing #dual-audio-obs-panel in index.html');
  const openTagStart = html.lastIndexOf('<div', start);
  const nextField = html.indexOf('id="dual-audio-headphone-device"', start);
  assert.ok(openTagStart >= 0 && nextField > start);
  const panelBlock = html.slice(openTagStart, nextField);

  assert.doesNotMatch(panelBlock, /\bfield-hint\b/,
    '#dual-audio-obs-panel and its children must not use .field-hint (hidden by .sslim-cards > .card:not(.sslim-help-open) .field-hint)');
  assert.match(panelBlock, /id="dual-audio-obs-install"/);
  assert.match(panelBlock, /id="dual-audio-obs-reveal"/);
  assert.match(panelBlock, /id="dual-audio-obs-refresh"/);
  assert.match(css, /\.dual-audio-obs-panel\[hidden\]\s*\{\s*display:\s*none;/);
});

test('update notices (Cloudflare gate, GitHub checker, remote announcements) default to disabled', async () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8');
  assert.match(mainSrc, /ELITESAND_ENABLE_CLOUDFLARE_UPDATES\s*=\s*'0'/);
  assert.match(mainSrc, /ELITESAND_DISABLE_UPDATE_CHECK\s*=\s*'1'/);
  assert.match(mainSrc, /ELITESAND_DISABLE_ANNOUNCEMENTS\s*=\s*'1'/);

  const cfg = require('../server/utils/load-config');
  assert.equal(cfg.updateCheckRepo, '');
  assert.equal(cfg.announcementUrl, '');

  const { checkForUpdate } = require('../server/services/update-checker');
  const prev = process.env.ELITESAND_DISABLE_UPDATE_CHECK;
  try {
    process.env.ELITESAND_DISABLE_UPDATE_CHECK = '1';
    const res = await checkForUpdate({ force: true });
    assert.equal(res.enabled, false);
    assert.equal(res.hasUpdate, false);
  } finally {
    if (prev === undefined) delete process.env.ELITESAND_DISABLE_UPDATE_CHECK;
    else process.env.ELITESAND_DISABLE_UPDATE_CHECK = prev;
  }
});

test('Windows PowerShell 5.1 installer scripts keep UTF-8 BOM and obs-plugin-installer uses Bypass', () => {
  const scripts = [
    '../native/audio-engine/obs-bridge/windows/install-plugin.ps1',
    '../native/audio-engine/obs-bridge/windows/uninstall-plugin.ps1',
    '../native/audio-engine/obs-bridge/windows/build-windows.ps1',
    '../tools/build-installer.ps1',
  ];
  for (const rel of scripts) {
    const buf = fs.readFileSync(path.join(__dirname, rel));
    assert.ok(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf,
      `${rel} must begin with UTF-8 BOM (EF BB BF) so Windows PowerShell 5.1 does not misparse CJK strings as ANSI quotes`);
  }
  const installerSrc = fs.readFileSync(path.join(__dirname, '../electron/obs-plugin-installer.js'), 'utf8');
  assert.match(installerSrc, /'-ExecutionPolicy',\s*'Bypass'/);
});



