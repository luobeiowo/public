import { createFixtureDir, removeFixtureDir } from './temp-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DEFAULT_AGENT_PROFILES } from '../server/config/index.mjs';
import { ensureDataFiles } from '../server/db.mjs';
import { createWarroomServer } from '../server/web-bridge.mjs';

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

const DEFAULT_017_RUNNERS = {
  dafeiyu: {
    enabled: false,
    command: 'dsh',
    argsTemplate: ['--profile', 'headless', '{{prompt}}'],
    note: '大肥鱼 DSH Headless 唤醒模板。如需自动后台拉起，请配置 DSH_CLI_PATH（或填写真实 CLI 路径）并将 enabled 改为 true。',
  },
  codex: {
    enabled: false,
    command: 'codex',
    argsTemplate: ['exec', '{{prompt}}'],
    note: 'Codex CLI Headless 模板（如本机已安装独立 codex CLI 可启用）。',
  },
};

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

test('0.1.7 inactive roster stays inactive after a key-only save and restart, without hiding preconfigured teams', async () => {
  const root = makeTempDir('warroom-017-key-only-');
  const raw = JSON.stringify(buildDefault017AutoRoster());
  const key = { deepseekApiKey: 'test-only-deepseek-017' };
  const start = (dataDir) => createWarroomServer({ host: '127.0.0.1', port: 0, dataDir, workspaceRoot: root, isCodexAvailable: false });
  let srv;
  try {
    const file = path.join(root, 'roster.json');
    fs.writeFileSync(file, raw);
    srv = start(root);
    const { url } = await srv.start();
    assert.equal(srv.getFullState().onboarding.needsSetup, true);
    assert.equal((await httpJson(url + '/api/settings', { method: 'POST', body: key })).statusCode, 200);
    const check = async (base) => {
      const state = srv.getFullState();
      assert.equal(state.onboarding.hasAnyApiKey, true);
      assert.equal(state.onboarding.needsSetup, true);
      assert.deepEqual(state.agents.map(a => a.id), ['boss']);
      assert.deepEqual(state.roster, []);
      assert.deepEqual((await httpJson(base + '/api/roster')).json.roster, []);
      assert.equal(fs.readFileSync(file, 'utf8'), raw);
    };
    await check(url);
    await srv.close();
    srv = start(root);
    const next = await srv.start();
    await check(next.url);
    const add = await httpJson(next.url + '/api/roster', {
      method: 'POST', body: { id: 'codex', displayName: '自己添加的成员', driver: 'codex' },
    });
    assert.ok([200, 201].includes(add.statusCode), add.raw);
    assert.deepEqual(srv.getFullState().roster.map(m => m.id), ['codex']);
    await srv.close();
    const configured = path.join(root, 'configured');
    fs.mkdirSync(configured);
    fs.writeFileSync(path.join(configured, 'roster.json'), raw);
    fs.writeFileSync(path.join(configured, 'secrets.local.json'), JSON.stringify(key));
    srv = start(configured);
    await srv.start();
    assert.equal(srv.getFullState().roster.length, 3);
    assert.equal(srv.getFullState().onboarding.needsSetup, false);
  } finally {
    await srv?.close();
    removeFixtureDir(root);
  }
});

test('0.1.8 Step 2A: cold-start on default db path does not write runners.json, keeps needsSetup: true, and exposes no phantom sidebar agents', async () => {
  const dataDir = makeTempDir('warroom-018-coldstart-');
  const dbPath = path.join(dataDir, 'warroom.db');
  const runnersPath = path.join(dataDir, 'runners.json');

  // Even when hitting the defaultDbPath branch, ensureDataFiles must NOT write runners.json
  ensureDataFiles(dbPath, { defaultDbPath: dbPath, runnersPath });
  assert.equal(fs.existsSync(runnersPath), false, 'ensureDataFiles must not auto-generate runners.json');

  const srv = createWarroomServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    isCodexAvailable: false,
    demoDelayMs: 0,
  });

  try {
    const info = await srv.start();
    assert.equal(fs.existsSync(runnersPath), false, 'openWarroomDb must not auto-generate runners.json');

    const rosterDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'roster.json'), 'utf8'));
    assert.deepEqual(rosterDisk.members, []);

    const st = await httpJson(`${info.url}/api/state`);
    assert.equal(st.statusCode, 200);
    assert.equal(st.json.onboarding.needsSetup, true);
    assert.equal(st.json.onboarding.statusMode, 'needs_setup');
    // Left sidebar must only receive boss (zero unconfigured legacy agents)
    assert.deepEqual(
      st.json.agents.map((a) => a.id),
      ['boss']
    );
    assert.deepEqual(st.json.kernel.adapterRoster, []);
  } finally {
    await srv.close();
    removeFixtureDir(dataDir);
  }
});

