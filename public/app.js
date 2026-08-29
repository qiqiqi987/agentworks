/*
 * AgentWorks 前端 app.js — vanilla ES module，零外部依赖、零外部请求。
 * 契约依据 docs/SPEC.md：§3 数据模型 / §9 HTTP+SSE（冻结）/ §10 UI 规格 / §11 安全边界。
 *
 * ======================= spec 未覆盖、由前端自行决策的点 =======================
 *  1. POST /api/runs：未勾选任何 agent chip 时不携带 agents 字段（后端视为全部可用）；
 *     勾选则发送选中 id 数组。
 *  2. agent chips 的「过滤」作用域：成员 tab、看板（按 assignee）、动态（按 actor，
 *     非 agent 身份的 actor——如系统事件——始终保留）；舞台始终显示全部非 disabled agent。
 *  3. 「进行中」判定：存在 run 且 stage ∉ {done,failed,aborted}（含刚创建、stage 仍为
 *     idle 的 run）；POST 202 成功后先用返回的 runId 乐观置为进行中，随后以 SSE 为准。
 *  4. ✅ 头饰：本地检测 agent.status 由 busy → 非 busy 的迁移时刻，其后 10s 内显示；
 *     全量 state 应用（首连/重连）不触发迁移判定，避免重放刷屏。
 *  5. 信封 ✉️ 触发规则（基于帧间任务 diff，非事件重放）：→in_progress：lead→assignee；
 *     →review：assignee→reviewer；→done：reviewer→lead；→failed：reviewer→assignee。
 *     找不到对应角色或 A=B 时跳过；全量 state 不触发。
 *  6. stage=failed/aborted 时舞台按 idle 处理（各回工位）；流水线进度停留在最后一个
 *     非终态阶段并显示红色横幅（run.error 为空时用默认文案）。
 *  7. 动态时间线按 seq 正序（旧→新、新在底部），仅当滚动条贴底时自动跟随。
 *  8. 成员汇总「可用」= status!=='disabled' 且 health!=='unavailable'。
 *  9. 成员 tab 提供「重新扫描」按钮（POST /api/agents/rescan，属 §9 冻结契约）；
 *     页脚用 GET /api/health 展示服务版本；启动时除 SSE 外立即 fetch 一次 /api/state
 *     引导首屏（EventSource 不存在时退化为纯 5s 轮询）。
 * 10. lastOutputAt 兼容 ISO 字符串与 epoch 毫秒；解析失败视为很久以前（💭 / 气泡隐藏）。
 * 11. agent.color 缺失时按 id 哈希从内置像素调色板取色。
 * 12. status==='disabled' 的 agent 不上舞台（仅成员 tab 可见）；无 agent 或全体 disabled
 *     时舞台显示引导文案（优先于「无运行」引导）。
 * 13. currentTaskId 指向不存在的任务时，头饰按 agent 自身状态判定；
 *     agent.status==='error' 也用 ⚠️（spec 未给 error 专属图标）。
 * 14. SSE 手动重连：onerror 即 close，按 1s→8s backoff 重试，重连 URL 携带最新 lastSeq；
 *     不采用服务端 retry 字段；15s 心跳为注释行，EventSource 自动忽略，无需处理。
 * 15. run.stats 缺字段按 0 展示；run.updatedAt / event.ts 解析失败显示 --:--:--。
 * 16. 信封坐标取各 agent 的舞台目标位（posCache），飞行 2s 后移除 DOM。
 * ============================================================================== */

