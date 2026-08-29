import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { RUNS_DIR } from './config.mjs';
import { genId, nowIso, safeJoin, walkFiles, sha256, truncate } from './util.mjs';
import { runAgent } from './runner.mjs';

function httpError(status, code) {
  const e = new Error(code);
  e.status = status;
  e.code = code;
  return e;
}

export class Orchestrator {
  constructor({ store, roster, config, profiles, runtime }) {
    this.store = store;
    this.roster = roster;
    this.config = config;
    this.profiles = profiles;
    this.runtime = runtime; // Map(agentId -> {spawnCmd, profile})
    this.chain = Promise.resolve();
    this.aborted = false;
    this.abortCtl = null;
    this.starting = false;
    this.gateWaiter = null;
    this.gateRevises = {};
    this._leadSession = null;
    this._specText = '';
    this.runSeq = 0;
  }

  hasActiveRun() {
    return !!this.store.run && !['done', 'failed', 'aborted'].includes(this.store.run.stage);
  }

  async start({ goal, workspace = null, agents: preferIds = null, maxParallel = null, gates = null }) {
    if (this.starting || this.hasActiveRun()) throw httpError(409, 'run_in_progress');
    this.starting = true;
    try {
      return await this.#startInner({ goal, workspace, preferIds, maxParallel, gates });
    } finally {
      this.starting = false;
    }
  }

  async #startInner({ goal, workspace = null, agents: preferIds = null, maxParallel = null, gates = null }) {
    // 开新 run 前清场：广播任务移除，避免前端残留幽灵卡
    for (const t of [...this.store.tasks.values()]) this.store.patch('task', t.id, { status: '__removed' });
    this.store.tasks.clear();
    for (const a of this.store.agents.values()) this.store.patch('agent', a.id, { role: 'idle', currentTaskId: null });
    const cast = this.roster.assignCast({ preferIds });
    if (!cast) throw httpError(409, 'no_agent');

    const runId = genId('run');
    const runDir = path.join(RUNS_DIR, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const promptsAbs = path.join(runDir, 'prompts');
    const { wsAbs, gitMode } = await this.#prepareWorkspace(runDir, workspace);

    this.aborted = false;
    this.abortCtl = new AbortController();
    this.gateWaiter = null;
    this.gateRevises = { spec: 0, ship: 0 };
    this._leadSession = null;
    this._specText = '';
    const gateCfg = this.config.gates || {};
    const run = {
      id: runId, goal, dir: runDir, promptsAbs, workspaceAbs: wsAbs,
      stage: 'idle', stageAt: { idle: Date.now() }, gitMode, cast, selfReview: cast.leadId === cast.reviewerId,
      maxParallel: Math.max(1, Math.min(Number(maxParallel) || this.config.maxParallel, 6)),
      gates: {
        spec: gates?.autoGate ? false : !!(gates?.spec ?? gateCfg.spec ?? true),
        ship: gates?.autoGate ? false : !!(gates?.ship ?? gateCfg.ship ?? true),
      },
      awaiting: null,
      agentStats: {},
      stats: { tasksTotal: 0, tasksDone: 0, issues: 0, filesChanged: 0 },
      createdAt: nowIso(), updatedAt: nowIso(), error: null,
    };
    this.store.run = run;
    this.store.openRunFile(runDir);
    this.store.patch('run', runId, {
      id: runId, goal, dir: runDir, workspaceAbs: wsAbs, stage: 'idle', gitMode,
      cast, selfReview: run.selfReview, maxParallel: run.maxParallel, stats: run.stats, createdAt: run.createdAt,
    });
    this.store.emit('run', 'system', 'created', {
      summary: `开工：${truncate(goal, 80)}（git 模式：${gitMode || 'subdirs'}，团队 lead=${this.store.agents.get(cast.leadId)?.name}）`,
      importance: 4,
    });
    this.chain = this.chain.then(() => this.#pipeline()).catch((err) => this.#fail(err));
    return runId;
  }

  abort() {
    if (!this.hasActiveRun() && !this.gateWaiter) return false;
    this.aborted = true;
    try { this.abortCtl?.abort(); } catch { /* ignore */ }
    // 唤醒闸门等待者，让流水线走到中止路径
    if (this.gateWaiter) {
      const w = this.gateWaiter;
      this.gateWaiter = null;
      w({ action: 'abort', message: '' });
    }
    return true;
  }

  // 人工闸门决议入口（POST /api/runs/:id/gate）
  resolveGate(decision) {
    if (!this.store.run || !this.store.run.awaiting || !this.gateWaiter) return false;
    const w = this.gateWaiter;
    this.gateWaiter = null;
    const action = decision?.action === 'approve' ? 'approve'
      : decision?.action === 'abort' ? 'abort' : 'revise';
    w({ action, message: String(decision?.message || '') });
    return true;
  }

  #check() {
    if (this.aborted) throw new Error('aborted');
  }