test('0.1.8 Step 2B: 0.1.7 auto-generated untouched roster + inert runners.json presents needsSetup without deleting files, while real user configs remain idempotent', async () => {
  // Case 1: Untouched 0.1.7 auto-migrated directory (default roster.json + inert runners.json, no keys, no messages)
  const dir017 = makeTempDir('warroom-018-from017-empty-');
  const rawRunners = `${JSON.stringify(DEFAULT_017_RUNNERS, null, 2)}\n`;
  const rawRoster = `${JSON.stringify(buildDefault017AutoRoster(), null, 2)}\n`;
  fs.writeFileSync(path.join(dir017, 'runners.json'), rawRunners, 'utf8');
  fs.writeFileSync(path.join(dir017, 'roster.json'), rawRoster, 'utf8');

  const srv017 = createWarroomServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: dir017,
    isCodexAvailable: false,
  });

  // Case 2: 0.1.7 directory where user actually configured a real API key / custom member / chat history
  const dirReal = makeTempDir('warroom-018-from017-real-');
  fs.writeFileSync(path.join(dirReal, 'runners.json'), rawRunners, 'utf8');
  const customRoster = buildDefault017AutoRoster();
  customRoster.members.push({
    id: 'local_ollama',
    displayName: 'Local Ollama',
    emoji: '🦙',
    role: '本地推理',
    persona: '',
    aliases: [],
    driver: 'openai-compat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5',
    maxGrantLevel: 'L1',
    enabled: true,
    autoJoinAutonomous: true,
    autoReadInWorkMode: false,
    avatarUrl: '',
  });
  fs.writeFileSync(path.join(dirReal, 'roster.json'), JSON.stringify(customRoster, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(dirReal, 'secrets.local.json'),
    JSON.stringify({ deepseekApiKey: 'real-user-deepseek-key-018' }),
    'utf8'
  );

  let srvReal1 = null;
  let srvReal2 = null;
  try {
    const info017 = await srv017.start();
    const st017 = await httpJson(`${info017.url}/api/state`);
    assert.equal(st017.statusCode, 200);
    assert.equal(st017.json.onboarding.needsSetup, true);
    assert.equal(st017.json.onboarding.statusMode, 'needs_setup');
    assert.equal(st017.json.onboarding.configIssue, false);
    assert.deepEqual(
      st017.json.agents.map((a) => a.id),
      ['boss']
    );
    // Must NEVER delete or silently rewrite user files on disk
    assert.equal(fs.readFileSync(path.join(dir017, 'runners.json'), 'utf8'), rawRunners);
    assert.equal(fs.readFileSync(path.join(dir017, 'roster.json'), 'utf8'), rawRoster);

    // Real user config preserved across repeated restarts idempotently
    srvReal1 = createWarroomServer({ host: '127.0.0.1', port: 0, dataDir: dirReal, isCodexAvailable: true });
    const infoReal1 = await srvReal1.start();
    const stReal1 = await httpJson(`${infoReal1.url}/api/state`);
    assert.equal(stReal1.json.onboarding.needsSetup, false);
    const ids1 = stReal1.json.roster.map((m) => m.id).sort();
    assert.deepEqual(ids1, ['codex', 'dafeiyu', 'hakimi', 'local_ollama']);
    await srvReal1.close();
    srvReal1 = null;

    srvReal2 = createWarroomServer({ host: '127.0.0.1', port: 0, dataDir: dirReal, isCodexAvailable: true });
    const infoReal2 = await srvReal2.start();
    const stReal2 = await httpJson(`${infoReal2.url}/api/state`);
    assert.equal(stReal2.json.onboarding.needsSetup, false);
    assert.deepEqual(stReal2.json.roster.map((m) => m.id).sort(), ids1);
    assert.ok(stReal2.json.agents.some((a) => a.id === 'local_ollama'));

    // Also verify: 0.1.7 default roster + zero keys, BUT existing real chat message in SQLite -> preserved (needsSetup: false)
    srv017.db
      .prepare('INSERT INTO messages (seq_id, topic, sender, content, mentions_json, created_at) VALUES (1, ?, ?, ?, ?, ?)')
      .run('general', 'hakimi', '历史真实消息记录', '[]', new Date().toISOString());
    const stWithHistory = await httpJson(`${info017.url}/api/state`);
    assert.equal(stWithHistory.json.onboarding.needsSetup, false, 'existing chat history must prevent first-run reset');
  } finally {
    await srv017.close();
    if (srvReal1) await srvReal1.close();
    if (srvReal2) await srvReal2.close();
    removeFixtureDir(dir017);
    removeFixtureDir(dirReal);
  }
});

