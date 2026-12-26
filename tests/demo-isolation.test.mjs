import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_AGENT_PROFILES } from '../server/config/index.mjs';
import { createDemoRuntime } from '../server/services/demo-runtime.mjs';
import { createWarroomServer } from '../server/web-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const createdFixtures = new Set();

function resolveFixtureBaseDir() {
  const envRoot = String(process.env.WARROOM_TEST_FIXTURE_ROOT || '').trim();
  if (envRoot) {
    fs.mkdirSync(envRoot, { recursive: true });
    return envRoot;
  }
  const reviewParent = path.resolve(PROJECT_ROOT, '..', 'Demo隔离方案审查_20261226');
  if (fs.existsSync(reviewParent)) {
    const target = path.join(reviewParent, 'test-fixtures');
    fs.mkdirSync(target, { recursive: true });
    return target;
  }
  return os.tmpdir();
}

function makeFixture(prefix) {
  const base = resolveFixtureBaseDir();
  const dir = fs.mkdtempSync(path.join(base, prefix));
  createdFixtures.add(dir);
  return dir;
}

function allowDemoFixtureCleanup(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      allowDemoFixtureCleanup(file);
    } else if (entry.isFile() && /^mcp-[\w.-]+\.key$/.test(entry.name) && fs.lstatSync(file).nlink === 1) {
      execFileSync(
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe'),
        [file, '/grant', `${os.userInfo().username}:D`, '/L'],
        { windowsHide: true, stdio: 'ignore', timeout: 5000 }
      );
    }
  }
}

function cleanupFixture(dir) {
  if (!createdFixtures.has(dir)) return;
  const remove = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  try {
    remove();
  } catch (err) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(err?.code) && fs.existsSync(dir)) {
      try {
        allowDemoFixtureCleanup(dir);
        remove();
      } catch {}
    }
  }
  createdFixtures.delete(dir);
}

function httpJson(urlStr, { method = 'GET', headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method,
        headers: {
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {}
          resolve({ statusCode: res.statusCode, headers: res.headers, raw, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function readFirstSseState(baseUrl, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const u = new URL(`${baseUrl}/api/stream?mode=delta`);
    let settled = false;
    let buf = '';
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy();
        reject(new Error('SSE first state frame timed out'));
      }
    }, timeoutMs);
    const req = http.get(
      { hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          const idx = buf.indexOf('\n\n');
          if (idx !== -1 && !settled) {
            settled = true;
            clearTimeout(timer);
            const frame = buf.slice(0, idx);
            req.destroy();
            const dataLine = frame
              .split(/\r?\n/)
              .find((l) => l.startsWith('data:'));
            const parsed = dataLine ? JSON.parse(dataLine.slice(5).trim()) : null;
            resolve(parsed);
          }
        });
      }
    );
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

function snapshotSqlTables(db) {
  const query = (sql) => {
    try {
      return db.prepare(sql).all();
    } catch {
      return [];
    }
  };
  return {
    messages: query('SELECT id, seq_id, topic, sender, content, mentions_json, reply_to, model_id, meta_json, created_at FROM messages ORDER BY id ASC'),
    warroom_seq: query('SELECT name, value FROM warroom_seq ORDER BY name ASC'),
    agents: query('SELECT id, display_name, emoji, role, avatar_url FROM agents ORDER BY id ASC'),
    agent_cursors: query('SELECT agent_id, last_read_message_id FROM agent_cursors ORDER BY agent_id ASC'),
    tasks: query('SELECT id, title, description, status, assignee, reviewer FROM tasks ORDER BY id ASC'),
    uploads: query('SELECT id, original_name, relative_path, revoked_at FROM uploads ORDER BY id ASC'),
  };
}

function digestFileOrMissing(filePath) {
  if (!fs.existsSync(filePath)) return 'MISSING';
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function listDirFilesRecursive(rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const out = [];
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (ent.isDirectory()) walk(full);
      else out.push(rel);
    }
  };
  walk(rootDir);
  return out.sort();
}

function buildIsolatedServer(root, extra = {}) {
  const dataDir = path.join(root, 'data');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  return createWarroomServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    workspaceRoot,
    outputDir: path.join(root, 'output'),
    memoryDir: path.join(root, 'memory'),
    runtimeDir: path.join(root, 'runtime'),
    permissionsConfigPath: path.join(root, 'config', 'permissions.json'),
    isCodexAvailable: false,
    demoDelayMs: 5,
    ...extra,
  });
}

function buildDefault017AutoRoster() {
  return {
    version: 1,
    members: [
      {
        id: 'hakimi',
        displayName: DEFAULT_AGENT_PROFILES.hakimi.displayName,
        emoji: DEFAULT_AGENT_PROFILES.hakimi.emoji,
        role: DEFAULT_AGENT_PROFILES.hakimi.role,
        persona: DEFAULT_AGENT_PROFILES.hakimi.persona,
        aliases: ['哈基米', '猫猫', 'antigravity'],
        driver: 'failover',
        model: 'antigravity-mcp',
        maxGrantLevel: 'L3',
        enabled: true,
        autoJoinAutonomous: true,
        autoReadInWorkMode: false,
        avatarUrl: '',
        failover: { primary: 'antigravity', fallbackOrder: ['codex', 'deepseek', 'openai-compat'] },
      },
      {
        id: 'codex',
        displayName: DEFAULT_AGENT_PROFILES.codex.displayName,
        emoji: DEFAULT_AGENT_PROFILES.codex.emoji,
        role: DEFAULT_AGENT_PROFILES.codex.role,
        persona: DEFAULT_AGENT_PROFILES.codex.persona,
        aliases: [],
        driver: 'codex',
        model: 'gpt-6-luna',
        maxGrantLevel: 'L2',
        enabled: true,
        autoJoinAutonomous: true,
        autoReadInWorkMode: false,
        avatarUrl: '',
      },
      {
        id: 'dafeiyu',
        displayName: DEFAULT_AGENT_PROFILES.dafeiyu.displayName,
        emoji: DEFAULT_AGENT_PROFILES.dafeiyu.emoji,
        role: DEFAULT_AGENT_PROFILES.dafeiyu.role,
        persona: DEFAULT_AGENT_PROFILES.dafeiyu.persona,
        aliases: ['大肥鱼'],
        driver: 'deepseek',
        model: 'deepseek-chat',
        maxGrantLevel: 'L2',
        enabled: true,
        autoJoinAutonomous: true,
        autoReadInWorkMode: false,
        avatarUrl: '',
      },
    ],
  };
}