  #fail(err) {
    const run = this.store.run;
    this.store.closeRunFile();
    if (!run) return;
    if (this.aborted || err?.message === 'aborted') {
      this.store.patch('run', run.id, { stage: 'aborted', awaiting: null });
      this.store.emit('run', 'system', 'aborted', { summary: '运行已中止（工作区保留）', importance: 4 });
    } else {
      this.store.patch('run', run.id, { stage: 'failed', awaiting: null, error: truncate(err?.message || String(err), 300) });
      this.store.emit('run', 'system', 'failed', { summary: `运行失败：${truncate(err?.message || err, 200)}`, importance: 5 });
    }
    for (const t of this.store.tasks.values()) {
      if (t.status === 'in_progress' || t.status === 'review') this.store.patch('task', t.id, { status: 'failed' });
    }
  }

  #stage(s) {
    const run = this.store.run;
    this.store.patch('run', run.id, { stage: s, stageAt: { ...(run.stageAt || {}), [s]: Date.now() } });
    this.store.emit('stage', 'system', s, { summary: `阶段 → ${s}`, importance: 3 });
  }

  // ---------- 基础设施 ----------

  #git(args, cwd, timeoutMs = 60000) {
    return new Promise((resolve) => {
      execFile('git', args, { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
        (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') }));
    });
  }

  async #prepareWorkspace(runDir, workspaceIn) {
    const runWs = path.join(runDir, 'workspace');
    let wsAbs = runWs;
    if (workspaceIn) {
      const w = path.resolve(workspaceIn);
      const depth = w.split(/[\\/]/).filter(Boolean).length;
      const isDir = (() => { try { return fs.statSync(w).isDirectory(); } catch { return false; } })();
      if (w === ROOT) throw httpError(400, 'workspace_is_self'); // 自保护：不许把安装目录自己当工作区
      if (!isDir || depth <= 2) throw httpError(400, 'bad_workspace');
      const hasGit = fs.existsSync(path.join(w, '.git'));
      let clean = false;
      if (hasGit) {
        const s = await this.#git(['status', '--porcelain'], w, 15000);
        clean = s.ok && s.stdout.trim() === '';
      }
      if (hasGit && clean) {
        wsAbs = w;
      } else {
        fs.cpSync(w, runWs, { recursive: true });
        this.store.emit('run', 'system', 'copy_workspace', {
          summary: 'workspace 需为干净的独立 git 仓库，已复制副本到 runs/ 下处理',
          importance: 3,
        });
      }
    }
    fs.mkdirSync(wsAbs, { recursive: true });
    const probe = await this.#git(['rev-parse', '--git-dir'], wsAbs, 15000);
    if (!probe.ok) {
      const init = await this.#git(['init'], wsAbs, 15000);
      if (!init.ok) return { wsAbs, gitMode: null }; // 无 git：subdirs 模式
    }
    await this.#git(['config', 'user.name', 'agentworks'], wsAbs, 15000);
    await this.#git(['config', 'user.email', 'agentworks@local'], wsAbs, 15000);
    const head = await this.#git(['rev-parse', 'HEAD'], wsAbs, 15000);
    if (!head.ok) {
      const c = await this.#git(['commit', '--allow-empty', '-m', 'init'], wsAbs, 15000);
      if (!c.ok) return { wsAbs, gitMode: 'subdirs' }; // 空仓库提交失败（如 git 未配置且禁用了占位身份）
    }
    return { wsAbs, gitMode: 'worktree' };
  }

  async #askAgent(agentId, { role, step = '', prompt, cwd, ctx = {}, timeoutMs = null, sessionId = null }) {
    const agent = this.store.agents.get(agentId);
    if (!agent) throw new Error(`agent 不存在: ${agentId}`);
    this.store.patch('agent', agentId, { status: 'busy', lastOutputAt: Date.now() });
    const rt = this.runtime.get(agentId);
    try {
      const res = await runAgent({
        agent, profile: rt?.profile, spawnCmd: rt?.spawnCmd, prompt, role, cwd,
        promptsAbs: this.store.run.promptsAbs,
        taskTimeoutMs: timeoutMs || this.config.taskTimeoutMs,
        signal: this.abortCtl?.signal,
        ctx: { ...ctx, step, goal: this.store.run.goal, run: this.store.run },
        sessionId,
        onLine: (line) => {
          this.store.patch('agent', agentId, { lastLine: truncate(line, 120), lastOutputAt: Date.now() });
          this.store.emit('log', agent.name, 'output', { object: agentId, summary: truncate(line, 200), importance: 1 });
        },
      });
      // 统一失败语义：被杀/非零退出且无产物 → 抛错（任务 failed / run failed），绝不静默放行
      if (res.killed) throw new Error(`agent ${agent.name} 超时或被中止`);
      if (res.exitCode !== 0 && !res.text) {
        throw new Error(`agent ${agent.name} 执行失败：${truncate(res.spawnError || res.errorText || ('exit ' + res.exitCode), 160)}`);
      }
      // 会话续接事件（传入 sessionId 且返回了新 id 才算续接）
      if (sessionId && res.sessionId) {
        this.store.emit('chat', agent.name, 'session_resume', {
          object: agentId, summary: `会话续接 ${String(res.sessionId).slice(0, 14)}…`, importance: 2,
        });
      }
      // 运行统计聚合（步数/耗时/输出量/真实 token 与成本）
      const run = this.store.run;
      if (run) {
        const st = run.agentStats[agentId] || { steps: 0, ms: 0, bytes: 0, inTok: 0, outTok: 0, cost: 0 };
        st.steps += 1;
        st.ms += res.durationMs || 0;
        st.bytes += Buffer.byteLength(res.text || '', 'utf8');
        if (res.usage) {
          st.inTok += res.usage.inTok || 0;
          st.outTok += res.usage.outTok || 0;
          st.cost = +(st.cost + (res.usage.cost || 0)).toFixed(5);
        }
        run.agentStats[agentId] = st;
        // 深拷贝入帧：环形缓冲里的旧帧不能共享会被继续累加的活引用
        this.store.patch('run', run.id, { agentStats: { ...run.agentStats, [agentId]: { ...st } } });
      }
      return res;
    } finally {
      this.store.patch('agent', agentId, { status: 'available', lastOutputAt: Date.now() });
    }
  }

  // ---------- 人工闸门 ----------

  async #gate(kind) {
    const run = this.store.run;
    this.store.patch('run', run.id, { awaiting: kind });
    this.store.emit('run', 'system', 'gate_wait', {
      summary: kind === 'spec' ? '人工闸门：请确认规格后放行' : '人工闸门：请确认出货',
      importance: 5,
    });
    let revises = 0;
    while (true) {
      const decision = await new Promise((resolve) => { this.gateWaiter = resolve; });
      this.gateWaiter = null;
      if (this.aborted || decision.action === 'abort') {
        this.abort();
        throw new Error('aborted');
      }
      if (decision.action === 'approve') break;
      revises++;
      if (revises > 2) {
        this.store.emit('run', 'system', 'gate_force', { summary: '打回超过 2 次，自动放行继续', importance: 4 });
        break;
      }
      this.#check();
      // revise 执行期间关闭闸门窗口（此时 POST /gate 应得 409），改完重新开放等待
      this.store.patch('run', run.id, { awaiting: null });
      if (kind === 'spec') {
        await this.#reviseSpec(run, [{ severity: 'high', body: decision.message || '人工意见（未填写）' }], '人工');
        this.#check();
      } else {
        await this.#askAgent(run.cast.leadId, {
          role: 'lead', step: 'ship_fix',
          prompt: shipFixPrompt(run.goal, decision.message || ''), cwd: run.workspaceAbs,
        });
        this.#check();
        this.store.emit('run', 'system', 'gate_revised', { summary: '已按人工意见修改，再次等待确认', importance: 4 });
      }
      this.store.patch('run', run.id, { awaiting: kind });
    }
    this.store.patch('run', run.id, { awaiting: null });
    this.store.emit('run', 'system', 'gate_pass', {
      summary: kind === 'spec' ? '规格已人工确认，开工实现' : '出货已人工确认',
      importance: 4,
    });
  }

  // SPEC 修订（评审意见或人工意见共用；lead 续会话）
  async #reviseSpec(run, issues, source) {
    const revRes = await this.#askAgent(run.cast.leadId, {
      role: 'lead', step: 'spec_revise', cwd: run.workspaceAbs,
      prompt: reviseSpecPrompt(this._specText, issues),
      sessionId: this._leadSession,
    });
    if (this._leadSession && !revRes.sessionId) {
      this._leadSession = null; // 续接失败降级
      this.store.emit('run', 'system', 'session_drop', { summary: '主控会话续接失败，降级为新会话', importance: 3 });
    } else if (revRes.sessionId) {
      this._leadSession = revRes.sessionId;
    }
    if (revRes.text) this._specText = revRes.text;
    const revised = this.#parseTasksJson(revRes.text);
    if (revised) {
      for (const t of [...this.store.tasks.values()]) {
        if (t.status === 'backlog') {
          this.store.patch('task', t.id, { status: '__removed' });
          this.store.tasks.delete(t.id);
        }
      }
      for (const t of revised) this.#createTask(t, run);
      fs.appendFileSync(path.join(run.dir, 'spec.md'), `\n\n---\n\n# SPEC（${source}修订）\n\n${revRes.text || ''}`, 'utf8');
      this.store.patch('run', run.id, { stats: { ...this.store.run.stats, tasksTotal: revised.length } });
    }
    this.store.emit('run', 'system', 'spec_revised', {
      summary: source === '人工' ? 'SPEC 已按人工意见修订' : 'SPEC 已按评审意见修订',
      importance: 3,
    });
  }

  // ---------- 结构化产物解析 ----------

  #parseTasksJson(text) {
    const m = String(text || '').match(/<tasks-json>([\s\S]*?)<\/tasks-json>/i);
    if (!m) return null;
    const raw = m[1].trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return null; }
    const arr = Array.isArray(parsed) ? parsed : parsed?.tasks;
    if (!Array.isArray(arr) || !arr.length) return null;
    const owner = new Map();
    const out = arr.slice(0, 6).map((t, i) => {
      const files = (Array.isArray(t?.files) ? t.files : [])
        .map((f) => String(f).split('\\').join('/').replace(/^\.?\//, ''))
        .filter((f) => f && !f.startsWith('..') && !path.isAbsolute(f));
      return {
        id: `t${i + 1}`,
        title: String(t?.title || `任务${i + 1}`).slice(0, 120),
        description: String(t?.description || '').slice(0, 2000),
        files,
        acceptance: String(t?.acceptance || '').slice(0, 500),
      };
    });
    // files 两两不相交：相交文件归先声明任务（等效合并），并记录
    let merged = 0;
    for (const t of out) {
      const keep = [];
      for (const f of t.files) {
        if (owner.has(f)) { merged++; continue; }
        owner.set(f, t.id);
        keep.push(f);
      }
      t.files = keep;
    }
    if (merged) this.store.emit('run', 'system', 'tasks_merged', { summary: `${merged} 个文件被多个任务声明，已归入先声明任务`, importance: 4 });
    return out;
  }

  #parseReviewJson(text) {
    const m = String(text || '').match(/<review-json>([\s\S]*?)<\/review-json>/i);
    if (!m) return null;
    const raw = m[1].trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    try {
      const parsed = JSON.parse(raw);
      return {
        verdict: parsed.verdict === 'approve' ? 'approve' : 'revise',
        issues: Array.isArray(parsed.issues) ? parsed.issues.slice(0, 5) : [],
      };
    } catch { return null; }
  }

  #createTask(t, run) {
    const entity = {
      ...t, status: 'backlog', assigneeAgentId: null, reviewerAgentId: run.cast.reviewerId,
      worktreeDir: null, branch: null, baseSha: null, headSha: null, fixRounds: 0, issues: [],
    };
    this.store.tasks.set(t.id, entity);
    this.store.patch('task', t.id, entity); // 全量补播，前端实时建立卡片
    return entity;
  }

  // ---------- 流水线 ----------

  async #pipeline() {
    const run = this.store.run;
    // SPEC
    this.#stage('spec');
    const specPrompt = specPromptText(run.goal, run.workspaceAbs);
    let specRes = await this.#askAgent(run.cast.leadId, { role: 'lead', step: 'spec', prompt: specPrompt, cwd: run.workspaceAbs });
    this._leadSession = specRes.sessionId || null;
    this._specText = specRes.text || '';
    this.#check();
    let tasks = this.#parseTasksJson(this._specText);
    if (!tasks) {
      specRes = await this.#askAgent(run.cast.leadId, {
        role: 'lead', step: 'spec',
        prompt: `${specPrompt}\n\n注意：你上一次的回复缺少 <tasks-json> 哨兵块，请严格按格式重新输出。`,
        cwd: run.workspaceAbs, sessionId: this._leadSession,
      });
      this._leadSession = specRes.sessionId || this._leadSession;
      if (this._leadSession && !specRes.sessionId) {
        this._leadSession = null; // 续接失败降级，坏 id 不复用
        this.store.emit('run', 'system', 'session_drop', { summary: '主控会话续接失败，降级为新会话', importance: 3 });
      }
      this._specText = specRes.text || this._specText;
      tasks = this.#parseTasksJson(this._specText);
    }
    if (!tasks) {
      tasks = [{ id: 't1', title: '整体实现', description: run.goal, files: [], acceptance: '实现可用并附使用说明' }];
      this.store.emit('run', 'system', 'spec_fallback', { summary: '未能解析任务清单，降级为单任务全量实现', importance: 4 });
    }
    fs.writeFileSync(path.join(run.dir, 'spec.md'), this._specText, 'utf8');
    for (const t of tasks) this.#createTask(t, run);
    this.store.patch('run', run.id, { stats: { ...run.stats, tasksTotal: tasks.length } });
    this.store.emit('run', 'system', 'tasks_ready', { summary: `拆分为 ${tasks.length} 个任务`, importance: 3, refs: tasks.map((t) => t.id) });

    // SPEC 评审（≤1 轮修订，评审员续会话）
    this.#stage('spec_review');
    const reviewRes = await this.#askAgent(run.cast.reviewerId, {
      role: 'reviewer', step: 'spec_review', prompt: specReviewPrompt(this._specText), cwd: run.workspaceAbs,
    });
    const specReview = this.#parseReviewJson(reviewRes.text);
    appendReview(run.dir, 'SPEC 评审', specReview, reviewRes.text);
    if (specReview?.verdict === 'revise') {
      this.#check();
      await this.#reviseSpec(run, specReview.issues, '评审');
    }

    // ⏸ 人工闸门：规格确认（可配置）
    if (run.gates.spec) await this.#gate('spec');
    this.#check();

    // 并行实现（任务评审内嵌，≤2 轮修复）
    this.#stage('build');
    await this.#buildAll(run);
    this.#check();

    const all = [...this.store.tasks.values()];
    const done = all.filter((t) => t.status === 'done');
    if (!done.length) throw new Error('所有任务均未成功完成');

    // 集成评审（1 轮，issues 回流对应任务）
    this.#stage('integration_review');
    const manifestText = done.map((t) => `- ${t.id} ${t.title}（文件: ${t.files.join(', ') || '自拟'}）`).join('\n');
    const ir = await this.#askAgent(run.cast.reviewerId, {
      role: 'reviewer', step: 'integration', prompt: integrationPrompt(manifestText), cwd: run.workspaceAbs,
    });
    const parsedIr = this.#parseReviewJson(ir.text);
    appendReview(run.dir, '集成评审', parsedIr, ir.text);
    const affected = new Map();
    for (const issue of parsedIr?.issues || []) {
      const tid = issue.taskId && this.store.tasks.has(issue.taskId) ? issue.taskId : done[0].id;
      const t = this.store.tasks.get(tid);
      t.issues.push({ id: genId('iss'), severity: issue.severity || 'low', body: issue.body || '', status: 'open' });
      this.store.patch('task', tid, { issues: [...t.issues] });
      affected.set(tid, t);
    }
    this.store.patch('run', run.id, { stats: { ...this.store.run.stats, issues: [...this.store.tasks.values()].reduce((n, t) => n + t.issues.length, 0) } });
    if (affected.size) {
      this.#stage('fix');
      await Promise.all([...affected.keys()].map((tid) => this.#runFixRound(run, tid)));
      this.#check();
    }

    // ⏸ 人工闸门：出货确认（可配置）
    if (run.gates.ship) await this.#gate('ship');
    this.#check();

    // 出货
    this.#stage('ship');
    await this.#ship(run);

    this.#stage('done');
    this.store.emit('run', 'system', 'finished', {
      summary: `出厂：任务 ${this.store.run.stats.tasksDone}/${this.store.run.stats.tasksTotal}，文件 ${this.store.run.stats.filesChanged} 个`,
      importance: 4,
    });
    this.store.closeRunFile();
  }

  async #buildAll(run) {
    const maxP = run.maxParallel;
    const pending = [...this.store.tasks.values()].filter((t) => t.status === 'backlog');
    const inflight = new Set();
    await new Promise((resolveAll) => {
      let finished = false;
      const done = () => { if (!finished) { finished = true; clearInterval(iv); resolveAll(); } };
      const tick = () => {
        if (this.aborted) { done(); return; }
        while (inflight.size < maxP) {
          const t = pending.shift();
          if (!t) break;
          const b = this.roster.freeBuilder(run.cast);
          if (!b) { pending.unshift(t); break; }
          const p = this.#runTask(run, t.id, b.id)
            .catch((err) => {
              if (err?.message !== 'aborted') {
                this.store.patch('task', t.id, { status: 'failed' });
                this.store.emit('task', 'system', 'task_error', { object: t.id, summary: `任务异常：${truncate(err.message, 150)}`, importance: 5 });
              }
            })
            .finally(() => { inflight.delete(p); tick(); });
          inflight.add(p);
        }
        if (!pending.length && !inflight.size) done();
      };
      const iv = setInterval(tick, 500);
      if (iv.unref) iv.unref();
      tick();
    });
  }

  async #runTask(run, tid, builderId) {
    this.#check();
    const task = this.store.tasks.get(tid);
    this.store.patch('task', tid, { status: 'in_progress', assigneeAgentId: builderId });
    // 同步置忙：#runTask 首个 await 让出前必须让 freeBuilder 看到该 agent 已占用
    this.store.patch('agent', builderId, { role: 'builder', currentTaskId: tid, status: 'busy' });
    this.store.emit('task', this.store.agents.get(builderId)?.name || builderId, 'assign', {
      object: tid, summary: `领取任务 ${task.title}`, importance: 3, refs: [tid],
    });

    // 工作区隔离：worktree 优先，失败降级任务子目录
    let worktreeDir = null;
    let baseSha = null;
    let headSha = null;
    if (run.gitMode === 'worktree') {
      baseSha = (await this.#git(['rev-parse', 'HEAD'], run.workspaceAbs)).stdout.trim();
      worktreeDir = path.join(run.dir, '.wt', tid);
      const wt = await this.#git(['worktree', 'add', worktreeDir, '-b', `aw/task-${tid}`], run.workspaceAbs);
      if (!wt.ok) {
        worktreeDir = null;
        run.gitMode = 'subdirs';
        this.store.patch('run', run.id, { gitMode: 'subdirs' });
        this.store.emit('run', 'system', 'worktree_fallback', { summary: `worktree 创建失败，整跑降级为任务子目录模式`, importance: 4 });
      }
    }
    const cwd = worktreeDir || safeJoin(run.workspaceAbs, 'tasks', tid);
    fs.mkdirSync(cwd, { recursive: true });
    this.store.patch('task', tid, { worktreeDir, branch: worktreeDir ? `aw/task-${tid}` : null, baseSha: worktreeDir ? (baseSha || null) : null });

    for (let round = 0; round <= 2; round++) {
      const prompt = round === 0 ? buildTaskPrompt(task, cwd) : fixPrompt(task);
      // 会话复用：同任务 builder 从修复轮起续接会话（上下文连贯、省 token）
      const res = await this.#askAgent(builderId, {
        role: 'builder', step: round === 0 ? 'build' : 'fix', prompt, cwd, ctx: { task },
        sessionId: round === 0 ? null : (task.builderSession || null),
      });
      if (res.sessionId) task.builderSession = res.sessionId; // 内部字段，不进 UI 帧
      else if (round > 0 && task.builderSession) {
        task.builderSession = null; // 续接失败即降级，坏 id 不留到下一轮
        this.store.emit('task', 'system', 'session_drop', { object: tid, summary: '实现会话续接失败，降级为新会话', importance: 3 });
      }
      this.#check();
      if (res.killed) {
        this.store.patch('task', tid, { status: 'failed' });
        this.store.emit('task', 'system', 'task_timeout', { object: tid, summary: `任务超时/被中止`, importance: 5, refs: [tid] });
        return;
      }
      if (worktreeDir) {
        await this.#git(['add', '-A', '--', '.', ':(exclude).agentworks'], worktreeDir);
        await this.#git(['-c', 'user.name=agentworks', '-c', 'user.email=agentworks@local', 'commit', '-m', `aw/${tid} r${round}`], worktreeDir);
        headSha = (await this.#git(['rev-parse', 'HEAD'], worktreeDir)).stdout.trim() || headSha;
        this.store.patch('task', tid, { headSha: headSha || null });
      }

      // 评审（与其它任务实现并行；自审显式降级标注）
      this.store.patch('task', tid, { status: 'review' });
      this.store.patch('agent', builderId, { currentTaskId: null });
      const reviewerId = run.cast.reviewerId;
      if (reviewerId === builderId) {
        this.store.emit('task', 'system', 'self_review', { object: tid, summary: '评审者与实现者相同，本轮为自审（降级）', importance: 5, refs: [tid] });
      }
      const diffText = worktreeDir && baseSha && headSha
        ? (await this.#git(['diff', baseSha, headSha], worktreeDir)).stdout
        : collectTaskFiles(cwd);
      const rr = await this.#askAgent(reviewerId, {
        role: 'reviewer', step: 'task_review', prompt: taskReviewPrompt(task, diffText), cwd: run.workspaceAbs, ctx: { task },
        sessionId: round === 0 ? null : (task.reviewerSession || null), // 复审带着上次评审上下文
      });
      if (rr.sessionId) task.reviewerSession = rr.sessionId;
      else if (round > 0 && task.reviewerSession) {
        task.reviewerSession = null; // 续接失败即降级，坏 id 不留到下一轮
        this.store.emit('task', 'system', 'session_drop', { object: tid, summary: '评审会话续接失败，降级为新会话', importance: 3 });
      }
      const review = this.#parseReviewJson(rr.text);
      // 评审输出解析失败 ≠ 通过：视为 revise，避免空转放行
      const effReview = review || { verdict: 'revise', issues: [{ severity: 'high', body: '评审输出未能解析出 <review-json> 结构，按打回处理' }] };
      appendReview(run.dir, `任务「${task.title}」第 ${round} 轮评审`, effReview, rr.text);
      const issues = (effReview.issues || []).map((i) => ({ id: genId('iss'), severity: i.severity || 'low', body: i.body || '', status: 'open' }));

      if ((review && review.verdict === 'approve' && !issues.length) || round === 2) {
        this.store.patch('task', tid, {
          status: 'done',
          issues: issues.map((i) => ({ ...i, status: 'fixed' })),
          fixRounds: round,
        });
        this.store.emit('task', 'system', 'task_done', { object: tid, summary: `任务完成（${round + 1} 轮实现/评审）`, importance: 3, refs: [tid] });
        const r = this.store.run;
        this.store.patch('run', r.id, { stats: { ...r.stats, tasksDone: r.stats.tasksDone + 1 } });
        return;
      }
      this.store.patch('task', tid, { issues, fixRounds: round + 1, status: 'in_progress' });
      this.store.emit('task', 'system', 'review_revise', { object: tid, summary: `评审要求修改（${issues.length} 条），进入修复`, importance: 4, refs: [tid] });
      this.store.patch('agent', builderId, { currentTaskId: tid });
    }
  }

  // 集成评审意见的统一修复轮（计入任务 fixRounds）
  async #runFixRound(run, tid) {
    const task = this.store.tasks.get(tid);
    const builderId = task.assigneeAgentId || run.cast.leadId;
    const cwd = task.worktreeDir || safeJoin(run.workspaceAbs, 'tasks', tid);
    this.store.patch('task', tid, { status: 'in_progress' });
    this.store.patch('agent', builderId, { role: 'builder', currentTaskId: tid, status: 'busy' });
    const res = await this.#askAgent(builderId, {
      role: 'builder', step: 'fix', prompt: fixPrompt(task), cwd, ctx: { task },
      sessionId: task.builderSession || null,
    });
    if (res.sessionId) task.builderSession = res.sessionId;
    this.#check();
    if (task.worktreeDir) {
      await this.#git(['add', '-A', '--', '.', ':(exclude).agentworks'], task.worktreeDir);
      await this.#git(['-c', 'user.name=agentworks', '-c', 'user.email=agentworks@local', 'commit', '-m', `aw/${tid} integration-fix`], task.worktreeDir);
      const head = (await this.#git(['rev-parse', 'HEAD'], task.worktreeDir)).stdout.trim() || task.headSha;
      task.headSha = head;
      this.store.patch('task', tid, { headSha: head });
    }
    const rr = await this.#askAgent(run.cast.reviewerId, {
      role: 'reviewer', step: 'task_review', prompt: taskReviewPrompt(task, task.worktreeDir ? '（复审：见上一轮 diff 基础上的增量）' : collectTaskFiles(cwd)),
      cwd: run.workspaceAbs, ctx: { task },
      sessionId: task.reviewerSession || null,
    });
    if (rr.sessionId) task.reviewerSession = rr.sessionId;
    const review = this.#parseReviewJson(rr.text);
    appendReview(run.dir, `任务「${task.title}」集成修复复审`, review, rr.text);
    if (review?.verdict === 'approve') {
      this.store.patch('task', tid, { status: 'done', issues: task.issues.map((i) => ({ ...i, status: 'fixed' })) });
      this.store.emit('task', 'system', 'fix_accepted', { object: tid, summary: '集成修复通过复审', importance: 3, refs: [tid] });
    } else {
      this.store.patch('task', tid, { status: 'done' });
      this.store.emit('task', 'system', 'fix_pending', { object: tid, summary: '集成修复未完全通过，遗留问题已记录', importance: 4, refs: [tid] });
    }
    this.store.patch('agent', builderId, { currentTaskId: null });
  }

  async #ship(run) {
    const tasks = [...this.store.tasks.values()];
    const merged = [];
    for (const t of tasks) {
      if (t.worktreeDir && t.branch && t.headSha) {
        const m = await this.#git(['merge', '--no-ff', t.branch, '-m', `aw: merge ${t.branch}`], run.workspaceAbs);
        if (m.ok) { merged.push(t.id); continue; }
        this.store.emit('run', 'system', 'merge_conflict', { object: t.id, summary: `合并 ${t.branch} 冲突，主控介入`, importance: 4, refs: [t.id] });
        await this.#askAgent(run.cast.leadId, {
          role: 'lead', step: 'conflict', prompt: conflictPrompt(t, m.stdout + m.stderr), cwd: run.workspaceAbs,
        });
        await this.#git(['add', '-A', '--', '.', ':(exclude).agentworks'], run.workspaceAbs);
        const c = await this.#git(['-c', 'user.name=agentworks', '-c', 'user.email=agentworks@local', 'commit', '-m', `aw: resolve ${t.branch}`], run.workspaceAbs);
        if (c.ok) {
          merged.push(t.id);
        } else {
          this.store.emit('run', 'system', 'conflicts_unresolved', { object: t.id, summary: `${t.branch} 冲突未解决，已回滚本次合并，工作树保留待人工处理`, importance: 5, refs: [t.id] });
          await this.#git(['merge', '--abort'], run.workspaceAbs);
          break;
        }
      } else if (!t.worktreeDir && t.status !== 'backlog') {
        // 子目录模式（或降级任务）：复制回 workspace 根
        const src = safeJoin(run.workspaceAbs, 'tasks', t.id);
        if (!fs.existsSync(src)) continue;
        for (const f of walkFiles(src)) {
          const rel = path.relative(src, f);
          const dest = safeJoin(run.workspaceAbs, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          if (fs.existsSync(dest)) {
            const alt = `${dest}.from-${t.id}`;
            fs.copyFileSync(f, alt);
            this.store.emit('file', 'system', 'copy_conflict', { object: t.id, summary: `${rel} 已存在，另存为 ${path.basename(alt)}`, importance: 3 });
          } else {
            fs.copyFileSync(f, dest);
          }
        }
        merged.push(t.id);
      }
    }

    // manifest + SUMMARY
    const files = walkFiles(run.workspaceAbs);
    const manifest = files.map((f) => ({
      file: path.relative(run.workspaceAbs, f).split(path.sep).join('/'),
      sha256: sha256(fs.readFileSync(f)),
    }));
    fs.writeFileSync(path.join(run.dir, 'manifest.json'), JSON.stringify({ runId: run.id, generatedAt: nowIso(), files: manifest }, null, 2));
    const sumRes = await this.#askAgent(run.cast.leadId, {
      role: 'lead', step: 'summary',
      prompt: summaryPrompt(run, tasks, merged, manifest.length), cwd: run.workspaceAbs,
    });
    const summaryPath = path.join(run.workspaceAbs, 'SUMMARY.md');
    if (!fs.existsSync(summaryPath) && sumRes.text) fs.writeFileSync(summaryPath, sumRes.text, 'utf8');
    fs.writeFileSync(path.join(run.dir, 'summary.md'), sumRes.text || '', 'utf8');
    this.store.patch('run', run.id, { stats: { ...this.store.run.stats, filesChanged: manifest.length } });
    this.store.emit('run', 'system', 'manifest', { summary: `产出 ${manifest.length} 个文件，SUMMARY.md 已生成`, importance: 3 });
  }
}

