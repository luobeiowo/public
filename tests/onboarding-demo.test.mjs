import { createFixtureDir, removeFixtureDir } from './temp-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createAdapterRegistry } from '../server/adapters/adapter-registry.mjs';
import { createDemoAdapter } from '../server/adapters/demo-adapter.mjs';
import { createBlackboardService } from '../server/core/memory/blackboard.mjs';
import { createChatHistoryService } from '../server/core/memory/chat-history.mjs';
import { createRoomOrchestrator } from '../server/core/orchestrator.mjs';
import { parseRoomOutput } from '../server/core/protocol.mjs';
import { createWarroomServer } from '../server/web-bridge.mjs';
import { initConfig } from '../scripts/init-config.mjs';

function makeTempDir(prefix) {
  return createFixtureDir(prefix);
}

function httpJson(url, { method = 'GET', headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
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
          resolve({ statusCode: res.statusCode, raw, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function createIsolatedServer(root, extra = {}) {
  return createWarroomServer({
    host: '127.0.0.1',
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    outputDir: path.join(root, 'output'),
    memoryDir: path.join(root, 'memory'),
    runtimeDir: path.join(root, 'runtime'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    secretsPath: path.join(root, 'secrets.local.json'),
    agentProfilesPath: path.join(root, 'agent-profiles.json'),
    roomProfilesPath: path.join(root, 'room-profiles.json'),
    workspaceConfigPath: path.join(root, 'workspace-config.json'),
    profilePath: path.join(root, 'profile.md'),
    customAgentsPath: path.join(root, 'custom-agents.json'),
    tunnelConfigPath: path.join(root, 'tunnel-config.json'),
    escapeHatchPath: path.join(root, 'escape-hatch.json'),
    rosterPath: path.join(root, 'roster.json'),
    auditPath: path.join(root, 'audit.jsonl'),
    permissionsPath: path.join(root, 'permissions.json'),
    demoDelayMs: 0,
    adapters: [],
    ...extra,
  });
}

test('DemoAdapter stays offline, locks maxGrantLevel to L0, emits valid <room_meta>, and converges autonomously', async () => {
  const registry = createAdapterRegistry();
  const planner = registry.create('demo', {
    agentId: 'planner',
    role: 'Architecture & task breakdown',
    maxGrantLevel: 'L3', // Must be forcibly clamped to L0
    delayMs: 0,
  });
  const reviewer = createDemoAdapter({
    agentId: 'reviewer',
    role: 'Code review',
    delayMs: 0,
  });

  assert.equal(planner.maxGrantLevel, 'L0');
  assert.equal(planner.capabilities.maxGrantLevel, 'L0');
  assert.equal(planner.capabilities.nativeExec, false);
  assert.equal(planner.capabilities.fileProxy, false);

  const health = await planner.healthCheck();
  assert.deepEqual(health, {
    ok: true,
    agentId: 'planner',
    mode: 'demo',
    offline: true,
    model: 'demo-offline-v1',
    maxGrantLevel: 'L0',
  });

  const r1 = await planner.invoke(
    { prompt: '拆分任务模块', mode: 'autonomous', round: 1, blackboard: { version: 0 } },
    { level: 'L0' }
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.offline, true);
  assert.equal(r1.parsed.ok, true);
  assert.equal(r1.parsed.decision, 'SPEAK');
  assert.match(r1.parsed.publicMessage, /\[Demo 离线演示\]/);
  assert.equal(r1.parsed.boardPatch?.base_version, 0);
  assert.equal(parseRoomOutput(r1.rawText).ok, true);

  const r2 = await planner.invoke({ prompt: '继续收敛', mode: 'autonomous', round: 2 }, { level: 'L0' });
  assert.equal(r2.ok, true);
  assert.equal(r2.parsed.decision, 'PASS');

  const root = makeTempDir('warroom-demo-orch-');
  try {
    const bb = createBlackboardService({ filePath: path.join(root, 'bb.json') });
    const chat = createChatHistoryService({ filePath: path.join(root, 'chat.json') });
    const orch = createRoomOrchestrator({
      adapters: { planner, reviewer },
      blackboard: bb,
      chatHistory: chat,
    });
    const turn = await orch.runAutonomousTurn({
      content: '请帮我规划并实现这个任务模块',
      sender: 'boss',
      topic: 'general',
      maxRounds: 3,
    });
    assert.equal(turn.ok, true);
    assert.ok(turn.roundsExecuted >= 1);
    assert.ok(typeof turn.convergenceReason === 'string' && turn.convergenceReason.length > 0);
    const agentMsgs = chat.getRollingWindow({ limit: 20 }).messages.filter((m) => m.sender !== 'boss');
    assert.ok(agentMsgs.length >= 1);
    assert.ok(agentMsgs.every((m) => String(m.content || '').includes('[Demo 离线演示]')));
  } finally {
    removeFixtureDir(root);
  }
});

test('initConfig initializes templates idempotently in isolated directory without overwriting existing files', () => {
  const root = makeTempDir('warroom-init-cfg-');
  try {
    const cfgDir = path.join(root, 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'secrets.example.json'), '{"deepseekApiKey":"YOUR_KEY"}\n', 'utf8');
    fs.writeFileSync(path.join(cfgDir, 'escape-hatch.example.json'), '{"mode":"auto"}\n', 'utf8');
    fs.writeFileSync(path.join(cfgDir, 'roster.example.json'), '{"version":1,"members":[{"id":"planner"}]}\n', 'utf8');

    const first = initConfig({ projectRoot: root, platform: 'win32' });
    assert.equal(first.ok, true);
    assert.equal(fs.existsSync(path.join(root, 'data', 'secrets.local.json')), true);
    assert.equal(fs.existsSync(path.join(root, 'data', 'escape-hatch.json')), true);
    assert.equal(fs.existsSync(path.join(root, 'data', 'roster.json')), false);

    // Customize existing secrets file to verify idempotency
    const customMarker = '{"deepseekApiKey":"CUSTOM_PRESERVED_VALUE"}\n';
    fs.writeFileSync(path.join(root, 'data', 'secrets.local.json'), customMarker, 'utf8');

    const second = initConfig({ projectRoot: root, withDemoRoster: true, platform: 'win32' });
    assert.equal(second.results.find((r) => r.target === 'data/secrets.local.json')?.status, 'skipped');
    assert.equal(second.results.find((r) => r.target === 'data/escape-hatch.json')?.status, 'skipped');
    assert.equal(second.results.find((r) => r.target === 'data/roster.json')?.status, 'created');
    assert.equal(fs.readFileSync(path.join(root, 'data', 'secrets.local.json'), 'utf8'), customMarker);
  } finally {
    removeFixtureDir(root);
  }
});

test('onboarding status and POST /api/onboarding/demo protect auth, prevent overwrite, and hide banner once configured', async () => {
  const emptyRoot = makeTempDir('warroom-onboard-empty-');
  const configuredRoot = makeTempDir('warroom-onboard-cfg-');
  const configuredNoCodexRoot = makeTempDir('warroom-onboard-cfg-nocodex-');
  const emptySrv = createIsolatedServer(emptyRoot, { isCodexAvailable: false });
  fs.writeFileSync(
    path.join(configuredRoot, 'secrets.local.json'),
    JSON.stringify({ deepseekApiKey: 'configured-test-value-not-placeholder' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(configuredNoCodexRoot, 'secrets.local.json'),
    JSON.stringify({ deepseekApiKey: 'configured-test-value-not-placeholder' }),
    'utf8'
  );
  // 密钥不再推断成员，显式提供一份真实的旧 Codex 档案来验证 CLI 可用性。
  for (const dir of [configuredRoot, configuredNoCodexRoot]) {
    fs.writeFileSync(path.join(dir, 'agent-profiles.json'), JSON.stringify({ codex: { displayName: '旧版开发成员' } }));
  }
  const configuredSrv = createIsolatedServer(configuredRoot, { isCodexAvailable: true });
  const configuredNoCodexSrv = createIsolatedServer(configuredNoCodexRoot, { isCodexAvailable: false });

  try {
    await emptySrv.start();
    const emptyBase = `http://127.0.0.1:${emptySrv.server.address().port}`;

    // Fresh empty environment -> needsSetup: true
    const s1 = await httpJson(`${emptyBase}/api/state`);
    assert.equal(s1.statusCode, 200);
    assert.deepEqual(s1.json.onboarding, {
      needsSetup: true,
      hasSecretsFile: false,
      hasAnyApiKey: false,
      hasRoster: false,
      demoMode: false,
      forcedDemo: false,
      statusMode: 'needs_setup',
      hasUsableMember: false,
      usableMemberIds: [],
      configIssue: false,
      missingConfigMembers: [],
    });

    // Placeholder-only secrets still count as unconfigured
    fs.writeFileSync(
      path.join(emptyRoot, 'secrets.local.json'),
      JSON.stringify({ deepseekApiKey: 'YOUR_API_KEY_HERE' }),
      'utf8'
    );
    const sPlaceholder = await httpJson(`${emptyBase}/api/state`);
    assert.equal(sPlaceholder.json.onboarding.hasSecretsFile, true);
    assert.equal(sPlaceholder.json.onboarding.hasAnyApiKey, false);
    assert.equal(sPlaceholder.json.onboarding.needsSetup, true);

    // MCP session token rejected
    const forbidden = await httpJson(`${emptyBase}/api/onboarding/demo`, {
      method: 'POST',
      headers: { 'X-Warroom-Session': 'sess_forbidden' },
      body: {},
    });
    assert.equal(forbidden.statusCode, 403);

    // Human activates offline Demo team
    const enabled = await httpJson(`${emptyBase}/api/onboarding/demo`, {
      method: 'POST',
      body: {},
    });
    assert.equal(enabled.statusCode, 200);
    assert.equal(enabled.json.demoMode, true);
    assert.ok(typeof enabled.json.contextId === 'string' && enabled.json.contextId.startsWith('demo_'));
    assert.equal(enabled.json.members.length, 3);
    assert.ok(enabled.json.members.every((m) => m.driver === 'demo' && m.maxGrantLevel === 'L0'));
    assert.equal(enabled.json.onboarding.needsSetup, false);
    assert.equal(enabled.json.onboarding.demoMode, true);

    // Re-calling on isolated Demo view is non-destructive and leaves disk roster.json empty
    const reEnter = await httpJson(`${emptyBase}/api/onboarding/demo`, {
      method: 'POST',
      body: {},
    });
    assert.equal(reEnter.statusCode, 200);
    assert.equal(reEnter.json.demoMode, true);
    const diskRosterWhileDemo = JSON.parse(fs.readFileSync(path.join(emptyRoot, 'roster.json'), 'utf8'));
    assert.deepEqual(diskRosterWhileDemo.members, []);

    // Exiting Demo returns empty environment back to needsSetup: true
    const exited = await httpJson(`${emptyBase}/api/onboarding/demo/exit`, {
      method: 'POST',
      body: {},
    });
    assert.equal(exited.statusCode, 200);
    assert.equal(exited.json.demoMode, false);
    assert.equal(exited.json.onboarding.needsSetup, true);

    // Configured environment with Codex CLI available -> ready
    await configuredSrv.start();
    const cfgBase = `http://127.0.0.1:${configuredSrv.server.address().port}`;
    const sCfg = await httpJson(`${cfgBase}/api/state`);
    assert.equal(sCfg.statusCode, 200);
    assert.equal(sCfg.json.onboarding.hasAnyApiKey, true);
    assert.equal(sCfg.json.onboarding.needsSetup, false);
    assert.equal(sCfg.json.onboarding.demoMode, false);
    assert.equal(sCfg.json.onboarding.statusMode, 'ready');
    assert.equal(sCfg.json.onboarding.configIssue, false);
    assert.deepEqual(sCfg.json.onboarding.missingConfigMembers, []);

    // Configured environment without Codex CLI -> flags codex as config_issue
    await configuredNoCodexSrv.start();
    const cfgNoCodexBase = `http://127.0.0.1:${configuredNoCodexSrv.server.address().port}`;
    const sCfgNoCodex = await httpJson(`${cfgNoCodexBase}/api/state`);
    assert.equal(sCfgNoCodex.statusCode, 200);
    assert.equal(sCfgNoCodex.json.onboarding.hasAnyApiKey, true);
    assert.equal(sCfgNoCodex.json.onboarding.needsSetup, false);
    assert.equal(sCfgNoCodex.json.onboarding.demoMode, false);
    assert.equal(sCfgNoCodex.json.onboarding.statusMode, 'config_issue');
    assert.equal(sCfgNoCodex.json.onboarding.configIssue, true);
    assert.ok(
      sCfgNoCodex.json.onboarding.missingConfigMembers.some((m) => m.id === 'codex'),
      'expected missingConfigMembers to report codex when Codex CLI is unavailable'
    );
  } finally {
    await emptySrv.close();
    await configuredSrv.close();
    await configuredNoCodexSrv.close();
    removeFixtureDir(emptyRoot);
    removeFixtureDir(configuredRoot);
    removeFixtureDir(configuredNoCodexRoot);
  }
});

test('fresh empty dataDir without adapters option keeps roster empty and allows one-click Demo', async () => {
  const dataDir = makeTempDir('warroom-onboard-portable-');
  const srv = createWarroomServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    isCodexAvailable: false,
    demoDelayMs: 0,
  });

  try {
    await srv.start();
    const base = `http://127.0.0.1:${srv.server.address().port}`;

    // Verify roster.json was NOT falsely pre-seeded with hakimi/codex/dafeiyu
    const rosterDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'roster.json'), 'utf8'));
    assert.deepEqual(rosterDisk.members, []);

    const st = await httpJson(`${base}/api/state`);
    assert.equal(st.statusCode, 200);
    assert.equal(st.json.onboarding.needsSetup, true);
    assert.equal(st.json.onboarding.hasRoster, false);
    assert.equal(st.json.onboarding.configIssue, false);
    assert.equal(st.json.onboarding.statusMode, 'needs_setup');

    const demo = await httpJson(`${base}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(demo.statusCode, 200);
    assert.equal(demo.json.onboarding.needsSetup, false);
    assert.equal(demo.json.onboarding.demoMode, true);
    assert.equal(demo.json.onboarding.statusMode, 'ready');
    assert.equal(demo.json.onboarding.hasUsableMember, true);
  } finally {
    await srv.close();
    removeFixtureDir(dataDir);
  }
});

test('onboarding distinguishes keyless local members (ready) from remote members missing API keys (config_issue)', async () => {
  const localRoot = makeTempDir('warroom-onboard-local-');
  fs.writeFileSync(
    path.join(localRoot, 'roster.json'),
    JSON.stringify({
      version: 1,
      members: [
        {
          id: 'ollama',
          displayName: 'Local Ollama',
          driver: 'openai-compat',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'llama3',
          enabled: true,
        },
        {
          id: 'localcli',
          displayName: 'Local CLI',
          driver: 'generic-cli',
          command: 'node',
          args: ['-v'],
          enabled: true,
        },
      ],
    }),
    'utf8'
  );
  const localSrv = createIsolatedServer(localRoot, { isCodexAvailable: false });

  const mixedRoot = makeTempDir('warroom-onboard-mixed-');
  fs.writeFileSync(
    path.join(mixedRoot, 'roster.json'),
    JSON.stringify({
      version: 1,
      members: [
        {
          id: 'ollama',
          displayName: 'Local Ollama',
          driver: 'openai-compat',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'llama3',
          enabled: true,
        },
        {
          id: 'remote_llm',
          displayName: 'Remote LLM',
          driver: 'openai-compat',
          baseUrl: 'https://api.example.com/v1',
          model: 'gpt-4o-mini',
          enabled: true,
        },
        {
          id: 'dafeiyu',
          displayName: 'DeepSeek Member',
          driver: 'deepseek',
          model: 'deepseek-chat',
          enabled: true,
        },
      ],
    }),
    'utf8'
  );
  const mixedSrv = createIsolatedServer(mixedRoot, { isCodexAvailable: false });

  try {
    await localSrv.start();
    const localBase = `http://127.0.0.1:${localSrv.server.address().port}`;
    const sLocal = await httpJson(`${localBase}/api/state`);
    assert.equal(sLocal.statusCode, 200);
    assert.equal(sLocal.json.onboarding.hasAnyApiKey, false);
    assert.equal(sLocal.json.onboarding.needsSetup, false);
    assert.equal(sLocal.json.onboarding.configIssue, false);
    assert.equal(sLocal.json.onboarding.hasUsableMember, true);
    assert.equal(sLocal.json.onboarding.statusMode, 'ready');
    assert.deepEqual(sLocal.json.onboarding.missingConfigMembers, []);
    assert.deepEqual(sLocal.json.onboarding.usableMemberIds, ['ollama', 'localcli']);

    await mixedSrv.start();
    const mixedBase = `http://127.0.0.1:${mixedSrv.server.address().port}`;
    const sMixed = await httpJson(`${mixedBase}/api/state`);
    assert.equal(sMixed.statusCode, 200);
    assert.equal(sMixed.json.onboarding.needsSetup, false);
    assert.equal(sMixed.json.onboarding.configIssue, true);
    assert.equal(sMixed.json.onboarding.statusMode, 'config_issue');
    assert.equal(sMixed.json.onboarding.hasUsableMember, true);
    assert.deepEqual(sMixed.json.onboarding.usableMemberIds, ['ollama']);
    assert.deepEqual(
      sMixed.json.onboarding.missingConfigMembers.map((m) => ({ id: m.id, reason: m.reason })),
      [
        { id: 'remote_llm', reason: 'missing_api_key' },
        { id: 'dafeiyu', reason: 'missing_api_key' },
      ]
    );

    // Supply valid keys -> configIssue clears back to ready
    fs.writeFileSync(
      path.join(mixedRoot, 'secrets.local.json'),
      JSON.stringify({
        deepseekApiKey: 'valid-deepseek-test-key',
        customAgentKeys: { remote_llm: 'valid-remote-test-key' },
      }),
      'utf8'
    );
    const sFixed = await httpJson(`${mixedBase}/api/state`);
    assert.equal(sFixed.json.onboarding.configIssue, false);
    assert.equal(sFixed.json.onboarding.statusMode, 'ready');
    assert.deepEqual(sFixed.json.onboarding.missingConfigMembers, []);
    assert.deepEqual(sFixed.json.onboarding.usableMemberIds, ['ollama', 'remote_llm', 'dafeiyu']);
  } finally {
    await localSrv.close();
    await mixedSrv.close();
    removeFixtureDir(localRoot);
    removeFixtureDir(mixedRoot);
  }
});
