import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ADAPTER_MODES, BaseAgentAdapter } from '../server/adapters/base-adapter.mjs';
import { handleToolCall } from '../server/tools.mjs';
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

function openSseReader(urlStr) {
  const events = [];
  let reqRef = null;
  let resRef = null;
  let buf = '';
  const listeners = new Set();

  const notify = () => {
    for (const fn of listeners) fn();
  };

  const ready = new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    reqRef = http.get(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname + url.search,
      },
      (res) => {
        resRef = res;
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          const frames = buf.split('\n\n');
          buf = frames.pop() || '';
          for (const frame of frames) {
            if (!frame.trim() || frame.startsWith(':')) continue;
            let event = 'message';
            const dataLines = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) {
              let data = dataLines.join('\n');
              try {
                data = JSON.parse(data);
              } catch {}
              events.push({ event, data });
              notify();
            }
          }
        });
        resolve();
      }
    );
    reqRef.on('error', reject);
  });

  const waitFor = (predicate, timeoutMs = 3000) =>
    new Promise((resolve, reject) => {
      const check = () => {
        const hit = events.find(predicate);
        if (hit) {
          listeners.delete(check);
          clearTimeout(timer);
          resolve(hit);
        }
      };
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error(`Timed out waiting for SSE event. Seen: ${events.map((e) => e.event).join(', ')}`));
      }, timeoutMs);
      listeners.add(check);
      check();
    });

  const close = () => {
    try {
      resRef?.destroy();
    } catch {}
    try {
      reqRef?.destroy();
    } catch {}
  };

  return { ready, events, waitFor, close };
}

class StubPushAdapter extends BaseAgentAdapter {
  constructor(agentId, handler) {
    super({ agentId, mode: ADAPTER_MODES.PUSH, displayName: agentId });
    this.handler = handler;
  }
  async healthCheck() {
    return { ok: true, agentId: this.agentId, mode: this.mode };
  }
  async abort(invocationId) {
    return { ok: true, invocationId, status: 'not_running', verifiedTerminated: true, survivingPids: [] };
  }
  async invoke(context, grant) {
    return this.handler(context, grant);
  }
}

function makeTempRoot(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const memoryDir = path.join(root, 'memory');
  const outputDir = path.join(root, 'output');
  const runtimeDir = path.join(root, 'runtime');
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  return { root, memoryDir, outputDir, runtimeDir };
}