// ---------- 提示词模板（结构化契约 + 哨兵 + 硬上限） ----------

function specPromptText(goal, cwd) {
  return [
    '你是开发团队的主控（Lead）。项目目标：',
    goal,
    '',
    `工作目录：${cwd}。请完成两件事：`,
    '1. 在当前目录创建 SPEC.md（中文）：目标/非目标/任务拆分/验收标准/运行方式。',
    '2. 在回复末尾输出任务清单哨兵块（严格 JSON）：',
    '<tasks-json>',
    '{"tasks":[{"id":"t1","title":"...","description":"...","files":["相对路径"],"acceptance":"..."}]}',
    '</tasks-json>',
    '规则：任务 1-6 个；files 为相对路径数组且任务之间不得重叠，须覆盖该任务全部产出；实现者只允许创建/修改所列文件；除哨兵块外不要输出多余解释。',
  ].join('\n');
}

function specReviewPrompt(specText) {
  return [
    '你是评审（Reviewer）。审阅以下 SPEC，重点：可行性、任务拆分合理性、文件是否重叠、验收是否可测：',
    '---',
    String(specText || '').slice(0, 12000),
    '---',
    '输出 <review-json>：{"verdict":"approve"|"revise","issues":[{"severity":"high|medium|low","body":"..."}]}',
    '一次最多 3 条最高优先级意见；approve 时 issues 为空数组。不要输出多余解释。',
  ].join('\n');
}

