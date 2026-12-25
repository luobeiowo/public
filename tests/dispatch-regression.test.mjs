import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createWarroomServer } from '../server/web-bridge.mjs';
import { createRoomOrchestrator } from '../server/core/orchestrator.mjs';
import { createCircuitBreaker } from '../server/core/state-machine.mjs';
import { createDeepSeekAdapter } from '../server/adapters/deepseek-adapter.mjs';
import { createAntigravityAdapter } from '../server/adapters/antigravity-adapter.mjs';
import { createMcpBridgeClient } from '../server/mcp-server.mjs';
import { handleToolCall } from '../server/tools.mjs';

function stub(agentId, invoke) {
  return { agentId, mode: 'push', healthCheck: async () => ({ ok: true }), invoke };
}
const speak = (publicMessage, intent = 'proposal') => ({ ok: true, parsed: { ok: true, decision: 'SPEAK', publicMessage, intent } });
async function room(t, adapters = [], limits = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-'));
  const srv = createWarroomServer({
    host: '127.0.0.1', port: 0, adapters, workspaceRoot: root, dbPath: path.join(root, 'test.db'),
    outputDir: path.join(root, 'output'), remoteAuthPath: path.join(root, 'remote-auth.json'),
    circuitBreaker: createCircuitBreaker(limits),
  });
  t.after(async () => { await srv.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { url } = await srv.start();
  const api = async (route, body, headers = {}) => {
    const res = await fetch(url + '/api/' + route, body ? {
      method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers },
    } : {});
    return res.json();
  };
  const create = async (extra = {}) => (await api('task/create', {
    title: '验证', description: '测试任务', autoDispatch: false, ...extra,
  })).task.id;
  const update = (task_id, action, sender = 'boss', extra = {}) =>
    api('task/update', { task_id, action, sender, autoHandoff: false, ...extra });
  return { srv, api, create, update, url, root };
}

test('标准任务不能跳步、自审或冒用强制结案，退回后可以重提', async (t) => {
  const { srv, create, update, api } = await room(t);
  const id = await create({ reviewer: 'hakimi' });
  for (const action of ['approve', 'complete', 'submit_for_review']) {
    assert.equal((await update(id, action, 'codex')).ok, false);
  }
  assert.equal((await update(id, 'claim', 'codex')).task.status, 'claimed');
  assert.equal((await update(id, 'complete', 'codex', { force: true })).ok, false);
  assert.equal((await handleToolCall(srv.db, 'codex', 'warroom_task_update', {
    task_id: id, action: 'complete', as_agent: 'boss', force: true,
  })).ok, false);
  assert.equal((await api('task/update', { task_id: id, action: 'complete', force: true }, { 'x-human-token': 'invalid' })).ok, false);
  assert.equal((await update(id, 'submit_for_review', 'codex')).task.status, 'in_review');
  assert.equal((await update(id, 'approve', 'codex')).ok, false);
  assert.equal((await update(id, 'approve', 'dafeiyu')).ok, false);
  assert.equal((await update(id, 'request_changes', 'hakimi')).task.status, 'changes_requested');
  assert.equal((await update(id, 'submit_for_review', 'codex')).task.status, 'in_review');
  assert.equal((await update(id, 'approve', 'hakimi')).task.status, 'approved');
  assert.equal((await update(id, 'complete', 'codex')).task.status, 'done');
  assert.equal((await update(id, 'start')).ok, false);
  assert.equal((await update(id, 'reopen')).task.status, 'open');
  assert.equal((await update(id, 'complete', 'boss', { force: true })).task.status, 'done');
});

test('快速直通与提审闭环保留各自结案路径', async (t) => {
  const { create, update } = await room(t);
  const fast = await create({ pipeline_template: 'fast', assignee: 'codex' });
  assert.equal((await update(fast, 'complete', 'codex')).task.status, 'done');
  const review = await create({ pipeline_template: 'review_first', assignee: 'codex', reviewer: 'hakimi' });
  assert.equal((await update(review, 'complete', 'codex')).ok, false);
  assert.equal((await update(review, 'submit_for_review', 'codex')).task.status, 'in_review');
  assert.equal((await update(review, 'complete', 'codex')).ok, false);
  assert.equal((await update(review, 'complete', 'hakimi')).task.status, 'done');
});

test('任务派发、续跑与交接共享预算，普通消息和其他任务互相独立', async (t) => {
  const calls = [];
  const invoke = async ({ taskId, budgetId, circuitBreaker }) => {
    calls.push([taskId, budgetId]);
    circuitBreaker.recordInvocation({ taskId: budgetId, inputTokens: 4 });
    return speak('收到');
  };
  const { api, create, update } = await room(t, [stub('codex', invoke), stub('hakimi', invoke)], { maxCallsPerTask: 2 });
  const id = await create({ assignee: 'codex', reviewer: 'hakimi', autoDispatch: true, wait: true });
  assert.deepEqual(calls, [[String(id), String(id)]]);
  await update(id, 'submit_for_review', 'codex', { autoHandoff: true, wait: true });
  const post = (taskId) => api('post', { content: '@codex 继续', taskId, chatMode: 'mention', wait: true });
  const stopped = await post(id);
  assert.equal(stopped.convergenceNotice?.reason, 'CALL_LIMIT_EXCEEDED');
  assert.equal(stopped.kernel.circuitBreaker.task.totalTokens, 8);
  assert.equal(calls.length, 2);
  const other = await create();
  assert.equal((await post(other)).kernel.circuitBreaker.task.calls, 1);
  for (let i = 0; i < 3; i++) assert.equal((await post('default')).kernel.circuitBreaker.task.calls, 1);
  assert.equal(calls.length, 6);
});

test('后台适配器异常可见，服务仍能接单', async (t) => {
  let fail = true;
  const { api, srv } = await room(t, [stub('codex', async () => {
    if (fail) throw new Error('模拟异常，不应原样展示');
    return speak('正常');
  })]);
  await api('post', { content: '@codex 测试', chatMode: 'mention' });
  for (let i = 0; i < 50 && !srv.getFullState().kernel.convergenceNotice; i++) await delay(10);
  const state = await api('state');
  assert.equal(state.kernel.convergenceNotice?.reason, 'orchestration_failed');
  assert.doesNotMatch(state.kernel.convergenceNotice.message, /模拟异常/);
  assert.deepEqual(state.inflight, []);
  fail = false;
  assert.equal((await api('post', { content: '@codex 再试', wait: true })).ok, true);
  assert.equal((await api('state')).messages.at(-1).content, '正常');
});

test('延迟退出的旧轮不得清理同一成员的新轮提示或写入旧回复', async (t) => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const started = [Promise.withResolvers(), Promise.withResolvers()];
  let index = 0;
  const { api } = await room(t, [stub('codex', async () => {
    const i = index++;
    started[i].resolve();
    return gates[i].promise;
  })]);
  const send = (msg) => api('post', { content: '@codex ' + msg, wait: true });
  const old = send('旧');
  await started[0].promise;
  const current = send('新');
  await started[1].promise;
  gates[0].resolve(speak('过期回复'));
  await old;
  const mid = await api('state');
  gates[1].resolve(speak('新回复'));
  await current;
  assert.deepEqual(mid.inflight.map(x => x.target), ['codex']);
  const end = await api('state');
  assert.deepEqual(end.inflight, []);
  assert.deepEqual(end.messages.filter(x => x.sender === 'codex').map(x => x.content), ['新回复']);
});

