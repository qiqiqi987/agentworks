#!/usr/bin/env node
// AgentWorks TUI —— 零依赖终端客户端（纯 ANSI 转义，无任何 TUI 框架）
// 用法：
//   node tui.mjs                 # 复用或拉起 127.0.0.1:4310 服务并进入 TUI
//   node tui.mjs --port 4311     # 指定端口
//   node tui.mjs --connect http://127.0.0.1:4311   # 仅作客户端附着
//   node tui.mjs --keep          # 退出时不回收由本进程拉起的服务
//   node tui.mjs --selftest      # 无 TTY 渲染单帧后退出（CI/管道用）
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const argOf = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };
const CONNECT = argOf('--connect');
const PORT = Number(argOf('--port')) || 4310;
const KEEP = argv.includes('--keep');
const SELFTEST = argv.includes('--selftest');
const BASE = CONNECT || `http://127.0.0.1:${PORT}`;

// ---------- ANSI ----------
const C = {
  reset: '\x1b[0m', bold: '\x1b[1m',
  gray: '\x1b[90m', red: '\x1b[91m', green: '\x1b[92m', yellow: '\x1b[93m',
  blue: '\x1b[94m', magenta: '\x1b[95m', cyan: '\x1b[96m', white: '\x1b[97m',
};
const t = (color, s) => color + s + C.reset;
const CSI_RE = /^\x1b\[[0-9;]*[A-Za-z]/;

// ---------- 中文/emoji 双宽计算（含模糊宽区按宽处理） ----------
function dwidth(str) {
  let w = 0;
  for (const ch of str) {
    const c = ch.codePointAt(0);
    const wide = (c >= 0x1100 && (c <= 0x115f || c === 0x2329 || c === 0x232a))
      || (c >= 0x231a && c <= 0x23ff)          // ⏸▶ 等 emoji/符号宽区
      || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3)
      || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f)
      || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6)
      || (c >= 0x1f000 && c <= 0x1ffff)        // 全部 emoji 补充区
      || c >= 0x20000;                          // CJK 扩展 B+
    w += wide ? 2 : 1;
  }
  return w;
}
function truncW(str, n) {
  let out = '', w = 0;
  for (const ch of str) {
    const cw = dwidth(ch);
    if (w + cw > n) return out + '…';
    out += ch; w += cw;
  }
  return out;
}
function padW(str, n) {
  const s = truncW(String(str ?? ''), n);
  return s + ' '.repeat(Math.max(0, n - dwidth(s)));
}
// 含 ANSI 色码的行按可见宽度截断（色码原样保留）
function clipLine(line, n) {
  if (dwidth(line.replace(/\x1b\[[0-9;]*m/g, '')) <= n) return line;
  let out = '', w = 0, i = 0;
  while (i < line.length) {
    const m = line.slice(i).match(/^(\x1b\[[0-9;]*m)/);
    if (m) { out += m[1]; i += m[1].length; continue; }
    const ch = line[i];
    const cw = dwidth(ch);
    if (w + cw > n - 1) return out + '…' + C.reset;
    out += ch; w += cw; i += 1;
  }
  return out;
}

// ---------- 服务连接 / 拉起 ----------
let child = null;
let spawned = false;

async function health() {
  try {
    const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2500) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

function killTree(pid) {
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' }); } catch { /* ignore */ }
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
  }
}

async function ensureServer() {
  const h = await health();
  if (h) return h;
  if (CONNECT) throw new Error(`无法连接 ${BASE}`);
  // detached：POSIX 组杀需要子进程自成进程组
  child = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(PORT)], {
    cwd: ROOT, stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32',
  });
  spawned = true;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 300));
    const h2 = await health();
    if (h2) return h2;
    if (child.exitCode !== null) throw new Error('内嵌服务进程退出（端口被占？试试 --port 换端口）');
  }
  throw new Error('服务启动超时');
}

// ---------- 状态 ----------
let S = { agents: [], tasks: [], run: null, events: [], config: {}, serverSeq: 0 };
let connOk = false;
let version = '?';
let view = 0;              // 0 仪表盘 / 1 看板 / 2 动态 / 3 成员
let feedOffset = 0;
let mode = 'normal';       // normal | text
let textPurpose = '';      // goal | revise
let input = '';
let notice = '';
let noticeAt = 0;
let lastAwaiting = null;
let pollTimer = null;

