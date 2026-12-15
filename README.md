# swarm-codex

用于 Antigravity（反重力）的 Codex 协作插件，包含显式触发的任务委派 Skill、单任务与多成员执行器，以及复刻 Swarm 风格的实时协作看板。

## 功能

- **显式触发委派**：仅在对话中明确指定使用 Codex（或输入 `/codex-delegate`）时启用，其余场景不干扰 Antigravity 原生对话。
- **单任务 & 多成员协作**：支持 1v1 执行、多 Worker 并行只读审查、Git Worktree 隔离写入、状态查询与进程树级中止。
- **双向反馈机制**：支持 Codex 在交付时提出有依据的异议或替代建议，并在看板上汇总展示。
- **5-Tab 实时协作看板**：在右侧辅助面板实时查看概览进度、消息看板、交付成品、成员关系图与原始数据。
- **开箱即用环境适配**：
  - **普通 Codex CLI 用户**：无需修改任何代码，自动沿用本机 `~/.codex/config.toml` 的现有登录态与默认模型。
  - **CC Switch 用户**：检测到 `~/.codex/cc-switch-model-catalog.json` 时自动启用纯 HTTP Responses 瘦身路由。

## 运行环境

- 支持插件及 Sidecar 接口的 Antigravity 宿主。
- Node.js（脚本仅使用内置模块，无外部 npm 依赖）。
- 本机已安装可用的 Codex CLI（`codex` / Windows 下的 `codex.exe`）。

## 安装

### 方式一：全局安装（推荐，所有项目生效）

**Windows（PowerShell）：**

```powershell
git clone https://github.com/BozaiIZS/swarm-codex.git "$env:USERPROFILE\.gemini\config\plugins\swarm-codex"
```

**macOS / Linux：**

```bash
git clone https://github.com/BozaiIZS/swarm-codex.git ~/.gemini/config/plugins/swarm-codex
```

### 方式二：项目级安装（仅当前项目生效）

将本仓库克隆到目标项目根目录下的 `.agents/plugins/swarm-codex` 即可。

安装完成后重启 Antigravity（或在「自定义 → 插件」中确认已启用 `swarm-codex`），在对话中输入 `/codex-delegate` 或明确要求调用 Codex 即可开始使用；点击右侧「插件 → swarm-codex」可打开实时协作看板。

## 可选环境变量

大多数用户无需配置以下变量，插件会自动探测运行环境；如需自定义路由或强制沿用原生配置，可按需设置：

| 环境变量 | 说明 |
| :--- | :--- |
| `SWARM_CODEX_USE_USER_CONFIG` | 设为 `1` 或 `true` 时，强制忽略 CC Switch 自动探测并沿用本机 `~/.codex/config.toml` |
| `SWARM_CODEX_BASE_URL` | 自定义 OpenAI Responses HTTP 接口地址（自动启用纯 HTTP 隔离模式） |
| `SWARM_CODEX_CATALOG` | 自定义模型目录 JSON 路径 |
| `SWARM_CODEX_MODEL` | 覆盖默认主模型名称 |
| `SWARM_CODEX_FALLBACK_MODEL` | 覆盖备用兜底模型名称（留空则不自动切换） |

## 目录

```text
plugin.json                    插件清单
assets/                        插件图标
skills/codex-delegate/         任务委派 Skill
scripts/                       执行器与协作状态存储
sidecars/codex_board/          协作看板前后端
```

任务运行数据写入宿主数据目录中的 `brain/<对话 ID>/.system_generated/codex_collab/`。

## 1.1.0 更新说明

- **通用开箱即用**：移除本机用户路径硬编码，新增原生 Codex CLI / CC Switch / 自定义环境变量三模式自动适配。
- **看板状态修复**：修复已失败或超时成员误显示为“审核中”并留在“正在运行”卡片的问题，以及点击“卡住”成员跳转到不存在对话的问题；为已完成成员自动补全 `[done]` 结束标记。