test('WP2: concurrent createDemoRuntime instances are mutually isolated with zero disk IO and strict demo-only mentions', async () => {
  const rtA = await createDemoRuntime({ demoDelayMs: 5 });
  const rtB = await createDemoRuntime({ demoDelayMs: 5 });
  try {
    assert.notEqual(rtA.contextId, rtB.contextId);
    assert.equal(rtA.blackboard.inMemory, true);
    assert.equal(rtA.chatHistory.inMemory, true);
    assert.equal(rtA.privateMemory.inMemory, true);
    assert.equal(rtA.blackboard.filePath, ':memory:');
    assert.equal(rtA.chatHistory.filePath, ':memory:');
    assert.equal(rtA.privateMemory.rootDir, ':memory:');

    const humanAuth = { ok: true, actorType: 'human', actorId: 'boss', authenticated: true };
    const [resA, resB] = await Promise.all([
      rtA.handlePost({
        body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@planner DEMO_A_ONLY @codex @大肥鱼 @hakimi', wait: true },
        humanAuth,
      }),
      rtB.handlePost({
        body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@planner DEMO_B_ONLY', wait: true },
        humanAuth,
      }),
    ]);

    assert.equal(resA.statusCode, 200);
    assert.equal(resB.statusCode, 200);
    assert.equal(resA.payload.message.id, 1);
    assert.equal(resB.payload.message.id, 1);
    assert.deepEqual(resA.payload.message.mentions, ['planner']);
    assert.deepEqual(resB.payload.message.mentions, ['planner']);

    const snapA = rtA.getFullState();
    const snapB = rtB.getFullState();
    assert.ok(snapA.messages.some((m) => m.content.includes('DEMO_A_ONLY')));
    assert.equal(JSON.stringify(snapA).includes('DEMO_B_ONLY'), false);
    assert.ok(snapB.messages.some((m) => m.content.includes('DEMO_B_ONLY')));
    assert.equal(JSON.stringify(snapB).includes('DEMO_A_ONLY'), false);
    assert.ok(snapA.kernel.blackboard.pending_proposals.some((p) => p.text.includes('DEMO_A_ONLY')));
    assert.equal(snapB.kernel.blackboard.pending_proposals.some((p) => p.text.includes('DEMO_A_ONLY')), false);

    // Private memory isolation
    rtA.privateMemory.appendPrivateNote('planner', 'planner', 'PRIVATE_NOTE_A');
    const pmB = rtB.privateMemory.readPrivateMemory('planner', 'planner');
    assert.equal(pmB.ok, true);
    assert.equal(pmB.memory.notes.length, 0);

    // Disposing A must not break B
    await rtA.dispose();
    assert.equal(rtA.isDisposed(), true);
    const resB2 = await rtB.handlePost({
      body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@coder DEMO_B_AFTER_A_DISPOSE', wait: true },
      humanAuth,
    });
    assert.equal(resB2.statusCode, 200);
    assert.ok(rtB.getFullState().messages.some((m) => m.content.includes('DEMO_B_AFTER_A_DISPOSE')));
  } finally {
    await rtA.dispose();
    await rtB.dispose();
  }
});

test('D01: empty roster enters Demo, chats 2 rounds with blackboard proposal, exits cleanly with zero disk pollution', async () => {
  const root = makeFixture('demo-iso-d01-');
  const srv = buildIsolatedServer(root);
  try {
    const info = await srv.start();
    const sqlBefore = snapshotSqlTables(srv.db);
    const bbBefore = digestFileOrMissing(srv.blackboard.filePath);
    const chBefore = digestFileOrMissing(srv.chatHistory.filePath);

    const enter = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(enter.statusCode, 200);
    assert.equal(enter.json.demoMode, true);
    const demoCtx = enter.json.contextId;
    assert.ok(demoCtx, 'enterDemoMode must return contextId');

    const stDemo = await httpJson(`${info.url}/api/state`);
    assert.equal(stDemo.json.runtime.contextMode, 'demo');
    assert.equal(stDemo.json.runtime.contextId, demoCtx);
    assert.equal(stDemo.json.kernel.adapterRoster.length, 3);
    assert.equal(stDemo.json.kernel.adapterRoster.filter((r) => r.online).length, 3);

    const postRes = await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      headers: { 'X-Warroom-Context': demoCtx },
      body: {
        sender: 'boss',
        topic: 'general',
        chatMode: 'autonomous',
        maxRounds: 2,
        content: 'DEMO_MARKER_D01 请拆解登录模块架构',
        wait: true,
      },
    });
    assert.equal(postRes.statusCode, 200);

    const stAfterChat = await httpJson(`${info.url}/api/state`);
    assert.ok(stAfterChat.json.messages.some((m) => m.content.includes('[Demo 离线演示]')));
    assert.ok(
      (stAfterChat.json.kernel.blackboard.pending_proposals || []).some((p) =>
        String(p.text || '').includes('[Demo]')
      ),
      'Demo blackboard must receive proposal'
    );

    const exit = await httpJson(`${info.url}/api/onboarding/demo/exit`, { method: 'POST', body: {} });
    assert.equal(exit.statusCode, 200);
    assert.equal(exit.json.demoMode, false);
    assert.equal(exit.json.onboarding.needsSetup, true);

    const stFinal = await httpJson(`${info.url}/api/state`);
    assert.equal(stFinal.json.runtime.contextMode, 'real');
    assert.equal(stFinal.json.onboarding.needsSetup, true);
    assert.deepEqual(stFinal.json.messages, []);
    assert.deepEqual(stFinal.json.kernel.blackboard.pending_proposals, []);

    assert.deepEqual(snapshotSqlTables(srv.db), sqlBefore, 'Real SQLite tables must remain byte/row identical');
    assert.equal(digestFileOrMissing(srv.blackboard.filePath), bbBefore, 'Real blackboard.json must not change');
    assert.equal(digestFileOrMissing(srv.chatHistory.filePath), chBefore, 'Real chat-history.json must not change');
  } finally {
    await srv.close();
    cleanupFixture(root);
  }
});

