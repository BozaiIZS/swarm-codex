# swarm-codex

用于 Antigravity（反重力）的 Codex 协作插件，包含任务委派 Skill、单任务与多成员执行脚本，以及实时协作看板。

## 功能

- 用户明确指定调用 Codex 后，通过 Skill 组织任务委派。
- 支持单任务执行、多成员协作、状态查询与成员中止。
- 看板展示当前对话的任务进度、日志、交付摘要与异议建议。
- 支持临时会话、持久会话与会话续聊，以及只读和工作区写入模式。

## 运行环境

- 支持该插件及 Sidecar 接口的 Antigravity 宿主。
- Node.js，脚本使用 Node.js 内置模块，无外部 npm 依赖。
- Windows 下可用的原生 `codex.exe`；命令示例使用 PowerShell 7。
- 本地提供 Responses 接口的 `http://127.0.0.1:15721/v1` 路由，以及相应 Codex 认证配置。
- 当前执行器引用用户目录下的 `.codex/cc-switch-model-catalog.json`，默认模型及备用模型名称见 `scripts/codex-worker.mjs`。使用其他环境时，应按实际路由和模型配置调整该文件。

## 安装

将仓库内容放到 Antigravity 用户插件目录，保持 `plugin.json` 位于插件根目录。当前 Windows 安装布局为：

```text
%USERPROFILE%\.gemini\config\plugins\swarm-codex\
```

随后在宿主中重新加载插件。任务委派参数与 PowerShell 示例见 [codex-delegate Skill](skills/codex-delegate/SKILL.md)。

## 目录

```text
plugin.json                    插件清单
assets/                        插件图标
skills/codex-delegate/          任务委派 Skill
scripts/                       执行器与协作状态存储
sidecars/codex_board/           协作看板前后端
```

任务运行数据写入宿主数据目录中的 `brain/<对话 ID>/.system_generated/codex_collab/`。

## 来源与验证

本仓库由本地 swarm-codex 1.0.0 插件整理发布。看板适配器的源码说明记载，其前端复用了宿主内置 Swarm 的相关文件；相关文件的权利与使用条件以原始来源为准。

发布整理时已通过 11 个 JavaScript / MJS 文件的 Node.js 语法检查。宿主集成及模型调用需要在配置完整的运行环境中验证。
