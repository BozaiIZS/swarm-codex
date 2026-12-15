import { execFile, execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  addCoordinator, appDataDir, appendMessage, checkedMember, conversationDir, conversationIds, findMember,
  isActive, isId, isWorkerName, logFile, pidAlive, readLegacy, readPlan, readRoster,
  saveLegacy, saveRoster, timestamp, withStore, writeJson,
} from './swarm-store.mjs';

// 自动探测本机运行环境：优先支持环境变量覆写，其次兼容 CC Switch，否则沿用用户原生 Codex CLI 配置
export function runtimeConfig(env = process.env) {
  const ccSwitchCatalog = join(homedir(), '.codex', 'cc-switch-model-catalog.json');
  const forceUserConfig = ['1', 'true'].includes(String(env.SWARM_CODEX_USE_USER_CONFIG || '').toLowerCase());
  const customBaseUrl = String(env.SWARM_CODEX_BASE_URL || '').trim();
  const customCatalog = String(env.SWARM_CODEX_CATALOG || '').trim();
  const hasCcSwitch = !forceUserConfig && existsSync(ccSwitchCatalog);
  const useHttpOverride = !forceUserConfig && (Boolean(customBaseUrl) || hasCcSwitch);
  const baseUrl = customBaseUrl || (hasCcSwitch ? 'http://127.0.0.1:15721/v1' : '');
  const catalog = customCatalog || (hasCcSwitch ? ccSwitchCatalog : '');
  const defaultModelValue = env.SWARM_CODEX_MODEL !== undefined
    ? String(env.SWARM_CODEX_MODEL).trim()
    : (hasCcSwitch ? 'gpt-6.2-sol' : '');
  const fallbackModelValue = env.SWARM_CODEX_FALLBACK_MODEL !== undefined
    ? String(env.SWARM_CODEX_FALLBACK_MODEL).trim()
    : (hasCcSwitch ? 'ccs-1for-codex/gpt-6.2-sol' : '');
  return {
    forceUserConfig,
    hasCcSwitch,
    useHttpOverride,
    baseUrl,
    catalog,
    defaultModel: defaultModelValue,
    fallbackModel: fallbackModelValue,
  };
}

const initialRuntime = runtimeConfig();
export const defaultModel = initialRuntime.defaultModel;
export const fallbackModel = initialRuntime.fallbackModel;
const roles = new Set(['coder', 'reviewer', 'researcher', 'debugger', 'worker']);
const maxLegacyLog = 150 * 1024;
const exec = promisify(execFile);
const windows = process.platform === 'win32';
const legacyStatus = { working: 'running', waiting: 'running', done: 'completed', failed: 'failed', killed: 'cancelled' };

