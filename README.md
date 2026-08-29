# AgentWorks · 智能体工坊

> 零依赖的本地 Web 应用：自动检测你电脑里已装的 AI agent CLI（Claude Code / Codex / Gemini CLI / Qwen Code / OpenCode / Cursor Agent / Aider / Copilot …），组成一支全链路开发团队——**主控规划 → 人工确认规格 → 并行实现 → 评审 → 修复 → 人工确认出货**——并在一座像素宠物园办公室里实时直播全过程。

![AgentWorks 宠物园办公室](docs/screenshot.png)

```bash
node server.mjs
# → http://127.0.0.1:4310 （仅本机可访问）
```

**无 npm install、无 API key 配置、无账号、无云服务、无遥测。** 纯 Node ≥18 内置模块，Windows / macOS / Linux 开箱即用。检测不到任何 CLI？内置三只 Mock 小动物（猫、狗、熊猫）兜底，全流程照常演示。

---

## ✨ 特性

- **开箱即用**：启动即扫描本机 CLI，按「已登录 > 已安装 > 已探测」健康分自动组队（主控 / 评审 / 实现），Windows 上连 npm `.cmd` shim 都会解析成真实 JS 入口直连 node
- **全链路流水线**：结构化规格 → 规格评审（≤1 轮修订）→ 并行实现（git worktree 隔离 + 系统代提交）→ 任务评审（修复 ≤2 轮）→ 集成评审 → 自动合并出货，JSON 哨兵 + 硬上限防死循环
- **人工闸门（humanQA）**：规格评审后 / 出货前默认暂停等人；放行、带留言打回（意见自动注入下一轮）、中止，随时掌控
- **会话复用**：Claude Code 走 `stream-json` 自动捕获 `session_id`，同一任务的实现→修复→复审用 `--resume` 续会话——上下文连贯，token 省一半以上
- **运行统计与成本**：每只"动物"的步数、耗时、输出量、真实 token 用量与美元成本（claude 提供真实 usage），实时可见
- **游戏化直播**：像素小动物随流水线在房间间走动（换腿步态、打字前倾），头顶 💭⌨️✅⚠️ 状态、对话气泡、信封抛物线飞行、五列看板、事件时间线
- **日/夜主题 + 像素字体**：内置 Fusion Pixel 开源像素字体（OFL），一键切换昼夜两套配色的宠物园
- **回放器**：任何一场历史运行都能拖进度条重演——小动物们会在办公室里重走一遍流水线
- **8-bit 音效**：阶段切换、闸门告警、完工小调，WebAudio 现场合成，无音频文件
- **安全底线**：仅绑定 127.0.0.1、spawn 数组参数无 shell、命令白名单、abort 杀整棵进程树、Host/Origin 校验

## 🆚 为什么自己造这个轮子

市面上的同类工具（Munder Difflin、Vibe Kanban、Claude Squad……）都很优秀，但要么绑 Electron 重壳，要么依赖特定订阅生态，要么"合并"环节靠人肉剪贴板。AgentWorks 的取舍很简单：

1. **检测到什么用什么**——不绑定任何厂商，不要求新装任何东西
2. **检测不到也能跑**——Mock 团队保证零 CLI 环境可演示
3. **合并必须自动做**——worktree 隔离 + 系统代提交 + 自动 merge，冲突由主控 agent 介入一次，失败保留现场绝不自动删
4. **关键节点有人拍板**——全自动，但不是无人负责

完整的设计依据与六个同类项目的对抗式源码审阅见 [docs/RESEARCH.md](docs/RESEARCH.md)，设计规范见 [docs/SPEC.md](docs/SPEC.md)。

## 🚀 快速开始

```bash
git clone https://github.com/qiqiqi987/agentworks.git
cd agentworks
node server.mjs            # 网页版：默认 127.0.0.1:4310
# 或终端党（Mac/Linux/Windows Terminal）：
node tui.mjs               # TUI 版：自动拉起/复用服务，进入终端控制台
```

打开浏览器 → 输入目标（≥10 字）→ 点「开工」。跑完后产出落在：

```
runs/<runId>/
  spec.md  reviews.md  summary.md  manifest.json  events.jsonl
  workspace/                # 最终代码仓库（主工作区）
  .wt/                      # 各任务 worktree（fail-safe，不自动删）
```

端口被占？`node server.mjs --port 4311`。不想让 Mock 混入？`node server.mjs --mock-off`。

终端党直接 `node tui.mjs`（见下文 TUI 一节）。

## 🖥 终端 TUI（macOS / Linux / Windows Terminal）

不想开浏览器？`node tui.mjs` 在终端里给你同一个控制台：流水线步骤条、看板、动态流、成员表、人工闸门弹窗、按 `n` 直接新建运行——同样零依赖（纯 ANSI 转义，无 TUI 框架），服务器可自动拉起或 `--connect` 附着到已运行实例。

