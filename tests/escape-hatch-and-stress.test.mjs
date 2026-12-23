import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createFailoverAdapter } from '../server/adapters/failover-adapter.mjs';
import { createAuditLogger } from '../server/core/audit-log.mjs';
import { createBlackboardService } from '../server/core/memory/blackboard.mjs';
import { createChatHistoryService } from '../server/core/memory/chat-history.mjs';
import { createPrivateMemoryService } from '../server/core/memory/private-memory.mjs';
import { createApprovalGate } from '../server/core/security/approval-gate.mjs';
import { createFileProxy } from '../server/core/security/file-proxy.mjs';
import { createGrantManager } from '../server/core/security/grant-manager.mjs';
import { openWarroomDb } from '../server/db.mjs';
import { createEscapeHatchService } from '../server/services/escape-hatch.mjs';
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

function makeStubAdapter(id, { mode = 'push', invokeImpl, healthImpl, abortImpl, osIsolationVerified = false } = {}) {
  const calls = [];
  const abortedIds = [];
  return {
    agentId: id,
    adapterType: id,
    mode,
    displayName: id,
    osIsolationVerified,
    calls,
    abortedIds,
    activeSessions: mode === 'pull' ? new Map() : undefined,
    async invoke(ctx, grant, abortSignal) {
      calls.push({ ctx, grant });
      if (invokeImpl) return invokeImpl(ctx, grant, abortSignal);
      return { ok: true, model: `${id}-model`, parsed: { ok: true, decision: 'SPEAK', publicMessage: `from ${id}` } };
    },
    async abort(invocationId) {
      abortedIds.push(invocationId);
      if (abortImpl) return abortImpl(invocationId);
      return { ok: true, invocationId, status: 'aborted', verifiedTerminated: true, survivingPids: [] };
    },
    async healthCheck() {
      if (healthImpl) return healthImpl();
      return { ok: true, agentId: id, mode };
    },
  };
}