const STEPS = ['需求', '规格', '规格评审', '并行实现', '任务评审', '集成评审', '修复', '出货', '完成'];
const STAGE_STEP = { idle: 1, spec: 2, spec_review: 3, build: 4, task_review: 5, integration_review: 6, fix: 7, ship: 8, done: 9 };
const STAGE_NAME = { idle: '等待开始', spec: '生成规格', spec_review: '规格评审', build: '并行实现', task_review: '任务评审', integration_review: '集成评审', fix: '修复', ship: '出货', done: '完成', failed: '失败', aborted: '已中止' };
const TASK_STATUS_NAME = { backlog: '待办', in_progress: '进行中', review: '评审中', done: '已完成', failed: '失败' };
const ROLE_NAME = { lead: '主控', reviewer: '评审', builder: '实现', idle: '待命' };
const HEALTH_NAME = { login: '已登录', installed: '已安装', probe: '已探测', unavailable: '不可用' };
const SPECIES_EMOJI = { cat: '🐱', dog: '🐶', panda: '🐼', frog: '🐸', penguin: '🐧', rabbit: '🐰' };
const SPECIES_KEYS = ['cat', 'dog', 'panda', 'frog', 'penguin', 'rabbit'];

function speciesOf(a) {
  if (a.id === 'mock-alpha') return 'cat';
  if (a.id === 'mock-beta') return 'dog';
  if (a.id === 'mock-gamma') return 'panda';
  let h = 5381;
  for (const ch of String(a.cli || '') + String(a.id || '')) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return SPECIES_KEYS[h % 6];
}
const emojiOf = (a) => SPECIES_EMOJI[speciesOf(a)] || '🤖';

function fmtK(n) { const v = Number(n) || 0; return v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(v); }
function fmtDur(ms) { const s = Math.round((Number(ms) || 0) / 1000); return s >= 60 ? Math.floor(s / 60) + 'm' + (s % 60) + 's' : s + 's'; }
function hhmmss(ts) { const d = new Date(ts); if (isNaN(d)) return '--:--:--'; const p = (x) => String(x).padStart(2, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; }
function hashColor(s) { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return [C.cyan, C.green, C.yellow, C.blue, C.magenta][h % 5]; }
function termW() { return SELFTEST ? 100 : (process.stdout.columns || 100); }
function termH() { return SELFTEST ? 26 : (process.stdout.rows || 30); }

async function poll() {
  try {
    const r = await fetch(`${BASE}/api/state`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error(String(r.status));
    S = await r.json();
    connOk = true;
    if (S.run?.awaiting && lastAwaiting === null) process.stdout.write('\x07'); // 闸门铃
    lastAwaiting = S.run?.awaiting || null;
  } catch {
    connOk = false;
  }
}

// ---------- API 动作 ----------
async function post(p, body) {
  try {
    const r = await fetch(BASE + p, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}), signal: AbortSignal.timeout(5000),
    });
    return { ok: r.ok, status: r.status, data: await r.json().catch(() => null) };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}
function setNotice(s) { notice = s; noticeAt = Date.now(); }
async function startRun(goal) {
  const r = await post('/api/runs', { goal });
  notice = r.ok ? `已创建运行 ${r.data?.runId || ''}`
    : !r.status ? '服务不可达'
    : r.data?.error === 'no_agent' ? '未发现可用 agent：未检测到 CLI 且 Mock 已关闭'
    : r.data?.error === 'goal_too_short' ? '目标描述至少 10 个字符'
    : r.data?.error === 'run_in_progress' ? '已有运行进行中（s 可中止）'
    : `请求失败（HTTP ${r.status}）`;
  noticeAt = Date.now();
}
async function gate(action, message) {
  if (!S.run?.id) return;
  const r = await post(`/api/runs/${encodeURIComponent(S.run.id)}/gate`, { action, message });
  notice = r.ok ? (action === 'approve' ? '已放行' : action === 'revise' ? '已打回' : '已请求中止')
    : !r.status ? '服务不可达'
    : r.data?.error === 'not_awaiting' ? '当前没有等待确认的闸门' : `操作失败（HTTP ${r.status}）`;
  noticeAt = Date.now();
}
async function abortRun() {
  const r = await post(`/api/runs/${encodeURIComponent(S.run?.id || '')}/abort`);
  notice = r.ok ? '已请求中止' : !r.status ? '服务不可达' : '当前没有进行中的运行';
  noticeAt = Date.now();
}

