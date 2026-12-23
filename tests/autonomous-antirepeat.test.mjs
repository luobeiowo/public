import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBlackboardService } from '../server/core/memory/blackboard.mjs';
import { createChatHistoryService } from '../server/core/memory/chat-history.mjs';
import { computeTextSimilarity, createRoomOrchestrator } from '../server/core/orchestrator.mjs';
import { createFileProxy } from '../server/core/security/file-proxy.mjs';
import { createGrantManager } from '../server/core/security/grant-manager.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('computeTextSimilarity returns >= 0.55 for Chinese repeats and < 0.35 for distinct views', () => {
  const a = '建议把自由群聊的纯讨论限制在两轮以内，防止同一成员一直复读浪费 Token！';
  const b = '建议把自由群聊纯讨论限制在两轮以内，避免同一成员持续复读浪费 Token。';
  const c = '数据库索引需要补一个联合查询字段，顺便压测 SQLite WAL 模式下的写入耗时。';

  const simRepeat = computeTextSimilarity(a, b);
  const simDistinct = computeTextSimilarity(a, c);
  assert.ok(simRepeat >= 0.55, `Expected repeat similarity >= 0.55, got ${simRepeat}`);
  assert.ok(simDistinct < 0.35, `Expected distinct similarity < 0.35, got ${simDistinct}`);
  assert.equal(computeTextSimilarity('**你好，世界！**', '你好世界'), 1);
  assert.equal(computeTextSimilarity('', '非空'), 0);
});