function reviseSpecPrompt(specText, issues) {
  return [
    '你是团队主控。评审对 SPEC 提出以下意见：',
    ...issues.map((i, idx) => `${idx + 1}. [${i.severity || 'low'}] ${i.body}`),
    '---',
    '原 SPEC：',
    String(specText || '').slice(0, 12000),
    '---',
    '请修订 SPEC.md 并在回复末尾重新输出 <tasks-json>（规则同前：任务 1-6 个，files 不重叠）。',
  ].join('\n');
}

function buildTaskPrompt(task, cwd) {
  return [
    `你是实现者（Builder）。执行任务「${task.title}」`,
    `描述：${task.description || '—'}`,
    `产出文件（所有权边界，禁止创建/修改列表之外的文件）：${task.files.join(', ') || '自拟（写入当前目录）'}`,
    `验收：${task.acceptance || '—'}`,
    `工作目录：${cwd}（你的工作区根目录，直接在此写文件）`,
    '完成后无需 git 提交（系统统一提交）。回复用中文简要说明实现要点。',
  ].join('\n');
}

function fixPrompt(task) {
  const open = (task.issues || []).filter((i) => i.status === 'open');
  return [
    `你是实现者。评审对任务「${task.title}」提出以下问题，请逐条修复（仍只允许改动：${task.files.join(', ') || '当前目录内你已产出的文件'}）：`,
    ...open.map((i, idx) => `${idx + 1}. [${i.severity}] ${i.body}`),
    '回复用中文说明修复方式。',
  ].join('\n');
}