// ---------- 渲染 ----------
function stageBadge() {
  const run = S.run;
  if (!run) return t(C.gray, '尚无运行');
  const st = run.stage || 'idle';
  const name = STAGE_NAME[st] || st;
  if (run.awaiting) return t(C.yellow, `⏸ 等待确认 · ${run.awaiting === 'spec' ? '规格' : '出货'}`);
  if (st === 'done') return t(C.green, '✓ 完成');
  if (st === 'failed') return t(C.red, '✗ 失败');
  if (st === 'aborted') return t(C.red, '■ 已中止');
  return t(C.cyan, `▶ ${name}`);
}
function pipelineLine() {
  const stage = S.run?.stage || 'idle';
  const stepIdx = STAGE_STEP[stage] || 1;
  const reviewLive = stage === 'build' && S.tasks.some((x) => x.status === 'review');
  return STEPS.map((name, i) => {
    const no = i + 1;
    if (no === stepIdx || (no === 5 && reviewLive)) return t(C.yellow, '▶' + name);
    if (no < stepIdx) return t(C.green, '✓' + name);
    return t(C.gray, '○' + name);
  }).join(' ');
}
function statLine() {
  const stats = S.run?.agentStats || {};
  const parts = Object.entries(stats).filter(([, v]) => v && v.steps).map(([id, v]) => {
    const a = S.agents.find((x) => x.id === id);
    const toks = (v.inTok || v.outTok) ? ` ↑${fmtK(v.inTok)}↓${fmtK(v.outTok)}` : '';
    const cost = v.cost ? ` $${v.cost < 1 ? v.cost.toFixed(4) : v.cost.toFixed(2)}` : '';
    return `${a?.name || id} ${v.steps}步 ${fmtDur(v.ms)}${toks}${cost}`;
  });
  return parts.length ? t(C.gray, '统计: ') + parts.join(t(C.gray, ' | ')) : '';
}
function taskLine(tk) {
  const a = S.agents.find((x) => x.id === tk.assigneeAgentId);
  const open = (tk.issues || []).filter((i) => i.status === 'open').length;
  const col = tk.status === 'done' ? C.green : tk.status === 'failed' ? C.red : tk.status === 'review' ? C.yellow : C.white;
  return ` ${t(col, '●')} ${padW(TASK_STATUS_NAME[tk.status] || tk.status, 8)} ${truncW(tk.title || tk.id, Math.max(10, termW() - 40))} ${t(C.gray, `· ${a?.name || '未分派'}${open ? ` · ${open} issue` : ''}${tk.fixRounds ? ` · R${tk.fixRounds}` : ''}`)}`;
}
function agentLine(a) {
  const health = a.health === 'unavailable' ? t(C.red, HEALTH_NAME[a.health]) : a.status === 'busy' ? t(C.yellow, '忙碌') : a.status === 'disabled' ? t(C.gray, '停用') : t(C.green, '空闲');
  const tk = a.currentTaskId ? S.tasks.find((x) => x.id === a.currentTaskId) : null;
  return ` ${emojiOf(a)} ${padW(a.name || a.id, 14)} ${t(C.gray, padW(a.cli || '?', 14))} ${padW(a.version || '-', 12)} ${padW(ROLE_NAME[a.role] || a.role || '待命', 6)} ${health}${tk ? '  ' + t(C.gray, truncW(tk.title || '', 30)) : ''}`;
}