/* ---------------- 小工具 ---------------- */
const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}
function toTs(x) {
  if (x == null) return NaN;
  const t = typeof x === 'number' ? x : Date.parse(x);
  return Number.isFinite(t) ? t : NaN;
}
function fmtTime(x) {
  const t = toTs(x);
  if (Number.isNaN(t)) return '--:--:--';
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function hashStr(s) {
  let h = 5381;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
  return h;
}
const PALETTE = ['#e07a5f', '#7fb069', '#5f9ee0', '#c9a227', '#a97fe0', '#e05f9e', '#56b8a0', '#d98a4a'];
function colorOf(a) {
  if (a && a.color) return a.color;
  return PALETTE[hashStr(a && a.id) % PALETTE.length];
}
function asArray(x) {
  if (Array.isArray(x)) return x;
  if (x && typeof x === 'object') return Object.values(x);
  return [];
}
function truncate(s, n) {
  const chars = Array.from(s);
  return chars.length > n ? chars.slice(0, n).join('') + '…' : s;
}
function fmtK(n) {
  const v = Number(n) || 0;
  return v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(v);
}
function fmtDur(ms) {
  const s = Math.round((Number(ms) || 0) / 1000);
  return s >= 60 ? Math.floor(s / 60) + 'm' + (s % 60) + 's' : s + 's';
}

/* ---------------- 常量 ---------------- */
const API = {
  state: '/api/state',
  events: '/api/events',
  runs: '/api/runs',
  health: '/api/health',
  rescan: '/api/agents/rescan',
};
const SSE_BACKOFF_MIN = 1000;
const SSE_BACKOFF_MAX = 8000;
const POLL_INTERVAL = 5000;
const BUBBLE_TTL = 8000;    // 气泡 8s 消隐
const DONE_TTL = 10000;     // ✅ 完成后 10s 内
const TYPING_TTL = 30000;   // ⌨️ vs 💭 的 30s 分界

const STEPS = ['需求', '规格', '规格评审', '并行实现', '任务评审', '集成评审', '修复', '出货', '完成'];
const STAGE_STEP = { idle: 1, spec: 2, spec_review: 3, build: 4, task_review: 5, integration_review: 6, fix: 7, ship: 8, done: 9 };
const STAGE_NAME = {
  idle: '等待开始', spec: '生成规格', spec_review: '规格评审', build: '并行实现',
  task_review: '任务评审', integration_review: '集成评审', fix: '修复', ship: '出货',
  done: '完成', failed: '失败', aborted: '已中止',
};
const TASK_COLS = [['backlog', '待办'], ['in_progress', '进行中'], ['review', '评审中'], ['done', '已完成'], ['failed', '失败']];
const TASK_STATUS_NAME = { backlog: '待办', in_progress: '进行中', review: '评审中', done: '已完成', failed: '失败' };
const ROLE_NAME = { lead: '主控', reviewer: '评审', builder: '实现', idle: '待命' };
const HEALTH_NAME = { login: '已登录', installed: '已安装', probe: '已探测', unavailable: '不可用' };
const STATUS_NAME = { available: '空闲', busy: '忙碌', error: '异常', disabled: '停用' };

/* ---------------- 全局状态 ---------------- */
const S = {
  agents: new Map(),        // id -> agent
  tasks: new Map(),         // id -> task
  run: null,
  events: [],               // 按 seq 升序
  serverSeq: 0,
  lastSeq: 0,               // 已收到的最大 seq（重连带回）
  snapSeq: 0,               // 最近一次快照水位：seq≤该值的重放帧已在快照内，跳过防抖
  config: {},
  everFrame: false,         // SSE 是否收到过任一帧（轮询兜底判据）
  sse: null,
  backoff: SSE_BACKOFF_MIN,
  lastStageStep: 1,         // 最后一个非终态阶段索引（failed/aborted 时定格）
  completedAt: new Map(),   // agentId -> busy→非busy 时刻（✅ 用）
  posCache: new Map(),      // agentId -> {x,y} 舞台目标位（信封用）
  selectedAgents: new Set(),// chips 多选（空 = 全部）
};
const agentEls = new Map(); // agentId -> 舞台 DOM（持久化以支持 1.2s 过渡）
const prevPos = new Map();  // agentId -> 上一帧位置（走路动画判定）
const walkTimers = new Map(); // agentId -> 移动停止计时器

/* ---------- 回放器状态 ---------- */
const R = { active: false, events: [], idx: 0, playing: false, speed: 1, timer: null, stage: 'idle', lines: {} };

/* ============================================================
   SSE 客户端
   ============================================================ */
function connectSSE() {
  if (typeof EventSource === 'undefined') { setConn('poll'); return; } // 决策 9
  const es = new EventSource(API.events + '?lastSeq=' + S.lastSeq);
  S.sse = es;
  es.onopen = () => { S.backoff = SSE_BACKOFF_MIN; setConn('open'); };
  const onFrame = (fn) => (e) => {
    S.everFrame = true;
    S.backoff = SSE_BACKOFF_MIN;
    setConn('sse');
    try { fn(JSON.parse(e.data)); } catch (err) { window.__frameErr = String((err && err.stack) || err); }
  };
  es.addEventListener('state', onFrame(applyState));
  es.addEventListener('delta', onFrame(applyDelta));
  es.addEventListener('patch', onFrame(applyPatchFrame));
  es.onerror = () => {
    // 手动重连（决策 14）：close 后按 backoff 1s→8s 重试，URL 自动携带最新 lastSeq
    es.close();
    setConn('off');
    const delay = S.backoff;
    S.backoff = Math.min(S.backoff * 2, SSE_BACKOFF_MAX);
    setTimeout(connectSSE, delay);
  };
}

function setConn(mode) {
  const dot = $('connDot');
  const txt = $('connText');
  dot.className = 'conn-dot ' + (mode === 'sse' ? 'on' : mode === 'poll' ? 'mid' : mode === 'open' ? 'mid' : 'off');
  txt.textContent =
    mode === 'sse' ? 'SSE 实时' :
    mode === 'open' ? '已连接，等待数据' :
    mode === 'poll' ? '轮询模式' :
    mode === 'wait' ? '连接中…' : '已断开，重连中…';
}

/* --- state 帧：整体应用，仅记录 serverSeq --- */
function applyState(snap) {
  if (!snap || typeof snap !== 'object') return;
  // 竞态防护：启动期 fetch 的旧快照不得覆盖 SSE 已应用的较新状态
  if (typeof snap.serverSeq === 'number' && snap.serverSeq < S.serverSeq) return;
  S.agents = new Map(asArray(snap.agents).filter((a) => a && a.id).map((a) => [a.id, a]));
  S.tasks = new Map(asArray(snap.tasks).filter((t) => t && t.id).map((t) => [t.id, t]));
  S.run = snap.run || null;
  S.events = asArray(snap.events).filter((e) => e && typeof e.seq === 'number').sort((x, y) => x.seq - y.seq);
  S.config = snap.config || {};
  if (typeof snap.serverSeq === 'number') {
    S.serverSeq = Math.max(S.serverSeq, snap.serverSeq);
    S.snapSeq = S.serverSeq; // 水位：快照已含 ≤seq 的全部效果
  }
  S.lastSeq = Math.max(S.lastSeq, S.serverSeq);
  // 清理已消失 agent 的选中态与完成计时
  for (const id of [...S.selectedAgents]) if (!S.agents.has(id)) S.selectedAgents.delete(id);
  for (const id of [...S.completedAt.keys()]) if (!S.agents.has(id)) S.completedAt.delete(id);
  scheduleRender();
}

/* --- delta 帧：追加动态时间线 --- */
function applyDelta(ev) {
  if (!ev || typeof ev.seq !== 'number') return;
  if (ev.seq <= S.snapSeq) { S.lastSeq = Math.max(S.lastSeq, ev.seq); return; } // 重放帧已在快照内
  if (!S.events.some((e) => e.seq === ev.seq)) {
    S.events.push(ev);
    S.events.sort((a, b) => a.seq - b.seq);
    if (S.events.length > 400) S.events = S.events.slice(-400); // 防 log 事件撑爆内存/渲染
  }
  S.lastSeq = Math.max(S.lastSeq, ev.seq);
  scheduleRender();
}

/* --- patch 帧：entities 浅合并（merge-protect） --- */
function applyPatchFrame(data) {
  if (!data || typeof data !== 'object') return;
  if (typeof data.seq === 'number' && data.seq <= S.snapSeq) {
    S.lastSeq = Math.max(S.lastSeq, data.seq);
    return; // 重放帧已在快照内，二次应用会造成状态回退抖动
  }
  const ents = asArray(data.entities);
  for (const ent of ents) {
    if (!ent || !ent.id || !ent.patch || typeof ent.patch !== 'object') continue;
    if (ent.kind === 'agent') applyAgentPatch(ent.id, ent.patch);
    else if (ent.kind === 'task') applyTaskPatch(ent.id, ent.patch);
    else if (ent.kind === 'run') applyRunPatch(ent.patch);
  }
  if (typeof data.seq === 'number') S.lastSeq = Math.max(S.lastSeq, data.seq);
  scheduleRender();
}

function applyAgentPatch(id, patch) {
  const prev = S.agents.get(id);
  const next = prev ? { ...prev, ...patch } : { id, ...patch };
  // ✅ 迁移检测：busy → 非 busy（决策 4）
  if (prev && prev.status === 'busy' && next.status && next.status !== 'busy') {
    S.completedAt.set(id, Date.now());
  }
  if (next.status === 'busy') S.completedAt.delete(id);
  S.agents.set(id, next);
}

function applyTaskPatch(id, patch) {
  if (patch && patch.status === '__removed') { // 后端清场协议：任务移除
    S.tasks.delete(id);
    return;
  }
  const before = S.tasks.get(id);
  const beforeSnap = before ? { status: before.status, a: before.assigneeAgentId, r: before.reviewerAgentId } : null;
  const next = before ? { ...before, ...patch } : { id, ...patch };
  S.tasks.set(id, next);
  // 信封只在帧间 diff 出状态迁移时触发（决策 5）
  if (beforeSnap) maybeEnvelope(beforeSnap, { status: next.status, a: next.assigneeAgentId, r: next.reviewerAgentId });
}

function applyRunPatch(patch) {
  if (R.active) closeReplay(); // 真实运行开始/推进时立即退出回放
  const prevStage = S.run?.stage;
  const prevAwaiting = S.run?.awaiting;
  S.run = S.run ? { ...S.run, ...patch } : { ...patch };
  const st = S.run.stage;
  if (STAGE_STEP[st]) S.lastStageStep = STAGE_STEP[st]; // failed/aborted 不推进
  // 8-bit 音效：阶段切换 / 闸门 / 完成（回放时静音，避免吵）
  if (!R.active) {
    if (st === 'done' && prevStage !== 'done') sfx('done');
    else if (st && st !== prevStage) sfx('stage');
    if (S.run.awaiting && !prevAwaiting) sfx('gate');
  }
}

/* ============================================================
   渲染调度
   ============================================================ */
let renderQueued = false;
let renderDirty = false;
function scheduleRender() {
  renderDirty = true;
  if (renderQueued) return;
  renderQueued = true;
  const paint = () => {
    renderQueued = false;
    if (!renderDirty) return;
    renderDirty = false;
    renderAll();
  };
  if (typeof requestAnimationFrame === 'function') {
    // 后台/被遮挡的标签页会冻结 rAF：250ms 后用定时器兜底补一帧
    requestAnimationFrame(paint);
    setTimeout(() => { if (renderQueued) paint(); }, 250);
  } else {
    setTimeout(paint, 16);
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleRender(); });

function renderAll() {
  renderChips();
  renderTopbar();
  renderStage();
  renderPipeline();
  renderKanban();
  renderFeed();
  renderTeam();
}

/* ============================================================
   顶栏：chips / 按钮 / 行内消息
   ============================================================ */
function renderChips() {
  const wrap = $('agentChips');
  const list = [...S.agents.values()];
  if (!list.length) {
    wrap.innerHTML = '<span class="chips-empty mono">未发现 agent</span>';
    return;
  }
  wrap.innerHTML = list.map((a) => {
    const sel = S.selectedAgents.has(a.id);
    const tip = (a.cli || '?') + (a.version ? ' ' + a.version : '') + ' · ' + (HEALTH_NAME[a.health] || a.health || '');
    return '<button type="button" class="chip' + (sel ? ' on' : '') + '" data-id="' + esc(a.id) + '" title="' + esc(tip) + '">'
      + '<i class="cdot" style="background:' + colorOf(a) + '"></i>' + esc(a.name || a.id) + '</button>';
  }).join('');
}

function isRunActive() {
  if (!S.run) return false;
  const st = S.run.stage;
  return !(st === 'done' || st === 'failed' || st === 'aborted'); // 决策 3
}

function renderTopbar() {
  const active = isRunActive();
  $('startBtn').classList.toggle('hidden', active);
  $('abortBtn').classList.toggle('hidden', !active);
}

let msgTimer = 0;
function showMsg(text, isErr) {
  const el = $('topbarMsg');
  el.textContent = text;
  el.classList.toggle('err', !!isErr);
  el.classList.remove('hidden');
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => el.classList.add('hidden'), isErr ? 10000 : 6000);
}

