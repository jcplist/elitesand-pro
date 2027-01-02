'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const vocalPlugin = 'elitesand-vocal-bridge';
const musicPlugin = 'elitesand-music-bridge';
const locales = Object.freeze(['zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'zh-CN', 'es-ES']);

function pluginFiles(name) {
  return Object.freeze([
    'bin/64bit/' + name + '.dll',
    ...locales.map(locale => 'data/locale/' + locale + '.ini'),
  ]);
}

const filesByPlugin = Object.freeze({
  [vocalPlugin]: pluginFiles(vocalPlugin),
  [musicPlugin]: pluginFiles(musicPlugin),
});

// Require the same files before offering installation and when checking the manifest.
function hasObsKit(kit, exists) {
  return exists(path.join(kit, 'install-plugin.cmd')) && exists(path.join(kit, 'install-plugin.ps1')) &&
    filesByPlugin[vocalPlugin].every(file => exists(path.join(kit, 'obs-plugin', vocalPlugin, file)));
}

function hasMusicObsKit(kit, exists) {
  return exists(path.join(kit, 'install-plugin.cmd')) && exists(path.join(kit, 'install-plugin.ps1')) &&
    filesByPlugin[musicPlugin].every(file => exists(path.join(kit, 'obs-plugin', musicPlugin, file)));
}

// The renderer never supplies a location, command line or environment.
function createObsInstaller(kit, { run = promisify(execFile), env = process.env, plugins } = {}) {
  let installing = false;

  async function resolvePlugins() {
    if (Array.isArray(plugins) && plugins.length) return plugins;
    const list = [vocalPlugin];
    try {
      await fs.access(path.join(kit, 'obs-plugin', musicPlugin, filesByPlugin[musicPlugin][0]));
      list.push(musicPlugin);
    } catch {
      // Older or vocal-only test kits only contain elitesand-vocal-bridge.
    }
    return list;
  }

  async function stateOfPlugin(name) {
    const pluginFilesList = filesByPlugin[name];
    if (!pluginFilesList) return 'unavailable';
    const src = path.join(kit, 'obs-plugin', name);
    const dst = env.ProgramData && path.join(env.ProgramData, 'obs-studio', 'plugins', name);
    if (!dst || !path.isAbsolute(dst)) return 'unavailable';
    const manifest = path.join(dst, 'data', 'install-manifest.txt');
    const expected = ['manifest  ' + manifest];
    for (const file of pluginFilesList) {
      let installed;
      try { installed = await fs.readFile(path.join(dst, file)); }
      catch (e) {
        if (e.code !== 'ENOENT') return 'unavailable';
        return file === pluginFilesList[0] ? 'absent' : 'different';
      }
      const bundled = await fs.readFile(path.join(src, file));
      if (!installed.equals(bundled)) return 'different';
      expected.push(createHash('sha256').update(bundled).digest('hex') + '  ' + path.join(dst, file));
    }
    // The uninstaller needs the complete manifest, even after a partial install.
    try {
      const lines = (await fs.readFile(manifest, 'utf8')).trim().split(/\r?\n/).filter(line => !line.startsWith('#'));
      return lines.length === expected.length && expected.every(line => lines.includes(line)) ? 'installed' : 'different';
    } catch (e) {
      return e.code === 'ENOENT' ? 'different' : 'unavailable';
    }
  }

  async function state() {
    if (!env.ProgramData || !path.isAbsolute(env.ProgramData)) return 'unavailable';
    const targets = await resolvePlugins();
    const states = [];
    for (const name of targets) {
      const s = await stateOfPlugin(name);
      if (s === 'unavailable') return 'unavailable';
      states.push(s);
    }
    if (states.every(s => s === 'installed')) return 'installed';
    if (states.every(s => s === 'absent')) return 'absent';
    return 'different';
  }

  async function install() {
    if (installing) return 'busy';
    installing = true;
    try {
      const before = await state();
      if (before === 'installed' || before === 'unavailable') return before;
      const exe = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      await run(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', path.join(kit, 'install-plugin.ps1')], {
        windowsHide: true, shell: false, timeout: 60000, cwd: kit, env,
      });
      const after = await state();
      if (after !== 'installed') {
        console.error('[ObsPluginInstaller] post-install verify failed:', after);
        return 'verify_failed';
      }
      return 'installed';
    } catch (e) {
      if (e.code === 2) return 'obs_open';
      if (e.code === 3 || e.code === 'EACCES' || e.code === 'EPERM') return 'unavailable';
      const detail = String(e?.stderr || e?.stdout || e?.message || '').trim().slice(0, 400);
      console.error('[ObsPluginInstaller] install failed:', { code: e?.code, detail });
      return 'install_failed';
    } finally {
      installing = false;
    }
  }

  return { state, install };
}

module.exports = { createObsInstaller, hasObsKit, hasMusicObsKit };