function buildFrame() {
  const w = termW();
  const h = termH();
  const L = [];
  const push = (s = '') => { if (L.length < h - 2) L.push(s); };
  const run = S.run;

  // 头部
  const conn = connOk ? t(C.green, '● 在线') : t(C.red, '○ 离线');
  push(` ${t(C.bold, 'AgentWorks TUI')}  ${t(C.gray, '· 宠物园分园 ·')}  ${conn}  ${t(C.gray, 'v' + version)}   ${stageBadge()}`);
  push(t(C.gray, '─'.repeat(Math.min(w - 2, 118))));

  if (view === 0) {
    if (run) {
      push(` ${t(C.bold, '目标: ')}${truncW(run.goal || '', w - 14)}`);
      const st = run.stats || {};
      push(` ${t(C.gray, `任务 ${st.tasksDone ?? 0}/${st.tasksTotal ?? 0} · issue ${st.issues ?? 0} · 文件 ${st.filesChanged ?? 0} · git:${run.gitMode || '—'}${run.awaiting ? ' · ⏸ 等待你确认' : ''}`)}`);
      push(' ' + pipelineLine());
      const sl = statLine();
      if (sl) push(' ' + sl);
      if (run.error) push(` ${t(C.red, '错误: ' + truncW(run.error, w - 12))}`);
    } else {
      push(` ${t(C.gray, '尚无运行。按 n 输入目标开工。')}`);
    }
    push('');
    push(t(C.gray, '── 任务 ──'));
    const tasks = [...S.tasks].sort((a, b) => (a.status === 'done' ? 1 : 0) - (b.status === 'done' ? 1 : 0));
    for (const tk of tasks.slice(0, 6)) push(taskLine(tk));
    if (!tasks.length) push(t(C.gray, ' （无）'));
    push(t(C.gray, '── 成员 ──'));
    for (const a of S.agents.filter((x) => x.status !== 'disabled').slice(0, 6)) push(agentLine(a));
  } else if (view === 1) {
    push(t(C.bold, ' 看板'));
    for (const [key, label] of [['backlog', '待办'], ['in_progress', '进行中'], ['review', '评审中'], ['done', '已完成'], ['failed', '失败']]) {
      const list = S.tasks.filter((x) => x.status === key);
      push('');
      push(t(C.gray, `── ${label}（${list.length}）──`));
      for (const tk of list.slice(0, 8)) push(taskLine(tk));
      if (!list.length) push(t(C.gray, ' （空）'));
    }
  } else if (view === 2) {
    push(t(C.bold, ' 动态') + t(C.gray, '（↑↓ 滚动）'));
    const evs = S.events.slice().sort((a, b) => a.seq - b.seq);
    feedOffset = Math.min(feedOffset, Math.max(0, evs.length - 1));
    const max = Math.max(3, h - 8 - feedOffset);
    const start = Math.max(0, evs.length - max - feedOffset);
    const slice = evs.slice(start, evs.length - feedOffset);
    for (const e of slice.reverse()) {
      const col = e.importance >= 4 ? C.yellow : C.gray;
      push(` ${t(C.gray, hhmmss(e.ts))} ${e.actor ? t(hashColor(e.actor), truncW(e.actor, 12)) : t(C.gray, '系统')} ${t(col, truncW(e.summary || '', w - 30))}`);
    }
    if (!slice.length) push(t(C.gray, ' （暂无动态）'));
  } else {
    push(t(C.bold, ' 成员') + `  ${t(C.gray, `发现 ${S.agents.length} 个（${S.agents.filter((a) => a.status !== 'disabled' && a.health !== 'unavailable').length} 可用）`)}`);
    push('');
    for (const a of S.agents) push(agentLine(a) + (a.kind === 'mock' ? ' ' + t(C.magenta, '[内置]') : ''));
  }

  // 页脚
  L.push(t(C.gray, '─'.repeat(Math.min(w - 2, 118))));
  const noticeShow = notice && Date.now() - noticeAt < 5000 ? t(C.yellow, truncW(notice, Math.max(10, w - 60))) : '';
  const keys = mode === 'text'
    ? `${textPurpose === 'goal' ? '目标' : '打回留言'}> ${input}▌  ${t(C.gray, 'Enter 提交 · Esc 取消')}`
    : t(C.gray, '1-4 视图 · n 新建运行 · a 放行 · r 打回 · s 中止 · q 退出');
  L.push(' ' + keys + (noticeShow ? '   ' + noticeShow : ''));

  // 闸门遮罩
  if (run?.awaiting && mode === 'normal') {
    const title = `⏸ 人工闸门 · ${run.awaiting === 'spec' ? '规格确认' : '出货确认'}`;
    const offline = connOk ? '' : t(C.red, '║ ') + t(C.red, '（服务不可达，请检查服务进程）') + '          ' + t(C.yellow, '║');
    const box = [
      t(C.yellow, '╔══════════════════════════════════════════╗'),
      t(C.yellow, '║ ') + t(C.bold, title) + ' '.repeat(Math.max(1, 40 - dwidth(title))) + t(C.yellow, '║'),
      t(C.yellow, '║ ') + t(C.white, '[A] 放行    [R] 打回(附留言)    [S] 中止') + t(C.yellow, '      ║'),
      ...(offline ? [offline] : []),
      t(C.yellow, '╚══════════════════════════════════════════╝'),
    ];
    const top = Math.max(2, Math.floor(h / 2) - 2);
    box.forEach((line, i) => { L[top + i] = line; });
  }
  return L.slice(0, h);
}

function paint() {
  const lines = buildFrame().map((l) => clipLine(l, termW()));
  process.stdout.write('\x1b[H\x1b[?25l' + lines.map((l) => l + '\x1b[K').join('\r\n') + '\x1b[J');
}

function cleanup() {
  try {
    process.stdout.write('\x1b[?25h\x1b[?1049l');
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  } catch { /* ignore */ }
  if (spawned && child?.pid && !KEEP) killTree(child.pid);
}

let exiting = false;
function quit(msg) {
  if (exiting) return;
  exiting = true;
  if (pollTimer) clearInterval(pollTimer);
  cleanup();
  if (msg) console.log(msg);
  setTimeout(() => process.exit(0), 120); // Windows：等 socket 句柄关闭，避免 libuv 断言
}

