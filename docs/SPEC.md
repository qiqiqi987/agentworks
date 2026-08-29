# AgentWorks · 智能体工坊 — SPEC v1.1

> 零依赖的本地 Web 应用：启动后自动检测电脑里已装的 agent CLI，组成一支全链路开发团队（主控 → 并行实现 → 评审 → 集成 → 出货），游戏化办公室界面实时呈现。
> v1.1 变更：吸收对抗评审 15 条（P0×5/P1×6/P2×4），标注 ⚔ 的为评审驱动的设计。
> 设计依据：[docs/RESEARCH.md](docs/RESEARCH.md)（六项目对抗审阅档案）。

## 0. 一句话与硬约束

`node server.mjs` → 浏览器打开 `http://127.0.0.1:4310` 即用。**无 npm install、无 API key 配置、无账号、无云服务、无订阅**。纯 Node ≥18 内置模块。Windows / macOS / Linux 可搬运。支持 `node server.mjs --port 4311`；端口占用时以中文错误退出。⚔

## 1. 目标 / 非目标

**目标**
- G1 开箱即用：检测到什么用什么，检测不到用内置 Mock，永远可演示。
- G2 自动检测：三态探测（已登录配置 > PATH 安装 > 版本探针）+ Windows npm shim 解析 ⚔ + 用户自定义 profile；自动组队。
- G3 全链路流水线：intake → spec → spec_review → build(并行) → task_review(与 build 重叠) → integration_review → fix → ship → done，结构化交接、JSON 哨兵 + 硬上限、单写者队列 ⚔。
- G4 游戏化 UI：办公室地图、角色移动、状态头饰、信封飞行、看板、事件时间线。
- G5 安全底线：spawn 数组无 shell（.cmd 走 shim 解析而非 cmd.exe ⚔）、白名单、长提示走文件、abort 杀树、仅绑定 127.0.0.1、Host/Origin 校验 ⚔。
- G6 产出四件套：spec.md / reviews.md / summary.md / events.jsonl + manifest.json。

**非目标（v1）**：agent 间自由聊天路由、多用户/鉴权、GitHub PR、向量记忆、语音、MCP、遥测、自动更新、Electron、多 run 并存、run 结束自动清理 worktree（README 给手动 `git worktree prune` 命令 ⚔）。

## 2. 目录结构

```
agentworks/
  server.mjs              # 入口：http + 静态 + SSE + API 路由（薄壳）
  src/
    config.mjs profiles.mjs detector.mjs agents.mjs runner.mjs mockagent.mjs
    orchestrator.mjs store.mjs sse.mjs util.mjs
  public/  index.html style.css app.js
  docs/SPEC.md
  scripts/smoke.mjs
  agentworks.config.json  # （可选）用户覆盖
  runs/                   # 每次 run 的工作区与产出（.gitignore）
```

## 3. 数据模型（冻结）

```ts
Agent { id, cli, name, version?, health: 'login'|'installed'|'probe'|'unavailable', score:0-3,
        status: 'available'|'busy'|'error'|'disabled', role: 'idle'|'lead'|'reviewer'|'builder',
        currentTaskId?, lastOutputAt?, lastLine?, color, kind: 'cli'|'mock', shimResolved?:bool, detail }
Run   { id, goal, workspaceAbs, promptsAbs, stage, createdAt, updatedAt, gitMode: 'worktree'|'subdirs'|null,
        error?, stats { tasksTotal, tasksDone, issues, filesChanged } }
Task  { id, title, description, files[], acceptance, status: 'backlog'|'in_progress'|'review'|'done'|'failed',
        assigneeAgentId?, reviewerAgentId?, worktreeDir?, branch?, baseSha?, headSha?, fixRounds,
        issues: [{ id, severity:'high'|'medium'|'low', body, status:'open'|'fixed' }] }
Event { seq, ts, type:'stage'|'task'|'agent'|'chat'|'log'|'file'|'run', actor, verb, object?, summary, importance:1-5, refs[] }
```

stage：`idle|spec|spec_review|build|task_review|integration_review|fix|ship|done|failed|aborted`

## 4. Agent Profiles（内嵌默认，用户经 agentworks.config.json 的 `profiles` 键深合并覆盖）