export function options(argv, allowed, switches = []) {
  const values = { addDirs: [] };
  const names = new Set([...allowed, 'conv-id']);
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const name = flag.slice(2);
    if (!flag.startsWith('--') || !names.has(name)) throw new Error(`未知参数 ${flag}`);
    if (switches.includes(name)) { values[name] = true; continue; }
    const value = argv[++index];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} 需要一个值`);
    if (name === 'add-dir') values.addDirs.push(value);
    else values[name] = value;
  }
  return values;
}

export function context(values) {
  const id = values['conv-id'] || process.env.ANTIGRAVITY_CONVERSATION_ID || 'standalone';
  const appData = appDataDir();
  return { id, appData, dir: conversationDir(appData, id) };
}

export const workerFlags = ['title', 'model', 'effort', 'sandbox', 'cwd', 'add-dir', 'ephemeral', 'session-id', 'timeout-sec', 'worktree', 'no-fallback'];

export function workerOptions(values, single = false) {
  const name = values.name;
  if (!single && !isWorkerName(name)) throw new Error('请提供有效的 --name，coordinator 和 all 为保留名称');
  const role = values.role || 'worker';
  if (!roles.has(role)) throw new Error('无效的 --role');
  const sandbox = values.sandbox || 'read-only';
  if (!['read-only', 'workspace-write'].includes(sandbox)) throw new Error('无效的 --sandbox');
  const runtime = runtimeConfig();
  const model = values.model || runtime.defaultModel || 'default';
  const effort = values.effort || 'medium';
  if ((model !== 'default' && !/^[a-zA-Z0-9._/-]+$/.test(model)) || !['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort)) {
    throw new Error('无效的 --model 或 --effort');
  }
  const sessionId = values['session-id'] || '';
  if (sessionId && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(sessionId)) throw new Error('--session-id 需要 UUID');
  if (values.ephemeral !== undefined && !['true', 'false', '0', '1'].includes(values.ephemeral)) throw new Error('--ephemeral 需要 true 或 false');
  const timeoutSec = Number(values['timeout-sec'] ?? 300);
  if (!Number.isFinite(timeoutSec) || timeoutSec < 1 || timeoutSec * 1000 > 2_147_483_647) throw new Error('无效的 --timeout-sec');
  return {
    ...context(values), single, name, role, model, effort, sandbox, sessionId, timeoutSec,
    title: values.title || '', cwd: realpathSync(resolve(values.cwd || process.cwd())),
    addDirs: values.addDirs.map((dir) => resolve(dir)), worktree: Boolean(values.worktree),
    noFallback: Boolean(values['no-fallback']),
    ephemeral: !sessionId && !['0', 'false'].includes(values.ephemeral),
  };
}

export async function readBrief() {
  process.stdin.setEncoding('utf8');
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  if (!prompt.trim()) throw new Error('请通过 stdin 传入任务提示词');
  return prompt.trim();
}

function codexExecutable() {
  if (!windows) return 'codex';
  const npm = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'npm', 'node_modules', '@openai', 'codex');
  const vendor = join(npm, 'node_modules', '@openai', `codex-win32-${process.arch}`, 'vendor');
  const platform = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const candidates = [
    ...String(process.env.PATH || '').split(delimiter).filter(Boolean).map((dir) => join(dir, 'codex.exe')),
    join(vendor, `${platform}-pc-windows-msvc`, 'bin', 'codex.exe'),
    join(vendor, `${platform}-pc-windows-msvc`, 'codex', 'codex.exe'),
    join(npm, 'vendor', `${platform}-pc-windows-msvc`, 'codex', 'codex.exe'),
    join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'OpenAI', 'Codex', 'bin', 'codex.exe'),
  ];
  const found = candidates.find((file) => existsSync(file));
  if (!found) throw new Error('未在 PATH、npm 或 Codex 桌面安装目录找到原生 codex.exe');
  return found;
}

export function codexArgs(opts, model, effort, env = process.env) {
  const runtime = runtimeConfig(env);
  const args = ['exec'];
  // 仅在启用 CC Switch 或自定义纯 HTTP 路由时注入隔离与 provider 覆盖参数
  if (runtime.useHttpOverride) {
    args.push('--ignore-user-config', '--disable', 'apps', '--disable', 'memories');
  }
  args.push('--skip-git-repo-check', '--json', '-s', opts.sandbox, '-C', opts.executionCwd || opts.cwd);
  if (model && model !== 'default') args.push('-m', model);
  if (effort && effort !== 'default') args.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
  if (runtime.useHttpOverride) {
    if (runtime.catalog) args.push('-c', `model_catalog_json=${JSON.stringify(runtime.catalog)}`);
    args.push(
      '-c', 'model_provider="openai-http"',
      '-c', 'model_providers.openai-http.name="OpenAI HTTP"',
      '-c', `model_providers.openai-http.base_url=${JSON.stringify(runtime.baseUrl)}`,
      '-c', 'model_providers.openai-http.wire_api="responses"',
      '-c', 'model_providers.openai-http.requires_openai_auth=true',
      '-c', 'model_providers.openai-http.supports_websockets=false',
    );
  }
  if (windows && opts.sandbox === 'workspace-write') args.push('-c', 'windows.sandbox="elevated"');
  if (opts.ephemeral && !opts.sessionId) args.push('--ephemeral');
  if (opts.nativeWorktree) args.push('--worktree');
  for (const dir of opts.addDirs) args.push('--add-dir', dir);
  if (opts.sessionId) {
    // resume 没有自己的沙箱参数，配置覆盖确保沿用本次明确选择的权限。
    args.push('-c', `sandbox_mode=${JSON.stringify(opts.sandbox)}`);
    if (opts.sandbox === 'workspace-write' && opts.addDirs.length) {
      args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(opts.addDirs)}`);
    }
    args.push('resume', opts.sessionId);
  }
  return [...args, '-'];
}