// ---------- 键盘（ESC 序列缓冲 + 按码点处理） ----------
let pend = '';
let escTimer = null;

function submitText() {
  const v = input.trim();
  mode = 'normal';
  input = '';
  if (textPurpose === 'goal') {
    if (v.length < 10) { setNotice('目标描述至少 10 个字符'); return; }
    startRun(v);
  } else if (textPurpose === 'revise') {
    gate('revise', v);
  }
}

function handleKey(ch) {
  if (ch === '\u0003') return quit('\nBye~'); // Ctrl+C 在任何模式都生效
  if (mode === 'text') {
    if (ch === '\r' || ch === '\n') return submitText();
    if (ch === '\x7f' || ch === '\b') { input = Array.from(input).slice(0, -1).join(''); return; }
    if (ch === '\x1b') { mode = 'normal'; input = ''; setNotice('已取消'); return; }
    if (ch >= ' ' && input.length < 200) input += ch;
    return;
  }
  if (ch === '\x1b[A') { feedOffset += 3; return; }
  if (ch === '\x1b[B') { feedOffset = Math.max(0, feedOffset - 3); return; }
  if (ch === '\t') { view = (view + 1) % 4; if (view === 2) feedOffset = 0; return; }
  const k = ch.toLowerCase();
  if (k === 'q') return quit('\nBye~');
  if (k === '1') { view = 0; return; }
  if (k === '2') { view = 1; return; }
  if (k === '3') { view = 2; feedOffset = 0; return; }
  if (k === '4') { view = 3; return; }
  if (k === 'n') { mode = 'text'; textPurpose = 'goal'; input = ''; notice = ''; return; }
  if (k === 'a') { if (S.run?.awaiting) gate('approve'); return; }
  if (k === 'r') { if (S.run?.awaiting) { mode = 'text'; textPurpose = 'revise'; input = ''; } return; }
  if (k === 's') { abortRun(); return; }
}

function feedData(s) {
  pend += s;
  // 1) 先吃完整的 CSI 序列（方向键等）
  let m;
  while ((m = pend.match(CSI_RE))) {
    const seq = m[0];
    pend = pend.slice(seq.length);
    if (escTimer) { clearTimeout(escTimer); escTimer = null; }
    if (mode === 'text') { setNotice('已取消'); mode = 'normal'; input = ''; continue; }
    handleKey(seq);
  }
  // 2) 孤立 ESC：延迟 60ms 消歧（等它长成序列或确认是 Esc 键）
  if (pend === '\x1b') {
    if (!escTimer) {
      escTimer = setTimeout(() => {
        escTimer = null;
        const c = pend; pend = '';
        if (c) handleKey(c);
      }, 60);
    }
    return;
  }
  // 3) 未知 ESC 前缀：整段丢弃，防污染输入
  if (pend.startsWith('\x1b')) {
    if (escTimer) { clearTimeout(escTimer); escTimer = null; }
    pend = '';
    return;
  }
  if (escTimer) { clearTimeout(escTimer); escTimer = null; }
  const rest = pend; pend = '';
  for (const ch of rest) handleKey(ch);
}

// ---------- main ----------
async function main() {
  const h = await ensureServer();
  version = h?.version || '?';
  await poll();
  if (SELFTEST) {
    const lines = buildFrame().map((l) => clipLine(l, termW()));
    console.log(lines.join('\n'));
    if (spawned && child?.pid && !KEEP) killTree(child.pid);
    setTimeout(() => process.exit(0), 150);
    return;
  }
  if (!process.stdin.isTTY) {
    console.error('TUI 需要 TTY（在真实终端里运行；管道/CI 请用 --selftest）');
    if (spawned && child?.pid && !KEEP) killTree(child.pid);
    process.exit(1);
  }
  process.stdout.write('\x1b[?1049h\x1b[H\x1b[?25l');
  process.stdin.setEncoding('utf8'); // 关键：按键以字符串到达，跨 chunk UTF-8 也安全
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', feedData);
  process.on('SIGINT', () => quit('\nBye~'));
  process.on('exit', () => {
    try { process.stdout.write('\x1b[?25h\x1b[?1049l'); if (process.stdin.isTTY) process.stdin.setRawMode(false); } catch { /* ignore */ }
  });
  if (process.stdout.on) process.stdout.on('resize', () => paint());
  paint();
  pollTimer = setInterval(async () => { await poll(); if (!exiting) paint(); }, 1500);
}

main().catch((e) => {
  cleanup();
  console.error('[AgentWorks TUI] ' + (e?.message || e));
  process.exit(1);
});
