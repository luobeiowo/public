import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createBlackboardService } from '../server/core/memory/blackboard.mjs';
import { createChatHistoryService } from '../server/core/memory/chat-history.mjs';
import { createRoomOrchestrator } from '../server/core/orchestrator.mjs';
import { extractMentions, extractSingleAgentMentions, resolveMentionTarget } from '../server/db.mjs';
import { createRosterService } from '../server/services/roster-service.mjs';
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

test('RosterService supports CRUD, blocks reserved IDs and secret keys, recovers corrupt JSON, and hot-reloads', async () => {
  const root = makeTempDir('warroom-roster-unit-');
  const rosterPath = path.join(root, 'roster.json');
  const svc = createRosterService({ filePath: rosterPath });

  try {
    assert.throws(
      () => svc.saveMember({ id: 'all', driver: 'deepseek', displayName: 'Bad' }),
      (e) => e.errorCode === 'RESERVED_AGENT_ID'
    );
    assert.throws(
      () => svc.saveMember({ id: 'boss', driver: 'deepseek', displayName: 'Bad' }),
      (e) => e.errorCode === 'RESERVED_AGENT_ID'
    );
    assert.throws(
      () => svc.saveMember({ id: 'planner', driver: 'deepseek', apiKey: 'sk-nope' }),
      (e) => e.errorCode === 'SECRETS_FORBIDDEN_IN_ROSTER'
    );

    const added = svc.saveMember(
      {
        id: 'planner',
        displayName: 'Planner',
        emoji: '🧭',
        role: 'Architecture',
        aliases: ['规划师', 'arch'],
        driver: 'openai-compat',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'gpt-4o-mini',
        maxGrantLevel: 'L1',
      },
      { createOnly: true }
    );
    assert.equal(added.id, 'planner');
    assert.deepEqual(svc.getCallableIds(), ['planner']);
    assert.equal(svc.getMentionAliases()['规划师'], 'planner');

    const updated = svc.updateMember('planner', { maxGrantLevel: 'L2', role: 'Lead Architect' });
    assert.equal(updated.maxGrantLevel, 'L2');
    assert.equal(updated.role, 'Lead Architect');

    // Corrupt JSON recovery backs up corrupt file and keeps LKG member
    await new Promise((r) => setTimeout(r, 25));
    fs.writeFileSync(rosterPath, '{broken json', 'utf8');
    const recovered = svc.loadRoster();
    assert.equal(recovered.members.length, 1);
    assert.equal(recovered.members[0].id, 'planner');
    assert.ok(fs.readdirSync(root).some((f) => f.includes('.corrupt.')));

    // Delete member
    const del = svc.deleteMember('planner');
    assert.equal(del.ok, true);
    assert.deepEqual(svc.getCallableIds(), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('legacy migration requires per-member evidence and respects an intentionally empty roster', () => {
  const root = makeTempDir('warroom-migration-evidence-');
  try {
    const create = (name) => createRosterService({ filePath: path.join(root, name + '.json') });
    const common = {
      legacyExists: true,
      profiles: { boss: { displayName: '新昵称' }, codex: { displayName: 'Codex++' } },
      secrets: { deepseekApiKey: 'sk-only-config-test' },
      runners: { codex: { enabled: false, command: 'codex', argsTemplate: ['exec', '{{prompt}}'] } },
    };
    assert.deepEqual(create('empty').migrateFromLegacyIfNeeded(common).roster.members, []);
    const legacy = { ...common, profiles: { ...common.profiles, codex: { displayName: '开发' } } };
    const svc = create('one');
    assert.deepEqual(svc.migrateFromLegacyIfNeeded(legacy).roster.members.map(m => m.id), ['codex']);
    svc.deleteMember('codex');
    assert.deepEqual(create('one').migrateFromLegacyIfNeeded(legacy).roster.members, []);
    const runner = create('runner').migrateFromLegacyIfNeeded({
      ...common, runners: { ...common.runners, dafeiyu: { enabled: true, command: 'dsh' } },
    });
    assert.deepEqual(runner.roster.members.map(m => m.id), ['dafeiyu']);
    const custom = create('custom').migrateFromLegacyIfNeeded({
      ...common, customAgents: [{ id: 'critic', type: 'openai-compat', model: 'test', baseUrl: 'http://localhost:11434/v1' }],
    });
    assert.deepEqual(custom.roster.members.map(m => m.id), ['critic']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RosterService migrates legacy data losslessly and initializes empty roster for fresh environment', () => {
  const root = makeTempDir('warroom-roster-migrate-');
  try {
    const freshSvc = createRosterService({ filePath: path.join(root, 'fresh.json') });
    const freshRes = freshSvc.migrateFromLegacyIfNeeded({ legacyExists: false });
    assert.equal(freshRes.migrated, true);
    assert.deepEqual(freshRes.roster.members, []);

    const legacySvc = createRosterService({ filePath: path.join(root, 'legacy.json') });
    const legRes = legacySvc.migrateFromLegacyIfNeeded({
      legacyExists: true,
      profiles: {
        hakimi: { displayName: '哈基米', emoji: '🐱', role: '主控', persona: '猫娘' },
        codex: { displayName: 'Codex++', emoji: '🤖', role: '编码', persona: '工程师' },
        dafeiyu: { displayName: '大肥鱼', emoji: '🐟', role: '审查', persona: '鲸鱼' },
      },
      customAgents: [
        {
          id: 'critic',
          displayName: 'Critic',
          type: 'openai-compat',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5:14b',
          aliases: ['审稿人'],
          maxGrantLevel: 'L1',
        },
      ],
      secrets: { deepseekModel: 'deepseek-chat' },
    });
    assert.equal(legRes.migrated, true);
    const ids = legacySvc.listMembers().map((m) => m.id);
    assert.deepEqual(ids, ['hakimi', 'codex', 'dafeiyu', 'critic']);
    assert.equal(legacySvc.getMember('hakimi').driver, 'failover');
    assert.equal(legacySvc.getMember('critic').driver, 'openai-compat');
    assert.equal(legacySvc.getMentionAliases()['审稿人'], 'critic');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dynamic @mention aliases, DM routing, and autonomous turns work for arbitrary custom IDs', async () => {
  const root = makeTempDir('warroom-roster-dynamic-');
  const rosterSvc = createRosterService({ filePath: path.join(root, 'roster.json') });
  rosterSvc.saveMember({
    id: 'planner',
    displayName: '规划助手',
    aliases: ['规划师'],
    driver: 'openai-compat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'mock',
  });
  rosterSvc.saveMember({
    id: 'critic',
    displayName: '审查助手',
    aliases: ['审稿人'],
    driver: 'deepseek',
    model: 'mock',
  });

  const callableIds = rosterSvc.getCallableIds();
  const aliases = rosterSvc.getMentionAliases();
  assert.equal(resolveMentionTarget('规划师', { callableIds, aliases }), 'planner');
  assert.deepEqual(extractMentions('请 @规划师 和 @审稿人 看下', [], 'boss', { callableIds, aliases }), ['planner', 'critic']);
  assert.deepEqual(extractSingleAgentMentions('@审稿人 帮我查下 @all', ['boss'], { callableIds, aliases }), ['critic']);

  const bb = createBlackboardService({ filePath: path.join(root, 'bb.json') });
  const chat = createChatHistoryService({ filePath: path.join(root, 'chat.json') });
  const invoked = [];
  const mkAd = (id) => ({
    agentId: id,
    displayName: id,
    mode: 'push',
    healthCheck: async () => ({ ok: true }),
    invoke: async (ctx) => {
      invoked.push({ id, topic: ctx.topic });
      return { ok: true, model: 'mock', parsed: { ok: true, decision: 'SPEAK', publicMessage: `${id} ack` } };
    },
  });

  const orch = createRoomOrchestrator({
    adapters: { planner: mkAd('planner'), critic: mkAd('critic') },
    blackboard: bb,
    chatHistory: chat,
    getMentionAliases: () => rosterSvc.getMentionAliases(),
  });

  try {
    await orch.runMentionTurn({ content: '@规划师 请拆分任务', sender: 'boss', topic: 'general' });
    assert.deepEqual(invoked.map((x) => x.id), ['planner']);

    invoked.length = 0;
    await orch.runAutonomousTurn({ content: '私聊测试', sender: 'boss', topic: 'dm:critic' });
    assert.deepEqual(invoked.map((x) => x.id), ['critic']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP /api/roster supports CRUD, enforces auth & loopback for generic-cli, revokes grants on tighten, and updates /api/state', async () => {
  const root = makeTempDir('warroom-roster-http-');
  const srv = createWarroomServer({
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
    adapters: [],
  });

  try {
    await srv.start();
    const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

    // MCP token rejected on write
    const badAuth = await httpJson(`${baseUrl}/api/roster`, {
      method: 'POST',
      headers: { 'X-Warroom-Session': 'sess_fake' },
      body: { id: 'planner', driver: 'openai-compat', baseUrl: 'http://127.0.0.1:11434/v1' },
    });
    assert.equal(badAuth.statusCode, 403);

    // Reserved ID rejected
    const badId = await httpJson(`${baseUrl}/api/roster`, {
      method: 'POST',
      body: { id: 'boss', driver: 'openai-compat', baseUrl: 'http://127.0.0.1:11434/v1' },
    });
    assert.equal(badId.statusCode, 400);
    assert.equal(badId.data.errorCode, 'RESERVED_AGENT_ID');

    // Non-local generic-cli blocked both when unauthenticated (401) and when remote-authenticated (403 LOCAL_LOOPBACK_REQUIRED)
    const remoteCliUnauth = await httpJson(`${baseUrl}/api/roster`, {
      method: 'POST',
      headers: { 'X-Forwarded-For': '203.0.113.10' },
      body: { id: 'cli_bot', driver: 'generic-cli', command: 'echo', args: ['hi'] },
    });
    assert.equal(remoteCliUnauth.statusCode, 401);

    const remoteAuthCfg = JSON.parse(fs.readFileSync(path.join(root, 'remote-auth.json'), 'utf8'));
    const remoteCliAuth = await httpJson(`${baseUrl}/api/roster`, {
      method: 'POST',
      headers: {
        'X-Forwarded-For': '203.0.113.10',
        Authorization: `Bearer ${remoteAuthCfg.token}`,
      },
      body: { id: 'cli_bot', driver: 'generic-cli', command: 'echo', args: ['hi'] },
    });
    assert.equal(remoteCliAuth.statusCode, 403);
    assert.equal(remoteCliAuth.data.errorCode, 'LOCAL_LOOPBACK_REQUIRED');

    // Create custom member via POST /api/roster
    const created = await httpJson(`${baseUrl}/api/roster`, {
      method: 'POST',
      body: {
        id: 'planner',
        displayName: 'Planner',
        emoji: '🧭',
        role: 'Architect',
        aliases: ['arch'],
        driver: 'openai-compat',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'gpt-4o-mini',
        maxGrantLevel: 'L2',
        apiKey: 'sk-dummy-stored-in-secrets',
      },
    });
    assert.equal(created.statusCode, 200);
    assert.equal(created.data.member.id, 'planner');
    assert.equal(created.data.member.hasApiKey, true);
    assert.equal(created.data.member.apiKey, undefined);

    // Confirm roster.json itself does NOT contain the API key
    const rawRoster = fs.readFileSync(path.join(root, 'roster.json'), 'utf8');
    assert.doesNotMatch(rawRoster, /sk-dummy-stored-in-secrets/);

    // GET /api/roster & /api/state both expose planner
    const listRes = await httpJson(`${baseUrl}/api/roster`);
    assert.equal(listRes.statusCode, 200);
    assert.ok(listRes.data.roster.some((m) => m.id === 'planner'));
    assert.equal(listRes.data.drivers.length, 7);
    assert.ok(listRes.data.drivers.includes('demo'));

    const stateRes = await httpJson(`${baseUrl}/api/state`);
    assert.equal(stateRes.statusCode, 200);
    assert.ok(stateRes.data.roster.some((m) => m.id === 'planner'));
    assert.ok(stateRes.data.runtimeRoster.planner);

    // Issue L2 grant, then tighten maxGrantLevel to L1 -> grant auto-revoked!
    const grantRes = srv.grantManager.issueGrant({
      agentId: 'planner',
      taskId: 't1',
      executionMode: 'file_proxy',
      level: 'L2',
      allowedPaths: [root],
      ttlMs: 60000,
      actorType: 'human',
      actorId: 'boss',
    });
    assert.equal(grantRes.ok, true);

    const patchRes = await httpJson(`${baseUrl}/api/roster/planner`, {
      method: 'PATCH',
      body: { maxGrantLevel: 'L1', role: 'Readonly Architect' },
    });
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.data.member.maxGrantLevel, 'L1');
    const grantCheck = srv.grantManager.validateGrant({
      grantId: grantRes.grant.grant_id,
      agentId: 'planner',
      taskId: 't1',
      requiredLevel: 'L2',
    });
    assert.equal(grantCheck.ok, false);

    // DELETE removes member & unregisters runtime adapter
    const delRes = await httpJson(`${baseUrl}/api/roster/planner`, { method: 'DELETE' });
    assert.equal(delRes.statusCode, 200);
    assert.equal(srv.registry.get('planner'), null);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