async function prepareWorktree(executable, opts, taskId) {
  const help = await exec(executable, ['exec', '--help'], { cwd: opts.cwd, windowsHide: true });
  if (/^\s+--worktree(?:\s|$)/m.test(help.stdout)) return { nativeWorktree: true };
  const git = (args) => exec('git', args, { cwd: opts.cwd, windowsHide: true });
  const root = (await git(['rev-parse', '--show-toplevel'])).stdout.trim();
  const worktreePath = join(opts.dir, 'worktrees', `${opts.name}-${taskId}`);
  mkdirSync(dirname(worktreePath), { recursive: true });
  await git(['worktree', 'add', '--detach', worktreePath, 'HEAD']);
  const executionCwd = join(worktreePath, relative(realpathSync(root), opts.cwd));
  if (!existsSync(executionCwd)) throw new Error(`工作目录未包含在 Git HEAD 中。已建立工作树 ${worktreePath}`);
  return { executionCwd, worktreePath };
}

function sameDirectory(left, right) {
  if (!left || !right) return false;
  let full = resolve(left);
  try { full = realpathSync(full); } catch {}
  return windows ? full.toLowerCase() === right.toLowerCase() : full === right;
}

function reserveWorker(opts, prompt) {
  return withStore(opts.appData, () => {
    const { dir } = opts;
    mkdirSync(join(dir, 'logs'), { recursive: true });
    const roster = readRoster(dir);
    if (opts.single) {
      let index = 1;
      do {
        opts.name = index === 1 ? 'codex' : `codex-${index}`;
        index++;
      } while (busy(findMember(roster, opts.name)));
    }
    const prior = findMember(roster, opts.name);
    if (busy(prior)) throw new Error(`成员 ${prior.name} 已有运行中的任务`);
    if (prior) opts.name = prior.name;

    if (opts.sandbox === 'workspace-write' && !opts.worktree) {
      for (const id of conversationIds(opts.appData)) {
        const otherDir = conversationDir(opts.appData, id);
        const current = id === opts.id ? roster : readRoster(otherDir);
        const others = Object.values(current.members);
        const represented = new Set(others.map((entry) => entry.currentTaskId));
        for (const entry of readLegacy(otherDir).tasks || []) {
          if (entry.status === 'running' && !represented.has(entry.id)) {
            others.push({ ...entry, status: 'working', name: entry.title || '旧版 1v1' });
          }
        }
        const conflict = others.find((entry) => entry.sandbox === 'workspace-write' && !entry.worktree && busy(entry) && sameDirectory(entry.cwd, opts.cwd));
        if (conflict) throw new Error(`同一工作目录已有写入成员 ${conflict.name}（对话 ${id}）。请等待其完成，或在 Git 仓库中使用 --worktree`);
      }
    }

    const now = timestamp();
    const taskId = randomUUID();
    const taskTitle = opts.title || prompt.split(/\r?\n/, 1)[0].slice(0, 60);
    const member = {
      name: opts.name, role: opts.role, model: opts.model, effectiveModel: opts.model,
      effort: opts.effort, effectiveEffort: opts.effort, sandbox: opts.sandbox, worktree: opts.worktree,
      ephemeral: opts.ephemeral, cwd: opts.cwd, status: 'working', pid: null, ownerPid: process.pid,
      sessionId: opts.sessionId, tokensUsed: null, startedAt: now, updatedAt: now, finishedAt: null,
      durationMs: 0, fallbackUsed: false, currentTaskId: taskId, taskTitle, lastActivity: '已接收任务', error: '',
    };
    const plan = readPlan(dir) || { goal: { title: taskTitle, line: '' }, tasks: {}, threads: [] };
    if (!Object.hasOwn(plan.tasks, opts.name) || opts.single) {
      plan.tasks[opts.name] = taskTitle;
      plan.updatedAt = now;
      writeJson(join(dir, 'plan.json'), plan);
    }
    roster.title ||= plan.goal.title || taskTitle;
    addCoordinator(roster);
    roster.members[opts.name] = member;
    saveRoster(dir, roster);
    appendMessage(dir, {
      kind: 'brief', text: `@${opts.name}\n${prompt}`, taskId,
      meta: { ...eventMeta(member), status: 'working', title: taskTitle },
    });
    if (opts.single) mirrorLegacy(dir, member, { prompt, logs: '', reply: '', objections: [] });
    return member;
  });
}

