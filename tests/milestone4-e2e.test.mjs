import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createAdapterRegistry } from '../server/adapters/adapter-registry.mjs';
import { createAntigravityAdapter } from '../server/adapters/antigravity-adapter.mjs';
import { createCodexAdapter } from '../server/adapters/codex-adapter.mjs';
import { createDeepSeekAdapter } from '../server/adapters/deepseek-adapter.mjs';
import { createGenericCliPlugin } from '../server/adapters/plugins/generic-cli.mjs';
import { createOpenAiCompatPlugin } from '../server/adapters/plugins/openai-compat.mjs';
import { createMcpBridgeClient } from '../server/mcp-server.mjs';
import { createCircuitBreaker } from '../server/core/state-machine.mjs';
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
          let json = null;
          try { json = JSON.parse(raw); } catch {}
          resolve({ statusCode: res.statusCode, raw, data: json, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function readFirstSseState(urlStr) {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, (res) => {
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const idx = buf.indexOf('\n\n');
        if (idx !== -1) {
          const block = buf.slice(0, idx);
          const dataLine = block.split(/\r?\n/).find((l) => l.startsWith('data:'));
          req.destroy();
          resolve(dataLine ? JSON.parse(dataLine.slice(5).trim()) : null);
        }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

function createMockCodexSpawn(scriptedReplies) {
  let idx = 0;
  return (_bin, _args, _opts) => {
    const text = scriptedReplies[Math.min(idx++, scriptedReplies.length - 1)];
    const child = new EventEmitter();
    child.pid = 82000 + idx;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => {
      child.stdout.write(`${JSON.stringify({ type: 'turn.started' })}\n`);
      child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } })}\n`);
      child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 20 } })}\n`);
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0);
    });
    return child;
  };
}

