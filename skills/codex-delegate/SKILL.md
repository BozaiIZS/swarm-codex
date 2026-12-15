---
name: codex-delegate
description: >-
  仅在用户明确指定使用 Codex 时启用。确认会话模式、模型、思考等级后，通过
  swarm-codex 的官方 Codex 路由执行单任务或多成员协作，实时同步到 Codex 协作看板。
---

# Codex CLI 委派与双向协作规范

## 1. 触发、分工和硬约束

- 当前对话中用户明确说出要使用或调用 Codex，才加载本 Skill 并准备委派。其他任务由 Antigravity 原生能力处理。
- 大段代码实现、跨文件重构、深入代码审查、论文或算法二审可委派。查磁盘、读日志、微调几行等轻量任务由 Antigravity 直接完成。用户已指定具体分工时，以用户要求为准。
- 任务提示词应包含目标、约定的交付、工作目录、允许修改的文件范围和全部用户硬约束。代码注释使用中文，保留未指定修改的内容与已有功能，禁止自行创建 README 或说明文档，禁止自行运行 Python 脚本或测试命令。用户明确指定的验证按授权范围执行。修改限制在用户授权的目录及文件，使用 PowerShell 7 和插件内置的零外部 npm 依赖脚本。
- 写代码时在用户授权的工作区使用 `--sandbox workspace-write`，分析和审查使用 `--sandbox read-only`。仅在用户已授权其他目录时附加 `--add-dir`。
- 提醒 Codex 在交付时指出有依据的异议、边界遗漏或更优方案，并给出简明变更摘要和验证结果。实质分歧由 Antigravity 汇总双方依据及取舍。已有验收足够时，以摘要和验证结果交付。

## 2. 调用前确认

每次准备调用时核对以下三项。对用户尚未确认的选项，**先给出推荐并请用户确认**。多成员批次可一次确认全部成员的配置。

1. **会话模式**。默认推荐 `--ephemeral true`。Codex 无痕会话仍同步到当前对话的看板。确需续聊时用 `--ephemeral false`，从输出保存 `SESSION_ID`，后续传 `--session-id <UUID>`。
2. **模型与路由**。若本机存在 CC Switch，默认推荐官方路由 `gpt-6.2-sol` 并带上 `--no-fallback`（仅在用户明确允许聚合路由时使用 `ccs-1for-codex/gpt-6.2-sol` 或允许兜底）；若为普通 Codex CLI 环境，可省略 `--model`（沿用用户 `~/.codex/config.toml` 默认模型）或显式指定用户账号支持的模型，无需修改插件脚本。
3. **思考等级**。按任务选 `low`、`medium`、`high`、`xhigh`、`max` 或 `ultra`。聚合路由最高 `max`。

## 3. 单任务 1v1

执行器会自动探测运行环境并调用本机 `codex`（Windows 下自动查找 `codex.exe`）：当本机存在 CC Switch（`~/.codex/cc-switch-model-catalog.json`）或设置了 `SWARM_CODEX_BASE_URL` 时，自动走纯 HTTP Responses 瘦身路由（附加 `--ignore-user-config --disable apps --disable memories` 与 `supports_websockets=false`）；否则自动沿用用户自己的 Codex CLI 配置与默认模型（亦可通过 `SWARM_CODEX_USE_USER_CONFIG=1` 强制沿用）。实时状态、进度、日志、交付和异议写入当前对话的 `.system_generated/codex_collab/`，其中 `state.json` 用于兼容原 1v1 记录。

命令模板中的路径、权限、模型和档位按已确认的任务替换（macOS/Linux 脚本目录为 `~/.gemini/config/plugins/swarm-codex/scripts`）。对话 ID 默认取宿主的 `ANTIGRAVITY_CONVERSATION_ID`，需要明确指定时传 `--conv-id <对话 ID>`。

```powershell
$codexScripts = Join-Path $HOME '.gemini\config\plugins\swarm-codex\scripts'
$codexWorkspace = '<已授权工作区绝对路径>'
@'
<任务目标、交付物、修改范围、全部用户硬约束与异议反馈要求>
'@ | node "$codexScripts/run-codex.mjs" --title "<任务短标题>" --effort medium --sandbox read-only --cwd $codexWorkspace --ephemeral true --no-fallback
```