function busy(member) {
  return member && isActive(member) && (pidAlive(member.ownerPid) || pidAlive(member.pid));
}

function eventMeta(member) {
  return {
    workerName: member.name, model: member.effectiveModel, effort: member.effectiveEffort,
    fallbackUsed: member.fallbackUsed,
  };
}

function mirrorLegacy(dir, member, output) {
  const { name, currentTaskId, taskTitle, ...fields } = member;
  saveLegacy(dir, { ...fields, id: currentTaskId, workerName: name, title: taskTitle, ...output, status: legacyStatus[member.status] });
}

function tailLog(logs, text) {
  const buffer = Buffer.from(logs + text);
  if (buffer.length <= maxLegacyLog) return buffer.toString();
  return `…早期日志已截断…\n${buffer.subarray(-maxLegacyLog).toString()}`;
}

function objectionsOf(reply) {
  const sections = [];
  let current;
  for (const line of reply.split(/\r?\n/)) {
    const text = line.trim().replace(/^(?:#{1,6}\s+|[-*•]\s+|\d+[.)、]\s*)/, '').replace(/^\*\*/, '');
    if (/^(?:异议|质疑|风险|隐患|建议|替代方案|补充意见|需要注意|给\s*(?:Antigravity|反重力)\s*的建议|objections?|suggestions?|recommendations?|risks?)(?:[\s：:*（(、]|$)/i.test(text)) {
      current = [line];
      sections.push(current);
    } else if (current && /^(?:#{1,6}\s|\*\*[^*]+\*\*\s*$)/.test(line.trim())) {
      current = null;
    } else if (current) current.push(line);
  }
  return sections.slice(0, 5).map((lines) => lines.join('\n').trim());
}

function explicitTransportFailure(errors) {
  return errors.some((line) => /\b(?:model_not_found|rate_limit(?:_exceeded)?|upstream_status|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND)\b|(?:unexpected status|HTTP(?:\/\d(?:\.\d)?)?(?: status)?|status code)\s*[:=]?\s*(?:400|401|403|404|408|425|429|5\d\d)\b|connection (?:refused|reset|timed out)|error sending request for url|stream disconnected|failed to (?:connect|resolve host)|(?:request|connection|upstream|operation) (?:has )?(?:timed out|timeout)|too many requests/i.test(line));
}

function terminateTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (windows) {
      const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      execFileSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 3500 });
    } else process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (pidAlive(child.pid)) throw new Error(`无法终止 Codex 进程树（PID ${child.pid}）`, { cause: error });
  }
}

