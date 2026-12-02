import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cancelWorker, context, options, printResult, readBrief, runWorker, workerFlags, workerOptions } from './codex-worker.mjs';
import { addCoordinator, appendMessage, findMember, isWorkerName, readPlan, readRoster, readSnapshot, saveRoster, timestamp, withStore, writeJson } from './swarm-store.mjs';

function init({ appData, dir }, values) {
  const supplied = values['plan-json'] === undefined ? {} : JSON.parse(values['plan-json']);
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) throw new Error('--plan-json 需要 JSON 对象');
  return withStore(appData, () => {
    const prev = readPlan(dir);
    const goal = {
      title: values.title || supplied.goal?.title || prev?.goal?.title || 'Codex Swarm',
      line: values.goal ?? supplied.goal?.line ?? prev?.goal?.line ?? '',
    };
    const tasks = supplied.tasks ?? prev?.tasks ?? {};
    const threads = supplied.threads ?? prev?.threads ?? [];
    const isText = (value) => typeof value === 'string';
    if (!isText(goal.title) || !isText(goal.line) || !tasks || typeof tasks !== 'object' || Array.isArray(tasks) ||
      !Object.entries(tasks).every(([name, task]) => isWorkerName(name) && isText(task)) || !Array.isArray(threads) ||
      !threads.every((thread) => thread && [thread.id, thread.title, thread.goal].every(isText) &&
        thread.id && Array.isArray(thread.tasks) && thread.tasks.every(isWorkerName)) ||
      new Set(threads.map((thread) => thread.id)).size !== threads.length) throw new Error('计划的 goal、tasks 或 threads 格式无效');
    const plan = { goal, tasks, threads, updatedAt: timestamp() };
    mkdirSync(dir, { recursive: true });
    const roster = readRoster(dir);
    addCoordinator(roster);
    roster.title = goal.title;
    const coordinator = roster.members.coordinator;
    coordinator.lastActivity = prev ? '更新了协作计划' : '发起了 Codex 协作';
    coordinator.updatedAt = plan.updatedAt;
    saveRoster(dir, roster);
    writeJson(join(dir, 'plan.json'), plan);
    const message = appendMessage(dir, { kind: 'system', text: `${coordinator.lastActivity} · ${goal.title}${goal.line ? `\n${goal.line}` : ''}`,
      meta: { action: prev ? 'plan-updated' : 'init' } });
    return { plan, message };
  });
}

function post({ appData, dir }, values) {
  const name = values.agent || 'coordinator';
  const text = values.text?.trim();
  const kind = values.kind || 'update';
  if (!text || !['brief', 'update', 'system'].includes(kind)) throw new Error('请提供 --text 和有效的 --kind');
  return withStore(appData, () => {
    const roster = readRoster(dir);
    addCoordinator(roster);
    const member = findMember(roster, name);
    if (!member) throw new Error(`找不到发送成员 ${name}`);
    mkdirSync(dir, { recursive: true });
    const message = appendMessage(dir, { agent: member.name, role: member.role, kind, text, taskId: member.currentTaskId || null });
    member.updatedAt = message.time;
    member.lastActivity = text.split(/\r?\n/, 1)[0].slice(0, 160);
    saveRoster(dir, roster);
    return message;
  });
}

async function main([command, ...args]) {
  if (!command || ['-h', '--help'].includes(command)) {
    console.log('用法：node scripts/codex-swarm.mjs <init|post|spawn|status|kill> [--conv-id <对话 ID>]');
    return;
  }
  const flags = { init: ['title', 'goal', 'plan-json'], post: ['agent', 'text', 'kind'],
    spawn: ['name', 'role', ...workerFlags], status: [], kill: ['name', 'task-id'] };
  if (!Object.hasOwn(flags, command)) throw new Error(`未知子命令 ${command}`);
  const values = options(args, flags[command], ['worktree', 'no-fallback']);
  if (command === 'spawn') {
    printResult(await runWorker(workerOptions(values), await readBrief()));
    return;
  }
  const ctx = context(values);
  let result;
  if (command === 'init') result = init(ctx, values);
  if (command === 'post') result = post(ctx, values);
  if (command === 'status') {
    const { messages, ...snapshot } = readSnapshot(ctx.dir);
    const byKind = {};
    for (const message of messages) byKind[message.kind] = (byKind[message.kind] || 0) + 1;
    result = { conversationId: ctx.id, ...snapshot, board: { total: messages.length, lastSeq: messages.at(-1)?.seq ?? null, byKind } };
  }
  if (command === 'kill') {
    result = await cancelWorker(ctx.appData, ctx.dir, { workerName: values.name, taskId: values['task-id'] });
    if (!result.ok) process.exitCode = 1;
  }
  console.log(JSON.stringify(result, null, 2));
}

try { await main(process.argv.slice(2)); }
catch (error) {
  console.error(`Codex Swarm：${error.message}`);
  process.exitCode = 1;
}