test('六人接龙覆盖后排，单轮聊天跨消息轮换，点名仍精准', async () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const seen = [];
  const adapters = Object.fromEntries(ids.map(id => [id, stub(id, async () => { seen.push(id); return speak(id); })]));
  const orch = createRoomOrchestrator({ adapters });
  const res = await orch.runAutonomousTurn({ content: '请检查代码', maxRounds: 2 });
  assert.equal(new Set(res.rounds.flatMap(r => r.candidates)).size, 6);
  seen.length = 0;
  for (let i = 0; i < 2; i++) await orch.runAutonomousTurn({ content: '你好' });
  assert.equal(new Set(seen).size, 6);
  seen.length = 0;
  await orch.runAutonomousTurn({ content: '@e 请检查代码' });
  assert.deepEqual(seen, ['e']);
});

test('互审按时间顺序保存，允许两次修订并在第三次审查后给出结论', async (t) => {
  let approves = false;
  const { api, srv } = await room(t, [
    stub('codex', async () => speak('稿件')),
    stub('hakimi', async () => speak('审查', approves ? 'review_approved' : 'review_correction')),
  ]);
  const first = await api('post', { content: '互审', chatMode: 'cross-review', wait: true });
  assert.equal(first.ok, false);
  assert.equal(first.verdict, 'max_rework_reached');
  assert.equal(first.convergenceNotice.reason, 'max_rework_reached');
  assert.deepEqual((await api('state')).messages.slice(1).map(x => x.sender), ['codex', 'hakimi', 'codex', 'hakimi', 'codex', 'hakimi']);
  const review = (maxReworkRounds) => srv.orchestrator.runCrossReview({ authorAgent: 'codex', reviewerAgent: 'hakimi', prompt: '测试', maxReworkRounds });
  const rejected = await review(2);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.authorTurns.length, 3);
  assert.equal(rejected.reviewTurns.length, 3);
  assert.equal((await review(0)).reviewTurns.length, 1);
  approves = true;
  assert.equal((await review(0)).verdict, 'approved');
});

test('按任务指定的主笔和互评人处理，最后一次复审仍可通过', async (t) => {
  const calls = [];
  const { create, api } = await room(t, [
    stub('dafeiyu', async ctx => {
      calls.push(ctx.budgetId);
      return speak('主笔方案');
    }),
    stub('codex', async ctx => {
      calls.push(ctx.budgetId);
      return speak('已审', ctx.round === 3 ? 'review_approved' : 'review_correction');
    }),
  ]);
  const id = await create({ assignee: 'dafeiyu', reviewer: 'codex' });
  const res = await api('post', { content: '审查', chatMode: 'cross-review', taskId: id, wait: true });
  assert.equal(res.ok, true);
  assert.equal(res.verdict, 'approved');
  assert.deepEqual(calls, Array(6).fill(String(id)));
});

