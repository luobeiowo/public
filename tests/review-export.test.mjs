import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseCommanderCommand } from '../server/core/command-parser.mjs';
import { createBlackboardService } from '../server/core/memory/blackboard.mjs';
import { openWarroomDb } from '../server/db.mjs';
import {
  exportReviewInbox,
  formatNonEmptyBlackboardSnapshot,
} from '../server/services/review-export.mjs';
import { handleToolCall } from '../server/tools.mjs';
import { createWarroomServer } from '../server/web-bridge.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpJson(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname + url.search,
        method,
        headers: {
          ...headers,
          ...(payload !== null
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = JSON.parse(raw);
          } catch {}
          resolve({ statusCode: res.statusCode, raw, data, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function seedMessages(db, count, { topic = 'general', sender = 'codex', prefix = 'msg' } = {}) {
  const inserted = [];
  for (let i = 1; i <= count; i++) {
    const res = await handleToolCall(db, sender, 'warroom_post', {
      as_agent: sender,
      topic,
      content: `${prefix}-${i}`,
      model_id: sender === 'codex' ? 'gpt-6-luna' : null,
    });
    inserted.push(res.message);
  }
  return inserted;
}

test('parseCommanderCommand parses /r modes and rejects unauthorized sources', () => {
  const humanCtx = { actorType: 'human', actorId: 'boss', authenticated: true };

  assert.deepEqual(parseCommanderCommand('/r', humanCtx), {
    isCommand: true,
    ok: true,
    command: 'r',
    actorId: 'boss',
    args: { mode: 'incremental', count: null, hint: '' },
  });

  assert.deepEqual(parseCommanderCommand('/r 聚焦主题', humanCtx).args, {
    mode: 'incremental',
    count: null,
    hint: '聚焦主题',
  });

  assert.deepEqual(parseCommanderCommand('/r 20', humanCtx).args, {
    mode: 'count',
    count: 20,
    hint: '',
  });

  assert.deepEqual(parseCommanderCommand('/r 20 聚焦主题', humanCtx).args, {
    mode: 'count',
    count: 20,
    hint: '聚焦主题',
  });

  assert.deepEqual(parseCommanderCommand('/r 999 超大值', humanCtx).args, {
    mode: 'count',
    count: 200,
    hint: '超大值',
  });

  assert.deepEqual(parseCommanderCommand('/r new', humanCtx).args, {
    mode: 'new',
    count: null,
    hint: '',
  });

  assert.deepEqual(parseCommanderCommand('/r new 新功能评审', humanCtx).args, {
    mode: 'new',
    count: null,
    hint: '新功能评审',
  });

  const agentAttempt = parseCommanderCommand('/r', {
    actorType: 'agent',
    actorId: 'codex',
    authenticated: true,
  });
  assert.equal(agentAttempt.ok, false);
  assert.equal(agentAttempt.errorCode, 'UNAUTHORIZED_COMMAND_SOURCE');

  const unauthHuman = parseCommanderCommand('/r', {
    actorType: 'human',
    actorId: 'boss',
    authenticated: false,
  });
  assert.equal(unauthHuman.ok, false);
  assert.equal(unauthHuman.errorCode, 'UNAUTHORIZED_COMMAND_SOURCE');
});

test('exportReviewInbox handles initial, incremental (10-msg context, lossless long text), count, and new modes', async () => {
  const root = makeTempDir('warroom-review-export-');
  const dbPath = path.join(root, 'warroom.db');
  const outputDir = path.join(root, 'output');
  const db = openWarroomDb(dbPath);
  try {
    await seedMessages(db, 45, { topic: 'general', sender: 'codex', prefix: '历史消息' });

    const firstRes = exportReviewInbox({
      db,
      topic: 'general',
      mode: 'incremental',
      hint: '第一轮汇总',
      outputDir,
      now: new Date('2026-12-22T05:00:00Z'),
    });

    assert.equal(firstRes.ok, true);
    assert.equal(firstRes.reviewId, 'REV-20261222-130000');
    assert.equal(firstRes.exportedAt, '2026-12-22 13:00:00 +08:00');
    assert.deepEqual(firstRes.counts, { context: 0, new: 40, total: 40 });
    assert.deepEqual(firstRes.watermark, { prevSeq: 0, newSeq: 45 });
    assert.equal(firstRes.previousReviewId, '无');
    assert.ok(fs.existsSync(path.join(outputDir, 'review_inbox.md')));
    assert.ok(fs.existsSync(firstRes.historyPath));
    assert.ok(fs.existsSync(path.join(outputDir, 'review_state.json')));
    assert.match(firstRes.markdown, /## 1\. 当前未完结任务（SQLite tasks）\n\n暂无未完结任务/);
    assert.doesNotMatch(firstRes.markdown, /## 4\. 公共白板快照/);
    assert.doesNotMatch(firstRes.markdown, /历史消息-5\n/);
    assert.match(firstRes.markdown, /历史消息-6/);
    assert.match(firstRes.markdown, /历史消息-45/);

    const savedState1 = JSON.parse(fs.readFileSync(path.join(outputDir, 'review_state.json'), 'utf8'));
    assert.equal(savedState1.channels.general.last_exported_seq_id, 45);
    assert.equal(savedState1.channels.general.last_review_id, 'REV-20261222-130000');

    // Add 3 new messages, including >1500 chars with code & stack trace
    const longBody = [
      '长文本零截断校验开始',
      '```js',
      ...Array.from({ length: 80 }, (_, idx) => `console.log("line-${idx}", { payload: "ABCDEFGHIJKLMNOPQRST" });`),
      '```',
      'Error: synthetic stack trace\n    at stepOne (a.mjs:10:5)\n    at stepTwo (b.mjs:22:3)',
      '长文本零截断校验结束-UNIQUE_END_MARKER',
    ].join('\n');
    assert.ok(longBody.length > 1500);

    await handleToolCall(db, 'dafeiyu', 'warroom_post', {
      as_agent: 'dafeiyu',
      topic: 'general',
      content: '新增讨论-1',
    });
    await handleToolCall(db, 'hakimi', 'warroom_post', {
      as_agent: 'hakimi',
      topic: 'general',
      content: longBody,
      model_id: 'antigravity-pull',
    });
    await handleToolCall(db, 'boss', 'warroom_post', {
      as_agent: 'boss',
      topic: 'general',
      content: '新增讨论-3',
    });

    // Insert a /r system receipt before incremental export — must be filtered out
    await handleToolCall(db, 'boss', 'warroom_post', {
      as_agent: 'boss',
      topic: 'general',
      content: '📦 已无损导出送审包（应被过滤）',
      meta: { kind: 'review_export_notice', system_notice: true },
    });

    const secondRes = exportReviewInbox({
      db,
      topic: 'general',
      mode: 'incremental',
      hint: '二轮复查',
      outputDir,
      now: new Date('2026-12-22T05:05:00Z'),
    });

    assert.equal(secondRes.reviewId, 'REV-20261222-130500');
    assert.equal(secondRes.previousReviewId, 'REV-20261222-130000');
    assert.deepEqual(secondRes.counts, { context: 10, new: 3, total: 13 });
    assert.deepEqual(secondRes.watermark, { prevSeq: 45, newSeq: 48 });
    assert.deepEqual(secondRes.participants, ['codex', 'dafeiyu', 'hakimi', 'boss']);
    assert.match(secondRes.markdown, /\[#36\] codex/);
    assert.match(secondRes.markdown, /\[#45\] codex/);
    assert.doesNotMatch(secondRes.markdown, /\[#35\] codex/);
    assert.ok(secondRes.markdown.includes(longBody), 'Long >1500 char message must not be truncated');
    assert.doesNotMatch(secondRes.markdown, /应被过滤/);

    // Count mode ignores watermark
    const countRes = exportReviewInbox({
      db,
      topic: 'general',
      mode: 'count',
      count: 5,
      hint: '重点查这里',
      outputDir,
      now: new Date('2026-12-22T05:06:00Z'),
    });
    assert.equal(countRes.mode, 'count');
    assert.deepEqual(countRes.counts, { context: 0, new: 5, total: 5 });
    assert.match(countRes.markdown, /\*\*Focus-Hint\*\*: `重点查这里`/);

    // New mode with NO new messages after watermark falls back to latest 10 and drops context/prev review id
    const newFallbackRes = exportReviewInbox({
      db,
      topic: 'general',
      mode: 'new',
      hint: '新议题回退',
      outputDir,
      now: new Date('2026-12-22T05:07:00Z'),
    });
    assert.equal(newFallbackRes.mode, 'new');
    assert.equal(newFallbackRes.previousReviewId, '无');
    assert.deepEqual(newFallbackRes.counts, { context: 0, new: 10, total: 10 });
    assert.match(newFallbackRes.markdown, /## 2\. 过渡上下文（上次 \/r 水位线前最多 10 条，仅供参考衔接）\n\n无/);

    // New mode WITH new messages after watermark exports only those new messages
    await handleToolCall(db, 'boss', 'warroom_post', {
      as_agent: 'boss',
      topic: 'general',
      content: '全新议题消息-A',
    });
    const newFreshRes = exportReviewInbox({
      db,
      topic: 'general',
      mode: 'new',
      hint: '新议题起手',
      outputDir,
      now: new Date('2026-12-22T05:08:00Z'),
    });
    assert.equal(newFreshRes.previousReviewId, '无');
    assert.deepEqual(newFreshRes.counts, { context: 0, new: 1, total: 1 });
    assert.match(newFreshRes.markdown, /全新议题消息-A/);

    // Same-second history export creates unique file instead of overwriting
    const dupSecRes = exportReviewInbox({
      db,
      topic: 'general',
      mode: 'incremental',
      outputDir,
      now: new Date('2026-12-22T05:08:00Z'),
    });
    assert.notEqual(dupSecRes.historyPath, newFreshRes.historyPath);
    assert.ok(fs.existsSync(dupSecRes.historyPath));
    assert.deepEqual(dupSecRes.counts, { context: 10, new: 0, total: 10 });
    assert.match(dupSecRes.markdown, /自上次 \/r 以来暂无新增消息/);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('exportReviewInbox renders open SQLite tasks ordered by updated_at DESC and optional blackboard snapshot', () => {
  const root = makeTempDir('warroom-review-tasks-');
  const dbPath = path.join(root, 'warroom.db');
  const outputDir = path.join(root, 'output');
  const db = openWarroomDb(dbPath);
  const bb = createBlackboardService({
    filePath: path.join(root, 'blackboard.json'),
    initialGoal: '验证送审导出',
  });
  try {
    assert.equal(formatNonEmptyBlackboardSnapshot(bb.getSnapshot()), '');

    db.prepare(`
      INSERT INTO tasks (title, description, status, priority, creator, assignee, reviewer, result_summary, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('旧任务', '较早更新的描述', 'open', 'normal', 'boss', 'codex', 'dafeiyu', '初稿完成', '2026-12-22T01:00:00Z', '2026-12-22T01:00:00Z');
    db.prepare(`
      INSERT INTO tasks (title, description, status, priority, creator, assignee, reviewer, result_summary, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('新任务', '较新更新的描述', 'in_review', 'high', 'boss', 'hakimi', 'codex', '待终审', '2026-12-22T02:00:00Z', '2026-12-22T03:00:00Z');
    db.prepare(`
      INSERT INTO tasks (title, description, status, priority, creator, assignee, reviewer, result_summary, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('已完成任务', '不应出现在送审包', 'done', 'low', 'boss', 'dafeiyu', null, 'done', '2026-12-22T04:00:00Z', '2026-12-22T04:00:00Z');

    bb.setGoal({ goal: '验证送审导出', actorType: 'human' });
    const bbText = formatNonEmptyBlackboardSnapshot(bb.getSnapshot());
    assert.ok(bbText.includes('验证送审导出'));

    const res = exportReviewInbox({
      db,
      topic: 'general',
      outputDir,
      blackboardText: bbText,
    });
    assert.equal(res.taskCount, 2);
    const idxNew = res.markdown.indexOf('新任务');
    const idxOld = res.markdown.indexOf('旧任务');
    assert.ok(idxNew > -1 && idxOld > -1 && idxNew < idxOld, 'Open tasks must be ordered by updated_at DESC');
    assert.doesNotMatch(res.markdown, /已完成任务/);
    assert.match(res.markdown, /待终审/);
    assert.match(res.markdown, /## 4\. 公共白板快照（可选）/);
    assert.match(res.markdown, /验证送审导出/);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP POST /api/post handles /r command end-to-end and filters its own receipt on next /r', async () => {
  const root = makeTempDir('warroom-review-e2e-');
  const dbPath = path.join(root, 'warroom.db');
  const outputDir = path.join(root, 'output');
  const memoryDir = path.join(root, 'memory');
  const runtimeDir = path.join(root, 'runtime');
  const remoteAuthPath = path.join(root, 'remote-auth.json');
  const auditPath = path.join(root, 'logs', 'audit.jsonl');
  const permissionsPath = path.join(root, 'config', 'permissions.json');
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });

  const warroom = createWarroomServer({
    host: '127.0.0.1',
    port: 0,
    workspaceRoot: root,
    dbPath,
    outputDir,
    memoryDir,
    runtimeDir,
    remoteAuthPath,
    secretsPath: path.join(root, 'secrets.local.json'),
    agentProfilesPath: path.join(root, 'agent-profiles.json'),
    roomProfilesPath: path.join(root, 'room-profiles.json'),
    workspaceConfigPath: path.join(root, 'workspace-config.json'),
    profilePath: path.join(root, 'profile.md'),
    customAgentsPath: path.join(root, 'custom-agents.json'),
    tunnelConfigPath: path.join(root, 'tunnel-config.json'),
    auditPath,
    permissionsPath,
    adapters: [],
  });

  try {
    await warroom.start();
    const baseUrl = `http://127.0.0.1:${warroom.server.address().port}`;
    const post1 = await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'general', content: '端到端测试消息一' },
    });
    assert.equal(post1.statusCode, 200);

    const post2 = await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'codex', topic: 'general', content: '端到端测试消息二' },
    });
    assert.equal(post2.statusCode, 200);

    const r1 = await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'general', content: '/r 本轮终审' },
    });
    assert.equal(r1.statusCode, 200);
    assert.equal(r1.data.ok, true);
    assert.equal(r1.data.executedCommand, 'r');
    assert.equal(r1.data.counts.new, 2);
    assert.equal(r1.data.message.meta.kind, 'review_export_notice');
    assert.equal(r1.data.message.sender, 'boss');
    assert.match(r1.data.message.content, /\/a/);
    assert.ok(fs.existsSync(path.join(outputDir, 'review_inbox.md')));

    // Confirm no bogus 'system' agent was created
    const stateRes = await httpJson(`${baseUrl}/api/state`);
    assert.equal(stateRes.statusCode, 200);
    assert.ok(!stateRes.data.agents.some((a) => a.id === 'system'));

    // Immediately run /r again — receipt message must be filtered out
    const r2 = await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'general', content: '/r' },
    });
    assert.equal(r2.statusCode, 200);
    assert.equal(r2.data.counts.new, 0);
    assert.ok(r2.data.counts.context >= 2);
    const inboxContent = fs.readFileSync(path.join(outputDir, 'review_inbox.md'), 'utf8');
    assert.match(inboxContent, /自上次 \/r 以来暂无新增消息/);
  } finally {
    await warroom.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
