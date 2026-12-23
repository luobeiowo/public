import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBlackboardService } from '../server/core/memory/blackboard.mjs';
import { createChatHistoryService } from '../server/core/memory/chat-history.mjs';
import { createPrivateMemoryService } from '../server/core/memory/private-memory.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Blackboard optimistic locking detects concurrent version conflicts without silent overwrite', () => {
  const tmp = makeTempDir('bb-lock-');
  try {
    const board = createBlackboardService({
      filePath: path.join(tmp, 'blackboard.json'),
      initialGoal: '测试并发控制',
    });

    const p1 = board.applyAgentPatch({
      agentId: 'codex',
      idempotencyKey: 'inv_1',
      patch: {
        base_version: 0,
        agent_status_update: 'Codex 完成初稿',
        proposal: '使用单写者锁',
      },
    });
    assert.equal(p1.ok, true);
    assert.equal(p1.conflict, false);
    assert.equal(p1.version, 1);

    // Idempotent replay should not bump version or duplicate proposal
    const replay = board.applyAgentPatch({
      agentId: 'codex',
      idempotencyKey: 'inv_1',
      patch: { base_version: 0, agent_status_update: 'Codex 完成初稿', proposal: '使用单写者锁' },
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.version, 1);

    // Stale base_version:0 from antigravity triggers conflict_queue without overwriting codex status
    const conflict = board.applyAgentPatch({
      agentId: 'antigravity',
      idempotencyKey: 'inv_2',
      patch: {
        base_version: 0,
        agent_status_update: 'Antigravity 并发更新',
        proposal: '并发提案',
      },
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.currentVersion, 1);

    const snap = board.getSnapshot();
    assert.equal(snap.version, 1);
    assert.equal(snap.agent_status.codex.summary, 'Codex 完成初稿');
    assert.equal(snap.agent_status.antigravity, undefined);
    assert.equal(snap.conflict_queue.length, 1);
    assert.equal(snap.conflict_queue[0].status, 'pending_human_decision');

    // Human resolves conflict by applying it
    const nonHuman = board.resolveConflict({
      conflictId: snap.conflict_queue[0].id,
      resolution: 'apply',
      actorType: 'agent',
    });
    assert.equal(nonHuman.ok, false);
    assert.equal(nonHuman.errorCode, 'HUMAN_AUTH_REQUIRED');

    const resolved = board.resolveConflict({
      conflictId: snap.conflict_queue[0].id,
      resolution: 'apply',
      actorType: 'human',
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.version, 2);
    assert.equal(resolved.blackboard.agent_status.antigravity.summary, 'Antigravity 并发更新');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Blackboard enforces source isolation between model proposals and human-confirmed constraints', () => {
  const tmp = makeTempDir('bb-src-');
  try {
    const board = createBlackboardService({ filePath: path.join(tmp, 'blackboard.json') });
    const badPatch = board.applyAgentPatch({
      agentId: 'codex',
      patch: { base_version: 0, confirmed_constraints: ['模型自封约束'], proposal: 'p1' },
    });
    assert.equal(badPatch.ok, false);
    assert.equal(badPatch.errorCode, 'MODEL_CANNOT_CONFIRM_CONSTRAINTS');

    const propRes = board.applyAgentPatch({
      agentId: 'codex',
      patch: { base_version: 0, proposal: '默认全部模型 L0 起步' },
    });
    assert.equal(propRes.ok, true);
    const propId = propRes.blackboard.pending_proposals[0].id;

    // Model cannot promote proposal
    const agentPromote = board.promoteProposalToConstraint({ proposalId: propId, actorType: 'agent' });
    assert.equal(agentPromote.ok, false);
    assert.equal(agentPromote.errorCode, 'HUMAN_AUTH_REQUIRED');

    // Human promotes proposal
    const humanPromote = board.promoteProposalToConstraint({ proposalId: propId, actorType: 'human' });
    assert.equal(humanPromote.ok, true);
    assert.equal(humanPromote.blackboard.confirmed_constraints.length, 1);
    assert.equal(humanPromote.blackboard.confirmed_constraints[0].text, '默认全部模型 L0 起步');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PrivateMemory enforces strict per-agent isolation and blocks cross-agent & traversal access', () => {
  const tmp = makeTempDir('priv-mem-');
  try {
    const priv = createPrivateMemoryService({ rootDir: tmp });

    const w1 = priv.appendPrivateNote('codex', 'codex', 'Codex 私有草稿：注意 Windows 路径分隔符');
    assert.equal(w1.ok, true);

    const rOwn = priv.readPrivateMemory('codex', 'codex');
    assert.equal(rOwn.ok, true);
    assert.equal(rOwn.memory.notes.length, 1);

    // Cross-agent read & write must fail
    const rCross = priv.readPrivateMemory('antigravity', 'codex');
    assert.equal(rCross.ok, false);
    assert.equal(rCross.errorCode, 'CROSS_AGENT_MEMORY_DENIED');

    const wCross = priv.appendPrivateNote('deepseek', 'codex', '越权写入');
    assert.equal(wCross.ok, false);
    assert.equal(wCross.errorCode, 'CROSS_AGENT_MEMORY_DENIED');

    // Traversal / invalid ID must fail
    const badId = priv.readPrivateMemory('../secrets', '../secrets');
    assert.equal(badId.ok, false);
    assert.equal(badId.errorCode, 'INVALID_AGENT_ID');

    // Only system can update permission snapshot
    const sysFail = priv.updatePermissionSnapshot('codex', { level: 'L3' }, { callerType: 'agent' });
    assert.equal(sysFail.ok, false);
    assert.equal(sysFail.errorCode, 'SYSTEM_AUTH_REQUIRED');

    const sysOk = priv.updatePermissionSnapshot('codex', { level: 'L1' }, { callerType: 'system' });
    assert.equal(sysOk.ok, true);
    assert.equal(sysOk.permission_snapshot.level, 'L1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ChatHistory separates PASS/invalid_output and preserves constraints & open risks when folding', () => {
  const tmp = makeTempDir('chat-hist-');
  try {
    const chat = createChatHistoryService({ filePath: path.join(tmp, 'chat-history.json') });
    for (let i = 1; i <= 6; i++) {
      chat.appendMessage({ sender: i % 2 === 0 ? 'codex' : 'boss', content: `消息 ${i}` });
    }
    chat.appendPassEvent({ agentId: 'antigravity', reason: '无异议' });
    chat.recordUnverifiedOutput({
      agentId: 'codex',
      rawCleaned: '未带标签的原始文本',
      errorCode: 'MISSING_ROOM_META',
    });

    const folded = chat.foldOlderMessages({
      keepRecent: 2,
      confirmedConstraints: [{ id: 'C1', text: '默认 L0 隔离' }],
      openRisks: [{ id: 'R1', text: 'MCP 重连待测试', status: 'open' }],
    });
    assert.equal(folded.folded, true);
    assert.deepEqual(folded.summary.source_message_ids, [1, 2, 3, 4]);
    assert.deepEqual(folded.summary.preserved_constraints, ['默认 L0 隔离']);
    assert.deepEqual(folded.summary.preserved_open_risks, ['MCP 重连待测试']);

    const win = chat.getRollingWindow();
    assert.equal(win.messages.length, 2);
    assert.equal(win.pass_events.length, 1);
    assert.equal(win.unverified_outputs.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
