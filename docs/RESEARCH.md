# Agent Team 类开源项目对抗式审阅档案

调研日期：2026-08-29 ｜ 方式：克隆源码 + 6 个并行子 agent 对抗式审阅 ｜ 用途：为自有项目 AgentWorks 提供设计依据

## 调研对象

| 项目 | 定位 | 技术栈 | LICENSE |
|---|---|---|---|
| [chaitanyagiri/munder-difflin](https://github.com/chaitanyagiri/munder-difflin) | 锚点项目：把本地 agent CLI 包装成"办公室"，主控 agent 规划路由 | Electron + node-pty + React | MIT（像素素材除外） |
| [BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban) | 看板式编排 10+ 本地编码 agent，worktree 隔离 | Rust (Axum/SQLite) + React/Tauri | Apache-2.0 |
| [smtg-ai/claude-squad](https://github.com/smtg-ai/claude-squad) | 终端 TUI 管理多 agent（tmux + worktree） | Go | AGPL-3.0（不可复制代码） |
| [a16z-infra/ai-town](https://github.com/a16z-infra/ai-town) | 游戏化虚拟小镇，AI 角色走动聊天 | PixiJS + Convex | MIT（美术素材除外） |
| [OpenBMB/ChatDev](https://github.com/OpenBMB/ChatDev) | 多角色虚拟软件公司流水线（CEO/程序员/评审/测试） | Python + OpenAI SDK | Apache-2.0 |
| [joonspk-research/generative_agents](https://github.com/joonspk-research/generative_agents) | Smallville：记忆流+计划+反思的认知架构 | Python + Phaser + OpenAI | Apache-2.0（素材除外） |

---

## 一、munder-difflin（锚点）

**编排**：主控 Michael 不是代码而是提示词——god 是普通 claude 进程，编排逻辑全在巨型 system prompt（`src/main/hive.ts:1426`，4 段式任务契约）。主进程只做机制：注册表、路由、git。agent 通信 = 文件信箱：每 agent 有 `hive/agents/<id>/{memory.md,inbox/,outbox/}`（hive.ts:643-671），路由器每 1.5s 轮询 outbox，JSON 原子 rename 进对方 inbox（hive.ts:1648-1675），HOP_CAP=12 防乒乓。`hive/tasks.json` 是看板唯一事实源，渲染层 5s 轮询；`shared/taskLedger.ts` 的 merge/patch 兜底防止整卡覆盖丢字段。god 可往 `spawn-requests/` 丢 JSON 雇临时工，bin 经白名单校验（index.ts:4460-4679）。

**CLI 调用**：13 种 provider 声明式 preset（`shared/agentProvider.ts:24-37`，声明 autoModeFlag/installCommand/initialPromptFlag）；node-pty spawn（pty.ts:644）；身份注入三通道（`--append-system-prompt`/位置参数/type-into-tui）；env 注入 AGENT_ID/AGENT_NAME/HIVE_ROOT。Windows 有 400 行 npm .cmd shim 解码器绕开 cmd.exe 8191 字符截断坑（pty.ts:201-303）——真实事故："协议在第一个换行被截断导致全员不通信"。

**隔离**：worktree + `agent/<id>` 分支（git.ts:241）；拆除前 `worktreeHasUnintegratedWork` fail-safe（脏树/领先提交绝不自动删，git.ts:269-310）。

**UI 游戏化**：PixiJS 像素办公室 + 程序化立绘（规避了 LimeZu 商业素材授权）；消息信封在工位间飞行（OfficeFloor.tsx:1620）；工位屏点亮、思维气泡、咖啡经济、工具调用瀑布+成本带；"closing time"全队 ACK 有序关机。

**要剔除**：Electron+node-pty、PostHog 遥测、OpenAI Realtime/Groq 语音、Slack bot、公网隧道（tunnelmole）、GitHub 自动更新、MemPalace 外部记忆 CLI、远程 hire manifest 导入、12MB 打包产物与营销目录。

**风险（刻薄版）**：HookServer 零鉴权（本机任意进程可向 agent 注入 prompt）；默认全家桶 bypassPermissions；registry.json 无锁读改写；每次变更全仓 git 提交把 .git 撑到 7.5GB（hive.ts:212-221 自述）；提示注入面大（agent 互发的 outbox 就是对方指令）；index.ts 5304 行巨石。

**取**：文件信箱+原子路由、god=prompt 而非代码路由、HOP_CAP、单写者原则、taskLedger merge-protect、humanQA 卡片、worktree fail-safe、熔断阶梯 steer→constrain→stop、spawn-request 白名单、声明式 provider 矩阵、有序关机协议、信封飞行/工位屏/工具瀑布可视化。
**舍**：Electron 全家、隧道/webhook/Slack/手机审批、云遥测、外部记忆 CLI、全仓 git 审计提交、远程 hire、对单一 CLI 生态深绑、巨石文件。

---

## 二、vibe-kanban

**agent 抽象**：每 agent 一个 executor 实现 `StandardCodingAgentExecutor` trait（crates/executors/src/executors/mod.rs:220-302）；默认 profiles 嵌入编译（default_profiles.json），用户覆盖深合并（profile.rs:278-358）。CommandBuilder 做 Windows 安全切分（command.rs:162-177）。Claude 走 stream-json stdin/stdout 协议 + `--resume <session_id>` 做 follow-up；Codex 走常驻 app-server JSON-RPC。输出流经 `normalize_logs` 归一化为 `NormalizedEntry`——UI 不绑厂商的关键。

**启动自动组队算法**：三态探测 LoginDetected（检查 ~/.claude.json 等配置文件 mtime）> InstallationFound > NotFound（claude.rs:601-616），按状态+登录时间排序推荐 agent（profile.rs:497-557）。

**并行与隔离**：workspace-per-attempt，每 repo 一个 `git worktree add`（workspace-manager.rs:290-370，失败回滚）；防冲突不靠锁靠物理目录隔离；每 30 分钟清理过期 worktree。

**完成判定三路**：OS 退出轮询（250ms）+ executor 主动 exit_signal + exit code；成功后自动 commit，拿最后 assistant 消息当 commit message（container.rs:1554-1578）。

**review**：diff = merge-base 到 HEAD，fs.watch debounce 重算 JSON patch 流；agent review 让 agent 自己跑 `git diff base..HEAD`（executors/mod.rs:364-390）；follow-up 有历史则 resume 会话，运行中排队、退出后自动执行（container.rs:628-673）。

**实时机制**：SQLite update hook → RFC6902 JSON patch → WS 单总线（events.rs:59-313）；前端指数退避重连 1s→8s。

**要剔除**：PostHog 遥测+machine-id、GitHub Releases 检查、gh CLI/PR/OAuth、15+ 个 relay/remote/ssh/tauri crate、MCP 反向控制、npx 二进制分发器、签名 WS（纯本地自找麻烦）、多 run_reason 与端口代理。

**风险**：exit monitor 330 行大泥球；UTF-8 跨 chunk 截断（中文变 U+FFFD，无行缓冲）；Windows kill 只有 Unix 分支完整（孙进程漏杀）；30s spawn 超时对 npx 冷启动不够；硬编码 npx+精确版本离线即挂。

**取**：嵌入默认 profiles+用户深合并、命令数组安全切分、stream-json+resume、三态探测排序、三路完成判定+自动 commit、worktree-per-attempt+回滚+清理、排队 follow-up、review=git diff 模板、归一化事件流、退避重连。
**舍**：遥测、relay/tauri 全家、git-host/OAuth、MCP task_server、npx 分发器、权限桥（v1 直接用各 CLI 自己的权限模式）、重前端栈。

---

## 三、claude-squad

**检测**：profiles JSON 存完整 shell 命令串；`GetClaudeCommand()` 用 `$SHELL -c "source ~/.bashrc; which claude"` 解析 alias，失败回退 exec.LookPath（config/config.go:113-153）。

**状态判定 = 抓屏**：每 500ms `tmux capture-pane` 全文 SHA256，变了=Running 没变=Ready（app.go:954-982）；权限提示靠硬编码英文 UI 字符串匹配（tmux.go:159-267）。极脆：CLI 改文案/换语言/spinner 动画都失效。

**隔离与合并**：worktree 路径带 UnixNano 防碰撞、分支名 sanitize（worktree.go:66-78）；记录 baseCommitSHA；**合并根本不存在**——把分支名写进剪贴板让人肉 merge（instance.go:423-507）。无文件锁、无冲突防护。

**值得抄的状态机细节**：Pause=经济收缩（commit→detach→删 worktree 留分支）；Resume 先对账（拒绝孤儿、prune 无效 worktree）；启动对账降级而非报错（死会话静默转 Paused）；Start 失败 defer Kill 回滚；创建链路 undo 注册。

**风险**：AutoYes daemon 盲敲回车=无人值守全自动 yes；Kill 对新建分支 `git branch -D` 未 merge 提交即销毁；daemon 与主进程无锁全量覆盖 state.json；diff 有副作用（`git add -N .` 污染 index）；Windows 名存实亡。

**取**：profile 命令模板、"输出静止=空闲"启发式（无 tmux 时对 stdout 做静默计时器）、baseCommitSHA+`git diff base..HEAD` 定义产出、Pause/Resume 收缩、启动对账降级、undo 注册、路径防碰撞。
**舍**：tmux 抓屏状态机核心、盲 AutoYes、剪贴板人肉合并、gh CLI 依赖、stdin nuke/panic。

---

## 四、ai-town

**渲染**：PixiJS 7 + pixi-viewport（drag/pinch/wheel/decelerate）；地图 45×32 tile 逐格 Sprite（PixiStaticMap.tsx L34-66）；角色 AnimatedSprite 朝向 90° 离散分桶（Character.tsx L56-57）。**地图上没有文本气泡**，只有 💭（thinking）/💬（speaking）/头顶 emoji 三态头饰（Player.tsx L57-64）；真正的对话在右栏像素风气泡聊天窗。

**同步**：服务器权威 A* 寻路（movement.ts，MinHeap+曼哈顿+0.75 碰撞阈值），客户端只插值渲染；`useHistoricalTime.ts`（L59-123）时间缓冲管理器：落后>1.25s 时 1.2 倍速追赶、缓冲<250ms 时 0.8 倍速——SSE 断流恢复的现成方案。

**对话呈现**：消息与成员进出事件统一按时间戳混排时间线（Messages.tsx L135-136）；typing 指示器 messageUuid 去重；自动滚动仅当用户贴近底部；会话生命周期显式状态机按钮（Start→Waiting→Walking→Leave）；点角色看"上一场对话"。

**要剔除**：Convex 云全家、Clerk auth（已注释掉）、Replicate 音乐、LLM 调用、硬编码 `/ai-town/assets` 路径。
**素材授权**：代码 MIT，但 opengameart/itch.io 的 tileset 与 UI 素材**不在 MIT 内**（多为 CC-BY，需逐个署名）——自绘或选明确 CC0。

**风险**：千个独立 Sprite 不合批首帧卡；O(n²) 会话查找；spritesheet 异步 parse 前角色闪烁；移动端不友好。

**取**：服务器权威+客户端插值、三态 emoji 头饰、点击目的地路径预览（SVG polyline 可复刻）、事件混排时间线+typing 去重、状态机按钮文案、初始镜头动画、点击角色看历史。
**舍**：PixiJS 全家桶（8 个以内角色 DOM/SVG 足够）、Convex tick 引擎+压缩字节流、tile 编辑器（6000+ 行无类型 JS）、音乐/记忆嵌入。

---

## 五、ChatDev（注：本地克隆为 2.0 DevAll；经典 1.0 流水线完整保留在 `yaml_instance/ChatDev_v1.yaml`，1021 行角色提示词）

**角色与阶段**：CEO/CPO/Programmer×5 实例（Coding/Code Complete/Code Review/Test Error Summary/Test Modification）/Code Reviewer/Test Engineer；阶段 = 指令注入节点：Coding→Code Complete→Code Review→Test→Manual→CEO 终审；契约靠边上的 carry_data/keep_message/clear_context 三旗标（runtime/edge/conditions/base.py:135-142）。角色卡 = 固定契约模板 + 可换执行者。

**质量闭环**：评审 6 条硬规则（imports/全实现/注释/无 bug/符合需求/逻辑），**一次只提最高优先级意见**，上限 10 次；Reviewer 工具集只读；测试真实运行（uv_run 带超时），Error Summary 只定位不许改码、Modification 按摘要修复；双层循环计数 5×3 兜底；退出 = 结构化哨兵（但依赖 LLM 说出哨兵字符串，口误即多跑一轮——"幻 Finished"风险）。

**产出结构**：session 目录 `{name}_{timestamp}` + node_outputs.yaml + workflow_summary.yaml + token_usage.json + execution_logs.json + workspace_artifact sha256 归档（result_archiver.py:21-36）。

**要剔除**：OpenAI SDK 强耦合、faiss/mem0 向量记忆、fastapi 双端 server、user/assistant 双份 prompt 预填、uv 包白名单、5 份重复 Programmer 定义。

**取**：阶段化骨架（spec→code→complete→review→test→manual→终审）、指令注入/执行节点分离、哨兵+硬上限双保险（建议升级为 JSON 哨兵）、独立只读评审员+一次一条意见+修后全量复审、真实执行测试+超时分类启发式+定位/修复角色分离、上下文三旗标、session 四件套导出、TokenTracker 成本可见化。

---

## 六、generative_agents（Smallville）

**记忆流**（associative_memory.py）：ConceptNode = {S-P-O 三元组, description, poignancy, keywords, filling(证据 node_id), created, last_accessed, depth}；检索 = recency(0.99^访问序) + importance(poignancy) + relevance 三分归一化加权 [0.5,3,2] 取 top30（retrieve.py L199-271，权重自认拍脑袋）；反思触发 = **poignancy 预算池**（初始 150，被新事件扣到 ≤0 即触发），产出"洞察+证据 ID"，depth 递归（reflect.py L135-155）。

**计划**：粗计划→小时级→**惰性分解**（≥60min 块临近时才拆 5-15min）；打断重规划 = `_should_react` 三选一白名单（chat/wait/keep），把日程**当可编辑数组做区间替换**而非重新生成（plan.py L699-857）。

**呈现**：前端每步轮询 movement diff `{persona:{movement,pronunciatio,description,chat}}` tween 移动+emoji 气泡——"直播感"的全部数据就这一个 diff；replay 有调速与角色卡（scratch 全量+记忆流表格）。

**风险**：25 agent 串行同步、每天数千次 LLM 调用；bare except 遍布、失败返回 "ChatGPT ERROR" 字符串污染下游、垃圾洞察直接入记忆流；817MB per-step 回放存储。

**取**：统一记忆 schema（带 importance+last_accessed+证据 ID）、关键词倒排+时间衰减+重要性加权的 50 行检索（替代 embedding）、importance 预算池触发复盘、计划=可编辑数组+惰性分解、打断白名单、会话结束自动落"决议 memo"、emoji 气泡+角色卡。

---

## 综合取舍（→ AgentWorks 设计决策）

### 必取（跨项目收敛的共识设计）
1. **声明式 agent profile 矩阵**（munder-difflin agentProvider + vibe-kanban default_profiles + claude-squad config）：每 CLI 一个 JSON 条目：bin/args 模板/提示传递方式/检测方式。嵌入默认 + 用户文件深合并。
2. **三态可用性探测**（vibe-kanban）：已登录（配置文件存在）> 已安装（PATH 探测）> 未装；按此排序自动组队。
3. **编排器保持"哑"，智能在主控 agent 的提示词契约**（munder-difflin）：主进程只做 spawn/路由/状态机，不做语义决策。
4. **结构化任务契约**（munder-difflin 4 段契约 + ChatDev 节点契约）：主控产出的 spec 必须是可机读 JSON（任务列表+文件所有权+验收标准），JSON 解析失败重试，硬上限兜底。
5. **质量闭环双保险**（ChatDev）：JSON 哨兵 + 迭代硬上限；只读评审员、一次一条最高优先级意见、修后复审。
6. **worktree 物理隔离 + fail-safe**（munder-difflin git.ts + vibe-kanban workspace-manager + claude-squad）：领先提交/脏树绝不自动删；合并必须自动做（claude-squad 没做是缺陷）。
7. **三路完成判定 + 输出静止启发式**（vibe-kanban + claude-squad）：exit code / 主动信号 / 静默计时兜底。
8. **归一化事件流**（vibe-kanban NormalizedEntry + generative_agents movement diff）：所有 agent 输出统一为事件条目流，UI 与厂商解耦；断线指数退避重连 + 全量快照恢复。
9. **共享记忆 = append-only JSONL 事件日志**（generative_agents schema + munder-difflin 的教训）：带 importance/refs，绝不每变更全仓 git 提交。
10. **产出四件套**（ChatDev session 四件套）：spec.md / reviews.md / summary.md / events.jsonl + 文件 manifest。
11. **UI：服务器权威 + 客户端插值、三态 emoji 头饰、事件混排时间线、信封飞行、工具瀑布**（ai-town + munder-difflin），全部 DOM/CSS/SVG 零依赖复刻；**素材全部自绘**（三家素材授权都是坑）。
12. **安全底线**：spawn 数组无 shell、命令白名单、长提示走文件不走 argv（Windows 8191 截断教训）、abort 杀整树（Windows taskkill /T）、HookServer 类本地服务必须有鉴权或干脆不开、默认保守权限模式由用户显式放宽。

### 必舍（明确剔除）
Electron/node-pty；tmux 抓屏；盲 AutoYes；剪贴板人肉合并；PostHog/遥测/自动更新；公网隧道/Slack/远程审批/OAuth/PR；Convex/Clerk/Replicate；OpenAI SDK 直连与向量记忆（faiss/mem0）；MCP 反向控制；npx 二进制分发器；per-step 全量回放存储；任何外部订阅/服务依赖——**检测到什么用什么，检测不到用内置 Mock，永远可跑**。

### 中立观察
- 双 agent 预填对话（ChatDev）与自由消息路由（munder-difflin）都依赖模型自觉；我们的中间态：**固定流水线 + agent 间结构化交接**，v1 不做自由聊天路由。
- 抓屏判状态（claude-squad）与厂商 JSON 协议（vibe-kanban）之间：v1 用"退出码+静默启发式+文本流"，JSON 协议进 roadmap。
- 重要性权重拍脑袋（generative_agents 自认）：我们的"复盘触发"用更朴素的阶段结束钩子。