function taskReviewPrompt(task, diffText) {
  return [
    `你是评审。评审任务「${task.title}」（验收：${task.acceptance || '—'}）。`,
    '实现 diff / 产出清单：',
    '---',
    String(diffText || '（空）').slice(0, 40000),
    '---',
    '评审重点：是否满足验收、是否越界改动、明显 bug。',
    '输出 <review-json>：{"verdict":"approve"|"revise","issues":[{"severity":"high|medium|low","body":"..."}]}',
    '一次最多 3 条最高优先级意见；approve 时 issues 为空数组。不要输出多余解释。',
  ].join('\n');
}

function integrationPrompt(manifestText) {
  return [
    '你是评审。各任务已完成，请做整体集成评审（一致性、遗漏、运行方式）：',
    manifestText,
    '输出 <review-json>：{"verdict":"approve"|"revise","issues":[{"taskId":"t1","severity":"...","body":"..."}]}',
    'issues 每条可带 taskId 指向任务；最多 5 条；approve 时 issues 为空数组。不要输出多余解释。',
  ].join('\n');
}

function conflictPrompt(task, gitOut) {
  return [
    `你是团队主控。把 ${task.branch} 合并进主分支时发生冲突。git 输出：`,
    '---',
    String(gitOut || '').slice(0, 8000),
    '---',
    '请在当前目录（仓库根）解决冲突（编辑含冲突标记的文件）。无需自行提交，系统会提交。回复用中文说明处理方式。',
  ].join('\n');
}