test('Phase 3 (3.1): per-topic cursor pagination retrieves >200 messages cleanly without duplicates or cross-room leakage', async () => {
  const { root, memoryDir, outputDir, runtimeDir } = makeTempRoot('warroom-p3-page-');
  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    memoryDir,
    outputDir,
    runtimeDir,
    adapters: [
      new StubPushAdapter('codex', async () => ({
        ok: true,
        state: 'completed',
        parsed: { ok: true, decision: 'PASS', passReason: 'ok' },
      })),
    ],
  });

  try {
    const info = await srv.start();
    const baseUrl = info.url;

    for (let i = 1; i <= 235; i++) {
      await handleToolCall(srv.db, 'boss', 'warroom_post', {
        as_agent: 'boss',
        topic: 'general',
        content: `general-msg-${i}`,
      });
    }
    for (let j = 1; j <= 15; j++) {
      await handleToolCall(srv.db, 'boss', 'warroom_post', {
        as_agent: 'boss',
        topic: 'dm:codex',
        content: `dm-msg-${j}`,
      });
    }

    const stateRes = await httpJson(`${baseUrl}/api/state`);
    assert.equal(stateRes.statusCode, 200);
    assert.equal(stateRes.data.messages.length, 200);

    const collected = [];
    let beforeSeqId = null;
    let guard = 0;
    while (guard++ < 20) {
      const qs = new URLSearchParams({ topic: 'general', limit: '50' });
      if (beforeSeqId !== null) qs.set('before_seq_id', String(beforeSeqId));
      const page = await httpJson(`${baseUrl}/api/messages?${qs.toString()}`);
      assert.equal(page.statusCode, 200);
      assert.equal(page.data?.ok, true);
      assert.ok(page.data.messages.every((m) => m.topic === 'general'));
      collected.unshift(...page.data.messages);
      if (!page.data.hasMore) break;
      beforeSeqId = page.data.oldestSeqId;
    }

    assert.equal(collected.length, 235);
    const uniqueIds = new Set(collected.map((m) => m.id));
    assert.equal(uniqueIds.size, 235);
    assert.equal(collected[0].content, 'general-msg-1');
    assert.equal(collected[234].content, 'general-msg-235');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 3 (3.2): /api/stream?mode=delta emits incremental events without redundant full state floods', async () => {
  const { root, memoryDir, outputDir, runtimeDir } = makeTempRoot('warroom-p3-sse-');
  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    memoryDir,
    outputDir,
    runtimeDir,
    adapters: [
      new StubPushAdapter('codex', async () => ({
        ok: true,
        state: 'completed',
        parsed: { ok: true, decision: 'PASS', passReason: 'ok' },
      })),
    ],
  });

  let sse = null;
  try {
    const info = await srv.start();
    const baseUrl = info.url;
    const humanHeaders = { 'X-Human-Token': srv.controlAuth.getHumanToken() };

    sse = openSseReader(`${baseUrl}/api/stream?mode=delta`);
    await sse.ready;
    await sse.waitFor((e) => e.event === 'state');
    const initialStateCount = sse.events.filter((e) => e.event === 'state').length;
    assert.equal(initialStateCount, 1);

    await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'note:self', content: '增量SSE测试消息' },
    });
    const msgEvt = await sse.waitFor((e) => e.event === 'message:new' && e.data?.message?.content === '增量SSE测试消息');
    assert.equal(msgEvt.data.message.topic, 'note:self');

    await httpJson(`${baseUrl}/api/task/create`, {
      method: 'POST',
      body: { title: 'Delta Task', description: 'Check task:update SSE', autoDispatch: false },
    });
    const taskEvt = await sse.waitFor((e) => e.event === 'task:update' && e.data?.task?.title === 'Delta Task');
    assert.equal(taskEvt.data.task.status, 'open');

    await httpJson(`${baseUrl}/api/blackboard/pin`, {
      method: 'POST',
      headers: humanHeaders,
      body: { text: 'Delta Pin Card' },
    });
    const bbEvt = await sse.waitFor(
      (e) => e.event === 'blackboard:update' && e.data?.blackboard?.pinned_cards?.some((c) => c.text === 'Delta Pin Card')
    );
    assert.ok(bbEvt);

    // Ensure no extra full state snapshots were pushed for these incremental actions
    assert.equal(sse.events.filter((e) => e.event === 'state').length, 1);
  } finally {
    sse?.close();
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 3 (3.3): channel timeouts go to channel_faults (not unverified_outputs), protocol errors stay in unverified_outputs, and autonomous skips cooled-down faults', async () => {
  const { root, memoryDir, outputDir, runtimeDir } = makeTempRoot('warroom-p3-fault-');
  let codexCalls = 0;
  let codexMode = 'timeout';
  let dafeiyuCalls = 0;

  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    memoryDir,
    outputDir,
    runtimeDir,
    adapters: [
      new StubPushAdapter('codex', async () => {
        codexCalls += 1;
        if (codexMode === 'timeout') {
          return {
            ok: false,
            state: 'timed_out',
            errorCode: 'CODEX_IDLE_TIMEOUT',
            error: 'Codex 空闲超时 (15000ms)',
          };
        }
        return {
          ok: false,
          state: 'failed',
          errorCode: 'MISSING_ROOM_META',
          parsed: {
            ok: false,
            errorCode: 'MISSING_ROOM_META',
            errors: ['缺少尾部 <room_meta>...</room_meta> 协议块'],
            rawCleaned: '未带协议块的模型文本',
          },
          error: '未通过协议校验',
        };
      }),
      new StubPushAdapter('dafeiyu', async () => {
        dafeiyuCalls += 1;
        return {
          ok: true,
          state: 'completed',
          parsed: { ok: true, decision: 'SPEAK', intent: 'proposal', publicMessage: '大肥鱼正常接龙回复，未被超时阻塞。' },
        };
      }),
    ],
  });

  try {
    const info = await srv.start();
    const baseUrl = info.url;
    const humanHeaders = { 'X-Human-Token': srv.controlAuth.getHumanToken() };

    // 1. Autonomous turn: codex times out -> recorded in channel_faults (NOT unverified_outputs), dafeiyu still responds!
    // In round 2, codex is in fault cooldown and skipped without blocking dafeiyu.
    const autoRes = await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: {
        sender: 'boss',
        topic: 'general',
        chatMode: 'autonomous',
        maxRounds: 2,
        content: '大家讨论一下架构方案',
        wait: true,
      },
    });
    assert.equal(autoRes.statusCode, 200);
    assert.equal(codexCalls, 1);
    assert.ok(dafeiyuCalls >= 1);

    const winAfterTimeout = srv.chatHistory.getRollingWindow({ limit: 40 });
    assert.equal(winAfterTimeout.unverified_outputs.length, 0);
    assert.equal(winAfterTimeout.channel_faults.length, 1);
    assert.equal(winAfterTimeout.channel_faults[0].agent_id, 'codex');
    assert.equal(winAfterTimeout.channel_faults[0].error_code, 'CODEX_IDLE_TIMEOUT');

    // 2. Dismiss channel fault via POST /api/faults/dismiss
    const dismissRes = await httpJson(`${baseUrl}/api/faults/dismiss`, {
      method: 'POST',
      headers: humanHeaders,
      body: { id: winAfterTimeout.channel_faults[0].id },
    });
    assert.equal(dismissRes.statusCode, 200);
    assert.equal(dismissRes.data?.ok, true);
    assert.equal(srv.chatHistory.getRollingWindow({ limit: 40 }).channel_faults.length, 0);

    // 3. Protocol violation (MISSING_ROOM_META) still goes to unverified_outputs (NOT channel_faults)
    codexMode = 'protocol';
    const mentionRes = await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: {
        sender: 'boss',
        topic: 'general',
        chatMode: 'mention',
        content: '@codex 请输出方案',
        wait: true,
      },
    });
    assert.equal(mentionRes.statusCode, 200);

    const winAfterProto = srv.chatHistory.getRollingWindow({ limit: 40 });
    assert.equal(winAfterProto.channel_faults.length, 0);
    assert.equal(winAfterProto.unverified_outputs.length, 1);
    assert.equal(winAfterProto.unverified_outputs[0].error_code, 'MISSING_ROOM_META');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