每条：`{ bin, detect:{configFiles[], pathLookup:true}, versionArgs, runArgs, promptFileTpl?, taskTimeoutMs? }`
占位符：`@PROMPT@`（运行时替换，见 §6 提示交付）。

| cli | runArgs | detect.configFiles |
|---|---|---|
| claude | `["-p","@PROMPT@","--output-format","text","--max-turns","60","--permission-mode","acceptEdits"]` | `~/.claude.json` |
| codex | `["exec","--full-auto","@PROMPT@"]` | `~/.codex` |
| gemini | `["-y","-p","@PROMPT@"]` | `~/.gemini` |
| qwen | 同 gemini | `~/.qwen` |
| opencode | `["run","@PROMPT@"]` | `~/.config/opencode` |
| cursor-agent | `["-p","@PROMPT@","--force"]` | `~/.cursor` |
| aider | `["--yes-always","--no-auto-commits","--message","@PROMPT@"]`（实验性） | — |
| copilot | `["--allow-all-tools","-p","@PROMPT@"]`（实验性） | — |
| mock | 内置执行器 ×3（Mock-Alpha/Beta/Gamma），`mockEnabled:false` 可关 | — |

## 5. 检测与健康分（detector.mjs）

1. configFiles 存在 → `login`(3 分)；2. PATH 探测（Windows 补 PATHEXT `.COM/.EXE/.BAT/.CMD`）→ `installed`(2)；3. 版本探针（8s 超时）→ `probe`(1) 并记录 version；均失败 → `unavailable`(0，排除出队)。
**⚔ Windows shim 解析**：解析到的可执行文件若为 `.cmd/.bat`，读取文本并用正则提取真实 JS 入口（`%~dp0\...\xxx.js` 形态，npm shim 标准结构），spawn 改为 `[process.execPath, <js 入口>, ...args]`；提取失败 → 该 CLI 标 `unavailable`（detail 注明原因），绝不落到 cmd.exe。
**角色指派**（nReal=可用真实 agent 数；mock 无状态可随时补位 ⚔）：
- nReal≥3：lead=最高分，reviewer=次高，其余 builder；nReal=2：lead+reviewer，**builder 池空时 lead 兼 builder** ⚔；nReal=1：lead 兼全部角色（自审发 importance=5 的 self-review 事件 ⚔）；nReal=0 且 mockEnabled：全部由 mock 担任，build 阶段任一空闲 mock 均可顶 builder 位；nReal=0 且 mock 关闭：POST /api/runs → **409 `{error:"no_agent"}`** ⚔。

## 6. Runner（runner.mjs）

- `runAgent({agent, prompt, role, ctx, onLine}) → {exitCode, text, durationMs, killed}`；mock 走 `mockagent.mjs`，CLI 走 spawn。
- **提示交付**：prompt ≤6000 字符 → argv 直接替换 `@PROMPT@`；否则写入 **`<promptsAbs>/<ts>-<role>.md`（runs/<id>/prompts/，仓库外 ⚔）**，argv 中 `@PROMPT@` 替换为 `profile.promptFileTpl`（默认"请阅读并完成文件 <file> 中的任务，产出物直接写入当前目录"，`<file>`=绝对路径 ⚔）。
- spawn：数组参数 `shell:false`、`windowsHide:true` ⚔、cwd=任务工作区；POSIX `detached:true`+`kill(-pgid)`；Windows `taskkill /PID <pid> /T /F`。
- 输出：stdout/stderr 合流**按行分割（跨 chunk 缓冲）**，每行 → Event(log)+Agent.lastLine/lastOutputAt 更新 ⚔；环形保留最近 500 行。
- 完成判定：进程退出码（主）+ 超时（默认 20min，可 per-profile 覆盖）；stdout 静默 >120s 仅记录事件不杀。
- abort：杀树 → task=failed，Event(run/aborted)。

## 7. Orchestrator 流水线（核心状态机）

**并发纪律 ⚔**：所有状态转换经单一 async 队列串行执行；每个异步完成回调先校验 `runId` 与 `run.stage` 一致且未 abort，否则丢弃。解析出的任务 `files` 两两不相交校验，相交则合并任务并记事件。