async function startRun() {
  const btn = $('startBtn');
  if (btn.disabled) return; // Ctrl+Enter 与在途请求竞争防护
  const goal = $('goalInput').value.trim();
  if (goal.length < 10) { showMsg('目标描述至少需要 10 个字符', true); return; }
  const body = {
    goal,
    maxParallel: Number($('maxParallel').value) || 3,
    gates: { spec: $('gateSpecChk').checked, ship: $('gateShipChk').checked },
  };
  if (S.selectedAgents.size) body.agents = [...S.selectedAgents]; // 决策 1
  btn.disabled = true;
  try {
    const res = await fetch(API.runs, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch { /* 无 body */ }
    if (res.ok) {
      if (R.active) closeReplay();
      // 乐观置为进行中，等待 SSE 校正（决策 3）
      S.run = { id: (data && data.runId) || 'pending-' + Date.now(), goal, stage: 'idle', stats: {} };
      S.lastStageStep = 1;
      showMsg('已创建运行 ' + ((data && data.runId) || ''), false);
      renderAll();
    } else if (res.status === 400 || res.status === 409) {
      const code = data && data.error;
      if (code === 'no_agent') {
        showMsg('未发现可用 agent：未检测到本地 CLI 且内置 Mock 已关闭', true);
      } else if (code === 'workspace_is_self') {
        showMsg('不能把 AgentWorks 安装目录本身作为工作区（会被团队改坏）', true);
      } else if (code === 'bad_workspace') {
        showMsg('工作区必须是已存在的干净独立 git 仓库目录', true);
      } else {
        showMsg('请求被拒绝（HTTP ' + res.status + '）：' + ((data && (data.error || data.message)) || '参数不合法'), true);
      }
    } else {
      showMsg('请求失败（HTTP ' + res.status + '）', true);
    }
  } catch (err) {
    showMsg('网络错误：' + err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function abortRun() {
  if (!S.run) return;
  const btn = $('abortBtn');
  btn.disabled = true;
  try {
    const res = await fetch(API.runs + '/' + encodeURIComponent(S.run.id) + '/abort', { method: 'POST' });
    if (res.ok) {
      showMsg('已发送中止指令，等待流水线收尾…', false);
    } else {
      let d = null;
      try { d = await res.json(); } catch { /* 无 body */ }
      const msg = d && d.error === 'no_active_run' ? '当前没有进行中的运行' : (d && d.error ? '：' + d.error : '');
      showMsg('中止失败（HTTP ' + res.status + '）' + msg, true);
    }
  } catch (err) {
    showMsg('网络错误：' + err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function rescan() {
  try {
    const res = await fetch(API.rescan, { method: 'POST' });
    showMsg(res.ok ? '已请求重新扫描 agent' : '重扫请求失败（HTTP ' + res.status + '）', !res.ok);
  } catch (err) {
    showMsg('网络错误：' + err.message, true);
  }
}

/* 人工闸门操作：approve / revise / abort */
async function gateAction(action) {
  if (!S.run || !S.run.awaiting) return;
  const message = $('gateMsg').value.trim();
  if (action === 'revise' && !message) { showMsg('打回时请填写修改意见，团队才能知道改什么', true); return; }
  const btns = [$('gateApprove'), $('gateRevise'), $('gateAbort')];
  btns.forEach((b) => { b.disabled = true; });
  try {
    const res = await fetch(API.runs + '/' + encodeURIComponent(S.run.id) + '/gate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, message }),
    });
    if (res.ok) {
      $('gateMsg').value = '';
      if (action === 'approve') { S.run.awaiting = null; scheduleRender(); }
      showMsg(action === 'approve' ? '已放行，流水线继续' : action === 'revise' ? '已打回，团队按意见修改后再来确认' : '已请求中止', false);
    } else {
      let d = null;
      try { d = await res.json(); } catch { /* 无 body */ }
      const msg = d && d.error === 'not_awaiting' ? '当前没有等待确认的闸门' : (d && d.error ? '：' + d.error : '');
      showMsg('操作失败（HTTP ' + res.status + '）' + msg, true);
    }
  } catch (err) {
    showMsg('网络错误：' + err.message, true);
  } finally {
    btns.forEach((b) => { b.disabled = false; });
  }
}

/* ============================================================
   舞台：房间 / 工位 / 角色 / 头饰 / 气泡 / 信封
   ============================================================ */
function workslotPos(i) {
  const col = i % 3;
  const row = Math.floor(i / 3);
  return { x: 36 + col * 17 + (row > 3 ? (row - 3) * 2 : 0), y: 38 + Math.min(row, 3) * 11 };
}
function frontPos(i, n) {
  const x = Math.min(28, Math.max(4, 11 + (i - (n - 1) / 2) * 7));
  return { x, y: 16 + (i % 2) * 7 };
}

/* 位置映射（spec §10）：idle→工位；spec/spec_review→lead 进需求室；
   build→builder 工位；task/integration_review→reviewer 进评审室；
   ship→lead 进出货区；done→全员前台（决策 6：failed/aborted 同 idle） */
function computePosition(a, idx, n) {
  const stage = (R.active && R.stage) || (S.run ? S.run.stage : 'idle'); // 回放时以回放阶段为准
  if (stage === 'done') return frontPos(idx, n);
  if (stage === 'ship' && a.role === 'lead') return { x: 85, y: 20 };
  if ((stage === 'spec' || stage === 'spec_review') && a.role === 'lead') return { x: 28, y: 20 };
  if ((stage === 'task_review' || stage === 'integration_review') && a.role === 'reviewer') return { x: 40, y: 85 };
  return workslotPos(idx);
}

/* ---------- 像素小动物精灵 ----------
   6 个物种（猫/狗/熊猫/蛙/企鹅/兔），16x14 网格，crispEdges 直角渲染。
   agent.color 用作毛色/项圈色，Mock 三兄弟固定物种。 */
const SPECIES = ['cat', 'dog', 'panda', 'frog', 'penguin', 'rabbit'];
function speciesFor(a) {
  if (a && a.id === 'mock-alpha') return 'cat';
  if (a && a.id === 'mock-beta') return 'dog';
  if (a && a.id === 'mock-gamma') return 'panda';
  return SPECIES[hashStr((a && a.cli || '') + (a && a.id || '')) % SPECIES.length];
}

function animalSVG(sp, c) {
  const D = '#4a3b2a';      // 描边棕
  const K = '#2a2018';      // 深色（眼/爪）
  const W = '#fffdf5';      // 白
  const PK = '#e58ba8';     // 粉（耳/鼻）
  const BK = '#e8a13c';     // 橙（喙/脚）
  const px = (x, y, w, h, f, cls = '') => `<rect x="${x}" y="${y}" width="${w}" height="${h}"${cls ? ` class="${cls}"` : ''} fill="${f}"/>`;
  let s = '<svg viewBox="0 0 16 14" width="48" height="42" shape-rendering="crispEdges" aria-hidden="true">';
  const feet = () => { s += px(5, 13, 2, 1, K, 'leg leg-a') + px(9, 13, 2, 1, K, 'leg leg-b'); };

  if (sp === 'cat') {
    s += px(13, 7, 1, 4, c) + px(14, 6, 1, 2, c)                       // 尾
      + px(4, 0, 2, 3, D) + px(10, 0, 2, 3, D)                          // 耳
      + px(5, 1, 1, 1, PK) + px(10, 1, 1, 1, PK)
      + px(3, 2, 10, 6, D) + px(4, 3, 8, 4, c)                          // 头
      + px(6, 4, 1, 2, K) + px(9, 4, 1, 2, K)                           // 眼
      + px(8, 5, 1, 1, PK)                                              // 鼻
      + px(4, 8, 8, 5, D) + px(5, 9, 6, 3, c);                          // 身
  } else if (sp === 'dog') {
    s += px(3, 2, 2, 4, D) + px(11, 2, 2, 4, D)                         // 垂耳
      + px(3, 3, 1, 2, '#a9805a') + px(12, 3, 1, 2, '#a9805a')
      + px(13, 6, 2, 2, c) + px(12, 7, 1, 2, c)                         // 尾
      + px(3, 2, 10, 6, D) + px(4, 3, 8, 4, c)                          // 头
      + px(6, 4, 1, 1, K) + px(9, 4, 1, 1, K)                           // 眼
      + px(6, 5, 4, 2, W) + px(7, 5, 2, 1, K)                           // 吻部+鼻
      + px(4, 8, 8, 5, D) + px(5, 9, 6, 3, c)                           // 身
      + px(6, 8, 4, 1, '#d9534f');                                      // 项圈
  } else if (sp === 'panda') {
    s += px(3, 0, 3, 3, K) + px(10, 0, 3, 3, K)                         // 耳
      + px(3, 2, 10, 6, D) + px(4, 3, 8, 4, W)                          // 头
      + px(5, 4, 2, 2, K) + px(9, 4, 2, 2, K)                           // 眼斑
      + px(5, 4, 1, 1, W) + px(10, 4, 1, 1, W)
      + px(7, 6, 2, 1, K)                                               // 鼻
      + px(4, 8, 8, 5, D) + px(5, 9, 6, 3, W)                           // 身
      + px(6, 8, 4, 1, c)                                               // 项圈
      + px(3, 9, 1, 3, K) + px(12, 9, 1, 3, K);                         // 臂
  } else if (sp === 'frog') {
    s += px(4, 3, 3, 3, D) + px(10, 3, 3, 3, D)                         // 眼包
      + px(5, 4, 2, 2, W) + px(10, 4, 2, 2, W)
      + px(6, 5, 1, 1, K) + px(10, 5, 1, 1, K)
      + px(3, 5, 10, 7, D) + px(4, 6, 8, 5, c)                          // 身
      + px(6, 8, 4, 1, D)                                               // 嘴
      + px(6, 10, 4, 1, '#e8f0c8')                                      // 肚
      + px(3, 12, 3, 1, K, 'leg leg-a') + px(10, 12, 3, 1, K, 'leg leg-b')  // 脚
    return s + '</svg>';                                                // 蛙脚自绘，不走公共 feet
  } else if (sp === 'penguin') {
    s += px(4, 1, 8, 12, D)                                             // 身
      + px(6, 2, 1, 1, W) + px(9, 2, 1, 1, W)                           // 眼
      + px(7, 3, 2, 2, BK)                                              // 喙
      + px(6, 5, 4, 6, W)                                               // 肚
      + px(3, 6, 1, 5, D) + px(12, 6, 1, 5, D)                          // 翅
      + px(5, 13, 2, 1, BK, 'leg leg-a') + px(9, 13, 2, 1, BK, 'leg leg-b'); // 脚
    return s + '</svg>';
  } else { // rabbit
    s += px(5, 0, 2, 4, c) + px(9, 0, 2, 4, c)                          // 长耳
      + px(5, 1, 1, 2, PK) + px(10, 1, 1, 2, PK)
      + px(3, 4, 10, 5, D) + px(4, 5, 8, 3, c)                          // 头
      + px(6, 6, 1, 1, K) + px(9, 6, 1, 1, K)                           // 眼
      + px(8, 7, 1, 1, PK)                                              // 鼻
      + px(4, 9, 8, 4, D) + px(5, 10, 6, 2, W)                          // 身+白肚
      + px(6, 9, 4, 1, '#d9534f');                                      // 项圈
  }
  feet();
  return s + '</svg>';
}

function renderSlots(n) {
  const layer = $('slots');
  while (layer.children.length < n) layer.appendChild(document.createElement('div'));
  while (layer.children.length > n) layer.lastChild.remove();
  for (let i = 0; i < n; i++) {
    const p = workslotPos(i);
    const el = layer.children[i];
    el.className = 'desk';
    el.style.left = p.x + '%';
    el.style.top = p.y + '%';
  }
}

function renderStage() {
  const layer = $('agentsLayer');
  const list = [...S.agents.values()].filter((a) => a.status !== 'disabled'); // 决策 12
  const n = list.length;
  renderSlots(n);
  const seen = new Set();
  list.forEach((a, i) => {
    let el = agentEls.get(a.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'agent';
      el.dataset.id = a.id;
      el.innerHTML = '<div class="bubble mono hidden"></div>'
        + '<div class="headwear" aria-hidden="true">💤</div>'
        + '<div class="sprite">' + animalSVG(speciesFor(a), colorOf(a)) + '</div>'
        + '<div class="nametag"></div>';
      layer.appendChild(el);
      agentEls.set(a.id, el);
    }
    const pos = computePosition(a, i, n);
    // 走路动画：位置发生变化则切换换腿步态，停下后恢复
    const prev = prevPos.get(a.id);
    if (prev && (prev.x !== pos.x || prev.y !== pos.y)) {
      el.classList.add('walking');
      clearTimeout(walkTimers.get(a.id));
      walkTimers.set(a.id, setTimeout(() => el.classList.remove('walking'), 1500));
    }
    prevPos.set(a.id, pos);
    S.posCache.set(a.id, pos);
    el.style.left = pos.x + '%';
    el.style.top = pos.y + '%';
    el.style.zIndex = String(60 + Math.round(pos.y));
    const tag = el.querySelector('.nametag');
    const name = a.name || a.id;
    if (tag.textContent !== name) tag.textContent = name;
    tag.style.borderColor = colorOf(a);
    seen.add(a.id);
  });
  for (const [id, el] of agentEls) {
    if (!seen.has(id)) {
      el.remove();
      agentEls.delete(id);
      S.posCache.delete(id);
    }
  }
  updateStageHint();
}

function updateStageHint() {
  const hint = $('stageHint');
  if (R.active) { hint.classList.add('hidden'); return; } // 回放中不显示引导
  const agents = [...S.agents.values()];
  const anyEnabled = agents.some((a) => a.status !== 'disabled');
  let text = '';
  if (agents.length === 0 || !anyEnabled) {
    text = '未发现可用 agent：可在 agentworks.config.json 开启内置 Mock（mockEnabled），'
      + '或安装任一支持的 CLI（claude / codex / gemini…）后点成员页的「重新扫描」。';
  } else if (!S.run && S.tasks.size === 0) {
    text = '办公室已就绪。输入目标并「开工」，智能体团队将在这里完成 需求 → 并行实现 → 评审 → 出货 全流程。';
  }
  if (text) {
    hint.innerHTML = '<span>' + esc(text) + '</span>';
    hint.classList.remove('hidden');
  } else {
    hint.classList.add('hidden');
  }
}

/* --- 头饰状态机 + 气泡（500ms 定时器驱动） --- */
function computeHeadwear(a, now) {
  const t = a.currentTaskId ? S.tasks.get(a.currentTaskId) : null; // 决策 13
  if ((t && t.status === 'failed') || a.status === 'error') return '⚠️';
  const c = S.completedAt.get(a.id);
  if (c != null && now - c < DONE_TTL) return '✅';
  if (a.status === 'busy') {
    const t2 = toTs(a.lastOutputAt);
    return (Number.isFinite(t2) && now - t2 < TYPING_TTL) ? '⌨️' : '💭';
  }
  return '💤';
}

setInterval(() => {
  const now = Date.now();
  for (const [id, el] of agentEls) {
    const a = S.agents.get(id);
    if (!a) continue;
    const hw = el.querySelector('.headwear');
    const h = computeHeadwear(a, now);
    if (hw.textContent !== h) hw.textContent = h;
    // 打字前倾：忙碌且有新输出
    const t0 = toTs(a.lastOutputAt);
    el.classList.toggle('typing', a.status === 'busy' && Number.isFinite(t0) && (now - t0) < TYPING_TTL);
    const bubble = el.querySelector('.bubble');
    // 回放时气泡显示回放事件的台词
    const line = (R.active && R.lines[a.name]) || (a.lastLine ? truncate(String(a.lastLine), 60) : '');
    const t = toTs(a.lastOutputAt);
    const show = !!line && (!R.active || R.lines[a.name]) && (!Number.isFinite(t) || R.lines[a.name] || (now - t) < BUBBLE_TTL);
    if (bubble.textContent !== line) bubble.textContent = line;
    bubble.classList.toggle('hidden', !show);
  }
}, 500);

/* --- 信封 ✉️（决策 5/16） --- */
function leadId() {
  const list = [...S.agents.values()].filter((a) => a.status !== 'disabled');
  const lead = list.find((a) => a.role === 'lead') || list.find((a) => a.role === 'reviewer');
  return lead ? lead.id : null;
}

function maybeEnvelope(before, after) {
  if (!before || !after || before.status === after.status) return;
  let fromId = null;
  let toId = null;
  if (after.status === 'in_progress') { fromId = leadId(); toId = after.a; }
  else if (after.status === 'review') { fromId = after.a; toId = after.r; }
  else if (after.status === 'done') { fromId = after.r; toId = leadId(); }
  else if (after.status === 'failed') { fromId = after.r; toId = after.a; }
  if (!fromId || !toId || fromId === toId) return;
  const from = S.posCache.get(fromId);
  const to = S.posCache.get(toId);
  if (!from || !to) return;
  spawnEnvelope(from, to);
}

function spawnEnvelope(from, to) {
  const el = document.createElement('div');
  el.className = 'envelope';
  el.innerHTML = '<span class="lift"><span class="env">✉️</span></span>';
  el.style.setProperty('--fx', from.x + '%');
  el.style.setProperty('--fy', from.y + '%');
  el.style.setProperty('--tx', to.x + '%');
  el.style.setProperty('--ty', to.y + '%');
  $('fxLayer').appendChild(el);
  setTimeout(() => el.remove(), 2300); // 2s 飞行 + 余量
}

/* ---------- 8-bit 音效（WebAudio 现场合成，无音频资源） ---------- */
let actx = null;
let soundOn = localStorage.getItem('aw-sound') !== '0';
function ensureAudio() {
  if (!actx) { try { actx = new (window.AudioContext || window.webkitAudioContext)(); } catch { actx = null; } }
  if (actx && actx.state === 'suspended') actx.resume();
}
document.addEventListener('click', ensureAudio);
function beep(freq, dur = 0.08, delay = 0, vol = 0.05) {
  if (!soundOn || !actx || actx.state !== 'running') return;
  try {
    const o = actx.createOscillator();
    const g = actx.createGain();
    o.type = 'square'; o.frequency.value = freq;
    o.connect(g).connect(actx.destination);
    const t0 = actx.currentTime + delay;
    g.gain.setValueAtTime(vol, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.start(t0); o.stop(t0 + dur + 0.02);
  } catch { /* ignore */ }
}
function sfx(kind) {
  if (kind === 'stage') beep(660, 0.06);
  else if (kind === 'gate') { beep(440, 0.09); beep(440, 0.09, 0.15); }
  else if (kind === 'done') [523, 659, 784, 1046].forEach((f, i) => beep(f, 0.1, i * 0.12, 0.06));
}

/* ---------- 日/夜主题 ---------- */
function applyTheme(th) {
  document.documentElement.dataset.theme = th;
  const b = document.getElementById('themeBtn');
  if (b) b.textContent = th === 'night' ? '☀️' : '🌙';
  try { localStorage.setItem('aw-theme', th); } catch { /* ignore */ }
}
function toggleTheme() {
  applyTheme(document.documentElement.dataset.theme === 'night' ? 'day' : 'night');
  paint();
}
function updateSoundBtn() {
  const b = document.getElementById('soundBtn');
  if (b) b.textContent = soundOn ? '🔊' : '🔇';
  if (b) b.classList.toggle('on', soundOn);
}
function toggleSound() {
  soundOn = !soundOn;
  try { localStorage.setItem('aw-sound', soundOn ? '1' : '0'); } catch { /* ignore */ }
  updateSoundBtn();
}

/* ---------- 回放器：让小动物重演一场历史运行 ---------- */
async function openReplay() {
  const r = await fetch('/api/runs').then((x) => x.json()).catch(() => null);
  const runs = r?.runs || [];
  if (!runs.length) { showMsg('还没有可回放的运行：先跑一场再来'); return; }
  document.body.classList.remove('panel-open');
  $('replaySel').innerHTML = runs.map((x) =>
    `<option value="${esc(x.id)}">${esc(x.id)} · ${new Date(x.mtime || Date.now()).toLocaleString()}</option>`).join('');
  $('replayCard').classList.remove('hidden');
  await loadReplayRun(runs[0].id);
}
async function loadReplayRun(id) {
  replayPause();
  const d = await fetch(`/api/runs/${encodeURIComponent(id)}/events`).then((x) => x.json()).catch(() => null);
  R.events = d?.events || [];
  R.idx = 0; R.stage = 'idle'; R.lines = {}; R.active = true;
  $('replayBar').max = Math.max(0, R.events.length - 1);
  $('replayBar').value = 0;
  replayApplyUpTo(0);
}
function replayEvent(e) {
  if (!e) return;
  if (e.type === 'stage') R.stage = e.verb || R.stage;
  else if (e.type === 'log' && e.actor) R.lines[e.actor] = e.summary || '';
}
function replayApplyUpTo(n) {
  R.stage = 'idle'; R.lines = {};
  for (let i = 0; i <= n && i < R.events.length; i++) replayEvent(R.events[i]);
  R.idx = n;
  paintReplay();
  scheduleRender();
}
function paintReplay() {
  const e = R.events[R.idx];
  $('replayBar').value = R.idx;
  $('replayEvent').textContent = e ? `#${R.idx + 1} ${fmtTime(e.ts)} ${e.actor || '系统'}: ${e.summary || ''}` : '（播放或拖动进度条）';
  $('replayTicker').classList.toggle('hidden', !R.active);
  if (R.active) {
    $('replayTickerSeq').textContent = `${R.idx + 1}/${R.events.length}`;
    $('replayTickerText').textContent = e ? `${e.actor || '系统'}: ${e.summary || ''}` : '';
  }
}
function replayTick() {
  if (R.idx >= R.events.length - 1) { replayPause(); showMsg('回放结束'); return; }
  R.idx += 1;
  replayEvent(R.events[R.idx]);
  paintReplay();
  scheduleRender();
}
function replayPlayPause() {
  if (!R.active) return;
  if (R.playing) replayPause();
  else {
    R.playing = true;
    $('replayPlay').textContent = '⏸ 暂停';
    R.timer = setInterval(replayTick, 650 / R.speed);
  }
}
function replayPause() {
  R.playing = false;
  const b = $('replayPlay');
  if (b) b.textContent = '▶ 播放';
  if (R.timer) { clearInterval(R.timer); R.timer = null; }
}
function replaySpeedToggle() {
  R.speed = R.speed === 1 ? 2 : R.speed === 2 ? 4 : 1;
  $('replaySpeed').textContent = R.speed + '×';
  if (R.playing) { if (R.timer) clearInterval(R.timer); R.timer = setInterval(replayTick, 650 / R.speed); }
}
function closeReplay() {
  replayPause();
  R.active = false;
  $('replayCard').classList.add('hidden');
  $('replayTicker').classList.add('hidden');
  scheduleRender();
}

/* ============================================================
   Tab：流水线
   ============================================================ */
function renderPipeline() {
  const run = S.run;
  const card = $('runCard');
  const list = $('pipeline');
  const empty = $('pipelineEmpty');
  if (!run) {
    card.classList.add('hidden');
    list.classList.add('hidden');
    empty.classList.remove('hidden');
    return;
  }
  card.classList.remove('hidden');
  list.classList.remove('hidden');
  empty.classList.add('hidden');

  const stage = run.stage || 'idle';
  const terminal = stage === 'failed' || stage === 'aborted';
  const stepIdx = STAGE_STEP[stage] || S.lastStageStep || 1; // 决策 6
  // 任务评审与并行实现重叠：build 期间存在 review 中任务则同步点亮第 5 步
  const reviewLive = stage === 'build' && [...S.tasks.values()].some((t) => t.status === 'review');

  const badge = $('runStageBadge');
  badge.textContent = (run.awaiting ? '⏸ ' : '') + (STAGE_NAME[stage] || stage);
  badge.className = 'badge ' + (run.awaiting ? 'badge-wait' : terminal ? 'badge-danger' : stage === 'done' ? 'badge-ok' : 'badge-run');

  $('runGit').textContent = run.gitMode ? 'git:' + run.gitMode : '';
  $('runGoal').textContent = run.goal || '（无目标）';

  const st = run.stats || {}; // 决策 15
  const stageStart = run.stageAt && run.stageAt[stage];
  const stageDur = stageStart ? ' ｜ 本阶段 ' + Math.max(0, Math.round((Date.now() - stageStart) / 1000)) + 's' : '';
  $('runMeta').textContent =
    '更新于 ' + fmtTime(run.updatedAt) +
    ' ｜ 任务 ' + (st.tasksDone ?? 0) + '/' + (st.tasksTotal ?? 0) +
    ' ｜ issue ' + (st.issues ?? 0) +
    ' ｜ 文件 ' + (st.filesChanged ?? 0) + stageDur;

  const banner = $('runBanner');
  if (terminal) {
    banner.textContent = (stage === 'aborted' ? '运行已中止' : '运行失败') + (run.error ? '：' + run.error : '');
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }

  // 人工闸门卡片
  const gate = $('gateCard');
  if (run.awaiting) {
    $('gateKind').textContent = run.awaiting === 'spec' ? '规格' : '出货';
    gate.classList.remove('hidden');
  } else {
    gate.classList.add('hidden');
  }

  // 运行统计（步数/耗时/token/成本）
  const stats = run.agentStats || {};
  const rows = Object.entries(stats)
    .filter(([, v]) => v && v.steps)
    .sort((x, y) => y[1].ms - x[1].ms)
    .slice(0, 8)
    .map(([id, v]) => {
      const a = S.agents.get(id);
      const toks = (v.inTok || v.outTok) ? ` ｜ ↑${fmtK(v.inTok)} ↓${fmtK(v.outTok)} tok` : '';
      const cost = v.cost ? ` ｜ $${v.cost < 1 ? v.cost.toFixed(4) : v.cost.toFixed(2)}` : '';
      return '<div class="stat-row">' + esc(a ? (a.name || a.id) : id)
        + '<span class="dim"> · ' + v.steps + ' 步 · ' + fmtDur(v.ms) + toks + cost + '</span></div>';
    });
  $('agentStatsBox').innerHTML = rows.length
    ? '<div class="stat-head">统计</div>' + rows.join('')
    : '';

  list.innerHTML = STEPS.map((name, i) => {
    const no = i + 1;
    const isCur = no === stepIdx || (no === 5 && reviewLive);
    const cls = no < stepIdx && !(no === 5 && reviewLive) ? ' done' : isCur ? (terminal ? ' current interrupted' : ' current') : '';
    const mark = no < stepIdx && !(no === 5 && reviewLive) ? '✓' : String(no);
    const now = isCur && !terminal ? '<span class="pl-now mono">◀ 进行中</span>' : '';
    return '<li class="pl-step' + cls + '"><span class="idx mono">' + mark + '</span><span>' + name + '</span>' + now + '</li>';
  }).join('');
}

/* ============================================================
   Tab：看板
   ============================================================ */
function renderKanban() {
  const wrap = $('kanban');
  const filter = S.selectedAgents;
  wrap.innerHTML = TASK_COLS.map(([key, label]) => {
    const tasks = [...S.tasks.values()]
      .filter((t) => t.status === key)
      .filter((t) => filter.size === 0 || filter.has(t.assigneeAgentId)); // 决策 2
    const cards = tasks.map((t) => {
      const ag = t.assigneeAgentId ? S.agents.get(t.assigneeAgentId) : null;
      const open = asArray(t.issues).filter((i) => i && i.status === 'open').length;
      const meta = '<span class="kassignee">' + (ag ? esc(ag.name) : '未分派') + '</span>'
        + (open ? '<span class="kbadge">' + open + ' issue</span>' : '')
        + (t.fixRounds ? '<span class="kfix mono">R' + esc(t.fixRounds) + '</span>' : '');
      return '<div class="kcard" data-task="' + esc(t.id) + '" style="border-left-color:' + (ag ? colorOf(ag) : '#555b6b') + '">'
        + '<div class="ktitle">' + esc(t.title || t.id) + '</div>'
        + '<div class="kmeta">' + meta + '</div></div>';
    }).join('');
    return '<div class="kcol"><div class="kcol-head"><span>' + label + '</span>'
      + '<span class="kcount mono">' + tasks.length + '</span></div>'
      + '<div class="kcol-body">' + (cards || '<div class="kempty">—</div>') + '</div></div>';
  }).join('');
}

function openTaskModal(id) {
  const t = S.tasks.get(id);
  if (!t) return;
  $('modalTitle').textContent = t.title || t.id;
  const ag = t.assigneeAgentId ? S.agents.get(t.assigneeAgentId) : null;
  const rv = t.reviewerAgentId ? S.agents.get(t.reviewerAgentId) : null;
  const issues = asArray(t.issues);
  const files = asArray(t.files).map(String);
  const acc = Array.isArray(t.acceptance) ? t.acceptance.map(String) : (t.acceptance ? [String(t.acceptance)] : []);
  const sevName = { high: '高', medium: '中', low: '低' };

  let html = '<div class="mrow">'
    + '<span class="b b-status-' + esc(t.status) + '">' + (TASK_STATUS_NAME[t.status] || esc(t.status)) + '</span>'
    + '<span class="mdim">实现：' + (ag ? esc(ag.name) : '—')
    + ' ｜ 评审：' + (rv ? esc(rv.name) : '—')
    + ' ｜ 修复轮次：' + esc(t.fixRounds ?? 0) + '</span></div>';

  html += '<h4>描述</h4><p class="mpre">' + esc(t.description || '（无）') + '</p>';
  html += '<h4>产出文件（' + files.length + '）</h4>';
  html += files.length
    ? '<ul class="mfiles">' + files.map((f) => '<li><code>' + esc(f) + '</code></li>').join('') + '</ul>'
    : '<p class="mdim">（无）</p>';
  html += '<h4>验收标准</h4>';
  html += acc.length
    ? '<ul class="macc">' + acc.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>'
    : '<p class="mdim">（无）</p>';
  html += '<h4>Issues（' + issues.length + '）</h4>';
  html += issues.length
    ? issues.map((i) => '<div class="missue sev-' + esc(i.severity || 'low') + '">'
        + '<span class="msev mono">' + (sevName[i.severity] || esc(i.severity || '?')) + '</span>'
        + '<span class="mbody">' + esc(i.body || '') + '</span>'
        + '<span class="mst ' + (i.status === 'open' ? 'st-open' : 'st-fixed') + '">' + (i.status === 'open' ? '未修' : '已修') + '</span>'
        + '</div>').join('')
    : '<p class="mdim">（无）</p>';

  $('modalBody').innerHTML = html;
  $('modal').classList.remove('hidden');
}

function closeModal() {
  $('modal').classList.add('hidden');
}

/* ============================================================
   Tab：动态（正序贴底自动滚动，决策 7）
   ============================================================ */
function renderFeed() {
  if (!$('tab-feed').classList.contains('active')) return; // 隐藏页签不重建，防长 run 卡顿
  const pane = $('tab-feed');
  const el = $('feed');
  const atBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 8;
  const prevTop = pane.scrollTop;
  const filter = S.selectedAgents;
  const evs = S.events.filter((e) => {
    if (filter.size === 0) return true;
    if (!S.agents.has(e.actor)) return true; // 非 agent 身份（系统等）不过滤
    return filter.has(e.actor);
  });
  el.innerHTML = evs.length
    ? evs.map((e) => {
        const ag = S.agents.get(e.actor);
        const name = ag ? (ag.name || ag.id) : (e.actor || '系统');
        const imp = e.importance >= 4 ? ' imp' : '';
        return '<div class="frow' + imp + '">'
          + '<span class="ftime mono">' + fmtTime(e.ts) + '</span>'
          + '<span class="faction" style="color:' + (ag ? colorOf(ag) : 'var(--dim)') + '">' + esc(name) + '</span>'
          + '<span class="fsum">' + esc(e.summary || '') + '</span>'
          + '</div>';
      }).join('')
    : '<div class="empty">暂无动态。开工后这里会实时滚动流水线事件。</div>';
  if (atBottom) pane.scrollTop = pane.scrollHeight;
  else pane.scrollTop = prevTop;
}

/* ============================================================
   Tab：成员
   ============================================================ */
function renderTeam() {
  const all = [...S.agents.values()];
  const usable = all.filter((a) => a.status !== 'disabled' && a.health !== 'unavailable'); // 决策 8
  $('teamSummary').textContent = '发现 ' + all.length + ' 个本地 agent（' + usable.length + ' 可用）';
  const filter = S.selectedAgents;
  const list = all.filter((a) => filter.size === 0 || filter.has(a.id));
  $('teamGrid').innerHTML = list.map((a) => {
    const task = a.currentTaskId ? S.tasks.get(a.currentTaskId) : null;
    const bypass = /bypass/i.test(String(a.detail || ''));
    const badges = [];
    if (a.kind === 'mock') badges.push('<span class="b b-mock">内置</span>');
    if (S.run && S.run.selfReview && S.run.cast && (a.id === S.run.cast.leadId || a.id === S.run.cast.reviewerId)) {
      badges.push('<span class="b b-warn" title="团队只有一名成员，评审为自审（降级）">⚠ 自审</span>');
    }
    badges.push('<span class="b b-health-' + esc(a.health || 'probe') + '">' + (HEALTH_NAME[a.health] || esc(a.health || '?')) + '</span>');
    badges.push('<span class="b b-role">' + (ROLE_NAME[a.role] || esc(a.role || '待命')) + '</span>');
    badges.push('<span class="b b-status-' + esc(a.status || 'available') + '">' + (STATUS_NAME[a.status] || esc(a.status || '?')) + '</span>');
    if (bypass) badges.push('<span class="b b-warn" title="profile 权限覆盖为 bypass 级">⚠ bypass</span>');
    let detail = '';
    if (a.detail && (a.health === 'unavailable' || bypass)) {
      detail = '<div class="tdetail">' + esc(a.detail) + '</div>';
    }
    return '<div class="tcard" style="border-top:4px solid ' + colorOf(a) + '">'
      + '<div class="tname">' + esc(a.name || a.id) + '</div>'
      + '<div class="tcli mono">' + esc(a.cli || '?') + (a.version ? ' @ ' + esc(a.version) : '') + '</div>'
      + '<div class="tbadges">' + badges.join('') + '</div>'
      + '<div class="tline">当前任务：' + (task ? esc(task.title) : '—') + '</div>'
      + detail
      + '</div>';
  }).join('') || '<div class="empty">未发现任何 agent。点右上「重新扫描」或检查 CLI 安装。</div>';
}

/* ============================================================
   轮询兜底（spec G）
   ============================================================ */
async function pollFallback() {
  if (S.everFrame) return; // SSE 收到过任一帧即不再兜底（决策 9/14）
  try {
    const res = await fetch(API.state + '?lastSeq=' + S.lastSeq);
    if (res.ok) {
      applyState(await res.json());
      setConn('poll');
    }
  } catch { /* 服务未就绪，下个周期再试 */ }
}

async function fetchHealth() {
  try {
    const res = await fetch(API.health);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const h = await res.json();
    $('healthInfo').textContent = '服务 v' + (h.version ?? '?') + ' · 已运行 ' + Math.round(h.uptime ?? 0) + 's · 仅本机可访问';
  } catch {
    $('healthInfo').textContent = '服务未响应（确认已运行 node server.mjs）';
  }
}

/* ============================================================
   事件绑定与启动
   ============================================================ */
function bindUI() {
  $('startBtn').addEventListener('click', startRun);
  $('abortBtn').addEventListener('click', abortRun);
  $('rescanBtn').addEventListener('click', rescan);
  $('gateApprove').addEventListener('click', () => gateAction('approve'));
  $('gateRevise').addEventListener('click', () => gateAction('revise'));
  $('gateAbort').addEventListener('click', () => gateAction('abort'));
  $('themeBtn').addEventListener('click', toggleTheme);
  $('soundBtn').addEventListener('click', toggleSound);
  $('replayBtn').addEventListener('click', openReplay);
  $('replayClose').addEventListener('click', closeReplay);
  $('replayPlay').addEventListener('click', replayPlayPause);
  $('replaySpeed').addEventListener('click', replaySpeedToggle);
  $('replaySel').addEventListener('change', (e) => loadReplayRun(e.target.value));
  $('replayBar').addEventListener('input', (e) => {
    if (!R.active) return;
    replayApplyUpTo(Number(e.target.value) || 0);
  });
  $('menuBtn').addEventListener('click', () => document.body.classList.toggle('panel-open'));
  $('panelClose').addEventListener('click', () => document.body.classList.remove('panel-open'));
  $('stage').addEventListener('click', (e) => {
    if (e.target && e.target.closest && e.target.closest('#replayCard')) return;
    if (window.innerWidth <= 920) document.body.classList.remove('panel-open');
  });
  $('maxParallel').addEventListener('input', () => { $('parallelVal').textContent = $('maxParallel').value; });
  $('goalInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') startRun();
  });

  $('tabs').addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (!b) return;
    document.querySelectorAll('#tabs .tab').forEach((t) => t.classList.toggle('active', t === b));
    document.querySelectorAll('.tabpane').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + b.dataset.tab));
    if (b.dataset.tab === 'feed') renderFeed(); // 进入动态页时贴到最新
  });

  $('agentChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const id = chip.dataset.id;
    if (S.selectedAgents.has(id)) S.selectedAgents.delete(id);
    else S.selectedAgents.add(id);
    renderChips();
    renderKanban();
    renderFeed();
    renderTeam();
  });

  $('kanban').addEventListener('click', (e) => {
    const card = e.target.closest('.kcard');
    if (card) openTaskModal(card.dataset.task);
  });

  $('modalClose').addEventListener('click', closeModal);
  $('modalMask').addEventListener('click', closeModal);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
}

function bootstrap() {
  bindUI();
  applyTheme(localStorage.getItem('aw-theme') || 'day');
  updateSoundBtn();
  renderAll();
  connectSSE();
  // 立即引导一次全量 state（SSE 首帧之外的兜底，决策 9）
  fetch(API.state + '?lastSeq=' + S.lastSeq)
    .then((r) => (r.ok ? r.json() : null))
    .then((snap) => { if (snap) applyState(snap); })
    .catch(() => { /* 等 SSE / 轮询兜底 */ });
  fetchHealth();
  setInterval(pollFallback, POLL_INTERVAL); // 每 5s 检查：一次帧都没收到则拉 /api/state
}

bootstrap();