获准持久化时，首次把 `--ephemeral true` 改为 `--ephemeral false`。续聊时复用原来的工作区和授权，按下例传入会话 ID。

```powershell
@'
<后续问题或修改指令，附本轮授权范围及所有硬约束>
'@ | node "$codexScripts/run-codex.mjs" --title "<续聊短标题>" --model gpt-6.2-sol --effort medium --sandbox read-only --cwd $codexWorkspace --session-id "<SESSION_ID>" --no-fallback
```

## 4. 多成员协作

用 `codex-swarm.mjs init` 建立目标和每名成员负责的任务。`plan.json` 的 `tasks` 用成员名作为键，`threads` 的每项包含 `id`、`title`、`goal` 和成员名数组 `tasks`。随后用 `post` 发布协调消息，分别启动命名的 `spawn` 调用。只读成员可并行。对同一工作目录的可写成员按顺序执行。需并行写入时，使用已获授权的独立 Git 工作树，并确认仓库和工作树所在目录均在任务范围内。

```powershell
$codexSwarm = "$codexScripts/codex-swarm.mjs"
$codexConversation = '<当前对话 ID>'
$codexPlan = @{
  goal = @{ title = '并行审查'; line = '检查接口和边界条件' }
  tasks = @{ interface = '核对接口'; review = '审查边界条件' }
  threads = @(@{ id = 'verification'; title = '核验'; goal = '汇总可复现的发现'; tasks = @('interface', 'review') })
} | ConvertTo-Json -Depth 6 -Compress
node $codexSwarm init --conv-id $codexConversation --plan-json $codexPlan
node $codexSwarm post --conv-id $codexConversation --kind update --text '@all 请给出发现、证据和异议。'
```

下面两段使用独立的后台命令。若命令工具的会话互相隔离，为每段分别设置 `$codexSwarm`、`$codexConversation` 和 `$codexWorkspace`。

```powershell
@'
<核对接口的范围、交付、全部用户硬约束和异议反馈要求>
'@ | node $codexSwarm spawn --conv-id $codexConversation --name interface --role researcher --title "核对接口" --model gpt-6.2-sol --effort medium --sandbox read-only --cwd $codexWorkspace --ephemeral true --no-fallback
```

```powershell
@'
<审查边界条件的范围、交付、全部用户硬约束和异议反馈要求>
'@ | node $codexSwarm spawn --conv-id $codexConversation --name review --role reviewer --title "审查边界条件" --model gpt-6.2-sol --effort medium --sandbox read-only --cwd $codexWorkspace --ephemeral true --no-fallback
```

需要读取状态或执行用户指示的单成员中止时使用以下入口。若有任务 ID，一并传入以匹配该次运行。

```powershell
node $codexSwarm status --conv-id $codexConversation
node $codexSwarm kill --conv-id $codexConversation --name review --task-id "<TASK_ID>"
```

用 `run_command` 启动高档位后台任务时，设置 `WaitMsBeforeAsync: 10000` 和 `NotificationTimeoutSeconds: 300`，等待系统完成通知。提醒用户等待时附上 [swarm-codex](sidecar://swarm-codex/codex_board/)，同一任务提示一次。成员的 stdout 会给出任务 ID、会话 ID、模型、状态和交付。

## 5. 官方路由与失败处理

- `--no-fallback` 同时支持 `run-codex.mjs` 与 `codex-swarm.mjs spawn`。严格官方路由组合为 `--model gpt-6.2-sol --no-fallback`，主路由失败时回传失败原因。
- 用户已允许自动兜底时可省略该开关。主路由满足重试条件时切换聚合路由一次，`ultra` 降为 `max`，看板显示切换。可写任务只在超时或明确传输失败时自动切换。
- Codex 最终失败时，Antigravity 在既有授权内接手并在交付中报告原因。用户已中止的任务以中止状态结束。