test('autonomous suppresses repeated pure-discussion speech as PASS without duplicating chatHistory', async () => {
  const root = makeTempDir('warroom-antirepeat-');
  const bb = createBlackboardService({ filePath: path.join(root, 'bb.json') });
  const chat = createChatHistoryService({ filePath: path.join(root, 'chat.json') });

  try {
    let dafeiyuCalls = 0;
    let codexCalls = 0;
    const seenPrompts = [];

    const orch = createRoomOrchestrator({
      adapters: {
        dafeiyu: {
          agentId: 'dafeiyu',
          displayName: '大肥鱼',
          mode: 'push',
          healthCheck: async () => ({ ok: true }),
          invoke: async (ctx) => {
            dafeiyuCalls += 1;
            seenPrompts.push(ctx.prompt);
            const msg =
              dafeiyuCalls === 1
                ? '我认为当前架构的核心风险在于缺少单人独角戏收敛和复读折叠，容易白烧 Token。'
                : '我认为当前架构的核心风险还是在于缺少单人独角戏收敛和复读折叠，容易白烧 Token！';
            return {
              ok: true,
              model: 'mock',
              parsed: { ok: true, decision: 'SPEAK', intent: 'proposal', publicMessage: msg, fileOps: null },
            };
          },
        },
        codex: {
          agentId: 'codex',
          displayName: 'Codex',
          mode: 'push',
          healthCheck: async () => ({ ok: true }),
          invoke: async () => {
            codexCalls += 1;
            return {
              ok: true,
              model: 'mock',
              parsed: { ok: true, decision: 'PASS', passReason: '已阅无补充' },
            };
          },
        },
      },
      blackboard: bb,
      chatHistory: chat,
    });

    const res = await orch.runAutonomousTurn({
      content: '@all 大家评估一下自由群聊架构风险',
      sender: 'boss',
      topic: 'general',
    });

    assert.equal(res.ok, true);
    assert.equal(res.roundsExecuted, 2);
    assert.equal(res.convergenceReason, 'single_speaker_converged');
    assert.equal(dafeiyuCalls, 2);
    assert.equal(codexCalls, 2);
    assert.match(seenPrompts[1], /严禁复述自己已表达过的观点/);

    const round2Dafeiyu = res.rounds[1].turns.find((t) => t.agentId === 'dafeiyu');
    assert.equal(round2Dafeiyu.decision, 'PASS');
    assert.equal(round2Dafeiyu.repeatSuppressed, true);
    assert.ok(round2Dafeiyu.similarity >= 0.55);

    const dafeiyuMsgs = chat.getRollingWindow({ limit: 20 }).messages.filter((m) => m.sender === 'dafeiyu');
    assert.equal(dafeiyuMsgs.length, 1, 'Suppressed repeat must not append a duplicate chat message');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('autonomous triggers single_speaker_converged when same member monologues 2 rounds with no file_ops', async () => {
  const root = makeTempDir('warroom-monologue-');
  const bb = createBlackboardService({ filePath: path.join(root, 'bb.json') });
  const chat = createChatHistoryService({ filePath: path.join(root, 'chat.json') });

  try {
    let calls = 0;
    const orch = createRoomOrchestrator({
      adapters: {
        dafeiyu: {
          agentId: 'dafeiyu',
          displayName: '大肥鱼',
          mode: 'push',
          healthCheck: async () => ({ ok: true }),
          invoke: async () => {
            calls += 1;
            const msg =
              calls === 1
                ? '第一点先看缓存淘汰策略与过期时间窗口设计是否合理。'
                : '第二点建议补充错误码映射表并核查前端超时提示弹窗。';
            return {
              ok: true,
              model: 'mock',
              parsed: { ok: true, decision: 'SPEAK', intent: 'proposal', publicMessage: msg, fileOps: null },
            };
          },
        },
        codex: {
          agentId: 'codex',
          displayName: 'Codex',
          mode: 'push',
          healthCheck: async () => ({ ok: true }),
          invoke: async () => ({
            ok: true,
            model: 'mock',
            parsed: { ok: true, decision: 'PASS', passReason: '暂时旁听' },
          }),
        },
      },
      blackboard: bb,
      chatHistory: chat,
    });

    const res = await orch.runAutonomousTurn({
      content: '@all 大家头脑风暴一下改进方案',
      sender: 'boss',
      topic: 'general',
    });

    assert.equal(res.roundsExecuted, 2);
    assert.equal(res.convergenceReason, 'single_speaker_converged');
    assert.equal(calls, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('autonomous does NOT early-converge single L1+ member performing real file_ops across multiple rounds', async () => {
  const root = makeTempDir('warroom-fileops-keepgoing-');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'a.txt'), 'ALPHA_CONTENT', 'utf8');
  fs.writeFileSync(path.join(ws, 'b.txt'), 'BETA_CONTENT', 'utf8');
  fs.writeFileSync(path.join(ws, 'c.txt'), 'GAMMA_CONTENT', 'utf8');

  const gm = createGrantManager({
    configPath: path.join(root, 'permissions.json'),
    workspaceRoot: ws,
    persist: false,
  });
  const fp = createFileProxy({
    workspaceRoot: ws,
    snapshotRoot: path.join(root, 'snaps'),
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

    const files = ['a.txt', 'b.txt', 'c.txt'];
    let step = 0;
    const orch = createRoomOrchestrator({
      adapters: {
        codex: {
          agentId: 'codex',
          displayName: 'Codex',
          mode: 'push',
          healthCheck: async () => ({ ok: true }),
          invoke: async (ctx) => {
            if (ctx.prompt.includes('【宿主机 FileProxy 只读返回')) {
              return {
                ok: true,
                model: 'mock',
                parsed: {
                  ok: true,
                  decision: 'SPEAK',
                  intent: 'summary',
                  publicMessage: `已核对完文件步骤 ${step}，准备检查下一个文件。`,
                  fileOps: null,
                },
              };
            }
            const file = files[step];
            step += 1;
            return {
              ok: true,
              model: 'mock',
              parsed: {
                ok: true,
                decision: 'SPEAK',
                intent: 'proposal',
                publicMessage: `核对 ${file} 的真实内容`,
                fileOps: [{ op: 'read', path: file, startLine: 1, endLine: 10 }],
              },
            };
          },
        },
      },
      blackboard: bb,
      chatHistory: chat,
      grantManager: gm,
      fileProxy: fp,
    });

    const res = await orch.runAutonomousTurn({
      content: '@all 逐个核对三个审查文件',
      sender: 'boss',
      taskId: '6',
      maxRounds: 3,
      grantsByAgent: { codex: grantRes.grant },
    });

    assert.equal(res.roundsExecuted, 3, 'Real file_ops turns must NOT trigger early single-speaker convergence');
    assert.equal(res.convergenceReason, 'max_rounds_reached');
    assert.equal(step, 3);
  } finally {
    gm.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
