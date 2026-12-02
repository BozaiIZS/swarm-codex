import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const idPattern = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}(?<!\.)$/;
const namePattern = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,47}$/u;
const retryDelay = new Int32Array(new SharedArrayBuffer(4));
const boardCache = new Map();
const legacyCache = new Map();
const statuses = { running: 'working', completed: 'done', failed: 'failed', cancelled: 'killed' };

export const files = ['members.json', 'board.jsonl', 'plan.json', 'state.json'];
export const isId = (id) => typeof id === 'string' && idPattern.test(id) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id);
export const isWorkerName = (name) => typeof name === 'string' && namePattern.test(name) && !['coordinator', 'all', 'constructor', 'prototype'].includes(name.toLowerCase());
export const isActive = (member) => member.role !== 'coordinator' && ['working', 'waiting'].includes(member.status);
export const timestamp = () => Date.now();

export function appDataDir(env = process.env) {
  if (env.ANTIGRAVITY_APP_DATA_DIR) return resolve(env.ANTIGRAVITY_APP_DATA_DIR);
  if (env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    let current = resolve(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
    while (current !== dirname(current)) {
      if (basename(current) === 'sidecar_data') return dirname(current);
      current = dirname(current);
    }
  }
  return join(homedir(), '.gemini', 'antigravity');
}

export function conversationDir(appData, id) {
  if (!isId(id)) throw new Error('无效的对话 ID');
  return join(appData, 'brain', id, '.system_generated', 'codex_collab');
}

export function readText(file) {
  try { return readFileSync(file, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

export function readJson(file, fallback) {
  const text = readText(file);
  return text === null ? fallback : JSON.parse(text.replace(/^\uFEFF/, ''));
}

export function writeJson(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temp, file); break; }
      catch (error) {
        if (attempt === 5 || !['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) throw error;
        Atomics.wait(retryDelay, 0, 0, 12);
      }
    }
  } finally { rmSync(temp, { force: true }); }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

// 所有修改都在短事务内执行，写模式占用检查覆盖同一数据根下的各个对话。
export function withStore(appData, operation) {
  const brain = join(appData, 'brain');
  const lock = join(brain, '.codex_collab.lock');
  const owner = join(lock, `${process.pid}-${randomUUID()}`);
  const deadline = timestamp() + 4500;
  mkdirSync(brain, { recursive: true });
  for (;;) {
    try { mkdirSync(lock); break; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    try {
      const [entry] = readdirSync(lock);
      const age = timestamp() - statSync(lock).mtimeMs;
      if (entry && !pidAlive(Number(entry.split('-')[0]))) {
        unlinkSync(join(lock, entry));
        rmdirSync(lock);
      } else if (!entry && age > 60_000) rmdirSync(lock);
    } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EPERM', 'EBUSY'].includes(error.code)) throw error; }
    if (timestamp() >= deadline) throw new Error('协作数据繁忙，请重试');
    Atomics.wait(retryDelay, 0, 0, 15);
  }
  try {
    writeFileSync(owner, '', { flag: 'wx' });
    return operation();
  } finally {
    rmSync(owner, { force: true });
    rmdirSync(lock);
  }
}

export function conversationIds(appData) {
  try {
    return readdirSync(join(appData, 'brain'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isId(entry.name)).map((entry) => entry.name);
  } catch (error) { if (error.code !== 'ENOENT') throw error; return []; }
}

export function readRoster(dir) {
  const roster = readJson(join(dir, 'members.json'), null);
  return roster || { title: '', members: {}, updatedAt: 0 };
}

export function readPlan(dir) {
  return readJson(join(dir, 'plan.json'), null);
}

export function saveRoster(dir, roster) {
  roster.updatedAt = timestamp();
  writeJson(join(dir, 'members.json'), roster);
}

export function addCoordinator(roster) {
  roster.members.coordinator ??= {
    name: 'coordinator', role: 'coordinator', status: 'waiting',
    startedAt: timestamp(), updatedAt: timestamp(), lastActivity: '',
  };
}

export function findMember(roster, name) {
  if (!name) return null;
  return Object.values(roster.members).find((member) => member.name.toLowerCase() === name.toLowerCase()) || null;
}

export function parseMentions(text) {
  return [...new Set(Array.from(String(text).matchAll(/(?<![a-zA-Z0-9_.@-])@([\p{L}\p{N}](?:[\p{L}\p{N}_.-]*[\p{L}\p{N}_-])?)/gu), ([, name]) => name.toLowerCase()))];
}

const fileStamp = (info) => `${info.size}:${info.mtimeMs}:${info.ino}`;

export function readMessages(dir) {
  const file = join(dir, 'board.jsonl');
  let info;
  try { info = statSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; boardCache.delete(file); return []; }
  const stamp = fileStamp(info);
  const cached = boardCache.get(file);
  if (cached?.stamp === stamp) return cached.messages;
  const raw = readText(file) || '';
  const messages = raw.split('\n').flatMap((line) => {
    try { const message = JSON.parse(line); return Number.isInteger(message?.seq) ? [message] : []; }
    catch { return []; }
  });
  if (boardCache.size >= 24 && !cached) boardCache.delete(boardCache.keys().next().value);
  boardCache.set(file, { stamp, messages, needsLineBreak: raw.length > 0 && !raw.endsWith('\n') });
  return messages;
}

export function appendMessage(dir, entry) {
  const file = join(dir, 'board.jsonl');
  const seq = (readMessages(dir).at(-1)?.seq || 0) + 1;
  const message = {
    seq, time: timestamp(), agent: 'coordinator', role: 'coordinator', kind: 'system',
    text: '', taskId: null, meta: {}, ...entry, mentions: parseMentions(entry.text),
  };
  const newline = boardCache.get(file)?.needsLineBreak ? '\n' : '';
  appendFileSync(file, `${newline}${JSON.stringify(message)}\n`, 'utf8');
  boardCache.delete(file);
  return message;
}

export function readLegacy(dir) {
  const file = join(dir, 'state.json');
  let stamp;
  try { stamp = fileStamp(statSync(file)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return { tasks: [], updatedAt: 0 }; }
  const cached = legacyCache.get(file);
  if (cached?.stamp === stamp) return cached.state;
  const state = readJson(file, { tasks: [], updatedAt: 0 });
  if (legacyCache.size >= 8 && !cached) legacyCache.delete(legacyCache.keys().next().value);
  legacyCache.set(file, { stamp, state });
  return state;
}

export function saveLegacy(dir, task) {
  const tasks = [...(readLegacy(dir).tasks || [])];
  const index = tasks.findIndex((item) => item.id === task.id);
  if (index >= 0) tasks[index] = task;
  else tasks.unshift(task);
  let pastCount = 0;
  const retained = tasks.filter((item) => item.status === 'running' || ++pastCount <= 30);
  writeJson(join(dir, 'state.json'), { tasks: retained, updatedAt: timestamp() });
}

export function checkedMember(member) {
  if (!isActive(member)) return member;
  const ownerAlive = member.ownerPid ? pidAlive(member.ownerPid) : pidAlive(member.pid);
  const now = timestamp();
  const childMissing = member.pid && !pidAlive(member.pid) && now - member.updatedAt > 5000;
  if (ownerAlive && !childMissing) return member;
  const finishedAt = member.updatedAt || member.startedAt || 0;
  return {
    ...member, status: 'failed', finishedAt, durationMs: Math.max(0, finishedAt - (member.startedAt || finishedAt)),
    error: ownerAlive ? 'Codex 子进程已退出' : 'Codex 执行器已退出',
  };
}

function legacyEntries(legacy, knownTasks) {
  const members = {};
  const messages = [];
  const append = (task, member, kind, text, time, agent = member.name, meta = {}) => {
    if (!text) return;
    messages.push({ time, agent, role: agent === 'coordinator' ? 'coordinator' : member.role,
      kind, text, mentions: parseMentions(text), taskId: task.id, meta });
  };
  for (const task of legacy.tasks || []) {
    if (!isId(task.id) || knownTasks.has(task.id)) continue;
    const { logs, prompt, reply, objections, ...fields } = task;
    const name = `legacy-${task.id}`;
    const member = checkedMember({ ...fields, name, role: 'worker', status: statuses[task.status] || 'failed',
      currentTaskId: task.id, taskTitle: task.title, lastActivity: task.error || task.title });
    members[name] = member;
    const time = task.startedAt || legacy.updatedAt || 0;
    const end = task.finishedAt || task.updatedAt || time;
    append(task, member, 'brief', `@${name}\n${prompt || task.title || 'Codex 任务'}`, time, 'coordinator', { workerName: name, status: 'working' });
    if (task.fallbackUsed) append(task, member, 'control', `@${name} 已切换备用路由`, end, 'coordinator', { workerName: name, status: 'working', fallbackUsed: true });
    append(task, member, 'reply', reply, end, name, { workerName: name, status: member.status, objections });
    for (const objection of objections || []) append(task, member, 'objection', objection, end);
    if (!reply && !isActive(member)) append(task, member, 'control', task.error || '任务已结束', end, name, { workerName: name, status: member.status });
  }
  messages.sort((a, b) => a.time - b.time);
  messages.forEach((message, index) => { message.seq = index - messages.length; });
  return { members, messages };
}

export function readSnapshot(dir) {
  const roster = readRoster(dir);
  const plan = readPlan(dir);
  const board = readMessages(dir);
  const legacy = readLegacy(dir);
  const knownTasks = new Set([...board.filter((message) => !message.meta?.legacy).map((message) => message.taskId),
    ...Object.values(roster.members).map((m) => m.currentTaskId)]);
  const history = legacyEntries(legacy, knownTasks);
  const members = { ...history.members, ...roster.members };
  for (const [name, member] of Object.entries(members)) members[name] = checkedMember(member);
  if (history.messages.length && !members.coordinator) {
    members.coordinator = { name: 'coordinator', role: 'coordinator', status: 'waiting' };
  }
  const messages = [...history.messages, ...board];
  const workers = Object.values(members).filter((member) => member.role !== 'coordinator');
  const counts = { workers: workers.length, active: workers.filter(isActive).length,
    done: workers.filter((m) => m.status === 'done').length, messages: messages.length };
  return {
    title: roster.title || plan?.goal?.title || (legacy.tasks || [])[0]?.title || '',
    members, messages, counts, plan, updatedAt: Math.max(roster.updatedAt || 0, plan?.updatedAt || 0,
      messages.at(-1)?.time || 0, legacy.updatedAt || 0),
  };
}

export function logFile(dir, workerName, taskId) {
  if (!isWorkerName(workerName) || !isId(taskId)) throw new Error('无效的日志任务');
  return join(dir, 'logs', `${workerName}-${taskId}.log`);
}