| 按键 | 作用 |
|---|---|
| `1-4` / `Tab` | 切换 仪表盘 / 看板 / 动态 / 成员 |
| `n` | 新建运行（行内输入目标，Enter 提交） |
| `a` / `r` / `s` | 闸门放行 / 打回（附留言）/ 中止运行 |
| `↑` `↓` | 动态视图滚动 |
| `q` | 退出（自动恢复终端；`--keep` 可保留拉起的服务） |

参数：`--port N` 指定端口、`--connect URL` 附着远端实例、`--selftest` 渲染单帧（CI 用）。建议在 Terminal.app / iTerm2 / Windows Terminal 中使用。

## 🤖 支持的 CLI 与检测

| CLI | 登录证据 | 默认无头调用 |
|---|---|---|
| Claude Code | `~/.claude.json` | `claude -p … --output-format stream-json`（会话复用 ✓） |
| Codex | `~/.codex` | `codex exec --full-auto …` |
| Gemini / Qwen Code | `~/.gemini` / `~/.qwen` | `gemini -y -p …` |
| OpenCode | `~/.config/opencode` | `opencode run …` |
| Cursor Agent | `~/.cursor` | `cursor-agent -p … --force` |
| Aider / Copilot | PATH（实验性） | `--message` / `-p` |
| Mock（内置×3） | — | 与真实 CLI 同一 runner 接口 |

- 三态检测：登录配置存在（3 分）> PATH 可执行（2 分）> 版本探针（1 分），按分自动指派 主控/评审/实现
- Windows npm `.cmd` shim 会被解析出真实 JS 入口，以 `[node, cli.js]` 方式启动——不经 cmd.exe，规避 argv 截断与注入
- 团队只有 1-2 个 agent 时自动降级（lead 兼实现、自审显式标注），0 个真实 agent 时用 Mock 补位
- 各 CLI 自身的权限模型**不会被绕过**；profile 覆盖为 bypass 级时成员页亮 ⚠

## ⚙️ 配置覆盖（可选）

建 `agentworks.config.json`（已 gitignore）：

```json
{
  "port": 4310,
  "maxParallel": 3,
  "mockEnabled": true,
  "gates": { "spec": true, "ship": true },
  "profiles": {
    "claude": {
      "runArgs": ["-p", "@PROMPT@", "--output-format", "text", "--max-turns", "80", "--permission-mode", "bypassPermissions"]
    },
    "mycli": {
      "bin": "mycli",
      "detect": { "configFiles": ["~/.mycli"], "pathLookup": true },
      "versionArgs": ["--version"],
      "runArgs": ["run", "@PROMPT@"]
    }
  }
}
```

`@PROMPT@` 占位符必填；提示词超 6000 字符自动转文件模式投递（写入 `runs/<id>/prompts/`，仓库外），绕开 Windows argv 截断。加一个 profile 即可接入任意 CLI。

## 🔁 流水线详解

```
intake → spec → spec_review(≤1轮修订) → ⏸ 规格闸门
       → build(并行, 任务评审+修复≤2轮) → integration_review → fix(1轮并行)
       → ⏸ 出货闸门 → ship(自动合并, 冲突主控介入1次) → done
```

- 主控产出 **`<tasks-json>` 哨兵块**（任务 1-6 个，文件所有权互斥，解析失败重试 2 次后降级单任务）
- 实现者被明确约束**只改自己任务名下的文件**；评审一次只提最高优先级意见（≤3 条）；评审输出解析失败一律按打回处理，绝不静默放行
- agent 退出后系统代为提交，评审看 `git diff <base>..HEAD`；出货按序 `--no-ff` 合并
- 冲突 → 主控在仓库根解决一次 → 仍失败则回滚本次合并、保留现场等人工
- 全部状态转换经单一队列串行；abort 随时杀整棵进程树（Windows `taskkill /T /F`，POSIX 进程组）

## 🚧 人工闸门

规格评审后、出货前流水线暂停，页面出现确认卡片：

- **放行**：继续流水线
- **打回**：附留言，意见作为修改指令注入主控（≤2 次，超限自动放行并记录事件）
- **中止**：终止运行，工作区保留

顶栏开关可按运行关闭某道闸门；API 层同样支持（`POST /api/runs/:id/gate`）。

## 📊 运行统计与成本

每次运行实时聚合每只动物的：步数、累计耗时、输出量，以及真实 **input/output tokens 与美元成本**（来自 claude 的 `usage` 字段；其他 CLI 显示步数与耗时）。数据同部落盘 `events.jsonl` 可审计。

## 🔒 安全模型

