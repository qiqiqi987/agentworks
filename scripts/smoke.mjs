// 端到端冒烟：强制 Mock 团队跑完整流水线并断言关键产物（SPEC §12）
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 4900 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
const assert = (name, cond, extra = '') => {
  results.push({ name, ok: !!cond, extra });
  console.log(`  ${cond ? '✅' : '❌'} ${name}${extra ? ` — ${extra}` : ''}`);
};

const api = async (p, opts = {}) => {
  const res = await fetch(BASE + p, { headers: { 'Content-Type': 'application/json' }, ...opts });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
};

const server = spawn(process.execPath, ['server.mjs', '--port', String(PORT)], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, AGENTWORKS_SMOKE: '1' },
});
server.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
server.stderr.on('data', (d) => process.stderr.write(`[server:err] ${d}`));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await api('/api/health');
      if (r.status === 200) return true;
    } catch { /* not up yet */ }
    await sleep(300);
  }
  return false;
}

function collectSseFrames(ms) {
  return new Promise((resolve) => {
    const frames = [];
    const req = http.get(`${BASE}/api/events`, (res) => {
      let buf = '';
      res.on('data', (d) => {
        buf += d.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = chunk.match(/^event: (.+)$/m)?.[1];
          if (ev) frames.push(ev);
        }
      });
    });
    req.on('error', () => resolve(frames));
    setTimeout(() => { req.destroy(); resolve(frames); }, ms);
  });
}

try {
  assert('服务启动', await waitHealth());

  const ssePromise = collectSseFrames(10000);
  const run = await api('/api/runs', {
    method: 'POST',
    body: JSON.stringify({
      goal: '写一个两数相加的命令行小工具并附 README',
      maxParallel: 3,
      agents: ['mock-alpha', 'mock-beta', 'mock-gamma'], // 冒烟强制 Mock 团队，不依赖宿主机 CLI
      autoGate: true, // 第一阶段关闸门，专测流水线与产物
    }),
  });
  assert('POST /api/runs 受理', run.status === 202, `status=${run.status} ${JSON.stringify(run.data)}`);
  const frames = await ssePromise;
  assert('SSE state/patch 帧到达', frames.includes('state') && frames.includes('patch'), frames.slice(0, 8).join(','));

  let final = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 120000) {
    const s = await api('/api/state');
    final = s.data;
    if (['done', 'failed', 'aborted'].includes(final?.run?.stage)) break;
    await sleep(1000);
  }
  assert('流水线到达终态', ['done'].includes(final?.run?.stage), `stage=${final?.run?.stage} error=${final?.run?.error || '—'}`);
  assert('任务数 ≥2', (final?.tasks?.length || 0) >= 2, `tasks=${final?.tasks?.length}`);
  assert('存在评审修订循环', (final?.events || []).some((e) => e.verb === 'review_revise'), '');
  assert('无 failed 任务', (final?.tasks || []).every((t) => t.status === 'done'), '');

  const runDir = final?.run?.dir;
  assert('spec.md 落盘', runDir && fs.existsSync(path.join(runDir, 'spec.md')));
  assert('reviews.md 落盘', runDir && fs.existsSync(path.join(runDir, 'reviews.md')));
  assert('summary.md 落盘', runDir && fs.existsSync(path.join(runDir, 'summary.md')));
  assert('manifest.json 落盘', runDir && fs.existsSync(path.join(runDir, 'manifest.json')));
  assert('events.jsonl 非空', runDir && fs.existsSync(path.join(runDir, 'events.jsonl')) && fs.statSync(path.join(runDir, 'events.jsonl')).size > 0);
  const ws = final?.run?.workspaceAbs;
  assert('工作区有产出文件', ws && fs.existsSync(path.join(ws, 'README.md')) && fs.existsSync(path.join(ws, 'src', 'core.js')));
  const manifest = runDir ? JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8')) : { files: [] };
  assert('manifest 含 sha256', (manifest.files || []).length > 0 && !!manifest.files[0].sha256, `files=${manifest.files?.length}`);
  assert('stats 回填', final?.run?.stats?.filesChanged > 0, JSON.stringify(final?.run?.stats));

  // ---- P0 增量断言：会话复用 + 运行统计 ----
  assert('agentStats 聚合非空', Object.values(final?.run?.agentStats || {}).some((s) => s.steps > 0),
    JSON.stringify(final?.run?.agentStats));
  assert('存在会话续接事件', (final?.events || []).some((e) => e.verb === 'session_resume'), '');

  // ---- 第二阶段：人工闸门（spec）——打回一次再放行 ----
  const run2 = await api('/api/runs', {
    method: 'POST',
    body: JSON.stringify({
      goal: '写一个单位换算小工具并附 README',
      agents: ['mock-alpha', 'mock-beta', 'mock-gamma'],
      gates: { spec: true, ship: false },
    }),
  });
  assert('带闸门的 run 受理', run2.status === 202, `status=${run2.status}`);
  let awaited = false;
  const t1 = Date.now();
  while (Date.now() - t1 < 60000) {
    const s = await api('/api/state');
    if (s.data?.run?.awaiting === 'spec') { awaited = true; break; }
    if (['done', 'failed', 'aborted'].includes(s.data?.run?.stage)) break;
    await sleep(1000);
  }
  assert('到达规格闸门并暂停', awaited);
  const reviseRes = await api(`/api/runs/${run2.data?.runId}/gate`, {
    method: 'POST', body: JSON.stringify({ action: 'revise', message: '冒烟：请补充错误处理说明' }),
  });
  assert('闸门打回受理', reviseRes.status === 202, `status=${reviseRes.status}`);
  let reAwaited = false;
  const t3 = Date.now();
  while (Date.now() - t3 < 60000) {
    const s = await api('/api/state');
    if (s.data?.run?.awaiting === 'spec') { reAwaited = true; break; }
    if (['done', 'failed', 'aborted'].includes(s.data?.run?.stage)) break;
    await sleep(1000);
  }
  assert('打回后重新回到闸门', reAwaited);
  const gateRes = await api(`/api/runs/${run2.data?.runId}/gate`, {
    method: 'POST', body: JSON.stringify({ action: 'approve', message: '' }),
  });
  assert('闸门放行受理', gateRes.status === 202, `status=${gateRes.status}`);
  let done2 = false;
  const t2 = Date.now();
  while (Date.now() - t2 < 120000) {
    const s = await api('/api/state');
    if (s.data?.run?.stage === 'done') { done2 = true; break; }
    if (['failed', 'aborted'].includes(s.data?.run?.stage)) break;
    await sleep(1000);
  }
  assert('闸门放行后跑完', done2);
  const gateAgain = await api(`/api/runs/${run2.data?.runId}/gate`, {
    method: 'POST', body: JSON.stringify({ action: 'approve' }),
  });
  assert('非等待态闸门操作 409', gateAgain.status === 409, `status=${gateAgain.status}`);
} catch (err) {
  assert('冒烟过程无异常', false, String(err));
} finally {
  server.kill('SIGKILL');
}

const failed = results.filter((r) => !r.ok);
console.log(`\n冒烟结果：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
