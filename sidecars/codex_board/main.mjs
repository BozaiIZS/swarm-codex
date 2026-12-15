/**
 * swarm-codex Sidecar 后端适配器（全中文注释）
 * 复用内置 Swarm 原版成熟前端（index.html / styles.css / hive.css / app.js / hive.js / gif.js），
 * 将当前对话下 .system_generated/codex_collab/ 中的 Codex Swarm 数据映射为原版 /api/swarm* 协议。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildPinnedMessages,
  buildTailFields,
  computeDerivedBoard,
  parsePositiveInt,
  prefixViewKey,
  sliceEarlierMessages,
} from './board_cache.mjs';
import { cancelWorker } from '../../scripts/codex-worker.mjs';
import {
  appDataDir,
  conversationDir,
  isId,
  readSnapshot,
  readText,
} from '../../scripts/swarm-store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/hive.css': ['hive.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/hive.js': ['hive.js', 'application/javascript; charset=utf-8'],
  '/gif.js': ['gif.js', 'application/javascript; charset=utf-8'],
  '/narrator_bootstrap.js': ['narrator_bootstrap.js', 'text/plain; charset=utf-8'],
};

const digest = (value) => createHash('sha256').update(value).digest('base64url');
const roleOf = (_name, m) => (typeof m?.role === 'string' && m.role ? m.role : 'worker');
const isRoleWorker = () => false;

function boardTimeMs(t) {
  if (typeof t === 'number' && Number.isFinite(t)) return t;
  const ms = t ? Date.parse(String(t).replace(' ', 'T')) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

// 将 Codex 成员状态映射为原版 Swarm 状态枚举（working | waiting | killed）
function mapMemberStatus(m) {
  if (m.status === 'killed' || m.killed) return 'killed';
  if (m.role === 'coordinator') return 'waiting';
  if (m.status === 'working' || m.status === 'waiting') return 'working';
  return 'waiting';
}

// 格式化成员模型显示标签（包含思考等级与备用路由标记）
function formatMemberModel(m) {
  if (m.role === 'coordinator') return 'Antigravity';
  const model = m.effectiveModel || m.model || 'codex';
  const effort = m.effectiveEffort || m.effort || '';
  const fb = m.fallbackUsed ? ' [备用]' : '';
  return `${model}${effort ? ` (${effort})` : ''}${fb}`;
}

// 将 codex_collab 的消息转为原版 Swarm 消息结构，并为已完成成员的最后一条非控制消息补全 [done]
function toSwarmMessages(rawMessages, rawMembers = {}) {
  const list = rawMessages || [];
  const lastDoneIdx = new Map();
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    const agent = m.agent || 'coordinator';
    const member = rawMembers[agent];
    if (member && member.role !== 'coordinator' && member.status === 'done' && m.kind !== 'control') {
      lastDoneIdx.set(agent, i);
    }
  }
  const doneIndices = new Set(lastDoneIdx.values());

  return list.map((m, idx) => {
    const seq = Number(m.seq) || (idx + 1);
    const ts = typeof m.time === 'number'
      ? new Date(m.time).toISOString()
      : (m.time ? String(m.time) : new Date().toISOString());
    let body = String(m.text || '');
    if (m.kind === 'objection') {
      body = `**[Codex 异议 / 建议]**\n${body}`;
    }
    if (doneIndices.has(idx) && !/^\s*(?:\*\*|\*|`|_)?\[done\]/i.test(body)) {
      body = `[done] ${body}`;
    }
    return {
      seq,
      agent: m.agent || 'coordinator',
      text: body,
      time: ts,
      control: m.kind === 'control',
    };
  });
}

// 构建与内置 Swarm /api/swarm 完全兼容的快照对象
export function buildCodexSwarmSnapshot(appData, convId) {
  if (!isId(convId)) return null;
  const dir = conversationDir(appData, convId);
  if (!existsSync(dir)) return null;

  const snap = readSnapshot(dir);
  const memberEntries = Object.entries(snap.members || {}).filter(([, v]) => v && typeof v === 'object');
  const rawMsgs = snap.messages || [];
  if (!memberEntries.length && !rawMsgs.length && !snap.plan) {
    return null;
  }

  // 构造原版 roster 供 computeDerivedBoard 计算提及关系、发帖统计与边列表
  const rosterMembers = {};
  for (const [name, m] of memberEntries) {
    const role = roleOf(name, m);
    rosterMembers[name] = {
      // 仅 coordinator 绑定当前 Antigravity 对话 ID，Codex Worker 置空以免前端点击误跳不存在的对话
      conversation_id: role === 'coordinator' ? convId : '',
      model: formatMemberModel(m),
      role,
      wake_mode: m.ephemeral ? 'ephemeral' : 'resume',
      killed: m.status === 'killed',
      workspace_mode: m.worktree ? 'worktree' : (m.sandbox || ''),
      workspace: m.cwd || '',
    };
  }
  const roster = { title: snap.title || 'swarm-codex', members: rosterMembers };
  const names = Object.keys(rosterMembers);
  const swarmMsgs = toSwarmMessages(rawMsgs, snap.members);
  const boardKey = `${snap.updatedAt || 0}:${swarmMsgs.length}:${names.join(',')}`;

  const derived = computeDerivedBoard(
    `${appData}\0${convId}\0codex`,
    boardKey,
    0,
    roster,
    names,
    swarmMsgs,
    null,
    { roleOf, isRoleWorker, boardTimeMs, channelAddressees: () => null, appendPostedFrames: null, maxPostedFrames: 0 }
  );

  const { messages, posts, edgeList, rosterToken, summary } = derived;
  const head = swarmMsgs.length ? Number(swarmMsgs[swarmMsgs.length - 1].seq) || swarmMsgs.length : 0;

  const members = memberEntries.map(([name, m]) => {
    const failed = m.status === 'failed';
    const failure = failed ? { kind: 'error', text: m.error || '执行失败' } : null;
    const postStats = posts.get(name) || { posts: 0, lastPostSeq: 0, lastPostTime: '', lastPostTs: null };
    const role = roleOf(name, m);
    return {
      name,
      conversation_id: role === 'coordinator' ? convId : '',
      model: formatMemberModel(m),
      role,
      wake_mode: m.ephemeral ? 'ephemeral' : 'resume',
      status: mapMemberStatus(m),
      wait_since: 0,
      last_read_seq: head,
      unread: 0,
      last_nudged_seq: 0,
      last_park_blocked_seq: 0,
      killed: m.status === 'killed',
      steps: m.tokensUsed ? Number(m.tokensUsed) : (postStats.posts || 0),
      activity: m.lastActivity || m.taskTitle || '',
      activityKind: m.status === 'working' ? 'working' : '',
      replied: m.status === 'done',
      replyAsk: '',
      narrator: false,
      roleWorker: false,
      failure,
      transcriptMtime: Number(m.updatedAt) || 0,
      ...(rosterMembers[name].workspace_mode ? { workspace_mode: rosterMembers[name].workspace_mode } : {}),
      ...(rosterMembers[name].workspace ? { workspace: rosterMembers[name].workspace } : {}),
      ...postStats,
    };
  });

  members.sort((a, b) =>
    (a.role === 'coordinator' ? 0 : 1) - (b.role === 'coordinator' ? 0 : 1) || a.name.localeCompare(b.name)
  );

  const systemAttention = members
    .filter((m) => !m.killed && m.failure)
    .map((m) => ({
      id: `sys-${m.name}-error`,
      kind: 'error',
      member: m.name,
      conversation_id: '',
      text: `${m.name}: ${m.failure.text}`,
      detail: m.failure.text,
    }));

  const etag = digest(JSON.stringify({
    title: roster.title,
    members,
    head,
    plan: snap.plan || null,
    updatedAt: snap.updatedAt || 0,
  }));

  const out = {
    id: convId,
    title: roster.title,
    appData,
    dir,
    etag,
    head,
    members,
    messages,
    edges: edgeList,
    narrator: null,
    narratorState: 'none',
    view: { json: null, html: '', error: null },
    ...(snap.plan ? { plan: snap.plan } : {}),
    builtinOverview: true,
    graphTab: true,
    rawTab: true,
    allowedFiles: {},
    urlHosts: [],
    systemAttention,
  };
  Object.defineProperty(out, '_rosterKey', { value: rosterToken });
  Object.defineProperty(out, '_summary', { value: summary });
  return out;
}

// 读取原始文件文本供 Raw 标签页展示
function readRawFiles(appData, convId) {
  const dir = conversationDir(appData, convId);
  const snap = readSnapshot(dir);
  const membersText = readText(join(dir, 'members.json')) ??
    `${JSON.stringify({ title: snap.title, members: snap.members, updatedAt: snap.updatedAt }, null, 2)}\n`;
  const boardText = readText(join(dir, 'board.jsonl')) ??
    (snap.messages || []).map((m) => `${JSON.stringify(m)}\n`).join('');
  return { members: membersText, board: boardText, view: null };
}

export function registerSwarmCodex(app, Response, appData = appDataDir()) {
  const resolveConv = (data) => data?.conversationId || app.config.conversationId || '';

  // 静态页面与原版 Swarm 前端资源路由
  app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf8'));
  for (const [route, [file, contentType]] of Object.entries(STATIC)) {
    app.api(route, () => new Response(readFileSync(join(__dirname, file), 'utf8'), { contentType }), 'GET');
  }

  // 主数据路由：完全对齐内置 swarm_board /api/swarm
  app.api('/api/swarm', (data = {}) => {
    const conv = resolveConv(data);
    if (!conv || !isId(conv)) return { conversationId: conv || null, swarm: null, member: null };
    const snap = buildCodexSwarmSnapshot(appData, conv);
    if (!snap) return { conversationId: conv, swarm: null, member: null };

    if (data.etag && data.etag === snap.etag) {
      return { conversationId: conv, swarm: conv, member: null, unchanged: true, etag: snap.etag };
    }

    const omitRaw = data.omitRaw === '1' || data.omitRaw === 'true';
    const tailCount = parsePositiveInt(data.tail);
    const base = {
      conversationId: conv,
      swarm: conv,
      member: null,
      ...snap,
      ...(omitRaw ? {} : { raw: readRawFiles(appData, conv) }),
    };

    const hasCursor = data.since !== undefined && data.since !== '' && data.known !== undefined && data.known !== '';
    if (!hasCursor && !omitRaw && !tailCount) return base;

    const since = Number(data.since);
    const known = Number(data.known);
    const prefixOk = hasCursor && Boolean(data.rosterKey) && data.rosterKey === snap._rosterKey &&
      Number.isInteger(since) && Number.isInteger(known) && since >= 0 && known >= 0 && (
        (known === 0 && since === 0 && snap.messages.length === 0) ||
        (known > 0 && known <= snap.messages.length && snap.messages[known - 1]?.seq === since)
      );
    const appendTail = prefixOk ? snap.messages.slice(known) : null;
    const canDelta = Boolean(appendTail) && !appendTail.some((m) => m.control);
    const prefixLen = canDelta ? known : snap.messages.length;
    const endOffset = tailCount > 0 && prefixLen > tailCount ? prefixLen - tailCount : 0;
    const isTailed = endOffset > 0;
    const viewKey = isTailed ? prefixViewKey(snap, endOffset) : '';
    const tailFields = !canDelta && isTailed ? buildTailFields(snap, tailCount) : null;
    const deltaPins = canDelta && isTailed && (data.viewKey ?? '') !== viewKey
      ? { pinnedMessages: buildPinnedMessages(snap, endOffset) } : null;

    return {
      ...base,
      rosterKey: snap._rosterKey,
      ...(viewKey ? { viewKey } : {}),
      ...(canDelta ? { messages: appendTail, delta: true, since, ...deltaPins } : (tailFields || {})),
    };
  }, 'GET');

  // Raw 标签页懒加载路由
  app.api('/api/swarm/raw', (data = {}) => {
    const conv = resolveConv(data);
    if (!conv || !isId(conv)) return { conversationId: conv || null, swarm: null, raw: null };
    const snap = buildCodexSwarmSnapshot(appData, conv);
    if (!snap) return { conversationId: conv, swarm: null, raw: null };
    return { conversationId: conv, swarm: conv, raw: readRawFiles(appData, conv) };
  }, 'GET');

  // 历史消息分片路由
  app.api('/api/swarm/messages', (data = {}) => {
    const conv = resolveConv(data);
    if (!conv || !isId(conv)) return { conversationId: conv || null, swarm: null, messages: [] };
    const dir = conversationDir(appData, conv);
    const raw = readSnapshot(dir);
    const rosterMembers = {};
    for (const [name, m] of Object.entries(raw.members || {})) {
      if (m && typeof m === 'object') rosterMembers[name] = { role: roleOf(name, m) };
    }
    const derived = computeDerivedBoard(
      `${appData}\0${conv}\0codex`,
      `${raw.updatedAt || 0}:${(raw.messages || []).length}`,
      0,
      { title: raw.title || '', members: rosterMembers },
      Object.keys(rosterMembers),
      toSwarmMessages(raw.messages, raw.members),
      null,
      { roleOf, isRoleWorker, boardTimeMs, channelAddressees: () => null, appendPostedFrames: null, maxPostedFrames: 0 }
    );
    return { conversationId: conv, swarm: conv, ...sliceEarlierMessages(derived, data) };
  }, 'GET');

  // 保留按成员或任务 ID 中止运行中 Codex 的接口
  app.api('/api/cancel', (data = {}) => {
    const conv = resolveConv(data);
    if (!isId(conv)) return { ok: false, error: '无效的 conversationId' };
    const dir = conversationDir(appData, conv);
    if (!existsSync(dir)) return { ok: false, error: '该对话没有协作记录' };
    return cancelWorker(appData, dir, data);
  }, 'POST');

  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  await registerSwarmCodex(new SidecarApp(), Response).run();
}