test('D02: real workspace with same-ID planner member stays strictly isolated across snapshots, pagination, SSE, mentions, and next real turn', async () => {
  const root = makeFixture('demo-iso-d02-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'roster.json'),
    JSON.stringify({
      version: 1,
      members: [
        {
          id: 'planner',
          displayName: 'REAL_PLANNER_SECRET_NAME',
          emoji: '🏛️',
          role: 'REAL_ROLE_SECRET',
          persona: 'REAL_PERSONA_SECRET',
          aliases: ['realplan'],
          driver: 'openai-compat',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'real-model-v1',
          maxGrantLevel: 'L1',
          enabled: true,
          autoJoinAutonomous: true,
        },
      ],
    }),
    'utf8'
  );

  const srv = buildIsolatedServer(root);
  const realSeenRecent = [];
  let realInvokeCount = 0;

  try {
    const info = await srv.start();
    const realPlanner = srv.registry.get('planner');
    assert.ok(realPlanner);
    realPlanner.invoke = async (ctx) => {
      realInvokeCount += 1;
      realSeenRecent.push(JSON.stringify(ctx.recentMessages || []));
      return {
        ok: true,
        state: 'completed',
        model: 'real-model-v1',
        parsed: { ok: true, decision: 'SPEAK', intent: 'reply', publicMessage: 'REAL_REPLY_SENTINEL' },
      };
    };

    const humanHeaders = { 'X-Human-Token': srv.controlAuth.getHumanToken() };
    await httpJson(`${info.url}/api/blackboard/decide`, {
      method: 'POST',
      headers: humanHeaders,
      body: { kind: 'goal', goal: 'REAL_GOAL_SENTINEL_XYZ' },
    });
    await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@planner REAL_MSG_SENTINEL_XYZ', wait: true },
    });
    assert.equal(realInvokeCount, 1);

    const sqlBefore = snapshotSqlTables(srv.db);
    const bbBefore = digestFileOrMissing(srv.blackboard.filePath);
    const chBefore = digestFileOrMissing(srv.chatHistory.filePath);

    const enter = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(enter.statusCode, 200);
    const demoCtx = enter.json.contextId;

    const stDemo = await httpJson(`${info.url}/api/state`);
    const stDemoRaw = JSON.stringify(stDemo.json);
    assert.equal(stDemoRaw.includes('REAL_MSG_SENTINEL_XYZ'), false, 'Demo /api/state leaked real message');
    assert.equal(stDemoRaw.includes('REAL_GOAL_SENTINEL_XYZ'), false, 'Demo /api/state leaked real goal');
    assert.equal(stDemoRaw.includes('REAL_PLANNER_SECRET_NAME'), false, 'Demo /api/state leaked real member name');
    assert.equal(stDemoRaw.includes('REAL_REPLY_SENTINEL'), false, 'Demo /api/state leaked real reply');

    const pageDemo = await httpJson(`${info.url}/api/messages?topic=general&limit=40`);
    assert.equal(pageDemo.statusCode, 200);
    assert.deepEqual(pageDemo.json.messages, []);

    const sseFirst = await readFirstSseState(info.url);
    const sseRaw = JSON.stringify(sseFirst);
    assert.equal(sseRaw.includes('REAL_MSG_SENTINEL_XYZ'), false, 'Demo SSE first frame leaked real message');
    assert.equal(sseRaw.includes('REAL_GOAL_SENTINEL_XYZ'), false, 'Demo SSE first frame leaked real goal');

    // Demo mention extraction: @planner extracted, @codex and @大肥鱼 treated as plain text
    const demoPost = await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      headers: { 'X-Warroom-Context': demoCtx },
      body: {
        sender: 'boss',
        topic: 'general',
        chatMode: 'mention',
        content: 'DEMO_SENTINEL_999 @planner @codex @大肥鱼 请看下方案',
        wait: true,
      },
    });
    assert.equal(demoPost.statusCode, 200);
    assert.deepEqual(demoPost.json.message.mentions, ['planner']);
    assert.equal(realInvokeCount, 1, 'Real planner with same ID must NOT be invoked during Demo');

    await httpJson(`${info.url}/api/onboarding/demo/exit`, { method: 'POST', body: {} });

    assert.deepEqual(snapshotSqlTables(srv.db), sqlBefore, 'Real DB must be completely unchanged after Demo');
    assert.equal(digestFileOrMissing(srv.blackboard.filePath), bbBefore, 'Real blackboard must be unchanged');
    assert.equal(digestFileOrMissing(srv.chatHistory.filePath), chBefore, 'Real chatHistory must be unchanged');

    // Next real turn must NOT see any Demo content in recentMessages
    const nextReal = await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@planner 继续真实工作', wait: true },
    });
    assert.equal(nextReal.statusCode, 200);
    assert.equal(realInvokeCount, 2);
    const latestCtxSeen = realSeenRecent[realSeenRecent.length - 1] || '';
    assert.equal(latestCtxSeen.includes('DEMO_SENTINEL_999'), false, 'Real agent context leaked Demo message');
    assert.equal(latestCtxSeen.includes('[Demo 离线演示]'), false, 'Real agent context leaked Demo reply');
  } finally {
    await srv.close();
    cleanupFixture(root);
  }
});

test('D03: real L1 grant survives Demo untouched (no revoke/kill), Demo stays L0, and naturally expired grant stays expired', async () => {
  const root = makeFixture('demo-iso-d03-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'roster.json'),
    JSON.stringify({
      version: 1,
      members: [
        {
          id: 'real_dev',
          displayName: 'Real Dev',
          emoji: '🧑‍💻',
          role: 'Dev',
          driver: 'openai-compat',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'llama3',
          maxGrantLevel: 'L2',
          enabled: true,
        },
      ],
    }),
    'utf8'
  );

  const srv = buildIsolatedServer(root);
  let revokeCalledCount = 0;
  const origRevokeAll = srv.grantManager.revokeAll;
  srv.grantManager.revokeAll = async (...args) => {
    revokeCalledCount += 1;
    return origRevokeAll(...args);
  };

  try {
    const info = await srv.start();
    const longGrant = srv.grantManager.issueGrant({
      agentId: 'real_dev',
      level: 'L1',
      ttlMs: 120000,
      executionMode: 'file_proxy',
      actorType: 'human',
      actorId: 'boss',
    });
    assert.equal(longGrant.ok, true);

    const shortGrant = srv.grantManager.issueGrant({
      agentId: 'real_dev',
      level: 'L2',
      ttlMs: 120,
      executionMode: 'file_proxy',
      actorType: 'human',
      actorId: 'boss',
    });
    assert.equal(shortGrant.ok, true);

    const enter = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(enter.statusCode, 200);
    assert.equal(revokeCalledCount, 0, 'Entering Demo must NEVER call real grantManager.revokeAll()');

    const stDemo = await httpJson(`${info.url}/api/state`);
    assert.deepEqual(stDemo.json.kernel.grants, []);
    assert.ok(stDemo.json.kernel.adapterRoster.every((r) => r.level === 'L0'));

    // Wait for shortGrant to expire naturally while in Demo
    await new Promise((r) => setTimeout(r, 220));

    const exit = await httpJson(`${info.url}/api/onboarding/demo/exit`, { method: 'POST', body: {} });
    assert.equal(exit.statusCode, 200);

    const activeGrants = srv.grantManager.listGrants({ activeOnly: true });
    assert.equal(activeGrants.length, 1);
    assert.equal(activeGrants[0].grant_id, longGrant.grant.grant_id);
    assert.equal(activeGrants[0].expires_at, longGrant.grant.expires_at);
    assert.equal(srv.grantManager.getAgentEffectiveLevel('real_dev'), 'L1');
    assert.equal(
      srv.grantManager.validateGrant({ grantId: shortGrant.grant.grant_id, agentId: 'real_dev', requiredLevel: 'L1' }).errorCode,
      'GRANT_EXPIRED'
    );
  } finally {
    await srv.close();
    cleanupFixture(root);
  }
});

