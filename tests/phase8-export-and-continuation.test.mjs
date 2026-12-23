import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createConfigCenter } from '../server/config/index.mjs';
import { createBlackboardService } from '../server/core/memory/blackboard.mjs';
import { createChatHistoryService } from '../server/core/memory/chat-history.mjs';
import { classifyScene, createRoomOrchestrator } from '../server/core/orchestrator.mjs';
import { buildFallbackSummaryMarkdown, summarizeWarroomSession } from '../server/services/session-summary.mjs';
import { createWarroomServer } from '../server/web-bridge.mjs';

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

function makeTempRoot(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const memoryDir = path.join(root, 'memory');
  const outputDir = path.join(root, 'output');
  const runtimeDir = path.join(root, 'runtime');
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  return { root, memoryDir, outputDir, runtimeDir };
}

test('Phase 8 (1): summarizeWarroomSession unwraps postJsonHttps {statusCode, raw, json} and reports fallback reasons', async () => {
  const { root } = makeTempRoot('warroom-p8-sum-');
  try {
    const cc = createConfigCenter({
      secretsPath: path.join(root, 'secrets.local.json'),
      agentProfilesPath: path.join(root, 'agent-profiles.json'),
      profilePath: path.join(root, 'profile.md'),
      customAgentsPath: path.join(root, 'custom-agents.json'),
    });

    let fallbackReason = null;
    const noKeyRes = await summarizeWarroomSession({
      messages: [{ id: 1, seq_id: 1, sender: 'boss', content: 'hi', created_at: new Date().toISOString() }],
      configCenter: cc,
      onFallback: (reason) => {
        fallbackReason = reason;
      },
    });
    assert.equal(noKeyRes, null);
    assert.equal(fallbackReason, 'NO_API_KEY');

    cc.saveSecrets({ deepseekApiKey: 'sk-p8-test' });

    // Unwraps postJsonHttps response shape { statusCode, raw, json }
    const wrappedRes = await summarizeWarroomSession({
      messages: [{ id: 1, seq_id: 1, sender: 'boss', content: '整理一下', created_at: new Date().toISOString() }],
      configCenter: cc,
      requestFn: async () => ({
        statusCode: 200,
        raw: '{"choices":[{"message":{"content":"# 人机工作室会话整理\\n\\n## 1. 会话概览\\nOK"}}]}',
        json: { choices: [{ message: { content: '# 人机工作室会话整理\n\n## 1. 会话概览\nOK' } }] },
      }),
    });
    assert.match(wrappedRes, /人机工作室会话整理/);

    // Non-2xx status invokes onFallback
    let httpReason = null;
    const errStatusRes = await summarizeWarroomSession({
      messages: [{ id: 1, seq_id: 1, sender: 'boss', content: '整理一下', created_at: new Date().toISOString() }],
      configCenter: cc,
      requestFn: async () => ({ statusCode: 401, raw: 'unauthorized', json: null }),
      onFallback: (r) => {
        httpReason = r;
      },
    });
    assert.equal(errStatusRes, null);
    assert.equal(httpReason, 'HTTP_401');

    // Thrown network error invokes onFallback
    let netReason = null;
    const throwRes = await summarizeWarroomSession({
      messages: [{ id: 1, seq_id: 1, sender: 'boss', content: '整理一下', created_at: new Date().toISOString() }],
      configCenter: cc,
      requestFn: async () => {
        throw new Error('ECONNRESET');
      },
      onFallback: (r) => {
        netReason = r;
      },
    });
    assert.equal(throwRes, null);
    assert.equal(netReason, 'ECONNRESET');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 8 (2): buildFallbackSummaryMarkdown produces full transcript and /api/export-summary filters by topic', async () => {
  const { root, memoryDir, outputDir, runtimeDir } = makeTempRoot('warroom-p8-export-');
  const md = buildFallbackSummaryMarkdown({
    messages: [
      { id: 1, seq_id: 1, sender: 'boss', content: '第一句任务消息', created_at: new Date().toISOString() },
      { id: 2, seq_id: 2, sender: 'dafeiyu', model_id: 'deepseek-chat', content: '第二句回复', created_at: new Date().toISOString() },
    ],
    tasks: [{ id: 6, status: 'in_review', title: '论文分类' }],
    topic: 'general',
    timeRange: '2026-12-18 16:55',
    reason: 'NO_API_KEY',
  });
  assert.match(md, /第一句任务消息/);
  assert.match(md, /第二句回复/);
  assert.match(md, /NO_API_KEY/);
  assert.match(md, /论文分类/);

  const srv = createWarroomServer({
    host: '127.0.0.1',
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    secretsPath: path.join(root, 'secrets.local.json'),
    agentProfilesPath: path.join(root, 'agent-profiles.json'),
    roomProfilesPath: path.join(root, 'room-profiles.json'),
    workspaceConfigPath: path.join(root, 'workspace-config.json'),
    profilePath: path.join(root, 'profile.md'),
    customAgentsPath: path.join(root, 'custom-agents.json'),
    tunnelConfigPath: path.join(root, 'tunnel-config.json'),
    outputDir,
    runtimeDir,
    memoryDir,
    adapters: [],
  });

  try {
    await srv.start();
    const port = srv.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '主群导出内容ALPHA' },
    });
    await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'dm:codex', chatMode: 'mention', content: '私聊秘密内容BETA' },
    });
    await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'note:self', content: '备忘内容GAMMA' },
    });

    const expGeneral = await httpJson(`${baseUrl}/api/export-summary`, {
      method: 'POST',
      body: { topic: 'general' },
    });
    assert.equal(expGeneral.statusCode, 200);
    assert.equal(expGeneral.data?.ok, true);
    assert.equal(expGeneral.data?.usedFallback, true);
    assert.equal(expGeneral.data?.topic, 'general');
    assert.match(expGeneral.data?.markdown || '', /主群导出内容ALPHA/);
    assert.doesNotMatch(expGeneral.data?.markdown || '', /私聊秘密内容BETA/);
    assert.doesNotMatch(expGeneral.data?.markdown || '', /备忘内容GAMMA/);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 8 (3): classifyScene and runAutonomousTurn continue multi-round work on short directives like 给了 @all', async () => {
  assert.equal(classifyScene('@all', { hasActiveTasks: false, hasActiveGrant: false }), 'chat');
  assert.equal(classifyScene('晚安', { hasActiveTasks: false, hasActiveGrant: false }), 'chat');
  assert.equal(classifyScene('谢谢', { hasActiveTasks: true, hasActiveGrant: true }), 'chat');
  assert.equal(classifyScene('辛苦了！', { hasActiveTasks: true, hasActiveGrant: true }), 'chat');
  assert.equal(classifyScene('给了 @all', { hasActiveTasks: false, hasActiveGrant: false }), 'work');
  assert.equal(classifyScene('@all', { hasActiveTasks: true, hasActiveGrant: false }), 'work');
  assert.equal(classifyScene('@all 完了吗', { hasActiveTasks: false, hasActiveGrant: false }), 'work');
  assert.equal(classifyScene('那就收尾 @all', { hasActiveTasks: false, hasActiveGrant: false }), 'work');

  const { root, memoryDir } = makeTempRoot('warroom-p8-orch-');
  try {
    const bb = createBlackboardService({ filePath: path.join(memoryDir, 'blackboard.json') });
    const chat = createChatHistoryService({ filePath: path.join(memoryDir, 'chat_history.json') });

    const roundCounts = { codex: 0, dafeiyu: 0 };
    const mkAdapter = (id) => ({
      agentId: id,
      displayName: id,
      mode: 'push',
      healthCheck: async () => ({ ok: true }),
      invoke: async (ctx) => {
        roundCounts[id] += 1;
        assert.equal(ctx.scene, 'work');
        const round = roundCounts[id];
        const decision = round <= 2 ? 'SPEAK' : 'PASS';
        const roundTexts = {
          1: `${id} 先拆解输入接口与数据结构约束，确认边界字段`,
          2: `${id} 核验单测断言、错误码与日志脱敏细节，准备收口`,
        };
        return {
          ok: true,
          model: `${id}-model`,
          parsed: {
            ok: true,
            decision,
            intent: 'proposal',
            passReason: decision === 'PASS' ? '收工' : undefined,
            publicMessage: roundTexts[round] || `${id} 总结完毕`,
            fileOps: null,
            boardPatch: null,
            privateNoteAppend: null,
          },
        };
      },
    });

    const orch = createRoomOrchestrator({
      adapters: { codex: mkAdapter('codex'), dafeiyu: mkAdapter('dafeiyu') },
      blackboard: bb,
      chatHistory: chat,
      getActiveTasks: () => [{ id: 6, title: '论文分类', status: 'in_review' }],
    });

    const res = await orch.runAutonomousTurn({
      content: '给了 @all',
      sender: 'boss',
      topic: 'general',
    });

    assert.equal(res.ok, true);
    assert.equal(res.roundsExecuted, 3);
    assert.equal(roundCounts.codex, 3);
    assert.equal(roundCounts.dafeiyu, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