function processAttempt({ executable, opts, prompt, model, effort, launch, save, appendLog, cancel }) {
  return new Promise((done) => {
    const child = launch(executable, codexArgs(opts, model, effort), {
      cwd: opts.executionCwd || opts.cwd, detached: !windows, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let sessionId = '';
    let tokensUsed = null;
    let reply = '';
    let pending = '';
    let stderr = '';
    let launchError = '';
    let timedOut = false;
    let stopError = '';
    let lastActivity = 'Codex 已启动';
    let dirty = false;
    let progress = '';
    const errors = [];
    const describe = {
      reasoning: '正在分析', command_execution: '正在执行命令', file_change: '正在修改文件',
      mcp_tool_call: '正在调用工具', web_search: '正在检索', agent_message: '已收到 Codex 回复',
    };

    function parse(line) {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (!event || typeof event !== 'object') return;
      if (event.type === 'thread.started') { sessionId = event.thread_id || ''; dirty = true; }
      if (event.type === 'error' || event.type === 'turn.failed') errors.push(event.message || event.error?.message || '');
      if (event.type === 'turn.completed' && event.usage) {
        tokensUsed = (event.usage.input_tokens || 0) + (event.usage.output_tokens || 0);
        dirty = true;
      }
      if (!['item.started', 'item.completed'].includes(event.type)) return;
      const item = event.item || {};
      const label = describe[item.type];
      if (!label) return;
      if (item.type === 'agent_message' && event.type === 'item.completed') reply = item.text || reply;
      if (label !== lastActivity && item.type !== 'agent_message') progress = label;
      lastActivity = label;
      dirty = true;
    }

    const stop = () => {
      try { terminateTree(child); stopError = ''; }
      catch (error) {
        if (!stopError) appendLog(`\n[中止失败] ${error.message}\n`);
        stopError = error.message;
      }
    };

    const flush = (force = false) => {
      if (!force && !dirty && !stopError) return;
      save({ pid: child.pid || null, lastActivity, cancelError: stopError,
        ...(sessionId ? { sessionId } : {}), ...(tokensUsed !== null ? { tokensUsed } : {}) }, progress);
      progress = '';
      dirty = false;
    };

    let lastFlush = timestamp();
    const tick = setInterval(() => {
      try {
        if (cancel() || timedOut) stop();
        if (timestamp() - lastFlush >= 1250) { flush(); lastFlush = timestamp(); }
      } catch (error) { appendLog(`\n[进度写入失败] ${error.message}\n`); }
    }, 250);
    const timeout = setTimeout(() => {
      timedOut = true;
      appendLog(`\n[超时] 超过 ${opts.timeoutSec} 秒，正在终止进程树\n`);
      stop();
    }, opts.timeoutSec * 1000);

    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      appendLog(chunk);
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const line of lines) parse(line);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      appendLog(chunk);
      stderr = tailLog(stderr, chunk);
    });
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      launchError = error.message;
      appendLog(`\n[进程启动失败] ${launchError}\n`);
    });
    child.on('close', (code) => {
      clearInterval(tick);
      clearTimeout(timeout);
      if (pending) parse(pending);
      done({ code: timedOut ? 1 : (code ?? 1), timedOut, sessionId, tokensUsed, reply, launchError, progress,
        transportFailure: explicitTransportFailure([...errors, stderr]), detail: errors.filter(Boolean).at(-1) || stderr.trim().split('\n').at(-1) || '' });
    });
    try { flush(true); }
    catch (error) { launchError = error.message; stop(); }
    if (cancel()) stop();
    child.stdin.end(prompt, 'utf8');
  });
}