test('FailoverAdapter auto-fails over on disconnect/timeout/429, honors cooldown, delegates abort, and logs audit', async () => {
  const root = makeTempDir('warroom-failover-unit-');
  const auditPath = path.join(root, 'audit.jsonl');
  const auditLogger = createAuditLogger({ filePath: auditPath });
  try {
    let policy = { mode: 'auto', pinnedProvider: '', fallbackOrder: ['codex', 'deepseek', 'openai-compat'], cooldownMs: 5000 };

    const primary = makeStubAdapter('antigravity', {
      mode: 'pull',
      invokeImpl: async () => ({ ok: false, state: 'timed_out', errorCode: 'API_RATE_LIMITED', error: '429 quota exceeded' }),
      healthImpl: async () => ({ ok: primary.activeSessions.size > 0, agentId: 'antigravity', mode: 'pull', onlineSessions: primary.activeSessions.size }),
    });
    const codex = makeStubAdapter('codex', {
      invokeImpl: async () => ({ ok: false, state: 'failed', errorCode: 'TIMEOUT', error: 'codex timed out' }),
    });
    const deepseek = makeStubAdapter('deepseek', {
      invokeImpl: async () => ({ ok: true, model: 'deepseek-chat', parsed: { ok: true, decision: 'SPEAK', publicMessage: 'deepseek took over' } }),
    });
    const compat = makeStubAdapter('openai-compat');

    const failover = createFailoverAdapter({
      agentId: 'hakimi',
      displayName: '🐱 哈基米',
      primaryType: 'antigravity',
      primary,
      fallbacks: [
        { type: 'codex', adapter: codex },
        { type: 'deepseek', adapter: deepseek },
        { type: 'openai-compat', adapter: compat },
      ],
      getPolicy: () => policy,
      auditLogger,
    });

    // 1. Primary pull offline (NO_ACTIVE_SESSION) -> skips to codex (TIMEOUT) -> deepseek succeeds
    const r1 = await failover.invoke({ taskId: 't1', prompt: 'hi' }, { level: 'L1' });
    assert.equal(r1.ok, true);
    assert.equal(r1.agentId, 'hakimi');
    assert.deepEqual(r1._routing.attemptedProviders, ['antigravity', 'codex', 'deepseek']);
    assert.equal(r1._routing.activeProvider, 'deepseek');
    assert.equal(r1._routing.fallbackUsed, true);
    assert.equal(r1._routing.primaryError, 'NO_ACTIVE_SESSION');
    assert.equal(primary.calls.length, 0);
    // Unverified native fallback must clamp elevated grant to L0
    assert.equal(codex.calls[0].grant.level, 'L0');
    assert.equal(deepseek.calls[0].grant.level, 'L0');

    // 2. While in cooldown, second call must NOT re-attempt primary
    const r2 = await failover.invoke({ taskId: 't1', prompt: 'hi again' }, { level: 'L0' });
    assert.equal(r2.ok, true);
    assert.equal(r2._routing.attemptedProviders.includes('antigravity'), false);
    assert.equal(r2._routing.primaryError, 'NO_ACTIVE_SESSION');

    // 3. Reconnecting primary session resets cooldown; 429 from primary still fails over cleanly
    primary.activeSessions.set('sess_1', { sessionId: 'sess_1' });
    failover.resetCooldown();
    const r3 = await failover.invoke({ taskId: 't2', prompt: 'quota check' }, { level: 'L0' });
    assert.equal(r3.ok, true);
    assert.equal(primary.calls.length, 1);
    assert.equal(r3._routing.primaryError, 'API_RATE_LIMITED');
    assert.equal(r3._routing.activeProvider, 'deepseek');

    // 4. Pinned & force-fallback modes
    policy = { ...policy, mode: 'pinned:openai-compat' };
    const r4 = await failover.invoke({ taskId: 't3', prompt: 'pinned' }, { level: 'L0' });
    assert.equal(r4.ok, true);
    assert.deepEqual(r4._routing.attemptedProviders, ['openai-compat']);

    policy = { ...policy, mode: 'force-fallback', pinnedProvider: '' };
    const r5 = await failover.invoke({ taskId: 't4', prompt: 'force' }, { level: 'L0' });
    assert.equal(r5.ok, true);
    assert.equal(r5._routing.attemptedProviders.includes('antigravity'), false);

    // 5. Abort delegates to the exact currently executing fallback invocation
    let releaseSlow;
    const slowCompat = makeStubAdapter('openai-compat', {
      invokeImpl: () => new Promise((resolve) => { releaseSlow = () => resolve({ ok: false, state: 'cancelled', aborted: true, errorCode: 'ABORTED' }); }),
      abortImpl: async (id) => {
        releaseSlow?.();
        return { ok: true, invocationId: id, verifiedTerminated: true, survivingPids: [] };
      },
    });
    const failoverAbort = createFailoverAdapter({
      agentId: 'hakimi',
      primaryType: 'antigravity',
      primary,
      fallbacks: [{ type: 'openai-compat', adapter: slowCompat }],
      getPolicy: () => ({ mode: 'force-fallback', fallbackOrder: ['openai-compat'], cooldownMs: 1000 }),
    });
    const invPromise = failoverAbort.invoke({ invocationId: 'inv_slow_1', prompt: 'slow' }, { level: 'L0' });
    await new Promise((r) => setTimeout(r, 20));
    const abortRes = await failoverAbort.abort('inv_slow_1');
    const slowRes = await invPromise;
    assert.equal(abortRes.ok, true);
    assert.deepEqual(slowCompat.abortedIds, ['inv_slow_1']);
    assert.equal(slowRes.errorCode, 'ABORTED');

    // Audit log recorded failover events without leaking errors
    const auditText = fs.readFileSync(auditPath, 'utf8');
    assert.match(auditText, /failover_routed/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('EscapeHatchService persists, hot-reloads, blocks secrets, and /api/escape-hatch enforces auth & validation', async () => {
  const root = makeTempDir('warroom-eh-http-');
  const ehPath = path.join(root, 'escape-hatch.json');
  const svc = createEscapeHatchService({ filePath: ehPath });

  try {
    assert.equal(fs.existsSync(ehPath), true);
    assert.equal(svc.getConfig().mode, 'auto');

    assert.throws(
      () => svc.updateConfig({ apiKey: 'sk-should-be-blocked' }),
      (err) => err.errorCode === 'SECRETS_FORBIDDEN_IN_ESCAPE_HATCH'
    );

    const updated = svc.updateConfig({ mode: 'pinned:codex', cooldownMs: 15000 });
    assert.equal(updated.mode, 'pinned');
    assert.equal(updated.pinnedProvider, 'codex');
    assert.equal(updated.cooldownMs, 15000);

    // Reload from disk confirms persistence
    const svcReloaded = createEscapeHatchService({ filePath: ehPath });
    assert.equal(svcReloaded.getConfig().mode, 'pinned');
    assert.equal(svcReloaded.getConfig().pinnedProvider, 'codex');

    // External disk edit hot-reloads
    await new Promise((r) => setTimeout(r, 25));
    fs.writeFileSync(
      ehPath,
      JSON.stringify({ mode: 'force-fallback', pinnedProvider: '', fallbackOrder: ['deepseek', 'codex'], cooldownMs: 30000 }),
      'utf8'
    );
    assert.equal(svcReloaded.getConfig().mode, 'force-fallback');
    assert.deepEqual(svcReloaded.getConfig().fallbackOrder, ['deepseek', 'codex']);

    // HTTP API verification with FailoverAdapter
    const primary = makeStubAdapter('antigravity', { mode: 'pull', healthImpl: async () => ({ ok: false, onlineSessions: 0 }) });
    const codex = makeStubAdapter('codex');
    const deepseek = makeStubAdapter('deepseek');
    const failover = createFailoverAdapter({
      agentId: 'hakimi',
      displayName: '🐱 哈基米',
      primaryType: 'antigravity',
      primary,
      fallbacks: [
        { type: 'codex', adapter: codex },
        { type: 'deepseek', adapter: deepseek },
      ],
      getPolicy: () => svcReloaded.getConfig(),
    });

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
      escapeHatchPath: ehPath,
      escapeHatchService: svcReloaded,
      auditPath: path.join(root, 'audit.jsonl'),
      permissionsPath: path.join(root, 'permissions.json'),
      adapters: [failover],
    });

    try {
      await srv.start();
      const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

      // MCP session header rejected on human plane
      const mcpBlocked = await httpJson(`${baseUrl}/api/escape-hatch`, {
        method: 'GET',
        headers: { 'X-Warroom-Session': 'sess_fake' },
      });
      assert.equal(mcpBlocked.statusCode, 403);

      // Invalid mode rejected with 400
      const badPost = await httpJson(`${baseUrl}/api/escape-hatch`, {
        method: 'POST',
        body: { mode: 'bogus-mode' },
      });
      assert.equal(badPost.statusCode, 400);

      // Valid switch to pinned:codex
      const goodPost = await httpJson(`${baseUrl}/api/escape-hatch`, {
        method: 'POST',
        body: { mode: 'pinned:codex' },
      });
      assert.equal(goodPost.statusCode, 200);
      assert.equal(goodPost.data.config.mode, 'pinned');
      assert.equal(goodPost.data.config.pinnedProvider, 'codex');
      assert.equal(goodPost.data.health.activeProvider, 'codex');

      // /api/state includes lightweight escapeHatch summary
      const stateRes = await httpJson(`${baseUrl}/api/state`);
      assert.equal(stateRes.statusCode, 200);
      assert.equal(stateRes.data.escapeHatch.mode, 'pinned');
      assert.equal(stateRes.data.escapeHatch.pinnedProvider, 'codex');
      assert.equal(stateRes.data.escapeHatch.fallbackActive, true);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Stress: concurrent blackboard, chat-history, and isolated private-memory writes lose zero records', async () => {
  const root = makeTempDir('warroom-mem-stress-');
  const bbPath = path.join(root, 'blackboard.json');
  const chPath = path.join(root, 'chat-history.json');
  const privRoot = path.join(root, 'private');

  const bb = createBlackboardService({ filePath: bbPath, initialGoal: '压测目标' });
  const ch = createChatHistoryService({ filePath: chPath, maxRollingMessages: 100 });
  const priv = createPrivateMemoryService({ rootDir: privRoot });

  try {
    // 35 concurrent blackboard constraint writes via withWriteLock
    await Promise.all(
      Array.from({ length: 35 }, (_, i) =>
        bb.withWriteLock(() => {
          const r = bb.addConfirmedConstraint({ text: `约束-${i}`, actorType: 'human', actorId: 'boss' });
          assert.equal(r.ok, true);
        })
      )
    );
    const bbDisk = JSON.parse(fs.readFileSync(bbPath, 'utf8'));
    assert.equal(bbDisk.confirmed_constraints.length, 35);

    // 40 concurrent chat-history writes via withWriteLock
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        ch.withWriteLock(() => ch.appendMessage({ sender: 'codex', content: `并发消息-${i}`, topic: 'general' }))
      )
    );
    const chDisk = JSON.parse(fs.readFileSync(chPath, 'utf8'));
    assert.equal(chDisk.messages.length, 40);
    assert.equal(chDisk.next_message_id, 41);

    // Concurrent private-memory writes across 3 agents + cross-agent intrusion attempts
    const agents = ['hakimi', 'codex', 'dafeiyu'];
    const ops = [];
    for (const ag of agents) {
      for (let i = 0; i < 30; i++) {
        ops.push(
          priv.withWriteLock(ag, () => {
            const r = priv.appendPrivateNote(ag, ag, `${ag}-secret-${i}`);
            assert.equal(r.ok, true);
          })
        );
      }
      const other = agents.find((x) => x !== ag);
      ops.push(
        Promise.resolve().then(() => {
          const badRead = priv.readPrivateMemory(ag, other);
          const badWrite = priv.appendPrivateNote(ag, other, 'intrusion');
          assert.equal(badRead.errorCode, 'CROSS_AGENT_MEMORY_DENIED');
          assert.equal(badWrite.errorCode, 'CROSS_AGENT_MEMORY_DENIED');
        })
      );
    }
    await Promise.all(ops);

    for (const ag of agents) {
      const mem = priv.readPrivateMemory(ag, ag);
      assert.equal(mem.ok, true);
      assert.equal(mem.memory.notes.length, 30);
      assert.ok(mem.memory.notes.every((n) => n.text.startsWith(`${ag}-secret-`)));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Stress: concurrent grants, expiry/revocation races, and L3 redline path blocking', async () => {
  const root = makeTempDir('warroom-sec-stress-');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(ws, 'data'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'docs', 'ok.txt'), 'SAFE_CONTENT', 'utf8');
  fs.writeFileSync(path.join(ws, 'data', 'secrets.local.json'), '{"deepseekApiKey":"fake"}', 'utf8');
  fs.writeFileSync(path.join(ws, 'data', 'escape-hatch.json'), '{"mode":"auto"}', 'utf8');
  const outsideFile = path.join(root, 'outside.txt');
  fs.writeFileSync(outsideFile, 'OUTSIDE', 'utf8');

  const gm = createGrantManager({
    configPath: path.join(root, 'permissions.json'),
    workspaceRoot: ws,
    persist: true,
  });
  const gate = createApprovalGate();
  const fp = createFileProxy({
    workspaceRoot: ws,
    warroomRoot: ws,
    snapshotRoot: path.join(root, 'snaps'),
    grantManager: gm,
    approvalGate: gate,
  });

  try {
    // 1. Concurrent issue & validate L1-L3
    const levels = ['L1', 'L2', 'L3'];
    const issued = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        Promise.resolve(
          gm.issueGrant({
            agentId: `agent_${i % 3}`,
            taskId: `t_${i}`,
            level: levels[i % 3],
            allowedPaths: [ws],
            ttlMs: 30000,
            actorType: 'human',
            actorId: 'boss',
          })
        )
      )
    );
    assert.ok(issued.every((r) => r.ok));

    // 2. Expiry returns exact GRANT_EXPIRED
    const shortG = gm.issueGrant({
      agentId: 'codex',
      taskId: 'exp',
      level: 'L2',
      allowedPaths: [ws],
      ttlMs: 55,
      actorType: 'human',
      actorId: 'boss',
    });
    await new Promise((r) => setTimeout(r, 120));
    const expCheck = gm.validateGrant({ grantId: shortG.grant.grant_id, agentId: 'codex', taskId: 'exp', requiredLevel: 'L1' });
    assert.equal(expCheck.errorCode, 'GRANT_EXPIRED');

    // 3. L3 still blocks redline paths & outside-workspace paths 100%
    const l3 = gm.issueGrant({
      agentId: 'hakimi',
      taskId: 'redline',
      level: 'L3',
      allowedPaths: [ws],
      ttlMs: 30000,
      actorType: 'human',
      actorId: 'boss',
    });
    assert.equal(
      fp.readFile({ grantId: l3.grant.grant_id, agentId: 'hakimi', taskId: 'redline', targetPath: 'data/secrets.local.json' }).ok,
      false
    );
    assert.equal(
      fp.readFile({ grantId: l3.grant.grant_id, agentId: 'hakimi', taskId: 'redline', targetPath: 'data/escape-hatch.json' }).ok,
      false
    );
    assert.equal(
      fp.readFile({ grantId: l3.grant.grant_id, agentId: 'hakimi', taskId: 'redline', targetPath: outsideFile }).errorCode,
      'PATH_OUTSIDE_WORKSPACE'
    );
    assert.equal(
      fp.readFile({ grantId: l3.grant.grant_id, agentId: 'hakimi', taskId: 'redline', targetPath: 'docs/ok.txt' }).ok,
      true
    );

    // 4. Mid-flight revocation immediately blocks concurrent read/write requests
    const revRes = await gm.revokeAgent({ agentId: 'hakimi', reason: 'emergency_test', actorType: 'human', actorId: 'boss' });
    assert.equal(revRes.ok, true);
    const postRevokeReads = Array.from({ length: 10 }, () =>
      fp.readFile({ grantId: l3.grant.grant_id, agentId: 'hakimi', taskId: 'redline', targetPath: 'docs/ok.txt' })
    );
    assert.ok(postRevokeReads.every((r) => !r.ok && r.errorCode === 'GRANT_REVOKED'));
  } finally {
    gm.dispose();
    gate.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Stress: SQLite WAL handles 60 concurrent message posts + 20 concurrent task ops with unique monotonic seq_ids', async () => {
  const root = makeTempDir('warroom-sqlite-stress-');
  const dbPath = path.join(root, 'warroom.db');
  const db = openWarroomDb(dbPath);
  try {
    const modeRow = db.prepare('PRAGMA journal_mode;').get();
    assert.equal(String(modeRow.journal_mode).toLowerCase(), 'wal');

    const postOps = Array.from({ length: 60 }, (_, i) =>
      handleToolCall(db, i % 2 === 0 ? 'codex' : 'dafeiyu', 'warroom_post', {
        as_agent: i % 2 === 0 ? 'codex' : 'dafeiyu',
        topic: 'general',
        content: `WAL 并发写入测试 #${i}`,
      })
    );
    const taskOps = Array.from({ length: 20 }, (_, i) =>
      handleToolCall(db, 'boss', 'warroom_task_create', {
        as_agent: 'boss',
        title: `压测任务-${i}`,
        description: `并发创建描述-${i}`,
        priority: 'normal',
      })
    );

    const [postResults, taskResults] = await Promise.all([Promise.all(postOps), Promise.all(taskOps)]);
    assert.ok(postResults.every((r) => r.ok));
    assert.ok(taskResults.every((r) => r.ok));

    const msgCount = db.prepare('SELECT COUNT(*) AS cnt FROM messages').get().cnt;
    const seqRows = db.prepare('SELECT seq_id FROM messages ORDER BY seq_id ASC').all().map((r) => Number(r.seq_id));
    const uniqueSeqs = new Set(seqRows);
    // 60 direct warroom_post messages + 20 auto-posted task creation announcements = 80
    assert.equal(Number(msgCount), 80);
    assert.equal(uniqueSeqs.size, 80);
    assert.equal(seqRows[0], 1);
    assert.equal(seqRows[seqRows.length - 1], 80);

    // Also update all 20 tasks concurrently
    const updateOps = taskResults.map((tr) =>
      handleToolCall(db, 'codex', 'warroom_task_update', {
        as_agent: 'codex',
        task_id: tr.task.id,
        action: 'claim',
      })
    );
    const updateResults = await Promise.all(updateOps);
    assert.ok(updateResults.every((r) => r.ok));
    const claimedCount = db.prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE status = 'claimed'").get().cnt;
    assert.equal(Number(claimedCount), 20);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