1. **intake**：workspace 入参校验 ⚔：必须是已存在目录**且自身含 .git 且 `git status --porcelain` 为空**，否则整体复制到 `runs/<id>/workspace` 再走标准流程；未传则新建 `runs/<id>/workspace`。git 初始化 ⚔：`git init`（如需）→ `git -c user.name=agentworks -c user.email=agentworks@local commit --allow-empty -m init`；任一步失败 → gitMode=`subdirs`。promptsAbs=`runs/<id>/prompts`。
2. **spec**：lead 生成 SPEC.md + `<tasks-json>` 哨兵块（1-6 任务，含 files/acceptance）。解析失败重试 ≤2 → 仍失败降级单任务。
3. **spec_review**：reviewer 输出 `<review-json>{verdict,issues[]}`；revise → lead 修订 ≤1 轮；approve 或达上限继续。
4. **build**：并行分派，并发 = min(maxParallel(默认3，**仅对新派任务生效** ⚔), 可用 builder 数, 任务数)。worktree：`git worktree add runs/<id>/.wt/<taskId> -b aw/task-<taskId>`（baseSha=当前 HEAD）；subdirs：写 `tasks/<taskId>/`。builder 提示词含**文件所有权边界（只许改 files 内文件）**。**agent 退出后 orchestrator 在 worktree 内 `git add -A -- . ':(exclude).agentworks' && git -c user.name=agentworks -c user.email=agentworks@local commit -m aw/<taskId>` 记录 headSha ⚔**（agent 自身可能不提交）。
5. **task_review**（与其他任务 build 并行）：reviewer 审 `git diff baseSha..headSha`；approve→done；revise→issues 挂 task，回 build 修复 **≤2 轮/任务**（超限 failed，产出保留）。reviewer 与 builder 同一 agent 时标 self-review（importance=5）。
6. **integration_review**：全部任务终结后整体审 1 轮，issues 追加到对应任务 → 有 open issues 则进入一轮并行 fix（计入各任务 fixRounds）→ 复审仅针对被修任务。
7. **ship**：worktree：按序 `git merge --no-ff aw/task-<taskId>`；冲突→lead 在 workspace 修（≤1 次自动尝试），仍冲突→`CONFLICTS` 事件，**保留全部 worktree（fail-safe）**；subdirs：复制回 workspace，同名冲突保留 `<file>.from-<taskId>`。lead 写 SUMMARY.md + manifest.json（文件清单+sha256，统计写入 summary 尾部——不再单独跑 retro LLM ⚔）。
8. **done**：事件 run/finished，stats 回填。runs/ 目录不自动清理 ⚔（README 说明）。

## 8. Mock 执行器（mockagent.mjs）

- builder：按任务卡把 files 逐个写入含标题与说明的实现骨架 + 用法说明，3-6 行日志，总时长 4-10s。
- reviewer：同任务首轮固定 1 条 low 意见（revise），第二轮 approve——保证修复循环可演示。
- lead：按规则产出 tasks-json（把 goal 拆成 2-3 个任务：脚手架/核心实现/文档）、summary、集成意见。
- mock 状态（首审/复审）按 task.fixRounds 判定，无跨调用记忆。

## 9. HTTP / SSE API（前后端契约，冻结）

| 方法/路径 | 说明 |
|---|---|
| GET `/` `/public/*` | 静态资源（防路径穿越） |
| GET `/api/health` | `{ok,version,uptime}` |
| GET `/api/state?lastSeq=` | 全量快照 `{agents,run,tasks,events(最近200),serverSeq,config}` |
| POST `/api/runs` | `{goal(≥10字符),workspace?,agents?[],maxParallel?}` → 202 `{runId}`；无可 agent → **409 no_agent** ⚔ |
| POST `/api/runs/:id/abort` | 中止杀树 |
| POST `/api/agents/rescan` | 202 异步重扫 |
| GET `/api/events?lastSeq=N` | SSE。连接即发 `event: state`（含 serverSeq），随后从环形缓冲重放 seq>N 的帧 ⚔，再实时推送 |