export async function runWorker(opts, prompt, { executable, launch = spawn } = {}) {
  const { appData, dir } = opts;
  const member = reserveWorker(opts, prompt);
  const taskId = member.currentTaskId;
  const log = logFile(dir, member.name, taskId);
  const output = { prompt, logs: '', reply: '', objections: [] };
  const appendLog = (text) => {
    appendFileSync(log, text, 'utf8');
    if (opts.single) output.logs = tailLog(output.logs, text);
  };
  const current = () => findMember(readRoster(dir), member.name);
  const cancel = () => {
    const latest = current();
    if (latest?.currentTaskId === taskId && latest.cancelRequested) return true;
    return opts.single && (readLegacy(dir).tasks || []).some((task) => task.id === taskId && task.cancelRequested);
  };
  const update = (fields, message) => withStore(appData, () => {
    const roster = readRoster(dir);
    const latest = findMember(roster, member.name);
    if (latest?.currentTaskId !== taskId) throw new Error('成员任务已更换');
    if (fields.fallbackUsed && latest.cancelRequested) return false;
    Object.assign(member, latest, fields, { updatedAt: timestamp() });
    roster.members[member.name] = member;
    saveRoster(dir, roster);
    if (opts.single) mirrorLegacy(dir, member, output);
    if (message) appendMessage(dir, { ...message, taskId, meta: { ...eventMeta(member), ...message.meta } });
    return true;
  });
  const attempt = (model, effort) => processAttempt({ executable, opts, prompt, model, effort, launch, appendLog, cancel,
    save: (fields, text) => update(fields, text ? { agent: member.name, role: member.role, kind: 'update', text } : null),
  });
  const onSignal = () => { requestCancellation(appData, dir, { taskId }); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let result = { code: 1 };
  let tokensUsed = null;
  let sessionId = member.sessionId;
  try {
    appendLog(`[Codex] ${member.name} · ${opts.model} · ${opts.effort}\n`);
    executable ||= codexExecutable();
    if (opts.worktree && !cancel()) {
      Object.assign(opts, await prepareWorktree(executable, opts, taskId));
      const text = opts.worktreePath ? `已建立 Git 工作树 ${opts.worktreePath}` : '使用 Codex 原生工作树';
      appendLog(`[工作树] ${text}\n`);
      update({ worktreePath: opts.worktreePath || '', lastActivity: text }, { kind: 'control', text: `@${member.name} ${text}` });
    }
    if (!cancel()) result = await attempt(opts.model, opts.effort);
    tokensUsed = result.tokensUsed ?? null;
    sessionId = result.sessionId || sessionId;

    const runtime = runtimeConfig();
    if (result.code !== 0 && !result.launchError && !cancel() && !opts.noFallback &&
      runtime.fallbackModel && runtime.fallbackModel !== opts.model && opts.model === runtime.defaultModel &&
      (opts.sandbox !== 'workspace-write' || result.timedOut || result.transportFailure)) {
      const effort = opts.effort === 'ultra' ? 'max' : opts.effort;
      const text = `@${member.name} 主路由失败，切换 ${runtime.fallbackModel}（${effort}）重试一次`;
      const accepted = update({ effectiveModel: runtime.fallbackModel, effectiveEffort: effort, fallbackUsed: true,
        pid: null, status: 'waiting', lastActivity: '正在切换备用路由' }, { kind: 'control', text, meta: { status: 'waiting' } });
      if (accepted && !cancel()) {
        appendLog(`\n[备用路由] ${text}\n`);
        update({ status: 'working', lastActivity: '备用路由已启动' });
        result = await attempt(runtime.fallbackModel, effort);
        if (result.tokensUsed != null) tokensUsed = (tokensUsed || 0) + result.tokensUsed;
        if (result.sessionId) sessionId = result.sessionId;
      }
    }
  } catch (error) {
    result = { code: 1, launchError: error.message };
    appendLog(`\n[执行器错误] ${error.message}\n`);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }

  return withStore(appData, () => {
    const roster = readRoster(dir);
    const latest = findMember(roster, member.name);
    const cancelled = cancel();
    const status = cancelled ? 'killed' : result.code === 0 ? 'done' : 'failed';
    const error = cancelled ? '任务已被用户中止' : status === 'failed' ?
      (result.launchError || (result.timedOut ? `执行超时（${opts.timeoutSec} 秒）` : `Codex 退出码 ${result.code}${result.detail ? ` · ${result.detail.slice(0, 400)}` : ''}`)) : '';
    const now = timestamp();
    const activity = { done: '已交付', killed: '已中止', failed: '执行失败' };
    Object.assign(member, latest, { status, error, pid: null, ownerPid: null, updatedAt: now, finishedAt: now,
      durationMs: now - member.startedAt, tokensUsed, sessionId, lastActivity: activity[status], cancelError: '' });
    output.reply = result.reply || '';
    output.objections = objectionsOf(output.reply);
    roster.members[member.name] = member;
    saveRoster(dir, roster);
    if (opts.single) mirrorLegacy(dir, member, output);
    const meta = { ...eventMeta(member), status, objections: output.objections };
    const who = { agent: member.name, role: member.role, taskId };
    if (result.progress) appendMessage(dir, { ...who, kind: 'update', text: result.progress, meta: eventMeta(member) });
    if (output.reply) appendMessage(dir, { ...who, kind: 'reply', text: output.reply, meta });
    if (error || !output.reply) appendMessage(dir, { ...who, kind: 'control', text: error || '任务已完成', meta });
    for (const text of output.objections) appendMessage(dir, { ...who, kind: 'objection', text, meta: eventMeta(member) });
    return { ...member, reply: output.reply };
  });
}

function targetOf(dir, { workerName, taskId }) {
  const roster = readRoster(dir);
  const member = workerName ? findMember(roster, workerName) : Object.values(roster.members).find((item) => item.currentTaskId === taskId);
  if (member && (!taskId || member.currentTaskId === taskId)) return { roster, member };
  const legacy = (readLegacy(dir).tasks || []).find((task) => (!taskId || task.id === taskId) &&
    (!workerName || `legacy-${task.id}` === workerName));
  return { legacy };
}

export function requestCancellation(appData, dir, selector) {
  if ((!selector.workerName && !selector.taskId) || (selector.taskId && !isId(selector.taskId))) {
    return { ok: false, error: '请指定有效的成员名或任务 ID' };
  }
  return withStore(appData, () => {
    const { member, roster, legacy } = targetOf(dir, selector);
    if (member && member.ownerPid && isActive(checkedMember(member))) {
      if (!member.cancelRequested) {
        member.cancelRequested = true;
        member.lastActivity = '正在中止进程树';
        member.updatedAt = timestamp();
        saveRoster(dir, roster);
        appendMessage(dir, { kind: 'control', text: `@${member.name} 请求中止工作进程`, taskId: member.currentTaskId,
          meta: { ...eventMeta(member), action: 'cancel' } });
      }
      return { ok: true, taskId: member.currentTaskId, workerName: member.name };
    }
    if (legacy?.status === 'running' && pidAlive(legacy.pid)) {
      // 旧版执行器会读取取消标记，由持有子进程的执行器完成中止。
      if (!legacy.cancelRequested) {
        saveLegacy(dir, { ...legacy, cancelRequested: true });
        appendMessage(dir, { kind: 'control', text: `@legacy-${legacy.id} 请求中止旧版任务`, taskId: legacy.id,
          meta: { action: 'cancel', legacy: true } });
      }
      return { ok: true, taskId: legacy.id, workerName: `legacy-${legacy.id}` };
    }
    return { ok: false, error: '指定任务已结束或执行器已退出' };
  });
}

export async function cancelWorker(appData, dir, selector) {
  const request = requestCancellation(appData, dir, selector);
  if (!request.ok) return request;
  const deadline = timestamp() + 4000;
  while (timestamp() < deadline) {
    const { member, legacy } = targetOf(dir, request);
    if (member?.status === 'killed' || legacy?.status === 'cancelled') return { ...request, status: 'killed' };
    if (member?.cancelError) return { ...request, ok: false, error: member.cancelError };
    if (member && !isActive(checkedMember(member))) break;
    await delay(100);
  }
  return { ...request, status: 'pending' };
}

export function printResult(task, single = false) {
  console.log(`TASK_ID: ${task.currentTaskId}`);
  if (!single) console.log(`WORKER: ${task.name}`);
  console.log(`STATUS: ${single ? legacyStatus[task.status] : task.status}`);
  console.log(`MODEL: ${task.effectiveModel} (${task.effectiveEffort})${task.fallbackUsed ? ' [已触发备用路由兜底]' : ''}`);
  console.log(`SESSION_ID: ${task.sessionId || 'none'}`);
  console.log(`TOKENS: ${task.tokensUsed ?? 'unknown'}`);
  console.log(`DURATION_SEC: ${(task.durationMs / 1000).toFixed(2)}`);
  console.log('=== CODEX_REPLY ===');
  console.log(task.reply || task.error || '（无输出）');
  process.exitCode = task.status === 'done' ? 0 : 1;
}