test('D04: busy real turn / managed process / MCP inflight task rejects Demo entry with 409 REAL_BUSY without aborting real work', async () => {
  const root = makeFixture('demo-iso-d04-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'roster.json'),
    JSON.stringify({
      version: 1,
      members: [
        {
          id: 'slow_real',
          displayName: 'Slow Real',
          emoji: '🐢',
          role: 'Worker',
          driver: 'openai-compat',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'llama3',
          maxGrantLevel: 'L1',
          enabled: true,
        },
      ],
    }),
    'utf8'
  );

  const srv = buildIsolatedServer(root);
  let releaseTurn;
  let aborted = false;

  try {
    const info = await srv.start();
    const slowAd = srv.registry.get('slow_real');
    slowAd.invoke = async (_ctx, _grant, signal) => {
      signal?.addEventListener('abort', () => {
        aborted = true;
      });
      await new Promise((resolve) => {
        releaseTurn = resolve;
      });
      return {
        ok: true,
        state: 'completed',
        model: 'llama3',
        parsed: { ok: true, decision: 'SPEAK', intent: 'reply', publicMessage: 'SLOW_REAL_FINISHED' },
      };
    };

    // Start real turn (do not wait yet)
    const postPromise = httpJson(`${info.url}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@slow_real 开始慢任务', wait: true },
    });

    // Wait until real turn actually enters slowAd.invoke
    for (let i = 0; i < 40 && !releaseTurn; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(releaseTurn, 'Real adapter should be actively invoked');

    const busyRes = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(busyRes.statusCode, 409);
    assert.equal(busyRes.json.errorCode, 'REAL_BUSY');
    assert.equal(aborted, false, 'Busy Demo rejection must NOT abort real turn');

    releaseTurn();
    const postDone = await postPromise;
    assert.equal(postDone.statusCode, 200);

    // Managed process alone also blocks Demo entry
    srv.grantManager.registerActiveProcess({
      grantId: 'fake_grant',
      invocationId: 'inv_busy_proc',
      agentId: 'slow_real',
      pid: process.pid,
    });
    const procBusy = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(procBusy.statusCode, 409);
    assert.equal(procBusy.json.errorCode, 'REAL_BUSY');
    srv.grantManager.unregisterActiveProcess('inv_busy_proc');

    // Idle grant + static open task must NOT block Demo entry
    srv.grantManager.issueGrant({
      agentId: 'slow_real',
      level: 'L1',
      ttlMs: 60000,
      executionMode: 'file_proxy',
      actorType: 'human',
      actorId: 'boss',
    });
    await httpJson(`${info.url}/api/task/create`, {
      method: 'POST',
      body: { title: 'Idle task', description: 'Just archived', autoDispatch: false },
    });

    const okEnter = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(okEnter.statusCode, 200);
    assert.equal(okEnter.json.demoMode, true);
  } finally {
    if (releaseTurn) releaseTurn();
    await srv.close();
    cleanupFixture(root);
  }
});

test('D05: mid-mount failure rolls back cleanly without affecting real state; concurrent double-click enter/exit is idempotent', async () => {
  const root = makeFixture('demo-iso-d05-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'roster.json'),
    JSON.stringify({
      version: 1,
      members: [
        {
          id: 'real_a',
          displayName: 'Real A',
          emoji: '⚡',
          role: 'A',
          driver: 'openai-compat',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'llama3',
          maxGrantLevel: 'L1',
          enabled: true,
        },
      ],
    }),
    'utf8'
  );

  let failMount = true;
  const srv = buildIsolatedServer(root, {
    onBeforeMountDemoMember: ({ index }) => {
      if (failMount && index === 1) throw new Error('INJECTED_MOUNT_ERR');
    },
  });

  try {
    const info = await srv.start();
    const g = srv.grantManager.issueGrant({
      agentId: 'real_a',
      level: 'L1',
      ttlMs: 60000,
      executionMode: 'file_proxy',
      actorType: 'human',
      actorId: 'boss',
    });

    const failRes = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(failRes.statusCode, 500);
    assert.equal(srv.grantManager.getAgentEffectiveLevel('real_a'), 'L1');
    assert.equal(srv.grantManager.listGrants({ activeOnly: true })[0].grant_id, g.grant.grant_id);

    const stClean = await httpJson(`${info.url}/api/state`);
    assert.equal(stClean.json.onboarding.demoMode, false);
    assert.deepEqual(stClean.json.kernel.adapterRoster.map((r) => r.agentId), ['real_a']);

    // Double-click enter -> both succeed with same contextId
    failMount = false;
    const [e1, e2] = await Promise.all([
      httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} }),
      httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} }),
    ]);
    assert.equal(e1.statusCode, 200);
    assert.equal(e2.statusCode, 200);
    assert.equal(e1.json.contextId, e2.json.contextId);

    // Send a Demo message, then re-enter -> must NOT reset existing Demo messages
    await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      headers: { 'X-Warroom-Context': e1.json.contextId },
      body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@planner KEEP_MY_DEMO_MSG', wait: true },
    });
    const reEnter = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(reEnter.statusCode, 200);
    assert.equal(reEnter.json.contextId, e1.json.contextId);
    const stKeep = await httpJson(`${info.url}/api/state`);
    assert.ok(stKeep.json.messages.some((m) => m.content.includes('KEEP_MY_DEMO_MSG')));

    // Concurrent double-click exit
    const [x1, x2] = await Promise.all([
      httpJson(`${info.url}/api/onboarding/demo/exit`, { method: 'POST', body: {} }),
      httpJson(`${info.url}/api/onboarding/demo/exit`, { method: 'POST', body: {} }),
    ]);
    assert.equal(x1.statusCode, 200);
    assert.equal(x2.statusCode, 200);
    assert.equal(srv.grantManager.getAgentEffectiveLevel('real_a'), 'L1');
  } finally {
    await srv.close();
    cleanupFixture(root);
  }
});

test('D06: strict method+pathname allowlist blocks all real endpoints/export-summary/avatars/MCP reads and /api/stop never trips real emergencyStop', async () => {
  const root = makeFixture('demo-iso-d06-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'roster.json'),
    JSON.stringify({
      version: 1,
      members: [
        {
          id: 'pull_real',
          displayName: 'Pull Real',
          emoji: '🔌',
          role: 'Main',
          driver: 'antigravity',
          model: 'antigravity-mcp',
          maxGrantLevel: 'L3',
          enabled: true,
        },
        {
          id: 'api_real',
          displayName: 'API Real',
          emoji: '🌐',
          role: 'API',
          driver: 'openai-compat',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'llama3',
          maxGrantLevel: 'L1',
          enabled: true,
        },
      ],
    }),
    'utf8'
  );

  const srv = buildIsolatedServer(root);
  let realApiCalls = 0;

  try {
    const info = await srv.start();
    const apiAd = srv.registry.get('api_real');
    apiAd.invoke = async () => {
      realApiCalls += 1;
      return { ok: true, state: 'completed', parsed: { ok: true, decision: 'SPEAK', publicMessage: 'REAL' } };
    };

    // Open a real MCP session before entering Demo
    const { keyPath } = srv.controlAuth.rotateBootstrapKey('pull_real');
    const bKey = fs.readFileSync(keyPath, 'utf8').trim();
    const mcpOpen = await httpJson(`${info.url}/api/adapter/session/open`, {
      method: 'POST',
      body: { agent_id: 'pull_real', pid: process.pid, bootstrap_key: bKey },
    });
    assert.equal(mcpOpen.statusCode, 200);
    const mcpHeaders = {
      Authorization: `Bearer ${mcpOpen.json.sessionToken}`,
      'X-Warroom-Session': mcpOpen.json.sessionId,
    };

    const humanHeaders = { 'X-Human-Token': srv.controlAuth.getHumanToken() };
    srv.grantManager.issueGrant({
      agentId: 'api_real',
      level: 'L1',
      ttlMs: 120000,
      executionMode: 'file_proxy',
      actorType: 'human',
      actorId: 'boss',
    });

    const enter = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(enter.statusCode, 200);
    const demoCtx = enter.json.contextId;
    const demoWriteHeaders = { ...humanHeaders, 'X-Warroom-Context': demoCtx };

    const forbiddenChecks = [
      ['POST', '/api/export-summary', { topic: 'general' }],
      ['GET', '/api/avatars/av-boss-test.png', undefined],
      ['GET', '/api/upload/file?id=1', undefined],
      ['GET', '/api/upload/chunk?id=1', undefined],
      ['POST', '/api/upload', { filename: 'a.txt', dataBase64: 'YQ==' }],
      ['POST', '/api/grant', { agentId: 'planner', level: 'L1' }],
      ['POST', '/api/revoke', { agentId: 'all' }],
      ['GET', '/api/settings', undefined],
      ['POST', '/api/settings', { proxyUrl: 'http://127.0.0.1:7890' }],
      ['GET', '/api/roster', undefined],
      ['POST', '/api/roster', { id: 'evil', driver: 'demo' }],
      ['POST', '/api/task/create', { title: 't', description: 'd' }],
      ['GET', '/api/escape-hatch', undefined],
      ['POST', '/api/command', { text: '/grant planner L2' }],
      ['POST', '/api/command', { text: '/r' }],
      ['POST', '/api/post', { sender: 'boss', topic: 'dm:api_real', content: 'hi' }],
      ['POST', '/api/post', { sender: 'boss', topic: 'general', content: '/grant planner L1' }],
      ['POST', '/api/post', { sender: 'api_real', topic: 'general', content: 'spoof' }],
    ];

    for (const [method, urlPath, body] of forbiddenChecks) {
      const r = await httpJson(`${info.url}${urlPath}`, { method, headers: demoWriteHeaders, body });
      assert.equal(r.statusCode, 403, `${method} ${urlPath} must return 403 in Demo, got ${r.statusCode}`);
      assert.equal(r.json?.errorCode, 'DEMO_OPERATION_DISABLED', `${method} ${urlPath} wrong errorCode`);
    }

    // MCP during Demo: heartbeat allowed, status/read/post/pin/submit blocked
    const hb = await httpJson(`${info.url}/api/adapter/heartbeat`, { method: 'POST', headers: mcpHeaders, body: {} });
    assert.equal(hb.statusCode, 200);
    for (const [m, p, b] of [
      ['GET', '/api/adapter/status', undefined],
      ['GET', '/api/adapter/read?limit=10', undefined],
      ['POST', '/api/adapter/post', { content: 'hi' }],
      ['POST', '/api/adapter/pin', { text: 'p' }],
      ['POST', '/api/adapter/submit', { invocation_id: 'x', nonce: 'y' }],
    ]) {
      const r = await httpJson(`${info.url}${p}`, { method: m, headers: mcpHeaders, body: b });
      assert.equal(r.statusCode, 403, `MCP ${m} ${p} must return 403 in Demo`);
      assert.equal(r.json?.errorCode, 'DEMO_OPERATION_DISABLED');
    }

    // /api/stop during Demo only stops Demo turn, NEVER trips real circuitBreaker or revokes real grant
    const stopRes = await httpJson(`${info.url}/api/stop`, { method: 'POST', headers: demoWriteHeaders, body: {} });
    assert.equal(stopRes.statusCode, 200);
    assert.equal(srv.circuitBreaker.getStatus('default').emergencyStopped, false);
    assert.equal(srv.grantManager.getAgentEffectiveLevel('api_real'), 'L1');
    assert.equal(realApiCalls, 0);
  } finally {
    await srv.close();
    cleanupFixture(root);
  }
});

test('D07: exiting Demo while a slow Demo reply is in-flight drops late write-backs from leaking into Real or next Demo', async () => {
  const root = makeFixture('demo-iso-d07-');
  const srv = buildIsolatedServer(root, { demoDelayMs: 180 });
  try {
    const info = await srv.start();
    const enter1 = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    const ctx1 = enter1.json.contextId;

    // Fire slow Demo chat (async, wait: false)
    const fire = await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      headers: { 'X-Warroom-Context': ctx1 },
      body: { sender: 'boss', topic: 'general', chatMode: 'autonomous', maxRounds: 2, content: 'LATE_DEMO_1_SENTINEL', wait: false },
    });
    assert.equal(fire.statusCode, 200);

    // Immediately exit Demo mid-generation
    await new Promise((r) => setTimeout(r, 40));
    const exit1 = await httpJson(`${info.url}/api/onboarding/demo/exit`, { method: 'POST', body: {} });
    assert.equal(exit1.statusCode, 200);

    // Wait longer than demoDelayMs to let any late callbacks settle
    await new Promise((r) => setTimeout(r, 260));

    const stReal = await httpJson(`${info.url}/api/state`);
    assert.equal(JSON.stringify(stReal.json).includes('LATE_DEMO_1_SENTINEL'), false);
    assert.deepEqual(stReal.json.messages, []);

    // Re-enter new Demo session -> must be completely fresh
    const enter2 = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(enter2.statusCode, 200);
    assert.notEqual(enter2.json.contextId, ctx1);
    const stDemo2 = await httpJson(`${info.url}/api/state`);
    assert.deepEqual(stDemo2.json.messages, []);
    assert.deepEqual(stDemo2.json.kernel.blackboard.pending_proposals, []);
  } finally {
    await srv.close();
    cleanupFixture(root);
  }
});

test('D08: stale X-Warroom-Context returns 409 CONTEXT_CHANGED across mode switches, Demo requires context header, and MCP long-poll unblocks cleanly', async () => {
  const root = makeFixture('demo-iso-d08-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'roster.json'),
    JSON.stringify({
      version: 1,
      members: [
        {
          id: 'pull_win',
          displayName: 'Pull Win',
          emoji: '🔌',
          role: 'Main',
          driver: 'antigravity',
          model: 'antigravity-mcp',
          maxGrantLevel: 'L3',
          enabled: true,
        },
      ],
    }),
    'utf8'
  );
  const srv = buildIsolatedServer(root);

  try {
    const info = await srv.start();
    const stReal1 = await httpJson(`${info.url}/api/state`);
    const realCtx1 = stReal1.json.runtime.contextId;
    assert.ok(realCtx1);

    // Start an MCP long-poll before entering Demo
    const { keyPath } = srv.controlAuth.rotateBootstrapKey('pull_win');
    const bKey = fs.readFileSync(keyPath, 'utf8').trim();
    const mcpOpen = await httpJson(`${info.url}/api/adapter/session/open`, {
      method: 'POST',
      body: { agent_id: 'pull_win', pid: process.pid, bootstrap_key: bKey },
    });
    const mcpHeaders = {
      Authorization: `Bearer ${mcpOpen.json.sessionToken}`,
      'X-Warroom-Session': mcpOpen.json.sessionId,
    };
    const longPollPromise = httpJson(`${info.url}/api/adapter/poll`, {
      method: 'POST',
      headers: mcpHeaders,
      body: { wait_ms: 15000 },
    });
    await new Promise((r) => setTimeout(r, 50));

    // Window A enters Demo
    const enter = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(enter.statusCode, 200);
    const demoCtx = enter.json.contextId;

    // Long-poll must unblock promptly with empty tasks
    const pollRes = await longPollPromise;
    assert.equal(pollRes.statusCode, 200);
    assert.deepEqual(pollRes.json.tasks, []);

    // Stale Window B (still holding realCtx1) tries to post -> 409 CONTEXT_CHANGED
    const staleWrite = await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      headers: { 'X-Warroom-Context': realCtx1 },
      body: { sender: 'boss', topic: 'general', content: 'stale from real window' },
    });
    assert.equal(staleWrite.statusCode, 409);
    assert.equal(staleWrite.json.errorCode, 'CONTEXT_CHANGED');

    // Demo write missing X-Warroom-Context header -> 409 CONTEXT_CHANGED
    const missingCtxWrite = await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'general', content: 'no header' },
    });
    assert.equal(missingCtxWrite.statusCode, 409);
    assert.equal(missingCtxWrite.json.errorCode, 'CONTEXT_CHANGED');

    // Stale pagination query with old context_id -> 409 CONTEXT_CHANGED
    const stalePage = await httpJson(`${info.url}/api/messages?topic=general&context_id=${encodeURIComponent(realCtx1)}`);
    assert.equal(stalePage.statusCode, 409);
    assert.equal(stalePage.json.errorCode, 'CONTEXT_CHANGED');

    // Exit Demo -> Window still holding demoCtx tries to post to Real -> 409 CONTEXT_CHANGED
    const exit = await httpJson(`${info.url}/api/onboarding/demo/exit`, { method: 'POST', body: {} });
    assert.equal(exit.statusCode, 200);
    const staleDemoToReal = await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      headers: { 'X-Warroom-Context': demoCtx },
      body: { sender: 'boss', topic: 'general', content: 'stale demo draft' },
    });
    assert.equal(staleDemoToReal.statusCode, 409);
    assert.equal(staleDemoToReal.json.errorCode, 'CONTEXT_CHANGED');
    assert.equal(srv.db.prepare('SELECT COUNT(1) AS cnt FROM messages').get().cnt, 0);
  } finally {
    await srv.close();
    cleanupFixture(root);
  }
});

test('D09: 0.1.7 untouched auto-roster survives Demo enter -> chat -> exit -> restart without resurrecting legacy 3 members', async () => {
  const root = makeFixture('demo-iso-d09-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const rawRoster = `${JSON.stringify(buildDefault017AutoRoster(), null, 2)}\n`;
  const rawRunners = `${JSON.stringify({
    dafeiyu: { enabled: false, command: 'dsh', argsTemplate: ['--profile', 'headless', '{{prompt}}'] },
    codex: { enabled: false, command: 'codex', argsTemplate: ['exec', '{{prompt}}'] },
  }, null, 2)}\n`;
  fs.writeFileSync(path.join(dataDir, 'roster.json'), rawRoster, 'utf8');
  fs.writeFileSync(path.join(dataDir, 'runners.json'), rawRunners, 'utf8');

  let srv1 = buildIsolatedServer(root);
  let srv2 = null;
  try {
    const info1 = await srv1.start();
    const st0 = await httpJson(`${info1.url}/api/state`);
    assert.equal(st0.json.onboarding.needsSetup, true);

    const enter = await httpJson(`${info1.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(enter.statusCode, 200);
    await httpJson(`${info1.url}/api/post`, {
      method: 'POST',
      headers: { 'X-Warroom-Context': enter.json.contextId },
      body: { sender: 'boss', topic: 'general', chatMode: 'autonomous', maxRounds: 2, content: '017 用户 Demo 体验', wait: true },
    });
    await httpJson(`${info1.url}/api/onboarding/demo/exit`, { method: 'POST', body: {} });

    const stAfter = await httpJson(`${info1.url}/api/state`);
    assert.equal(stAfter.json.onboarding.needsSetup, true);
    assert.deepEqual(stAfter.json.agents.map((a) => a.id), ['boss']);
    assert.equal(srv1.db.prepare('SELECT COUNT(1) AS cnt FROM messages').get().cnt, 0);

    await srv1.close();
    srv1 = null;

    // Restart and confirm untouched 0.1.7 state still yields needsSetup: true and files untouched
    srv2 = buildIsolatedServer(root);
    const info2 = await srv2.start();
    const stRestart = await httpJson(`${info2.url}/api/state`);
    assert.equal(stRestart.json.onboarding.needsSetup, true);
    assert.deepEqual(stRestart.json.agents.map((a) => a.id), ['boss']);
    assert.equal(fs.readFileSync(path.join(dataDir, 'roster.json'), 'utf8'), rawRoster);
    assert.equal(fs.readFileSync(path.join(dataDir, 'runners.json'), 'utf8'), rawRunners);
  } finally {
    if (srv1) await srv1.close();
    if (srv2) await srv2.close();
    cleanupFixture(root);
  }
});

test('D10: forced WARROOM_DEMO_MODE avoids touching real storage, manual driver=demo is not flagged isolated, and killed Demo child leaves zero residue', async () => {
  // Part A: Forced demo mode (options.demoMode: true) must NOT initialize real DB/roster/secrets/memory
  const forcedRoot = makeFixture('demo-iso-d10-forced-');
  const forcedDataDir = path.join(forcedRoot, 'data');
  const forcedSrv = buildIsolatedServer(forcedRoot, { demoMode: true });
  try {
    const info = await forcedSrv.start();
    const st = await httpJson(`${info.url}/api/state`);
    assert.equal(st.statusCode, 200);
    assert.equal(st.json.onboarding.demoMode, true);
    assert.equal(st.json.onboarding.forcedDemo, true);
    assert.equal(st.json.runtime.contextMode, 'demo');
    assert.equal(st.json.runtime.forcedDemo, true);

    const demoPost = await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      headers: { 'X-Warroom-Context': st.json.runtime.contextId },
      body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@planner forced demo test', wait: true },
    });
    assert.equal(demoPost.statusCode, 200);

    const exitForced = await httpJson(`${info.url}/api/onboarding/demo/exit`, { method: 'POST', body: {} });
    assert.equal(exitForced.statusCode, 409);
    assert.equal(exitForced.json.errorCode, 'FORCED_DEMO_MODE');

    assert.equal(fs.existsSync(path.join(forcedDataDir, 'warroom.db')), false, 'Forced demo must not create warroom.db');
    assert.equal(fs.existsSync(path.join(forcedDataDir, 'roster.json')), false, 'Forced demo must not create roster.json');
    assert.equal(fs.existsSync(path.join(forcedDataDir, 'secrets.local.json')), false, 'Forced demo must not create secrets.local.json');
    assert.deepEqual(listDirFilesRecursive(path.join(forcedRoot, 'memory')), [], 'Forced demo must not write memory/');
  } finally {
    await forcedSrv.close();
    cleanupFixture(forcedRoot);
  }

  // Part B: Manual roster member with driver='demo' must NOT mark whole studio as isolated Demo
  const manualRoot = makeFixture('demo-iso-d10-manual-');
  const manualData = path.join(manualRoot, 'data');
  fs.mkdirSync(manualData, { recursive: true });
  fs.writeFileSync(
    path.join(manualData, 'roster.json'),
    JSON.stringify({
      version: 1,
      members: [
        {
          id: 'sim_helper',
          displayName: 'Sim Helper',
          emoji: '🤖',
          role: 'Helper',
          driver: 'demo',
          model: 'demo-offline-v1',
          maxGrantLevel: 'L0',
          enabled: true,
        },
      ],
    }),
    'utf8'
  );
  const manualSrv = buildIsolatedServer(manualRoot);
  try {
    const info = await manualSrv.start();
    const st = await httpJson(`${info.url}/api/state`);
    assert.equal(st.json.onboarding.demoMode, false, 'Manual driver=demo member must not set onboarding.demoMode=true');
    assert.equal(st.json.runtime.contextMode, 'real');
  } finally {
    await manualSrv.close();
    cleanupFixture(manualRoot);
  }

  // Part C: Kill a child server running in WARROOM_DEMO_MODE=1 mid-session, then normal boot -> zero residue
  const crashRoot = makeFixture('demo-iso-d10-crash-');
  const crashData = path.join(crashRoot, 'data');
  fs.mkdirSync(crashData, { recursive: true });
  const child = spawn(
    process.execPath,
    [path.join(PROJECT_ROOT, 'server', 'web-bridge.mjs'), '--port', '0', '--host', '127.0.0.1', '--data-dir', crashData],
    {
      cwd: PROJECT_ROOT,
      env: { ...process.env, WARROOM_DEMO_MODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );
  let childUrl = '';
  try {
    childUrl = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('Child demo server start timeout')), 8000);
      child.stdout.on('data', (c) => {
        out += c.toString('utf8');
        const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Child exited early with ${code}`));
      });
    });

    const stChild = await httpJson(`${childUrl}/api/state`);
    assert.equal(stChild.json.onboarding.forcedDemo, true);
    await httpJson(`${childUrl}/api/post`, {
      method: 'POST',
      headers: { 'X-Warroom-Context': stChild.json.runtime.contextId },
      body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@planner CRASH_DEMO_SENTINEL', wait: true },
    });

    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('close', resolve));

    assert.equal(fs.existsSync(path.join(crashData, 'warroom.db')), false, 'Killed WARROOM_DEMO_MODE child must not leave warroom.db');

    const normalSrv = buildIsolatedServer(crashRoot);
    try {
      const nInfo = await normalSrv.start();
      const nSt = await httpJson(`${nInfo.url}/api/state`);
      assert.equal(nSt.json.onboarding.demoMode, false);
      assert.equal(nSt.json.onboarding.needsSetup, true);
      assert.deepEqual(nSt.json.messages, []);
    } finally {
      await normalSrv.close();
    }
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    cleanupFixture(crashRoot);
  }
});

test('D11: 10 Demo cycles close each database, release controllers and leave a single real responder', async (t) => {
  const root = makeFixture('demo-iso-d11-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'roster.json'),
    JSON.stringify({
      version: 1,
      members: [
        {
          id: 'steady_real',
          displayName: 'Steady Real',
          emoji: '🎯',
          role: 'Steady',
          driver: 'openai-compat',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'llama3',
          maxGrantLevel: 'L1',
          enabled: true,
        },
      ],
    }),
    'utf8'
  );

  const mountedDemoAdapters = [];
  const srv = buildIsolatedServer(root, {
    onBeforeMountDemoMember: ({ adapter }) => {
      mountedDemoAdapters.push(adapter);
    },
  });
  let realCalls = 0;
  const seenContexts = [];

  try {
    const info = await srv.start();
    const steady = srv.registry.get('steady_real');
    steady.invoke = async (ctx) => {
      realCalls += 1;
      seenContexts.push(JSON.stringify(ctx.recentMessages || []));
      return {
        ok: true,
        state: 'completed',
        model: 'llama3',
        parsed: { ok: true, decision: 'SPEAK', intent: 'reply', publicMessage: 'STEADY_OK' },
      };
    };

    const sqlBefore = snapshotSqlTables(srv.db);
    const initialState = srv.getFullState();
    // 正常模式可保留 MCP 待命适配器。比较进入前的实际基线，避免写死其身份。
    const initialRegistryIds = srv.registry.list().map((a) => a.agentId).sort();
    const close = t.mock.method(DatabaseSync.prototype, 'close');
    const filesBefore = listDirFilesRecursive(root);
    const seenDemoCtxIds = new Set();
    const seenRealCtxIds = new Set([initialState.runtime.contextId]);
    let lastExitedDemoCtxId = '';

    for (let i = 0; i < 10; i++) {
      const enter = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
      assert.equal(enter.statusCode, 200);
      assert.equal(seenDemoCtxIds.has(enter.json.contextId), false, 'Each Demo cycle must get a fresh contextId');
      seenDemoCtxIds.add(enter.json.contextId);
      lastExitedDemoCtxId = enter.json.contextId;

      const post = await httpJson(`${info.url}/api/post`, {
        method: 'POST',
        headers: { 'X-Warroom-Context': enter.json.contextId },
        body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: `@planner cycle-${i}`, wait: true },
      });
      assert.equal(post.statusCode, 200);

      const exit = await httpJson(`${info.url}/api/onboarding/demo/exit`, { method: 'POST', body: {} });
      assert.equal(exit.statusCode, 200);
      assert.equal(exit.json.demoMode, false);
      assert.equal(exit.json.alreadyReal, false);
      assert.equal(close.mock.callCount(), i + 1, 'Each Demo session must close its own database');
      const closed = close.mock.calls[i];
      assert.notEqual(closed.this, srv.db);
      assert.equal(closed.error, undefined);
      assert.equal(new Set(close.mock.calls.map((call) => call.this)).size, i + 1);

      assert.equal(mountedDemoAdapters.length, (i + 1) * 3, `Cycle ${i} must mount exactly 3 Demo adapters`);
      for (const ad of mountedDemoAdapters) {
        assert.equal(ad.activeControllers.size, 0, 'Exited Demo adapter must have zero surviving AbortControllers');
      }

      const postExitState = srv.getFullState();
      assert.equal(postExitState.runtime.contextMode, 'real');
      assert.equal(Boolean(postExitState.runtime.degradedReadOnly), false, 'Demo dispose must drain without entering degradedReadOnly');
      assert.equal(postExitState.onboarding.demoMode, false);
      assert.deepEqual(postExitState.inflight, []);
      assert.equal(seenRealCtxIds.has(postExitState.runtime.contextId), false, 'Each Demo exit must rotate real contextId');
      assert.equal(seenDemoCtxIds.has(postExitState.runtime.contextId), false);
      seenRealCtxIds.add(postExitState.runtime.contextId);

      assert.deepEqual(
        srv.registry.list().map((a) => a.agentId).sort(),
        initialRegistryIds,
        'Real adapter registry must not accumulate Demo adapters'
      );
      assert.deepEqual(
        srv.orchestrator.listAdapters().map((a) => a.agentId),
        ['steady_real'],
        'Real orchestrator must not accumulate Demo adapters'
      );
      assert.equal(srv.stateMachine.listInvocations({ activeOnly: true }).length, 0);
      assert.equal(srv.grantManager.hasActiveProcesses(), false);
      assert.deepEqual(srv.grantManager.listGrants({ activeOnly: true }), []);
      assert.deepEqual(srv.approvalGate.listCards(), []);
    }

    assert.equal(seenRealCtxIds.size, 11);
    assert.equal(realCalls, 0);
    assert.deepEqual(snapshotSqlTables(srv.db), sqlBefore);
    const auditPath = 'workspace/logs/audit.jsonl';
    assert.deepEqual(listDirFilesRecursive(root).filter(f => f !== auditPath), filesBefore.filter(f => f !== auditPath));
    const audit = fs.readFileSync(path.join(root, auditPath), 'utf8');
    assert.doesNotMatch(audit, /cycle-|\[Demo 离线演示\]/, 'Host audit must never contain Demo chat content');
    assert.match(audit, /onboarding_demo_exited/);

    const staleDemoPost = await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      headers: { 'X-Warroom-Context': lastExitedDemoCtxId },
      body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@steady_real stale demo ctx' },
    });
    assert.equal(staleDemoPost.statusCode, 409);
    assert.equal(staleDemoPost.json.errorCode, 'CONTEXT_CHANGED');

    const finalReal = await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@steady_real 最终验活', wait: true },
    });
    assert.equal(finalReal.statusCode, 200);
    assert.equal(realCalls, 1, 'Real member must respond exactly once after 10 Demo cycles');
    assert.equal(seenContexts[0].includes('cycle-'), false);
    assert.equal(seenContexts[0].includes('[Demo 离线演示]'), false);
  } finally {
    await srv.close();
    cleanupFixture(root);
  }
});
