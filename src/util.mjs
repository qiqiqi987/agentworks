import crypto from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export function genId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

export function nowIso() {
  return new Date().toISOString();
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlainObject(v) && isPlainObject(base?.[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// run 目录内路径拼接，拒绝越界（提示文件/任务文件只允许落在允许目录内）
export function safeJoin(base, ...parts) {
  const p = path.resolve(base, ...parts);
  if (p !== base && !p.startsWith(base + path.sep)) throw new Error(`路径越界: ${p}`);
  return p;
}

// 跨 chunk 安全的按行分割器（StringDecoder 处理被 chunk 边界切开的多字节字符）
// push(chunk, isErr) 第二参数透传给 onLine，用于区分 stdout/stderr
export function lineSplitter(onLine) {
  let buf = '';
  const dec = new StringDecoder('utf8');
  const push = (chunk, isErr) => {
    buf += typeof chunk === 'string' ? chunk : dec.write(chunk);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.length) onLine(line, isErr);
    }
  };
  const end = () => {
    buf += dec.end();
    const rest = buf.replace(/\r$/, '');
    buf = '';
    if (rest.length) onLine(rest);
  };
  return { push, end };
}

export function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => { clearTimeout(t); signal.removeEventListener('abort', onAbort); reject(new Error('aborted')); };
      if (signal.aborted) { clearTimeout(t); return reject(new Error('aborted')); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

const COLORS = ['#e07a5f', '#3d8bfd', '#2a9d8f', '#e9c46a', '#9b5de5', '#f28482', '#84a59d', '#f4a261', '#577590', '#c9ada7'];
export function colorFor(key) {
  let h = 0;
  for (const c of String(key)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

export function truncate(s, n) {
  const str = String(s ?? '');
  return str.length > n ? str.slice(0, n - 1) + '…' : str;
}

// 递归收集目录下文件（跳过 .git / .agentworks / node_modules），返回绝对路径数组
export function walkFiles(dir, skipNames = new Set(['.git', '.agentworks', 'node_modules'])) {
  const out = [];
  let entries;
  try { entries = fsReaddir(dir); } catch { return out; }
  for (const name of entries) {
    if (skipNames.has(name)) continue;
    const full = path.join(dir, name);
    const st = fsStat(full);
    if (!st) continue;
    if (st.isDirectory()) out.push(...walkFiles(full, skipNames));
    else out.push(full);
  }
  return out;
}
import fs from 'node:fs';
const fsReaddir = (d) => fs.readdirSync(d);
const fsStat = (p) => { try { return fs.statSync(p); } catch { return null; } };