- 服务仅绑定 `127.0.0.1`，页脚常驻提示；全量请求校验 Host，带 Origin 时校验来源（防 CSRF / DNS rebinding）
- spawn 永远数组参数 `shell:false`；可执行文件仅限 profiles 白名单
- workspace 入参必须是**干净的独立 git 仓库**，否则自动复制副本到 `runs/` 下处理，绝不污染你的当前分支
- 不做遥测、无任何外呼（版本探针仅本地进程）
- 提示：无人值守运行 + bypass 权限 = 提示注入风险，请保持默认保守档并在了解风险时再放宽

## 🧪 测试

```bash
node scripts/smoke.mjs
```

端到端冒烟（强制 Mock 团队）：完整流水线 24 项断言，含评审修订循环、会话续接事件、统计聚合、人工闸门的「暂停→打回→修订→放行→完成」全流程。

## 🧱 架构

```
server.mjs          入口（http + 静态 + SSE + API 路由）
tui.mjs             终端客户端（零依赖 ANSI TUI，可拉起/附着服务）
src/
  config.mjs        默认配置 + 用户覆盖深合并
  profiles.mjs      agent CLI profile 矩阵（内嵌默认 + 用户覆盖）
  detector.mjs      三态检测 + Windows shim 解析 + 健康分
  agents.mjs        名册：角色指派边界规则、builder 补位
  runner.mjs        子进程生命周期、stream-json 解析、会话、杀树
  mockagent.mjs     内置演示员工（与 CLI 同一接口）
  orchestrator.mjs  流水线状态机（单队列串行 + 人工闸门）
  store.mjs         单一事实源：patch 帧（merge-protect）+ 事件 JSONL
  sse.mjs           SSE hub：快照 + lastSeq 重放
public/             前端三件套（vanilla，零外部资源，全部像素画手绘 SVG）
docs/               SPEC · 调研档案 · 截图
scripts/smoke.mjs   端到端冒烟
```

## ❓ FAQ

- **端口占用**：`node server.mjs --port 4311`（占用时启动器会中文提示）
- **没装 git**：自动降级为任务子目录模式（隔离弱一档，流程照跑）
- **worktree 残留**：为安全不自动清理。确认产出已合并后手动 `git worktree prune`；`runs/` 定期自行归档
- **CLI flag 与你的版本不符**：在 `agentworks.config.json` 覆盖对应 profile 的 `runArgs`
- **为什么是动物不是机器人**：纯审美。也彻底避开了任何 Office/像素素材的授权问题——所有精灵都是本项目手绘

## 🗺 Roadmap

工具调用瀑布图（stream-json 工具事件）· 只读终端直播 · 断点续跑 + 历史回放器 · agent 间结构化信箱 · 任务优先级/依赖 · 检测到 `gh` CLI 时的可选 PR 闭环

## 🙏 致谢与合规声明

本项目的设计受到以下开源项目的启发，在此致谢。**我们只借鉴了架构思想与交互模式，未复制任何代码、提示词文本或美术素材**；本项目全部代码与像素画均为原创：

| 启发来源 | 许可证 | 借鉴内容 |
|---|---|---|
| [munder-difflin](https://github.com/chaitanyagiri/munder-difflin) | MIT | 办公室化呈现、声明式 provider 思想、fail-safe 拆除、熔断阶梯 |
| [vibe-kanban](https://github.com/BloopAI/vibe-kanban) | Apache-2.0 | 三态可用性探测、worktree-per-task、归一化事件流 |
| [claude-squad](https://github.com/smtg-ai/claude-squad) | AGPL-3.0 | 仅思想（会话管理模型），因许可证差异零代码接触 |
| [ai-town](https://github.com/a16z-infra/ai-town) | MIT | 服务器权威+客户端插值、状态头饰（其美术素材未使用） |
| [ChatDev](https://github.com/OpenBMB/ChatDev) | Apache-2.0 | 阶段化流水线、哨兵+硬上限质量闭环、只读评审员 |
| [generative_agents](https://github.com/joonspk-research/generative_agents) | Apache-2.0 | 事件日志带重要性、决议 memo |

所有像素资产（动物、树木、家具、图标）均为本项目原创绘制，不含任何第三方贴图（如 LimeZu 等商业素材）。

## 📄 许可证

Copyright © 2026 qiqiqi987

- 本项目代码基于 [MIT License](LICENSE) 开源
- 内嵌字体 [Fusion Pixel Font](https://github.com/TakWolf/fusion-pixel-font)（`public/fonts/`）采用 [SIL OFL](public/fonts/LICENSE-OFL) 许可，可随项目自由分发

你可以自由使用、修改、分发；请保留许可证与版权声明。

---

<div align="center">用 Node 内置模块写成 · 无一行第三方依赖 · 放在家里的电脑上也能跑</div>