test('分页省略和非法值使用 40，显式参数限制在 1 到 100', async (t) => {
  const { api, srv } = await room(t);
  for (let i = 0; i < 105; i++) await handleToolCall(srv.db, 'boss', 'warroom_post', { content: String(i) });
  for (const [q, n] of [['', 40], ['?limit=', 40], ['?limit=abc', 40], ['?limit=0', 1], ['?limit=200', 100]]) {
    assert.equal((await api('messages' + q)).messages.length, n);
  }
});

test('模型明确上报的美元费用触发预算，缺失金额有独立标记', async () => {
  const cb = createCircuitBreaker({ maxBudgetUsd: 0.5 });
  const ad = createDeepSeekAdapter({ apiKey: 'stub', requestFn: async () => ({
    statusCode: 200, json: { usage: { cost_usd: 0.5 }, choices: [{ message: { content: '<room_meta>{"decision":"PASS","reason":"测试"}</room_meta>' } }] },
  }) });
  await ad.invoke({ taskId: 'a', circuitBreaker: cb });
  assert.equal(cb.checkBeforeInvoke({ taskId: 'a' }).errorCode, 'BUDGET_LIMIT_EXCEEDED');
  cb.recordInvocation({ taskId: 'b' });
  assert.equal(cb.getStatus('b').task.unpricedCalls, 1);
});

test('限流重试计入实际请求次数，预算耗尽后不会再发起请求', async () => {
  let count = 0;
  const ad = createDeepSeekAdapter({ apiKey: 'stub', retryDelayMs: 1, requestFn: async () => {
    count++;
    return { statusCode: 429 };
  } });
  const cb = createCircuitBreaker({ maxCallsPerTask: 1 });
  const result = await ad.invoke({ taskId: '1', circuitBreaker: cb });
  assert.equal(result.errorCode, 'CALL_LIMIT_EXCEEDED');
  assert.equal(count, 1);
  assert.equal(cb.getStatus('1').task.calls, 1);
});

test('全部通道故障后尊重冷却期，保留重试任务编号，附件不记为送达', async (t) => {
  let calls = 0;
  let delivered = 0;
  const codex = stub('codex', async () => {
    calls++;
    return { ok: false, state: 'timed_out', errorCode: 'TIMEOUT' };
  });
  const { srv } = await room(t, [codex]);
  const orch = createRoomOrchestrator({
    adapters: { codex }, chatHistory: srv.chatHistory,
    attachmentResolver: { resolveTurnContext: ctx => ({ ...ctx, commitDeliveries: () => { delivered++; } }) },
  });
  const result = await orch.runAutonomousTurn({ content: '继续检查文件', taskId: '18' });
  assert.equal(calls, 1);
  assert.equal(result.convergenceReason, 'no_available_agents');
  assert.equal(delivered, 0);
  assert.equal(srv.chatHistory.getRollingWindow().channel_faults.at(-1).task_id, '18');
});

test('首批成员全部沉默时仍给剩余成员发言机会', async () => {
  const seen = new Set();
  const adapters = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map(id => [id, stub(id, async () => {
    seen.add(id);
    return { ok: true, parsed: { ok: true, decision: 'PASS' } };
  })]));
  const result = await createRoomOrchestrator({ adapters }).runAutonomousTurn({ content: '检查代码', maxRounds: 2 });
  assert.equal(seen.size, 6);
  assert.equal(result.convergenceReason, 'all_pass');
});

test('主动汇报同时点名和交接时，审查员只被唤醒一次，其他队友沿用任务预算', async (t) => {
  const calls = [];
  const member = id => stub(id, async ctx => {
    calls.push([id, ctx.budgetId]);
    return speak(id);
  });
  const { srv, root, url, create } = await room(t, [member('codex'), member('dafeiyu')]);
  const pull = createAntigravityAdapter({ agentId: 'hakimi', controlAuth: srv.controlAuth, grantManager: srv.grantManager });
  srv.registry.register(pull);
  srv.orchestrator.registerAdapter(pull);
  srv.controlAuth.rotateBootstrapKey('hakimi');
  const client = createMcpBridgeClient({ baseUrl: url, agentId: 'hakimi', bootstrapKeyPath: path.join(root, 'data', 'runtime', 'mcp-hakimi.key') });
  await client.openSession();
  try {
    const id = await create({ assignee: 'hakimi', reviewer: 'codex' });
    const res = await client.callTool('warroom_pull_post', {
      content: '请 @codex 审查，@dafeiyu 旁听', task_id: id, task_action: 'submit_for_review', wait: true,
    });
    assert.equal(res.task_update.task.status, 'in_review');
    assert.deepEqual(calls, [['codex', String(id)], ['dafeiyu', String(id)]]);
  } finally {
    await client.close();
  }
});
