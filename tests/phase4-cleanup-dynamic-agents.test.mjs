import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createOpenAiCompatPlugin } from '../server/adapters/plugins/openai-compat.mjs';
import { createConfigCenter } from '../server/config/index.mjs';
import { summarizeWarroomSession } from '../server/services/session-summary.mjs';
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

test('Phase 4 (4.1): standalone summarizeWarroomSession works and falls back cleanly without keys', async () => {
  const { root } = makeTempRoot('warroom-p4-sum-');
  try {
    const cc = createConfigCenter({
      secretsPath: path.join(root, 'secrets.local.json'),
      agentProfilesPath: path.join(root, 'agent-profiles.json'),
      profilePath: path.join(root, 'profile.md'),
      customAgentsPath: path.join(root, 'custom-agents.json'),
    });

    // Without keys -> returns null cleanly
    const emptyRes = await summarizeWarroomSession({
      messages: [{ id: 1, seq_id: 1, sender: 'boss', content: 'hi', created_at: new Date().toISOString() }],
      configCenter: cc,
    });
    assert.equal(emptyRes, null);

    cc.saveSecrets({ deepseekApiKey: 'sk-sum-test' });
    const okRes = await summarizeWarroomSession({
      messages: [{ id: 1, seq_id: 1, sender: 'boss', content: '总结一下', created_at: new Date().toISOString() }],
      tasks: [{ id: 1, status: 'open', title: '测试任务' }],
      topic: 'general',
      timeRange: '2026-12-15 12:00',
      configCenter: cc,
      requestFn: async () => ({
        choices: [{ message: { content: '# 作战室会话整理\n\n## 1. 会话概览\n测试成功' } }],
      }),
    });
    assert.match(okRes, /作战室会话整理/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 4 (4.2): OpenAiCompatAdapter isolates API key and never leaks deepseekApiKey', async () => {
  const { root } = makeTempRoot('warroom-p4-key-');
  const secretsPath = path.join(root, 'secrets.local.json');
  fs.writeFileSync(secretsPath, JSON.stringify({ deepseekApiKey: 'sk-deepseek-secret' }), 'utf8');
  try {
    const adapter = createOpenAiCompatPlugin({
      agentId: 'qwen-no-key',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen-plus',
      requireApiKey: true,
    });
    const health = await adapter.healthCheck();
    assert.equal(health.ok, false);

    const inv = await adapter.invoke({ prompt: 'hi' }, { level: 'L0' });
    assert.equal(inv.ok, false);
    assert.equal(inv.errorCode, 'MISSING_API_KEY');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 4 (4.2): dynamic custom agent lifecycle (create, @alias wake, advisor mode, dm, test, toggle, delete) without restart', async () => {
  const { root, memoryDir, outputDir, runtimeDir } = makeTempRoot('warroom-p4-dyn-');
  const seenAuthHeaders = [];
  let mockCalls = 0;

  const mockOpenAiServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      mockCalls += 1;
      seenAuthHeaders.push(req.headers.authorization || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '千问收到，已按隔离通道回复。\n<room_meta>{"decision":"SPEAK","intent":"proposal"}</room_meta>',
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 12 },
        })
      );
    });
  });

  await new Promise((resolve) => mockOpenAiServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockOpenAiServer.address().port;

  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    secretsPath: path.join(root, 'secrets.local.json'),
    agentProfilesPath: path.join(root, 'agent-profiles.json'),
    customAgentsPath: path.join(root, 'custom-agents.json'),
    memoryDir,
    outputDir,
    runtimeDir,
    adapters: [],
  });

  try {
    const info = await srv.start();
    const baseUrl = info.url;
    const humanHeaders = { 'X-Human-Token': srv.controlAuth.getHumanToken() };

    // 1. Create custom OpenAI-compat agent via POST /api/agents/custom (advisor mode: autoJoinAutonomous=false)
    const createRes = await httpJson(`${baseUrl}/api/agents/custom`, {
      method: 'POST',
      headers: humanHeaders,
      body: {
        id: 'qwen',
        type: 'openai-compat',
        displayName: '千问审校',
        emoji: '🦉',
        role: '方案挑刺',
        aliases: ['千问', 'qwen-review'],
        autoJoinAutonomous: false,
        baseUrl: `http://127.0.0.1:${mockPort}/v1`,
        model: 'qwen-plus',
        apiKey: 'sk-custom-qwen',
      },
    });
    assert.equal(createRes.statusCode, 200);
    assert.equal(createRes.data?.ok, true);
    assert.equal(createRes.data.agent.hasApiKey, true);
    assert.equal('apiKey' in createRes.data.agent, false);

    // Verify GET /api/agents/custom does not expose plaintext key
    const listRes = await httpJson(`${baseUrl}/api/agents/custom`);
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.data.agents.length, 1);
    assert.equal(listRes.data.agents[0].hasApiKey, true);
    assert.equal('apiKey' in listRes.data.agents[0], false);

    // Verify /api/state immediately includes qwen in agents & adapterRoster with file_proxy default
    const state1 = await httpJson(`${baseUrl}/api/state`);
    assert.ok(state1.data.agents.some((a) => a.id === 'qwen'));
    const qwenRoster = state1.data.kernel.adapterRoster.find((r) => r.agentId === 'qwen');
    assert.ok(qwenRoster);
    assert.equal(qwenRoster.isCustom, true);
    assert.equal(qwenRoster.capabilities.defaultExecutionMode, 'file_proxy');

    // 2. Autonomous message WITHOUT @千问 -> advisor mode skips qwen
    await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'general', chatMode: 'autonomous', maxRounds: 1, content: '大家随便聊聊', wait: true },
    });
    assert.equal(mockCalls, 0);

    // 3. Mention by Chinese alias @千问 -> wakes qwen using isolated custom key
    const mentionRes = await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@千问 请看一下方案', wait: true },
    });
    assert.equal(mentionRes.statusCode, 200);
    assert.equal(mockCalls, 1);
    assert.equal(seenAuthHeaders[0], 'Bearer sk-custom-qwen');

    // 4. DM dm:qwen wakes qwen without @
    await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'dm:qwen', chatMode: 'mention', content: '私聊测一下', wait: true },
    });
    assert.equal(mockCalls, 2);

    // 5. Test health endpoint
    const testRes = await httpJson(`${baseUrl}/api/agents/custom/qwen/test`, {
      method: 'POST',
      headers: humanHeaders,
      body: {},
    });
    assert.equal(testRes.statusCode, 200);
    assert.equal(testRes.data?.ok, true);

    // 6. Export summary still works after fast-llm cleanup
    const sumRes = await httpJson(`${baseUrl}/api/export-summary`, {
      method: 'POST',
      body: { topic: 'general' },
    });
    assert.equal(sumRes.statusCode, 200);
    assert.equal(sumRes.data?.ok, true);

    // 7. Toggle enabled: false -> removed from adapterRoster; enabled: true -> restored
    const disableRes = await httpJson(`${baseUrl}/api/agents/custom/qwen`, {
      method: 'PATCH',
      headers: humanHeaders,
      body: { enabled: false },
    });
    assert.equal(disableRes.statusCode, 200);
    const stateDisabled = await httpJson(`${baseUrl}/api/state`);
    assert.equal(stateDisabled.data.kernel.adapterRoster.some((r) => r.agentId === 'qwen'), false);

    const enableRes = await httpJson(`${baseUrl}/api/agents/custom/qwen`, {
      method: 'PATCH',
      headers: humanHeaders,
      body: { enabled: true },
    });
    assert.equal(enableRes.statusCode, 200);
    const stateEnabled = await httpJson(`${baseUrl}/api/state`);
    assert.equal(stateEnabled.data.kernel.adapterRoster.some((r) => r.agentId === 'qwen'), true);

    // 8. Delete custom agent -> removes from roster & config, keeps historical SQLite messages intact
    const delRes = await httpJson(`${baseUrl}/api/agents/custom/qwen`, {
      method: 'DELETE',
      headers: humanHeaders,
    });
    assert.equal(delRes.statusCode, 200);
    const stateDeleted = await httpJson(`${baseUrl}/api/state`);
    assert.equal(stateDeleted.data.kernel.adapterRoster.some((r) => r.agentId === 'qwen'), false);
    const qwenMsgs = srv.db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE sender = 'qwen'").get();
    assert.ok(qwenMsgs.cnt >= 1);
  } finally {
    await srv.close();
    await new Promise((resolve) => mockOpenAiServer.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
