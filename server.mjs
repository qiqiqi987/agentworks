import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, parseArgs, ROOT, VERSION, RUNS_DIR } from './src/config.mjs';
import { buildProfiles } from './src/profiles.mjs';
import { detectAll } from './src/detector.mjs';
import { Store } from './src/store.mjs';
import { createSseHub } from './src/sse.mjs';
import { Roster } from './src/agents.mjs';
import { Orchestrator } from './src/orchestrator.mjs';

const args = parseArgs(process.argv.slice(2));
const config = loadConfig();
if (args.port) config.port = args.port;
if ('mockEnabled' in args) config.mockEnabled = args.mockEnabled;

const PUBLIC_DIR = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

const store = new Store();
const hub = createSseHub(store);
store.broadcast = hub.broadcast;
const roster = new Roster(store);
const orchestrator = new Orchestrator({ store, roster, config, profiles: buildProfiles(config), runtime: new Map() });

async function rescan() {
  const { records, runtime } = await detectAll(config, buildProfiles(config));
  // 合并而非整体替换：进行中 run 仍引用旧 spawnCmd，不能让它凭空消失
  const merged = new Map(orchestrator.runtime);
  for (const [id, v] of runtime) merged.set(id, v);
  for (const id of [...merged.keys()]) {
    if (!runtime.has(id) && !records.some((r) => r.id === id)) merged.delete(id);
  }
  orchestrator.runtime = merged;
  roster.sync(records);
  return records;
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) { reject(Object.assign(new Error('payload_too_large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(Object.assign(new Error('bad_json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  // 前端以相对路径引用 ./style.css、./app.js，根路径下任意非 API GET 均映射到 public/
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/public\//, '').replace(/^\/+/, '');
  const full = path.resolve(PUBLIC_DIR, rel);
  if (full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + path.sep)) return json(res, 403, { error: 'forbidden' });
  let data;
  try { data = fs.readFileSync(full); } catch { return json(res, 404, { error: 'not_found' }); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${config.port}`);
  const p = url.pathname;
  try {
    // 本地防 CSRF/DNS-rebinding（SPEC §9）：全量请求校验 Host，带 Origin 时校验来源
    const host = req.headers.host || '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) return json(res, 403, { error: 'bad_host' });
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return json(res, 403, { error: 'bad_origin' });

    if (p === '/api/events' && req.method === 'GET') return hub.handler(req, res, url);
    if (p === '/api/health' && req.method === 'GET') return json(res, 200, { ok: true, version: VERSION, uptime: process.uptime() });
    if (p === '/api/state' && req.method === 'GET') {
      return json(res, 200, { ...store.snapshot(), config: { port: config.port, maxParallel: config.maxParallel, mockEnabled: config.mockEnabled, gates: config.gates } });
    }
    if (p === '/api/runs' && req.method === 'GET') {
      // 历史运行列表（回放器用）
      let runs = [];
      try {
        runs = fs.readdirSync(RUNS_DIR)
          .filter((d) => /^run_[\w-]+$/.test(d))
          .map((id) => {
            let mtime = null; let bytes = 0;
            try { const st = fs.statSync(path.join(RUNS_DIR, id, 'events.jsonl')); mtime = st.mtimeMs; bytes = st.size; } catch { /* 无事件文件 */ }
            return { id, mtime, bytes };
          })
          .sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
      } catch { /* runs 目录不存在 */ }
      return json(res, 200, { runs });
    }
    const evMatch = p.match(/^\/api\/runs\/(run_[\w-]+)\/events$/);
    if (evMatch && req.method === 'GET') {
      const file = path.join(RUNS_DIR, evMatch[1], 'events.jsonl');
      if (!path.resolve(file).startsWith(path.resolve(RUNS_DIR) + path.sep)) return json(res, 403, { error: 'forbidden' });
      let events = [];
      try {
        events = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
          .map((l) => { try { return JSON.parse(l); } catch { return null; } })
          .filter(Boolean);
      } catch { /* 文件缺失返回空 */ }
      return json(res, 200, { events });
    }
    if (p === '/api/runs' && req.method === 'POST') {
      const body = await readJson(req);
      const goal = String(body.goal || '').trim();
      if (goal.length < 10) return json(res, 400, { error: 'goal_too_short' });
      const runId = await orchestrator.start({
        goal, workspace: body.workspace || null,
        agents: Array.isArray(body.agents) ? body.agents : null,
        maxParallel: body.maxParallel,
        gates: body.autoGate ? { autoGate: true } : (body.gates || null),
      });
      return json(res, 202, { runId });
    }
    const abortMatch = p.match(/^\/api\/runs\/([\w-]+)\/abort$/);
    if (abortMatch && req.method === 'POST') {
      const ok = orchestrator.abort();
      return json(res, ok ? 200 : 409, ok ? { ok: true } : { error: 'no_active_run' });
    }
    const gateMatch = p.match(/^\/api\/runs\/([\w-]+)\/gate$/);
    if (gateMatch && req.method === 'POST') {
      if (!store.run || gateMatch[1] !== store.run.id) return json(res, 404, { error: 'run_not_found' });
      const body = await readJson(req);
      const ok = orchestrator.resolveGate(body);
      return json(res, ok ? 202 : 409, ok ? { ok: true } : { error: 'not_awaiting' });
    }
    if (p === '/api/agents/rescan' && req.method === 'POST') {
      res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      rescan().catch(() => {});
      return;
    }
    if (req.method === 'GET') {
      if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
      return serveStatic(req, res, p);
    }
    return json(res, 404, { error: 'not_found' });
  } catch (err) {
    if (!res.headersSent) json(res, err.status || 500, { error: err.code || err.message || 'internal' });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[AgentWorks] 端口 ${config.port} 已被占用。换个端口试试：node server.mjs --port ${config.port + 1}`);
    process.exit(1);
  }
  console.error('[AgentWorks] 服务错误：', err);
});

server.listen(config.port, '127.0.0.1', async () => {
  const records = await rescan();
  const ok = records.filter((r) => r.status === 'available');
  console.log('');
  console.log('  ╔═══════════════════════════════════════════════╗');
  console.log('  ║  AgentWorks · 智能体工坊                       ║');
  console.log(`  ║  http://127.0.0.1:${String(config.port).padEnd(21)}║`);
  console.log('  ║  仅本机可访问 · 无外部依赖 · 无遥测            ║');
  console.log('  ╚═══════════════════════════════════════════════╝');
  console.log(`  检测到 ${ok.length} 个可用 agent：${ok.map((r) => r.name).join('、') || '无'}`);
  if (!records.some((r) => r.kind === 'cli' && r.status === 'available') && config.mockEnabled) {
    console.log('  未发现本地 agent CLI，已启用内置 Mock 团队（agentworks.config.json 可调整）');
  }
  console.log('');
});

process.on('SIGINT', () => {
  console.log('\n[AgentWorks] closing time：正在收工…');
  orchestrator.abort();
  hub.close();
  server.close();
  setTimeout(() => process.exit(0), 300);
});