test('0.1.8 Step 3: isolated Demo environment freezes real agents, preserves roster.json unchanged, shows 3/3 online, rolls back atomically on mount error, and restores cleanly on exit', async () => {
  // Part A: Enter Demo with existing real members -> real members frozen, roster.json untouched, 3/3 online, exit restores real members
  const realDir = makeTempDir('warroom-018-demo-real-');
  let realMemberInvocations = 0;
  const initialRoster = {
    version: 1,
    members: [
      {
        id: 'local_ollama',
        displayName: 'Local Ollama',
        emoji: '🦙',
        role: '本地主力',
        persona: '',
        aliases: ['羊驼'],
        driver: 'openai-compat',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5',
        maxGrantLevel: 'L1',
        enabled: true,
        autoJoinAutonomous: true,
        autoReadInWorkMode: false,
        avatarUrl: '',
      },
      {
        id: 'dafeiyu',
        displayName: '大肥鱼',
        emoji: '🐟',
        role: '深度审查',
        persona: '',
        aliases: [],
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
  const rawRosterBefore = `${JSON.stringify(initialRoster, null, 2)}\n`;
  fs.writeFileSync(path.join(realDir, 'roster.json'), rawRosterBefore, 'utf8');
  fs.writeFileSync(
    path.join(realDir, 'secrets.local.json'),
    JSON.stringify({ deepseekApiKey: 'real-deepseek-secret-keep-safe' }),
    'utf8'
  );

  let shouldFailDemoMount = false;
  let demoCreateCount = 0;
  const srv = createWarroomServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: realDir,
    isCodexAvailable: false,
    demoDelayMs: 0,
    onBeforeMountDemoMember: ({ index, member }) => {
      demoCreateCount += 1;
      if (shouldFailDemoMount && (index === 1 || member.id === 'coder')) {
        throw new Error('SIMULATED_DEMO_MOUNT_FAILURE');
      }
    },
  });

  // Part B: Empty environment entering Demo and exiting returns to needsSetup: true
  const emptyDir = makeTempDir('warroom-018-demo-empty-');
  const emptySrv = createWarroomServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: emptyDir,
    isCodexAvailable: false,
    demoDelayMs: 0,
  });

  try {
    const info = await srv.start();
    const realAdapter = srv.registry.get('local_ollama');
    assert.ok(realAdapter, 'real local_ollama adapter should be registered initially');
    realAdapter.invoke = async () => {
      realMemberInvocations += 1;
      return {
        ok: true,
        state: 'completed',
        model: 'qwen2.5',
        parsed: { ok: true, decision: 'SPEAK', publicMessage: '真实成员发言' },
      };
    };

    // Issue a temporary L1 grant on real member to verify Demo preserves real grants untouched while Demo itself stays L0
    const grantRes = srv.grantManager.issueGrant({
      agentId: 'local_ollama',
      level: 'L1',
      ttlMs: 60000,
      executionMode: 'file_proxy',
      actorType: 'human',
      actorId: 'boss',
    });
    assert.equal(grantRes.ok, true);

    // 1. Mid-mount failure must atomically roll back (zero 3/5 hybrid state!)
    shouldFailDemoMount = true;
    const failedDemo = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(failedDemo.statusCode, 500);
    assert.ok(demoCreateCount >= 2);

    const stAfterRollback = await httpJson(`${info.url}/api/state`);
    assert.equal(stAfterRollback.json.onboarding.demoMode, false);
    const rollbackAdapterIds = stAfterRollback.json.kernel.adapterRoster.map((r) => r.agentId).sort();
    assert.deepEqual(rollbackAdapterIds, ['dafeiyu', 'local_ollama']);

    // 2. Normal Demo entry freezes real agents, shows strictly 3/3 online, leaves roster.json & real L1 grant untouched
    shouldFailDemoMount = false;
    const enterRes = await httpJson(`${info.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(enterRes.statusCode, 200);
    assert.equal(enterRes.json.demoMode, true);
    assert.ok(enterRes.json.contextId, 'enterDemoMode must return contextId');

    // Disk roster.json must remain byte-for-byte identical!
    assert.equal(fs.readFileSync(path.join(realDir, 'roster.json'), 'utf8'), rawRosterBefore);

    // Real L1 grant must remain preserved (Demo runs in isolated L0 runtime without revoking real grants)
    assert.equal(srv.grantManager.getAgentEffectiveLevel('local_ollama'), 'L1');

    const stDemo = await httpJson(`${info.url}/api/state`);
    assert.equal(stDemo.json.onboarding.demoMode, true);
    assert.deepEqual(stDemo.json.kernel.grants, []);
    assert.equal(stDemo.json.kernel.adapterRoster.length, 3);
    assert.equal(stDemo.json.kernel.adapterRoster.filter((r) => r.online).length, 3);
    assert.ok(stDemo.json.kernel.adapterRoster.every((r) => r.level === 'L0'));
    assert.deepEqual(
      stDemo.json.kernel.adapterRoster.map((r) => r.agentId).sort(),
      ['coder', 'planner', 'reviewer']
    );
    assert.deepEqual(
      stDemo.json.agents.filter((a) => a.id !== 'boss').map((a) => a.id).sort(),
      ['coder', 'planner', 'reviewer']
    );

    // Autonomous & @real_member chat during Demo must NEVER invoke frozen real member
    const demoPost = await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      headers: { 'X-Warroom-Context': enterRes.json.contextId },
      body: { sender: 'boss', topic: 'general', chatMode: 'autonomous', maxRounds: 1, content: '@local_ollama @planner 测试隔离', wait: true },
    });
    assert.equal(demoPost.statusCode, 200);
    assert.equal(realMemberInvocations, 0, 'frozen real member must never be scheduled during Demo mode');

    // 3. Exit Demo -> unmounts 3 Demo members and losslessly restores real roster members
    const exitRes = await httpJson(`${info.url}/api/onboarding/demo/exit`, { method: 'POST', body: {} });
    assert.equal(exitRes.statusCode, 200);
    assert.equal(exitRes.json.demoMode, false);

    const stRestored = await httpJson(`${info.url}/api/state`);
    assert.equal(stRestored.json.onboarding.demoMode, false);
    assert.equal(stRestored.json.onboarding.needsSetup, false);
    assert.deepEqual(
      stRestored.json.kernel.adapterRoster.map((r) => r.agentId).sort(),
      ['dafeiyu', 'local_ollama']
    );
    assert.deepEqual(
      stRestored.json.agents.filter((a) => a.id !== 'boss').map((a) => a.id).sort(),
      ['dafeiyu', 'local_ollama']
    );
    assert.equal(fs.readFileSync(path.join(realDir, 'roster.json'), 'utf8'), rawRosterBefore);

    // 4. Empty environment: enter Demo -> 3/3 -> exit Demo -> returns cleanly to needsSetup: true
    const emptyInfo = await emptySrv.start();
    const enterEmpty = await httpJson(`${emptyInfo.url}/api/onboarding/demo`, { method: 'POST', body: {} });
    assert.equal(enterEmpty.statusCode, 200);
    const exitEmpty = await httpJson(`${emptyInfo.url}/api/onboarding/demo/exit`, { method: 'POST', body: {} });
    assert.equal(exitEmpty.statusCode, 200);
    assert.equal(exitEmpty.json.onboarding.needsSetup, true);
    const stEmptyAfter = await httpJson(`${emptyInfo.url}/api/state`);
    assert.equal(stEmptyAfter.json.onboarding.needsSetup, true);
    assert.deepEqual(stEmptyAfter.json.kernel.adapterRoster, []);
    assert.deepEqual(
      stEmptyAfter.json.agents.map((a) => a.id),
      ['boss']
    );
  } finally {
    await srv.close();
    await emptySrv.close();
    removeFixtureDir(realDir);
    removeFixtureDir(emptyDir);
  }
});

test('0.1.8 Step 4: unified member availability evaluator distinguishes offline (unconfigured), unverified (configured), online (probed/called), and offline+reason on probe failure', async () => {
  const dataDir = makeTempDir('warroom-018-availability-');
  fs.writeFileSync(
    path.join(dataDir, 'roster.json'),
    JSON.stringify({
      version: 1,
      members: [
        {
          id: 'codex',
          displayName: 'Codex++',
          emoji: '🤖',
          role: '编码',
          persona: '',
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
          displayName: '大肥鱼',
          emoji: '🐟',
          role: '审查',
          persona: '',
          aliases: [],
          driver: 'deepseek',
          model: 'deepseek-chat',
          maxGrantLevel: 'L2',
          enabled: true,
          autoJoinAutonomous: true,
          autoReadInWorkMode: false,
          avatarUrl: '',
        },
      ],
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dataDir, 'secrets.local.json'),
    JSON.stringify({ deepseekApiKey: 'valid-non-placeholder-key' }),
    'utf8'
  );

  let codexAvailable = false;
  const srv = createWarroomServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    isCodexAvailable: () => codexAvailable,
  });

  try {
    const info = await srv.start();

    // 1. Initial state:
    // - codex lacks CLI -> configured: false, availabilityStatus: 'offline', online: false, unavailableReason: 'missing_local_cli'
    // - dafeiyu has non-placeholder key but never tested/called -> configured: true, availabilityStatus: 'unverified', online: false
    const st1 = await httpJson(`${info.url}/api/state`);
    const codex1 = st1.json.kernel.adapterRoster.find((r) => r.agentId === 'codex');
    const dafeiyu1 = st1.json.kernel.adapterRoster.find((r) => r.agentId === 'dafeiyu');
    assert.ok(codex1);
    assert.equal(codex1.registered, true);
    assert.equal(codex1.configured, false);
    assert.equal(codex1.availabilityStatus, 'offline');
    assert.equal(codex1.online, false);
    assert.equal(codex1.unavailableReason, 'missing_local_cli');

    assert.ok(dafeiyu1);
    assert.equal(dafeiyu1.registered, true);
    assert.equal(dafeiyu1.configured, true);
    assert.equal(dafeiyu1.availabilityStatus, 'unverified');
    assert.equal(dafeiyu1.online, false);

    // 2. Codex CLI becomes available -> codex transitions to configured: true, availabilityStatus: 'unverified' (still NOT green online!)
    codexAvailable = true;
    const st2 = await httpJson(`${info.url}/api/state`);
    const codex2 = st2.json.kernel.adapterRoster.find((r) => r.agentId === 'codex');
    assert.equal(codex2.configured, true);
    assert.equal(codex2.availabilityStatus, 'unverified');
    assert.equal(codex2.online, false);

    // 3. Test probe failure on dafeiyu -> transitions to availabilityStatus: 'offline' + unavailableReason
    const dfAdapter = srv.registry.get('dafeiyu');
    dfAdapter.invoke = async () => ({
      ok: false,
      state: 'failed',
      errorCode: 'API_AUTH_FAILED',
      error: '401 Unauthorized invalid key',
    });
    const probeFail = await httpJson(`${info.url}/api/roster/dafeiyu/test`, {
      method: 'POST',
      body: { liveProbe: true },
    });
    assert.equal(probeFail.statusCode, 200);
    assert.equal(probeFail.json.ok, false);

    const st3 = await httpJson(`${info.url}/api/state`);
    const dafeiyu3 = st3.json.kernel.adapterRoster.find((r) => r.agentId === 'dafeiyu');
    assert.equal(dafeiyu3.configured, true);
    assert.equal(dafeiyu3.availabilityStatus, 'offline');
    assert.equal(dafeiyu3.online, false);
    assert.ok(dafeiyu3.unavailableReason);

    // 4. Test probe / invocation success -> transitions to availabilityStatus: 'online', online: true
    dfAdapter.invoke = async () => ({
      ok: true,
      state: 'completed',
      model: 'deepseek-chat',
      parsed: { ok: true, decision: 'SPEAK', publicMessage: '已连通' },
    });
    const probeOk = await httpJson(`${info.url}/api/roster/dafeiyu/test`, {
      method: 'POST',
      body: { liveProbe: true },
    });
    assert.equal(probeOk.statusCode, 200);
    assert.equal(probeOk.json.ok, true);

    const st4 = await httpJson(`${info.url}/api/state`);
    const dafeiyu4 = st4.json.kernel.adapterRoster.find((r) => r.agentId === 'dafeiyu');
    assert.equal(dafeiyu4.availabilityStatus, 'online');
    assert.equal(dafeiyu4.online, true);
    assert.equal(dafeiyu4.unavailableReason, null);

    // 5. Real chat invocation on unverified codex promotes it from 'unverified' -> 'online'
    const codexAdapter = srv.registry.get('codex');
    codexAdapter.invoke = async () => ({
      ok: true,
      state: 'completed',
      model: 'gpt-6-luna',
      parsed: { ok: true, decision: 'SPEAK', publicMessage: 'Codex 首次真实调用成功' },
    });
    const postOk = await httpJson(`${info.url}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'general', chatMode: 'mention', content: '@codex 冒个泡', wait: true },
    });
    assert.equal(postOk.statusCode, 200);
    const st5 = await httpJson(`${info.url}/api/state`);
    const codex5 = st5.json.kernel.adapterRoster.find((r) => r.agentId === 'codex');
    assert.equal(codex5.availabilityStatus, 'online');
    assert.equal(codex5.online, true);
    assert.ok(Array.isArray(st5.json.agentDirectory) && st5.json.agentDirectory.length >= 3);
  } finally {
    await srv.close();
    removeFixtureDir(dataDir);
  }
});