**帧类型 ⚔**：`event: delta`（data=Event{seq,...}）；**`event: patch`（data={seq,entities:[{kind:'agent'|'task'|'run',id,patch}]}）——Task/Agent 状态变更都走 patch**；`retry: 3000`；15s `: ping` 心跳。环形缓冲保存最近 1000 帧（delta+patch 统一编号）。客户端：EventSource 重连 backoff 1s→8s；先应用 state 快照再重放；**merge-protect：对 agent/task 实体按 id 浅合并 patch 字段，不整体替换**。
**防护 ⚔**：非 GET 请求校验 Host ∈ {127.0.0.1:port, localhost:port}；带 Origin 时必须为 localhost/127.0.0.1，否则 403。

## 10. UI 规格（public，vanilla，零外部资源，中文）

- 布局：顶栏（标题 + goal 输入 + 开始/中止 + maxParallel 滑块 + agent chips）；左 66% 办公室舞台；右 34% 面板 tabs（流水线/看板/动态/成员）。
- 舞台：暗色像素风（repeating-linear-gradient 8px 地板纹、硬边阴影、等宽字体点缀）。房间锚点（舞台百分比）：前台(10%,20%)、需求室(28%,20%)、工位区(中央 30-85%,30-75%)、评审室(40%,85%)、出货区(85%,20%)。每 agent 一个工位槽（按序排布）。
- 角色移动目标 ⚔：idle→工位；spec/spec_review→lead 进需求室；build→builder 工位；task/integration_review→reviewer 进评审室；ship→lead 进出货区；done→全员前台。CSS transition 1.2s。信封 ✉️：分派/评审交接时单一路径 2s 飞行 ⚔。
- **头饰状态机 ⚔**：⌨️ = agent busy 且 lastOutputAt 距今 <30s；💭 = busy 且超 30s；✅ = 刚完成 <10s；⚠️ = 其当前任务 failed 或 self-review 降级；💤 = available。头顶气泡 = lastLine 截断 60 字符，8s 消隐。
- 流水线 tab：**9 个固定步骤 ⚔**（需求→规格→规格评审→并行实现→任务评审→集成评审→修复→出货→完成），当前高亮+耗时；stage 映射见实现约定（fix 并入修复列，aborted/failed 红标）。
- 看板 tab：**五列 ⚔** backlog/in_progress/review/done/failed；卡片=标题+assignee 徽标+issue 数；点击展开 issues 与产出文件。
- 动态 tab：events 时间线（头像+summary 混排，仅贴底自动滚动）。
- 成员 tab：agent 卡（版本/健康/角色/当前任务/状态）+ 顶部"发现 N 个本地 agent"汇总；unavailable 显示原因；profile 覆盖为 bypass 级权限时 ⚠ 标记 ⚔。
- 空状态：无可用 agent（mock 关）→ 引导文案；409 no_agent 行内提示。无 alert/prompt。

## 11. 安全与边界

仅绑定 127.0.0.1（横幅提示"仅本机可访问"）；spawn 数组无 shell，bin 仅限 profiles（.cmd/.bat 走 shim 解析 ⚔）；workspace 校验（§7-1 ⚔）；提示文件仅写 promptsAbs（join 后 prefix 校验）；abort/超时杀整树；Host/Origin 校验 ⚔；不绕过各 CLI 权限模型（默认 acceptEdits 级，用户覆盖 bypass 时 UI ⚠）；无遥测无外呼。

## 12. 测试

- `scripts/smoke.mjs`：强制 mockEnabled → 起 server（随机端口）→ POST /api/runs（goal="写一个两数相加的命令行小工具并附 README"）→ 轮询 /api/state 至 done（≤120s）→ 断言：spec.md 存在、tasks≥2、存在 review 事件、至少一个任务经历 review→revise→fix→approve ⚔、summary.md+manifest.json 存在、events.jsonl>0、无 failed 任务、SSE state/patch 帧均收到 ⚔。
- 手动：真机检测（README 给各 CLI 安装提示）、SSE 重连恢复。

## 13. Roadmap（v2+）

claude/codex stream-json 结构化协议；humanQA 卡片；多 run 并存与断点续跑；终端直播；agent 间自由消息路由（信箱+HOP_CAP）；i18n；runs/ 自动归档清理。

---

# 增量 SPEC v1.2（P0 批次：会话复用 / 统计成本 / 人工闸门）

## A. 会话复用（session resume）