function shipFixPrompt(goal, message) {
  return [
    '你是团队主控。出货前的人工评审对项目提出如下意见，请在当前目录（最终工作区）直接修改落实：',
    `意见：${message}`,
    `项目目标：${goal}`,
    '回复用中文简要说明改动。',
  ].join('\n');
}

function summaryPrompt(run, tasks, merged, fileCount) {
  return [
    '你是团队主控。项目收尾：请在当前目录创建 SUMMARY.md（中文），内容包括：做了什么 / 如何运行 / 遗留问题 / 统计。',
    '任务结果：',
    ...tasks.map((t) => `- ${t.id} ${t.title}: ${t.status}${t.issues?.length ? `（issues ${t.issues.filter((i) => i.status === 'open').length} open）` : ''}`),
    `合并：${merged.length} 个分支/目录已并入主工作区；产出文件 ${fileCount} 个。`,
  ].join('\n');
}

function appendReview(runDir, title, parsed, rawText) {
  const body = [
    `\n## ${title}（${nowIso()}）`,
    parsed ? `**verdict**: ${parsed.verdict}` : '**verdict**: （未解析出结构化评审，按原文记录）',
    ...(parsed?.issues || []).map((i) => `- [${i.severity || 'low'}] ${i.body}`),
    '',
    '```',
    truncate(rawText || '', 4000),
    '```',
  ].join('\n');
  try { fs.appendFileSync(path.join(runDir, 'reviews.md'), body + '\n', 'utf8'); } catch { /* ignore */ }
}

function collectTaskFiles(cwd) {
  const files = walkFiles(cwd);
  const parts = [];
  let size = 0;
  for (const f of files) {
    const rel = path.relative(cwd, f).split(path.sep).join('/');
    let content = '';
    try { content = fs.readFileSync(f, 'utf8').slice(0, 8000); } catch { content = '（二进制/不可读）'; }
    const chunk = `### ${rel}\n${content}\n`;
    if (size + chunk.length > 30000) { parts.push('（其余文件省略）'); break; }
    parts.push(chunk);
    size += chunk.length;
  }
  return parts.join('\n') || '（空）';
}