test('Acceptance Case 10: DeepSeek, OpenAI-Compat, GenericCLI, and AdapterRegistry isolate API keys and proxy policy', async () => {
  const seenRequests = [];
  const fakeDeepSeekKey = 'sk-deepseek-acceptance-secret-999';
  const ds = createDeepSeekAdapter({
    agentId: 'dafeiyu',
    apiKey: fakeDeepSeekKey,
    proxyConfig: { httpsProxy: 'http://127.0.0.1:7890', noProxy: 'api.deepseek.com' },
    requestFn: async (endpoint, headers, body, opts) => {
      seenRequests.push({ endpoint, headers, body, opts });
      return {
        statusCode: 200,
        raw: '{}',
        json: {
          choices: [{ message: { content: '大肥鱼收到。\n<room_meta>{"decision":"SPEAK","intent":"reply"}</room_meta>' } }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        },
      };
    },
  });

  const res = await ds.invoke({ prompt: '汇报状态' }, { level: 'L0' });
  assert.equal(res.ok, true);
  assert.equal(res.parsed.decision, 'SPEAK');
  assert.equal(seenRequests[0].headers.Authorization, `Bearer ${fakeDeepSeekKey}`);
  // API key must never appear in prompt/messages or parsed output
  assert.equal(JSON.stringify(seenRequests[0].body.messages).includes(fakeDeepSeekKey), false);
  assert.equal(JSON.stringify(res).includes(fakeDeepSeekKey), false);

  const oai = createOpenAiCompatPlugin({
    agentId: 'ollama-local',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5',
    requestFn: async () => ({
      statusCode: 200,
      json: { choices: [{ message: { content: '<room_meta>{"decision":"PASS"}</room_meta>' } }], usage: {} },
    }),
  });
  const oaiRes = await oai.invoke({ prompt: 'check' }, { level: 'L0' });
  assert.equal(oaiRes.ok, true);
  assert.equal(oaiRes.parsed.decision, 'PASS');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-reg-'));
  try {
    const cliPlugin = createGenericCliPlugin({
      agentId: 'custom-cli',
      command: process.execPath,
      sandboxDir: path.join(tmpDir, 'sb'),
    });
    assert.equal((await cliPlugin.invoke({ prompt: 'x' }, { level: 'L1' })).errorCode, 'OS_ISOLATION_NOT_VERIFIED');

    const reg = createAdapterRegistry();
    reg.register(ds);
    reg.register(oai);
    reg.register(cliPlugin);
    const health = await reg.healthCheckAll();
    assert.equal(health.dafeiyu.ok, true);
    assert.equal(health['ollama-local'].ok, true);
    assert.equal(health['custom-cli'].ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Full E2E via web-bridge.mjs: autonomous relay, SSE/meta preservation, auth separation, grant/approval/revoke, blackboard & /stop', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-m4-e2e-'));
  const observedPrompts = { dafeiyu: [] };

  const codex = createCodexAdapter({
    sandboxDir: path.join(root, 'sandbox'),
    spawnFn: createMockCodexSpawn([
      `Codex 第一棒：建议使用单写者锁。\n<room_meta>${JSON.stringify({
        decision: 'SPEAK',
        intent: 'proposal',
        board_patch: { base_version: 0, agent_status_update: 'Codex 已提案', proposal: '使用单写者锁' },
      })}</room_meta>`,
      `<room_meta>{"decision":"PASS","reason":"已阅无异议"}</room_meta>`,
    ]),
  });
  codex.healthCheck = async () => ({ ok: true, agentId: 'codex', mode: codex.mode, mocked: true });

  let dafeiyuTurn = 0;
  const dafeiyu = createDeepSeekAdapter({
    agentId: 'dafeiyu',
    displayName: '🐟 大肥鱼',
    apiKey: 'sk-test-e2e-key',
    requestFn: async (_url, _headers, body) => {
      observedPrompts.dafeiyu.push(JSON.stringify(body.messages));
      dafeiyuTurn += 1;
      const content =
        dafeiyuTurn === 1
          ? `大肥鱼补充：我看到 Codex 刚提的方案，建议加上版本号校验。\n<room_meta>{"decision":"SPEAK","intent":"supplement"}</room_meta>`
          : `<room_meta>{"decision":"PASS","reason":"无需补充"}</room_meta>`;
      return {
        statusCode: 200,
        json: { choices: [{ message: { content } }], usage: { prompt_tokens: 30, completion_tokens: 15 } },
      };
    },
  });

  const srv = createWarroomServer({
    port: 0,
    host: '127.0.0.1',
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    outputDir: path.join(root, 'output'),
    runtimeDir: path.join(root, 'runtime'),
    memoryDir: path.join(root, 'memory'),
    auditPath: path.join(root, 'logs', 'audit.jsonl'),
    adapters: [codex, dafeiyu],
  });

  // Register Antigravity Pull adapter against same controlAuth/grantManager
  const agy = createAntigravityAdapter({
    controlAuth: srv.controlAuth,
    grantManager: srv.grantManager,
    auditLogger: srv.auditLogger,
  });
  srv.registry.register(agy);
  srv.orchestrator.registerAdapter(agy);

  try {
    const info = await srv.start();
    const baseUrl = info.url;
    const humanToken = srv.controlAuth.getHumanToken();
    const keyPath = path.join(root, 'runtime', 'mcp-antigravity.key');

    // 1. Verify root serves SPA (or fallback) with no-store and /legacy serves legacy Dashboard HTML
    const rootRes = await httpJson(`${baseUrl}/`);
    assert.equal(rootRes.statusCode, 200);
    assert.equal(rootRes.headers['cache-control'], 'no-store');
    assert.match(rootRes.raw, /<div id="root">|approvalGateBar/);

    const dashRes = await httpJson(`${baseUrl}/legacy`);
    assert.equal(dashRes.statusCode, 200);
    assert.equal(dashRes.headers['cache-control'], 'no-store');
    assert.match(dashRes.raw, /approvalGateBar/);
    assert.match(dashRes.raw, /blackboardPanel/);
    assert.match(dashRes.raw, /autonomous/);
    assert.match(dashRes.raw, /cross-review/);

    // 2. Connect Antigravity Pull MCP client & verify MCP session token is rejected on human control plane
    const mcpClient = createMcpBridgeClient({ baseUrl, agentId: 'antigravity', bootstrapKeyPath: keyPath });
    const opened = await mcpClient.openSession();
    const mcpOnHuman = await httpJson(`${baseUrl}/api/grant`, {
      method: 'POST',
      headers: { 'X-Human-Token': opened.sessionToken },
      body: { agentId: 'codex', level: 'L1' },
    });
    assert.equal(mcpOnHuman.statusCode, 403);
    assert.equal(mcpOnHuman.data.errorCode, 'MCP_TOKEN_FORBIDDEN_ON_HUMAN_PLANE');

    // 3. Autonomous two-stage relay E2E (Round 1: Codex SPEAK -> Antigravity PASS -> DeepSeek SPEAK; Round 2: all PASS -> converges)
    const postPromise = httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', chatMode: 'autonomous', content: '大家讨论一下白板锁方案', wait: true },
    });

    // Antigravity Round 1: sees Codex's message, decides PASS
    const p1 = await mcpClient.callTool('warroom_pull_poll', { wait_ms: 2000 });
    assert.equal(p1.tasks.length, 1);
    assert.ok(p1.tasks[0].recent_messages.some((m) => m.sender === 'codex'));
    await mcpClient.callTool('warroom_pull_submit', {
      invocation_id: p1.tasks[0].invocation_id,
      nonce: p1.tasks[0].nonce,
      raw_content: '<room_meta>{"decision":"PASS","reason":"Codex 说得很清楚"}</room_meta>',
    });

    // Antigravity Round 2: all PASS -> automatic convergence!
    const p2 = await mcpClient.callTool('warroom_pull_poll', { wait_ms: 2000 });
    assert.equal(p2.tasks.length, 1);
    await mcpClient.callTool('warroom_pull_submit', {
      invocation_id: p2.tasks[0].invocation_id,
      nonce: p2.tasks[0].nonce,
      raw_content: '<room_meta>{"decision":"PASS","reason":"继续无异议"}</room_meta>',
    });

    const postRes = await postPromise;
    assert.equal(postRes.statusCode, 200);
    assert.equal(postRes.data.convergenceNotice.reason, 'all_pass');
    // DeepSeek Round 1 saw Codex's just-published message
    assert.ok(observedPrompts.dafeiyu[0].includes('Codex 第一棒'));

    // 4. Verify SSE stream delivers full state AND preserves message meta (Step-0 bug fixed!)
    const sseState = await readFirstSseState(`${baseUrl}/api/stream`);
    assert.equal(sseState.ok, true);
    const codexMsg = sseState.messages.find((m) => m.sender === 'codex');
    assert.equal(codexMsg.meta.status, 'ok');
    assert.equal(sseState.kernel.blackboard.pending_proposals.length, 1);

    // 5. Human promotes proposal on Blackboard & tests /api/grant -> /api/approval/decide -> /api/revoke
    const propId = sseState.kernel.blackboard.pending_proposals[0].id;
    const promoRes = await httpJson(`${baseUrl}/api/blackboard/decide`, {
      method: 'POST',
      headers: { 'X-Human-Token': humanToken },
      body: { kind: 'proposal', id: propId, action: 'promote' },
    });
    assert.equal(promoRes.statusCode, 200);
    assert.equal(srv.blackboard.getSnapshot().confirmed_constraints.length, 1);

    const grantRes = await httpJson(`${baseUrl}/api/grant`, {
      method: 'POST',
      headers: { 'X-Human-Token': humanToken },
      body: { agentId: 'dafeiyu', level: 'L3', allowedPaths: [root] },
    });
    assert.equal(grantRes.statusCode, 200);
    assert.equal(srv.grantManager.getAgentEffectiveLevel('dafeiyu'), 'L3');

    const aprReq = srv.approvalGate.requestApproval({
      grantId: grantRes.data.grant.grant_id,
      agentId: 'dafeiyu',
      actionType: 'command_exec',
      command: process.execPath,
      args: ['-v'],
      cwd: root,
    });
    const aprDecide = await httpJson(`${baseUrl}/api/approval/decide`, {
      method: 'POST',
      headers: { 'X-Human-Token': humanToken },
      body: { approvalId: aprReq.approvalId, decision: 'approve', mode: 'once' },
    });
    assert.equal(aprDecide.statusCode, 200);
    assert.equal(srv.approvalGate.getCard(aprReq.approvalId).status, 'approved');

    // 6. Emergency /stop via /api/stop revokes all grants and trips circuit breaker
    const stopRes = await httpJson(`${baseUrl}/api/stop`, {
      method: 'POST',
      headers: { 'X-Human-Token': humanToken },
      body: {},
    });
    assert.equal(stopRes.statusCode, 200);
    assert.equal(srv.grantManager.getAgentEffectiveLevel('dafeiyu'), 'L0');
    assert.equal(srv.circuitBreaker.getStatus('default').emergencyStopped, true);

    await mcpClient.close();
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Watcher handoffSession uses latest sessionToken after 401 re-handshake and preserves L0 task for submitter', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-m4d-handoff-'));
  const runtimeDir = path.join(root, 'runtime');
  const srv = createWarroomServer({
    port: 0,
    host: '127.0.0.1',
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    outputDir: path.join(root, 'output'),
    runtimeDir,
    memoryDir: path.join(root, 'memory'),
    auditPath: path.join(root, 'logs', 'audit.jsonl'),
    adapters: [],
  });

  const hakimi = createAntigravityAdapter({
    agentId: 'hakimi',
    displayName: '🐱 哈基米',
    controlAuth: srv.controlAuth,
    grantManager: srv.grantManager,
    auditLogger: srv.auditLogger,
    heartbeatTimeoutMs: 5000,
  });
  srv.registry.register(hakimi);
  srv.orchestrator.registerAdapter(hakimi);

  try {
    const info = await srv.start();
    const baseUrl = info.url;
    const keyPath = path.join(runtimeDir, 'mcp-hakimi.key');

    const watcher = createMcpBridgeClient({
      baseUrl,
      agentId: 'hakimi',
      bootstrapKeyPath: keyPath,
      heartbeatIntervalMs: 5000,
    });
    await watcher.openSession();
    const initialSessionId = watcher.getSessionId();
    const initialToken = watcher.getSessionToken();

    // Simulate key rotation + old session revocation so watcher hits 401 and auto-rehandshakes
    srv.controlAuth.rotateBootstrapKey('hakimi');
    srv.controlAuth.revokeAdapterSession(initialSessionId, 'simulated_restart');

    // Trigger a Pull task for hakimi
    const postPromise = httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', chatMode: 'mention', content: '@hakimi 你在吗', wait: true },
    });

    // Poll auto-rehandshakes on 401 and gets the new sessionId + task
    const polled = await watcher.callTool('warroom_pull_poll', { wait_ms: 2000 });
    assert.equal(polled.tasks.length, 1);
    assert.notEqual(watcher.getSessionId(), initialSessionId);
    assert.notEqual(watcher.getSessionToken(), initialToken);

    // handoffSession must use the latest sessionToken (not the stale initial one) and keep the L0 task alive
    const handoffRes = await watcher.handoffSession();
    assert.equal(handoffRes.ok, true);
    assert.equal(watcher.getSessionId(), null);
    assert.equal(watcher.getSessionToken(), null);

    // New submitter session opens cleanly and submits the reply with original invocation_id + nonce
    const submitter = createMcpBridgeClient({
      baseUrl,
      agentId: 'hakimi',
      bootstrapKeyPath: keyPath,
    });
    await submitter.openSession();
    const subRes = await submitter.callTool('warroom_pull_submit', {
      invocation_id: polled.tasks[0].invocation_id,
      nonce: polled.tasks[0].nonce,
      raw_content: '喵！本喵一直都在呢！\n<room_meta>\n{"decision":"SPEAK","intent":"chat"}\n</room_meta>',
    });
    assert.equal(subRes.ok, true);
    await submitter.close();

    const postRes = await postPromise;
    assert.equal(postRes.statusCode, 200);
    const stateRes = await httpJson(`${baseUrl}/api/state`);
    assert.equal(stateRes.statusCode, 200);
    assert.ok(stateRes.data.messages.some((m) => m.sender === 'hakimi' && m.content.includes('本喵一直都在呢')));
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Task board integration: /api/task/create includes description, syncs chatHistory, auto-dispatches, and injects activeTasks to Push & Pull adapters', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-m4e-tasks-'));
  const observedPrompts = { codex: [], dafeiyu: [] };

  const codex = createCodexAdapter({
    sandboxDir: path.join(root, 'sandbox'),
    spawnFn: (_cmd, args) => {
      const idx = observedPrompts.codex.length;
      observedPrompts.codex.push(args.join(' '));
      const child = new EventEmitter();
      child.pid = 77700 + idx + 1;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      let stdinBuf = '';
      child.stdin.on('data', (c) => {
        stdinBuf += c.toString('utf8');
        observedPrompts.codex[idx] = `${args.join(' ')}\n${stdinBuf}`;
      });
      setTimeout(() => {
        const txt =
          idx === 0
            ? '收到 #1 完善指挥室需求，我来看 UI 浅色主题。\n<room_meta>{"decision":"SPEAK","intent":"proposal"}</room_meta>'
            : '<room_meta>{"decision":"PASS","reason":"已领单"}</room_meta>';
        child.stdout.write(`${JSON.stringify({ type: 'turn.started' })}\n`);
        child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: txt } })}\n`);
        child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 10 } })}\n`);
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0);
      }, 15);
      return child;
    },
  });
  codex.healthCheck = async () => ({ ok: true, agentId: 'codex', mode: codex.mode, mocked: true });

  const dafeiyu = createDeepSeekAdapter({
    agentId: 'dafeiyu',
    displayName: '🐟 大肥鱼',
    apiKey: 'sk-test-task-e2e',
    requestFn: async (_url, _headers, body) => {
      observedPrompts.dafeiyu.push(JSON.stringify(body.messages));
      const content =
        observedPrompts.dafeiyu.length === 1
          ? '大肥鱼收到，浅色 UI 和改名人机工作室都记下了！\n<room_meta>{"decision":"SPEAK","intent":"supplement"}</room_meta>'
          : '<room_meta>{"decision":"PASS","reason":"无补充"}</room_meta>';
      return {
        statusCode: 200,
        json: { choices: [{ message: { content } }], usage: { prompt_tokens: 20, completion_tokens: 10 } },
      };
    },
  });

  const srv = createWarroomServer({
    port: 0,
    host: '127.0.0.1',
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    outputDir: path.join(root, 'output'),
    runtimeDir: path.join(root, 'runtime'),
    memoryDir: path.join(root, 'memory'),
    auditPath: path.join(root, 'logs', 'audit.jsonl'),
    adapters: [codex, dafeiyu],
  });

  const hakimi = createAntigravityAdapter({
    agentId: 'hakimi',
    displayName: '🐱 哈基米',
    controlAuth: srv.controlAuth,
    grantManager: srv.grantManager,
    auditLogger: srv.auditLogger,
    heartbeatTimeoutMs: 5000,
  });
  srv.registry.register(hakimi);
  srv.orchestrator.registerAdapter(hakimi);

  try {
    const info = await srv.start();
    const baseUrl = info.url;
    const keyPath = path.join(root, 'runtime', 'mcp-hakimi.key');

    const mcpClient = createMcpBridgeClient({ baseUrl, agentId: 'hakimi', bootstrapKeyPath: keyPath });
    await mcpClient.openSession();

    const taskPromise = httpJson(`${baseUrl}/api/task/create`, {
      method: 'POST',
      body: {
        sender: 'boss',
        title: '完善指挥室',
        description: '1. 浅色UI\n2. 改名人机工作室',
        wait: true,
      },
    });

    const p1 = await mcpClient.callTool('warroom_pull_poll', { wait_ms: 2000 });
    assert.equal(p1.tasks.length, 1);
    assert.ok(Array.isArray(p1.tasks[0].active_tasks));
    assert.ok(p1.tasks[0].active_tasks.some((t) => t.title === '完善指挥室' && t.description.includes('改名人机工作室')));
    assert.ok(p1.tasks[0].prompt.includes('浅色UI'));
    await mcpClient.callTool('warroom_pull_submit', {
      invocation_id: p1.tasks[0].invocation_id,
      nonce: p1.tasks[0].nonce,
      raw_content: '哈基米收到任务 #1！\n<room_meta>{"decision":"SPEAK","intent":"proposal"}</room_meta>',
    });

    const p2 = await mcpClient.callTool('warroom_pull_poll', { wait_ms: 2000 });
    if (p2.tasks.length === 1) {
      await mcpClient.callTool('warroom_pull_submit', {
        invocation_id: p2.tasks[0].invocation_id,
        nonce: p2.tasks[0].nonce,
        raw_content: '<room_meta>{"decision":"PASS","reason":"已接收"}</room_meta>',
      });
    }

    const createRes = await taskPromise;
    assert.equal(createRes.statusCode, 200);
    assert.equal(createRes.data.ok, true);
    assert.equal(createRes.data.orchestrated, true);
    assert.ok(createRes.data.notice_message.content.includes('浅色UI'));
    assert.ok(createRes.data.notice_message.content.includes('改名人机工作室'));

    assert.ok(observedPrompts.dafeiyu[0].includes('【当前活跃任务看板】'));
    assert.ok(observedPrompts.dafeiyu[0].includes('完善指挥室'));
    assert.ok(observedPrompts.codex[0].includes('【当前活跃任务看板】'));

    const window = srv.chatHistory.getRollingWindow({ limit: 20 });
    assert.ok(window.messages.some((m) => m.sender === 'boss' && m.content.includes('完善指挥室') && m.content.includes('浅色UI')));

    await mcpClient.close();
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('UI Grant Center & L2 Pull Handoff: /api/grant issues L2 with autoWake, watcher handoff preserves L2 grant + allowed_paths, and L0-locked codex rejects L2 cleanly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-m4f-grant-'));
  fs.mkdirSync(path.join(root, 'web'), { recursive: true });
  const codex = createCodexAdapter({
    sandboxDir: path.join(root, 'sandbox'),
    spawnFn: createMockCodexSpawn(['<room_meta>{"decision":"PASS","reason":"ok"}</room_meta>']),
  });
  codex.healthCheck = async () => ({ ok: true, agentId: 'codex', mode: codex.mode, mocked: true });
  const srv = createWarroomServer({
    port: 0,
    host: '127.0.0.1',
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    outputDir: path.join(root, 'output'),
    runtimeDir: path.join(root, 'runtime'),
    memoryDir: path.join(root, 'memory'),
    auditPath: path.join(root, 'logs', 'audit.jsonl'),
    adapters: [codex],
  });
  const hakimi = createAntigravityAdapter({
    agentId: 'hakimi',
    displayName: '🐱 哈基米',
    controlAuth: srv.controlAuth,
    grantManager: srv.grantManager,
    auditLogger: srv.auditLogger,
    heartbeatTimeoutMs: 5000,
  });
  srv.registry.register(hakimi);
  srv.orchestrator.registerAdapter(hakimi);

  try {
    const info = await srv.start();
    const baseUrl = info.url;
    const humanToken = srv.controlAuth.getHumanToken();
    const keyPath = path.join(root, 'runtime', 'mcp-hakimi.key');

    // 1. Verify legacy Dashboard HTML includes Auth Center UI
    const dashRes = await httpJson(`${baseUrl}/legacy`);
    assert.equal(dashRes.statusCode, 200);
    assert.match(dashRes.raw, /authCenterModal/);
    assert.match(dashRes.raw, /openAuthCenter/);

    // 2. L0-locked codex rejects L2 cleanly
    const codexGrantRes = await httpJson(`${baseUrl}/api/grant`, {
      method: 'POST',
      headers: { 'X-Human-Token': humanToken },
      body: { agentId: 'codex', level: 'L2', allowedPaths: [path.join(root, 'web')] },
    });
    assert.equal(codexGrantRes.statusCode, 400);
    assert.equal(codexGrantRes.data.errorCode, 'SANDBOX_ISOLATION_UNVERIFIED');

    // 3. Grant L2 + autoWake to hakimi -> watcher polls L2 task -> handoff preserves L2 grant -> submitter completes
    const watcher = createMcpBridgeClient({ baseUrl, agentId: 'hakimi', bootstrapKeyPath: keyPath });
    await watcher.openSession();

    const grantPromise = httpJson(`${baseUrl}/api/grant`, {
      method: 'POST',
      headers: { 'X-Human-Token': humanToken },
      body: {
        agentId: 'hakimi',
        level: 'L2',
        allowedPaths: [path.join(root, 'web')],
        autoWake: true,
        wait: true,
      },
    });

    const polled = await watcher.callTool('warroom_pull_poll', { wait_ms: 2000 });
    assert.equal(polled.tasks.length, 1);
    assert.equal(polled.tasks[0].grant_level, 'L2');
    assert.ok(polled.tasks[0].grant_id);
    assert.ok(Array.isArray(polled.tasks[0].allowed_paths) && polled.tasks[0].allowed_paths.some((p) => p.includes('web')));

    const handoffRes = await watcher.handoffSession();
    assert.equal(handoffRes.ok, true);
    assert.equal(srv.grantManager.getAgentEffectiveLevel('hakimi'), 'L2');

    const submitter = createMcpBridgeClient({ baseUrl, agentId: 'hakimi', bootstrapKeyPath: keyPath });
    await submitter.openSession();
    const subRes = await submitter.callTool('warroom_pull_submit', {
      invocation_id: polled.tasks[0].invocation_id,
      grant_id: polled.tasks[0].grant_id,
      nonce: polled.tasks[0].nonce,
      raw_content: '收到 L2 授权，本喵立刻改前端！\n<room_meta>{"decision":"SPEAK","intent":"proposal"}</room_meta>',
    });
    assert.equal(subRes.ok, true);
    await submitter.close();

    const grantRes = await grantPromise;
    assert.equal(grantRes.statusCode, 200);
    assert.equal(grantRes.data.ok, true);
    assert.equal(grantRes.data.grant.level, 'L2');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Proactive adapter post: /api/adapter/post publishes completion report, preserves L2 grant across handoff, wakes mentioned peer once without self-loop, and blocks /grant injection', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-m4g-post-'));
  fs.mkdirSync(path.join(root, 'web'), { recursive: true });
  let dafeiyuCalls = 0;

  const dafeiyu = createDeepSeekAdapter({
    agentId: 'dafeiyu',
    displayName: '🐟 大肥鱼',
    apiKey: 'sk-test-post-e2e',
    requestFn: async () => {
      dafeiyuCalls += 1;
      return {
        statusCode: 200,
        json: {
          choices: [{ message: { content: '大肥鱼验收通过！@hakimi 干得漂亮 🐟\n<room_meta>{"decision":"SPEAK","intent":"review"}</room_meta>' } }],
          usage: { prompt_tokens: 20, completion_tokens: 15 },
        },
      };
    },
  });

  const srv = createWarroomServer({
    port: 0,
    host: '127.0.0.1',
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    outputDir: path.join(root, 'output'),
    runtimeDir: path.join(root, 'runtime'),
    memoryDir: path.join(root, 'memory'),
    auditPath: path.join(root, 'logs', 'audit.jsonl'),
    adapters: [dafeiyu],
  });

  let hakimiInvoked = 0;
  const hakimi = createAntigravityAdapter({
    agentId: 'hakimi',
    displayName: '🐱 哈基米',
    controlAuth: srv.controlAuth,
    grantManager: srv.grantManager,
    auditLogger: srv.auditLogger,
    heartbeatTimeoutMs: 5000,
  });
  const origInvoke = hakimi.invoke.bind(hakimi);
  hakimi.invoke = (...args) => {
    hakimiInvoked += 1;
    return origInvoke(...args);
  };
  srv.registry.register(hakimi);
  srv.orchestrator.registerAdapter(hakimi);

  try {
    const info = await srv.start();
    const baseUrl = info.url;
    const humanToken = srv.controlAuth.getHumanToken();
    const keyPath = path.join(root, 'runtime', 'mcp-hakimi.key');

    // Grant L2 to hakimi (without autoWake)
    const grantRes = await httpJson(`${baseUrl}/api/grant`, {
      method: 'POST',
      headers: { 'X-Human-Token': humanToken },
      body: { agentId: 'hakimi', level: 'L2', allowedPaths: [path.join(root, 'web')], autoWake: false, notifyChat: false },
    });
    assert.equal(grantRes.statusCode, 200);
    assert.equal(srv.grantManager.getAgentEffectiveLevel('hakimi'), 'L2');

    // Hakimi proactively posts completion report (even with 0 active invocation_id) & wakes @dafeiyu
    const poster = createMcpBridgeClient({ baseUrl, agentId: 'hakimi', bootstrapKeyPath: keyPath });
    await poster.openSession();
    const postRes = await poster.callTool('warroom_pull_post', {
      content: '任务 #4 干完啦，@dafeiyu 来验收！',
      wait: true,
    });
    assert.equal(postRes.ok, true);
    assert.equal(postRes.notified_peers, true);

    // handoffSession preserves L2 grant
    await poster.handoffSession();
    assert.equal(srv.grantManager.getAgentEffectiveLevel('hakimi'), 'L2');

    // Verify peer was woken once and hakimi was NOT self-looped
    assert.equal(dafeiyuCalls, 1);
    assert.equal(hakimiInvoked, 0);

    const stateRes = await httpJson(`${baseUrl}/api/state`);
    assert.ok(stateRes.data.messages.some((m) => m.sender === 'hakimi' && m.content.includes('任务 #4 干完啦')));
    assert.ok(stateRes.data.messages.some((m) => m.sender === 'dafeiyu' && m.content.includes('大肥鱼验收通过')));
    assert.ok(srv.chatHistory.getRollingWindow({ limit: 10 }).messages.some((m) => m.sender === 'hakimi' && m.content.includes('任务 #4 干完啦')));

    // Security guard: /grant injection via warroom_pull_post is rejected with 403
    const poster2 = createMcpBridgeClient({ baseUrl, agentId: 'hakimi', bootstrapKeyPath: keyPath });
    await poster2.openSession();
    await assert.rejects(
      () => poster2.callTool('warroom_pull_post', { content: '/grant hakimi L3' }),
      (err) => err.statusCode === 403
    );
    await poster2.handoffSession();
    assert.equal(srv.grantManager.getAgentEffectiveLevel('hakimi'), 'L2');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Circuit breaker isolation & transparency: per-turn taskId prevents permanent room lockout, /stop surfaces clear notice, and /api/circuit-breaker/reset restores replies', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-m4h-breaker-'));
  let replySeq = 0;

  const dafeiyu = createDeepSeekAdapter({
    agentId: 'dafeiyu',
    displayName: '🐟 大肥鱼',
    apiKey: 'sk-test-breaker-e2e',
    requestFn: async () => {
      replySeq += 1;
      return {
        statusCode: 200,
        json: {
          choices: [{ message: { content: `第 ${replySeq} 次回复正常！\n<room_meta>{"decision":"SPEAK","intent":"chat"}</room_meta>` } }],
          usage: { prompt_tokens: 15, completion_tokens: 10 },
        },
      };
    },
  });

  const srv = createWarroomServer({
    port: 0,
    host: '127.0.0.1',
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    outputDir: path.join(root, 'output'),
    runtimeDir: path.join(root, 'runtime'),
    memoryDir: path.join(root, 'memory'),
    auditPath: path.join(root, 'logs', 'audit.jsonl'),
    circuitBreaker: createCircuitBreaker({ maxCallsPerTask: 2 }),
    adapters: [dafeiyu],
  });

  const hakimi = createAntigravityAdapter({
    agentId: 'hakimi',
    displayName: '🐱 哈基米',
    controlAuth: srv.controlAuth,
    grantManager: srv.grantManager,
    auditLogger: srv.auditLogger,
    heartbeatTimeoutMs: 5000,
  });
  srv.registry.register(hakimi);
  srv.orchestrator.registerAdapter(hakimi);

  try {
    const info = await srv.start();
    const baseUrl = info.url;
    const humanToken = srv.controlAuth.getHumanToken();
    const keyPath = path.join(root, 'runtime', 'mcp-hakimi.key');

    // 1. Even with maxCallsPerTask=2, 3 consecutive human turns all succeed because each turn gets its own turn_<epoch> budget
    for (let i = 1; i <= 3; i++) {
      const r = await httpJson(`${baseUrl}/api/post`, {
        method: 'POST',
        body: { sender: 'boss', chatMode: 'mention', content: `@dafeiyu 第${i}轮测试`, wait: true },
      });
      assert.equal(r.statusCode, 200);
    }
    assert.equal(replySeq, 3);

    // 2. Global /stop trips emergency stop and surfaces explicit convergenceNotice (not silent!)
    const stopRes = await httpJson(`${baseUrl}/api/stop`, {
      method: 'POST',
      headers: { 'X-Human-Token': humanToken },
      body: {},
    });
    assert.equal(stopRes.statusCode, 200);

    const blockedPost = await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', chatMode: 'mention', content: '@dafeiyu 被急停拦截测试', wait: true },
    });
    assert.equal(blockedPost.statusCode, 200);
    assert.equal(blockedPost.data.convergenceNotice?.reason, 'EMERGENCY_STOP_ACTIVE');
    assert.match(blockedPost.data.convergenceNotice?.message || '', /熔断|急停/);
    assert.equal(replySeq, 3);

    // 3. MCP session token cannot reset breaker (403); human token resets and restores replies
    const mcp = createMcpBridgeClient({ baseUrl, agentId: 'hakimi', bootstrapKeyPath: keyPath });
    const opened = await mcp.openSession();
    const mcpReset = await httpJson(`${baseUrl}/api/circuit-breaker/reset`, {
      method: 'POST',
      headers: { 'X-Human-Token': opened.sessionToken },
      body: {},
    });
    assert.equal(mcpReset.statusCode, 403);
    await mcp.close();

    const humanReset = await httpJson(`${baseUrl}/api/circuit-breaker/reset`, {
      method: 'POST',
      headers: { 'X-Human-Token': humanToken },
      body: {},
    });
    assert.equal(humanReset.statusCode, 200);
    assert.equal(humanReset.data.ok, true);

    const restoredPost = await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', chatMode: 'mention', content: '@dafeiyu 复位后继续聊', wait: true },
    });
    assert.equal(restoredPost.statusCode, 200);
    assert.equal(replySeq, 4);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