- profile 新增可选 `session` 字段：
  - claude：`{ mode:'stream-json', args:['-p','@PROMPT@','--output-format','stream-json','--verbose','--max-turns','60','--permission-mode','acceptEdits'], resumeArgs:['--resume','{SESSION_ID}'] }`
  - mock：`{ mode:'builtin' }`（恒支持，返回伪 sessionId + 合成 usage）
- runner：`runAgent(opts)` 新增 `opts.sessionId`；有 `session` 且带 sessionId 时把 `resumeArgs`（替换 `{SESSION_ID}`）**前置**到 args。`stream-json` 模式逐行解析 NDJSON：`assistant` 事件取文本进 onLine（气泡保持活跃），`result` 事件取 `result/session_id/usage/total_cost_usd`；无 result 时退化为已收集文本。
- 返回值新增 `sessionId`、`usage:{inTok,outTok,cost}`；不支持会话的 CLI 两字段为 null，行为不变。
- 复用规则：同任务 builder 的 build→fix 轮复用 `task.builderSession`；该任务 reviewer 的复审复用 `task.reviewerSession`；lead 的 spec→spec_revise 复用 lead 会话；集成修复复用各自 task 会话。每次成功续接发一条 importance=2 事件（冒烟可断言）。
- 解析失败/无 session_id：静默降级为无会话模式（记 importance=3 事件），绝不阻塞流水线。

## B. 运行统计与成本

- Run 新增 `agentStats: { [agentId]: { steps, ms, bytes, inTok, outTok, cost } }`，每次 #askAgent 返回后聚合并随 run patch 广播。
- UI：runCard 内渲染统计表（成员名/步数/耗时/↑inTok/↓outTok/$cost，cost 为 0 时省略）。

## C. 人工闸门（humanQA）

- config 默认 `gates:{spec:true,ship:true}`；POST /api/runs 可带 `gates:{spec,ship}` 按次覆盖，`autoGate:true` 等价全 false（冒烟用）。
- Run 新增 `awaiting: null|'spec'|'ship'`。到达闸门：run 置 awaiting、发 importance=5 事件、流水线暂停。
- 新 API：`POST /api/runs/:id/gate {action:'approve'|'revise'|'abort', message?}` → 202；非等待态 409。abort 等价中止 run。
- revise：带留言打回——spec 闸门→lead 带意见修订 SPEC 并重拆任务（≤2 次，超限自动放行并记事件）；ship 闸门→lead 在 workspace 按意见修复（≤2 次）。approve→继续。
- 与 abort 竞态：abort() 需同时唤醒 gate 等待者（以 abort 决议唤醒后走中止路径）。
- UI：顶栏两个确认开关（默认勾选）；流水线页签在 awaiting 时显示闸门卡片（放行/打回+留言/中止），阶段徽标加 ⏸。

## D. 冒烟新增断言

gate 关闭跑通全流程 + `agentStats` 非空 + 存在 session 续接事件 + task 带 sessionId；再起一个开 spec 闸门的 run，轮询到 awaiting → POST approve → 到达 done。

---

# 增量 SPEC v1.3（TUI 终端客户端）

- 新增 `tui.mjs`（零依赖，ANSI 转义实现，无 TUI 框架）：`node tui.mjs`
  - 默认：探测 127.0.0.1:4310 是否已有 AgentWorks 服务（/api/health），有则复用，无则同目录 spawn `server.mjs` 并在退出时回收（`--keep` 可保留）
  - `--port N` 指定端口；`--connect URL` 仅作为客户端附着到已运行实例；`--selftest` 无 TTY 渲染单帧后退出（供 CI/管道验证）
  - 视图（1-4 或 Tab 切换）：仪表盘（流水线步骤+运行卡+统计+成员+动态尾部）/ 看板（按状态分组）/ 动态（↑↓滚动）/ 成员
  - 快捷键：`n` 新建运行（行内编辑器，Ctrl+Enter 语义=回车提交，Esc 取消）；闸门等待时弹出遮罩：`a` 放行、`r` 打回（行内留言）、`s` 中止；任意时刻 `s` 中止当前运行、`q` 退出
  - 数据：1.5s 轮询 `/api/state`（TUI 不用 SSE，简化）；闸门出现时响铃 `\x07`
  - 终端协议：备用屏缓冲 + 光标隐藏，退出时完整恢复；宽中文按双宽计算对齐；非 TTY 且非 --selftest 时报错退出
