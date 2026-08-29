import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { colorFor } from './util.mjs';
import { isBypassProfile } from './profiles.mjs';

const IS_WIN = process.platform === 'win32';

export function expandHome(p) {
  if (!p || p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function findOnPath(bin) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const pathext = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.toLowerCase());
  const exts = IS_WIN ? [...pathext, ''] : [''];
  const seen = new Set();
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, bin + ext);
      if (seen.has(full)) continue;
      seen.add(full);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch { /* continue */ }
    }
  }
  return null;
}

// Windows npm .cmd/.bat shim 解析：提取真实 JS 入口，spawn [node, entry]，
// 绝不落到 cmd.exe（规避 argv 长度/换行截断与注入面）
export function parseCmdShim(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const patterns = [
    /"%~dp0(\\[^"\r\n]+?\.js)"/i,
    /'%~dp0(\/[^'\r\n]+?\.js)'/i,
    /%~dp0(\\[^"\s\r\n]+?\.js)/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const abs = path.normalize(path.join(path.dirname(file), m[1].replace(/^\\+/, '')));
      if (fs.existsSync(abs)) return abs;
    }
  }
  return null;
}

export function resolveSpawn(bin) {
  const found = findOnPath(bin);
  if (!found) return { found: null, spawnCmd: null, shimResolved: false, shimFailed: false };
  if (IS_WIN && /\.(cmd|bat)$/i.test(found)) {
    const js = parseCmdShim(found);
    if (js) return { found, spawnCmd: [process.execPath, js], shimResolved: true, shimFailed: false };
    return { found, spawnCmd: null, shimResolved: false, shimFailed: true };
  }
  return { found, spawnCmd: [found], shimResolved: false, shimFailed: false };
}

function probeVersion(spawnCmd, versionArgs, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(spawnCmd[0], [...spawnCmd.slice(1), ...(versionArgs?.length ? versionArgs : ['--version'])], {
        shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch { return resolve({ ok: false, version: null }); }
    let out = '';
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(t); resolve(r); } };
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } finish({ ok: false, version: null }); }, timeoutMs);
    child.stdout?.on('data', (d) => { out += d; });
    child.stderr?.on('data', (d) => { out += d; });
    child.on('error', () => finish({ ok: false, version: null }));
    child.on('close', () => {
      const line = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      finish({ ok: !!line, version: line ? line.slice(0, 60) : null });
    });
  });
}

export function mockRecords() {
  return ['alpha', 'beta', 'gamma'].map((s) => ({
    id: `mock-${s}`,
    cli: 'mock',
    kind: 'mock',
    name: `Mock-${s[0].toUpperCase()}${s.slice(1)}`,
    version: '内置',
    health: 'probe',
    score: 1,
    status: 'available',
    role: 'idle',
    currentTaskId: null,
    lastOutputAt: null,
    lastLine: null,
    color: colorFor(`mock-${s}`),
    detail: '内置演示员工',
  }));
}

// 三态检测：登录配置 > PATH 安装 > 版本探针；返回 { records, runtime: Map(id -> {spawnCmd, profile}) }
export async function detectAll(config, profiles) {
  const records = [];
  const runtime = new Map();
  // 各 CLI 探针并行，避免单个挂起拖慢整体开服（8s 封顶）
  await Promise.all(Object.entries(profiles).map(async ([cli, profile]) => {
    const rec = {
      id: `cli-${cli}`, cli, kind: 'cli', name: cli, version: null,
      health: 'unavailable', score: 0, status: 'disabled', role: 'idle',
      currentTaskId: null, lastOutputAt: null, lastLine: null,
      color: colorFor(cli), detail: '',
    };
    const detailParts = [];
    const loggedIn = (profile.detect?.configFiles || []).map(expandHome)
      .some((f) => { try { return fs.existsSync(f); } catch { return false; } });
    const { spawnCmd, shimResolved, shimFailed } = resolveSpawn(profile.bin);
    if (shimFailed) detailParts.push('npm shim 解析失败，已跳过（可手改 profiles 覆盖）');
    if (spawnCmd) {
      if (shimResolved) detailParts.push('npm shim → node 直连');
      const v = await probeVersion(spawnCmd, profile.versionArgs);
      if (v.version) rec.version = v.version;
      if (loggedIn && v.version) { rec.health = 'login'; rec.score = 3; }
      else if (v.version) { rec.health = 'installed'; rec.score = 2; }
      else if (loggedIn) { rec.health = 'installed'; rec.score = 2; detailParts.push('发现登录配置，版本探针无输出（仍尝试使用）'); }
      else { rec.health = 'probe'; rec.score = 1; detailParts.push('版本探针无输出（仍尝试使用）'); }
    } else if (loggedIn) {
      detailParts.push('检测到登录配置，但 PATH 中未找到可执行文件');
    }
    if (isBypassProfile(profile)) detailParts.push('⚠ bypass 级权限（配置声明）');
    rec.detail = detailParts.join('；');
    rec.status = rec.score > 0 ? 'available' : 'disabled';
    records.push(rec);
    if (spawnCmd) runtime.set(rec.id, { spawnCmd, profile });
  }));
  if (config.mockEnabled) records.push(...mockRecords());
  return { records, runtime };
}
