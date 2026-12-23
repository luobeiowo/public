import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBlackboardService } from '../server/core/memory/blackboard.mjs';
import { createChatHistoryService } from '../server/core/memory/chat-history.mjs';
import {
  createRoomOrchestrator,
  executeProxyFileOps,
  formatReadFeedbackBlock,
  shouldNudgeEmptyFileOps,
} from '../server/core/orchestrator.mjs';
import {
  createFileProxy,
  MAX_READ_CHARS,
  MAX_READ_LINES,
} from '../server/core/security/file-proxy.mjs';
import { createGrantManager } from '../server/core/security/grant-manager.mjs';
import { createCircuitBreaker } from '../server/core/state-machine.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('FileProxy single read handles 140-line long Chinese text and sets truncated: true past 24000 chars', () => {
  const root = makeTempDir('warroom-4pack-fp-');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const gm = createGrantManager({
    configPath: path.join(root, 'permissions.json'),
    workspaceRoot: ws,
    persist: false,
  });
  const fp = createFileProxy({
    workspaceRoot: ws,
    snapshotRoot: path.join(root, 'snapshots'),
    grantManager: gm,
  });

  try {
    assert.equal(MAX_READ_LINES, 400);
    assert.equal(MAX_READ_CHARS, 24000);

    // 140 Chinese lines (~14,000+ chars) must fit in a single read with truncated: false
    const midLines = Array.from(
      { length: 140 },
      (_, i) => `第${String(i + 1).padStart(3, '0')}篇论文：基于大语言模型与进化启发式算法的多目标组合优化框架设计与实验验证说明内容填充。` + '评'.repeat(45)
    );
    fs.writeFileSync(path.join(ws, 'mid.md'), midLines.join('\n'), 'utf8');

    // 320 lines (>30,000 chars) must truncate at MAX_READ_CHARS with truncated: true
    const hugeLines = Array.from(
      { length: 320 },
      (_, i) => `HUGE_${String(i + 1).padStart(3, '0')}_` + '长'.repeat(95)
    );
    fs.writeFileSync(path.join(ws, 'huge.md'), hugeLines.join('\n'), 'utf8');

    const grantRes = gm.issueGrant({
      agentId: 'codex',
      taskId: '6',
      executionMode: 'file_proxy',
      level: 'L1',
      allowedPaths: [ws],
      ttlMs: 60000,
      actorType: 'human',
      actorId: 'boss',
    });
    assert.equal(grantRes.ok, true);

    const midRead = fp.readFile({
      grantId: grantRes.grant.grant_id,
      agentId: 'codex',
      taskId: '6',
      targetPath: 'mid.md',
      startLine: 1,
      endLine: 200,
    });
    assert.equal(midRead.ok, true);
    assert.equal(midRead.totalLines, 140);
    assert.equal(midRead.startLine, 1);
    assert.equal(midRead.endLine, 140);
    assert.equal(midRead.truncated, false);
    assert.ok(midRead.content.length > 8000, `expected >8000 chars, got ${midRead.content.length}`);
    assert.ok(midRead.content.length <= MAX_READ_CHARS);

    const hugeRead = fp.readFile({
      grantId: grantRes.grant.grant_id,
      agentId: 'codex',
      taskId: '6',
      targetPath: 'huge.md',
      startLine: 1,
      endLine: 400,
    });
    assert.equal(hugeRead.ok, true);
    assert.equal(hugeRead.truncated, true);
    assert.ok(hugeRead.endLine < 320);
    assert.ok(hugeRead.content.length <= MAX_READ_CHARS);

    const feedback = formatReadFeedbackBlock([{ op: 'read', ...hugeRead }]);
    assert.match(feedback, /24000/);
    assert.match(feedback, /继续 read/);
  } finally {
    gm.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('executeProxyFileOps allows 8 read/list ops per hop and rejects the 9th with READ_OPS_LIMIT_EXCEEDED', () => {
  const root = makeTempDir('warroom-4pack-ops-');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'sample.txt'), 'hello\nworld', 'utf8');

  const gm = createGrantManager({
    configPath: path.join(root, 'permissions.json'),
    workspaceRoot: ws,
    persist: false,
  });
  const fp = createFileProxy({
    workspaceRoot: ws,
    snapshotRoot: path.join(root, 'snapshots'),
    grantManager: gm,
  });

  try {
    const grantRes = gm.issueGrant({
      agentId: 'codex',
      taskId: '6',
      executionMode: 'file_proxy',
      level: 'L1',
      allowedPaths: [ws],
      ttlMs: 60000,
      actorType: 'human',
      actorId: 'boss',
    });
    const fileOps = Array.from({ length: 9 }, (_, i) =>
      i % 2 === 0 ? { op: 'list', path: '.' } : { op: 'read', path: 'sample.txt', startLine: 1, endLine: 2 }
    );
    const res = executeProxyFileOps({
      fileProxy: fp,
      fileOps,
      grant: grantRes.grant,
      grantRank: 1,
      cleanAgent: 'codex',
      effectiveTaskId: '6',
    });
    assert.equal(res.results.length, 9);
    for (let i = 0; i < 8; i++) {
      assert.equal(res.results[i].ok, true, `op #${i + 1} should succeed`);
    }
    assert.equal(res.results[8].ok, false);
    assert.equal(res.results[8].errorCode, 'READ_OPS_LIMIT_EXCEEDED');
  } finally {
    gm.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('orchestrator nudges empty file_ops promise once (strict max 1) and skips done/blocked phrases', async () => {
  assert.equal(shouldNudgeEmptyFileOps('我这就补读最后一段'), true);
  assert.equal(shouldNudgeEmptyFileOps('下轮接着读 checklist'), true);
  assert.equal(shouldNudgeEmptyFileOps('已经读完，可以收尾'), false);
  assert.equal(shouldNudgeEmptyFileOps('遇到 GRANT_EXPIRED，先停一下'), false);

  const root = makeTempDir('warroom-4pack-nudge-');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'tail.txt'), 'TAIL_CONTENT_VERIFIED', 'utf8');

  const gm = createGrantManager({
    configPath: path.join(root, 'permissions.json'),
    workspaceRoot: ws,
    persist: false,
  });
  const fp = createFileProxy({
    workspaceRoot: ws,
    snapshotRoot: path.join(root, 'snapshots'),
    grantManager: gm,
  });
  const bb = createBlackboardService({ filePath: path.join(root, 'bb.json') });
  const chat = createChatHistoryService({ filePath: path.join(root, 'chat.json') });

  try {
    const grantRes = gm.issueGrant({
      agentId: 'codex',
      taskId: '6',
      executionMode: 'file_proxy',
      level: 'L1',
      allowedPaths: [ws],
      ttlMs: 60000,
      actorType: 'human',
      actorId: 'boss',
    });

    // Case A: First call promises read with empty file_ops; second call attaches real read; third returns final summary
    const promptsA = [];
    const orchA = createRoomOrchestrator({
      adapters: {
        codex: {
          agentId: 'codex',
          displayName: 'Codex',
          mode: 'push',
          healthCheck: async () => ({ ok: true }),
          invoke: async (ctx) => {
            promptsA.push(ctx.prompt);
            if (promptsA.length === 1) {
              return {
                ok: true,
                model: 'mock',
                parsed: { ok: true, decision: 'SPEAK', intent: 'proposal', publicMessage: '我这就补读最后一段', fileOps: null },
              };
            }
            if (promptsA.length === 2) {
              return {
                ok: true,
                model: 'mock',
                parsed: {
                  ok: true,
                  decision: 'SPEAK',
                  intent: 'proposal',
                  publicMessage: '正在读取 tail.txt',
                  fileOps: [{ op: 'read', path: 'tail.txt', startLine: 1, endLine: 10 }],
                },
              };
            }
            return {
              ok: true,
              model: 'mock',
              parsed: { ok: true, decision: 'SPEAK', intent: 'summary', publicMessage: '已经读完，看到 TAIL_CONTENT_VERIFIED', fileOps: null },
            };
          },
        },
      },
      blackboard: bb,
      chatHistory: chat,
      grantManager: gm,
      fileProxy: fp,
    });

    const resA = await orchA.runMentionTurn({
      content: '@codex 核对一下 tail.txt',
      sender: 'boss',
      taskId: '6',
      grantsByAgent: { codex: grantRes.grant },
    });
    assert.equal(promptsA.length, 3);
    assert.match(promptsA[1], /【宿主机提醒】/);
    assert.match(promptsA[2], /TAIL_CONTENT_VERIFIED/);
    assert.equal(resA.results[0].nudgedEmptyFileOps, true);

    // Case B: Adapter keeps promising without file_ops -> strictly max 1 nudge (2 calls total)
    let callsB = 0;
    const orchB = createRoomOrchestrator({
      adapters: {
        codex: {
          agentId: 'codex',
          displayName: 'Codex',
          mode: 'push',
          healthCheck: async () => ({ ok: true }),
          invoke: async () => {
            callsB += 1;
            return {
              ok: true,
              model: 'mock',
              parsed: { ok: true, decision: 'SPEAK', intent: 'proposal', publicMessage: '我这就补读最后一段', fileOps: null },
            };
          },
        },
      },
      blackboard: bb,
      chatHistory: chat,
      grantManager: gm,
      fileProxy: fp,
    });
    await orchB.runMentionTurn({
      content: '@codex 继续核对',
      sender: 'boss',
      taskId: '6',
      grantsByAgent: { codex: grantRes.grant },
    });
    assert.equal(callsB, 2);

    // Case C: Completed/blocked phrases never trigger nudge (1 call total)
    let callsC = 0;
    const orchC = createRoomOrchestrator({
      adapters: {
        codex: {
          agentId: 'codex',
          displayName: 'Codex',
          mode: 'push',
          healthCheck: async () => ({ ok: true }),
          invoke: async () => {
            callsC += 1;
            return {
              ok: true,
              model: 'mock',
              parsed: { ok: true, decision: 'SPEAK', intent: 'summary', publicMessage: '已经读完，可以收尾', fileOps: null },
            };
          },
        },
      },
      blackboard: bb,
      chatHistory: chat,
      grantManager: gm,
      fileProxy: fp,
    });
    await orchC.runMentionTurn({
      content: '@codex 汇总一下',
      sender: 'boss',
      taskId: '6',
      grantsByAgent: { codex: grantRes.grant },
    });
    assert.equal(callsC, 1);
  } finally {
    gm.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('GrantManager sets pipeline readonly default TTL to 1800000ms and distinguishes GRANT_EXPIRED from GRANT_REVOKED', async () => {
  const root = makeTempDir('warroom-4pack-gm-');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const gm = createGrantManager({
    configPath: path.join(root, 'permissions.json'),
    workspaceRoot: ws,
    persist: false,
  });

  try {
    const pipeGrant = gm.issuePipelineReadonlyGrant({
      agentId: 'hakimi',
      taskId: '6',
      allowedPaths: [ws],
    });
    assert.equal(pipeGrant.ok, true);
    const durationMs = pipeGrant.grant.expires_at_ms - Date.parse(pipeGrant.grant.issued_at);
    assert.equal(durationMs, 1800000);

    const shortGrant = gm.issueGrant({
      agentId: 'codex',
      taskId: '6',
      level: 'L1',
      allowedPaths: [ws],
      ttlMs: 60,
      actorType: 'human',
      actorId: 'boss',
    });
    assert.equal(shortGrant.ok, true);
    await new Promise((r) => setTimeout(r, 130));
    const expiredCheck = gm.validateGrant({
      grantId: shortGrant.grant.grant_id,
      agentId: 'codex',
      taskId: '6',
      requiredLevel: 'L1',
    });
    assert.equal(expiredCheck.ok, false);
    assert.equal(expiredCheck.errorCode, 'GRANT_EXPIRED');

    const manualGrant = gm.issueGrant({
      agentId: 'codex',
      taskId: '6',
      level: 'L1',
      allowedPaths: [ws],
      ttlMs: 60000,
      actorType: 'human',
      actorId: 'boss',
    });
    await gm.revokeAgent({ agentId: 'codex', reason: 'manual_stop', actorType: 'human', actorId: 'boss' });
    const revokedCheck = gm.validateGrant({
      grantId: manualGrant.grant.grant_id,
      agentId: 'codex',
      taskId: '6',
      requiredLevel: 'L1',
    });
    assert.equal(revokedCheck.ok, false);
    assert.equal(revokedCheck.errorCode, 'GRANT_REVOKED');
  } finally {
    gm.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('autonomous mode allows 5 rounds for work with default CircuitBreaker, 1 round for chat, and annotates convergence cause', async () => {
  const root = makeTempDir('warroom-4pack-auto-');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const bb = createBlackboardService({ filePath: path.join(root, 'bb.json') });
  const chat = createChatHistoryService({ filePath: path.join(root, 'chat.json') });
  const gm = createGrantManager({
    configPath: path.join(root, 'permissions.json'),
    workspaceRoot: ws,
    persist: false,
  });

  try {
    // 1. Work directive runs 5 full rounds with default createCircuitBreaker() when 2 peers exchange distinct updates
    const workMsgs = {
      codex: [
        '先拆解数据集加载与标签映射逻辑',
        '重构分类器特征提取，补齐异常捕获',
        '编写边界输入单测覆盖空文本与超长标题',
        '排查并行写入锁超时与重试退避曲线',
        '完成性能基准比对并整理最终改动清单',
      ],
      dafeiyu: [
        '建议先统一 JSON Schema 避免下游解析漂移',
        '提醒检查中文标点切词对召回率的影响',
        '确认错误码需明确区分限流与网络断连',
        '复核内存占用，留意缓存表周期性清理',
        '全部检查点无遗漏，同意进入验收汇总',
      ],
    };
    const workCalls = { codex: 0, dafeiyu: 0 };
    const mkWorkPeer = (id) => ({
      agentId: id,
      displayName: id,
      mode: 'push',
      healthCheck: async () => ({ ok: true }),
      invoke: async () => {
        const idx = workCalls[id];
        workCalls[id] += 1;
        return {
          ok: true,
          model: 'mock',
          parsed: { ok: true, decision: 'SPEAK', intent: 'proposal', publicMessage: workMsgs[id][idx] || `${id}-${idx}`, fileOps: null },
        };
      },
    });
    const orchWork = createRoomOrchestrator({
      adapters: {
        codex: mkWorkPeer('codex'),
        dafeiyu: mkWorkPeer('dafeiyu'),
      },
      blackboard: bb,
      chatHistory: chat,
      circuitBreaker: createCircuitBreaker(),
    });
    const workRes = await orchWork.runAutonomousTurn({
      content: '@all 请检查任务 #6 的分类脚本',
      sender: 'boss',
      topic: 'general',
    });
    assert.equal(workRes.roundsExecuted, 5);
    assert.equal(workRes.convergenceReason, 'max_rounds_reached');
    assert.equal(workCalls.codex, 5);
    assert.equal(workCalls.dafeiyu, 5);

    // 2. Casual chat still runs 1 round
    let chatCalls = 0;
    const orchChat = createRoomOrchestrator({
      adapters: {
        codex: {
          agentId: 'codex',
          displayName: 'Codex',
          mode: 'push',
          healthCheck: async () => ({ ok: true }),
          invoke: async () => {
            chatCalls += 1;
            return {
              ok: true,
              model: 'mock',
              parsed: { ok: true, decision: 'SPEAK', intent: 'reply', publicMessage: '大家好呀', fileOps: null },
            };
          },
        },
      },
      blackboard: bb,
      chatHistory: chat,
      circuitBreaker: createCircuitBreaker(),
    });
    const chatRes = await orchChat.runAutonomousTurn({
      content: '大家好',
      sender: 'boss',
      topic: 'general',
    });
    assert.equal(chatRes.roundsExecuted, 1);
    assert.equal(chatCalls, 1);

    // 3. Convergence message surfaces GRANT_EXPIRED diagnostic when ticket expires mid-turn
    const shortGrant = gm.issueGrant({
      agentId: 'codex',
      taskId: '6',
      executionMode: 'file_proxy',
      level: 'L1',
      allowedPaths: [ws],
      ttlMs: 50,
      actorType: 'human',
      actorId: 'boss',
    });
    await new Promise((r) => setTimeout(r, 90));
    const fp = createFileProxy({ workspaceRoot: ws, snapshotRoot: path.join(root, 'snaps'), grantManager: gm });
    const orchExp = createRoomOrchestrator({
      adapters: {
        codex: {
          agentId: 'codex',
          displayName: 'Codex',
          mode: 'push',
          healthCheck: async () => ({ ok: true }),
          invoke: async () => ({
            ok: true,
            model: 'mock',
            parsed: {
              ok: true,
              decision: 'SPEAK',
              intent: 'proposal',
              publicMessage: '尝试读取文件',
              fileOps: [{ op: 'list', path: '.' }],
            },
          }),
        },
      },
      blackboard: bb,
      chatHistory: chat,
      grantManager: gm,
      fileProxy: fp,
    });
    const expRes = await orchExp.runAutonomousTurn({
      content: '@all 请检查目录',
      sender: 'boss',
      topic: 'general',
      taskId: '6',
      maxRounds: 1,
      grantsByAgent: { codex: shortGrant.grant },
    });
    assert.match(expRes.convergenceMessage, /授权票据已过期/);
    assert.match(expRes.convergenceMessage, /codex/);
  } finally {
    gm.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
