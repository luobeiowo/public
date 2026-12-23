import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { ADAPTER_MODES, BaseAgentAdapter } from '../server/adapters/base-adapter.mjs';
import {
  buildCodexArgs,
  buildCodexEnv,
  CodexAdapter,
  createCodexJsonlParser,
} from '../server/adapters/codex-adapter.mjs';
import { isPidAlive } from '../server/core/process-killer.mjs';
import { createCircuitBreaker, createTaskStateMachine } from '../server/core/state-machine.mjs';

function createMockSpawn(scriptedRuns) {
  let runIdx = 0;
  return (_bin, _args, _opts) => {
    const lines = scriptedRuns[Math.min(runIdx++, scriptedRuns.length - 1)];
    const child = new EventEmitter();
    child.pid = 70000 + runIdx;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => {
      for (const l of lines) {
        child.stdout.write(`${JSON.stringify(l)}\n`);
      }
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0);
    });
    return child;
  };
}

test('BaseAgentAdapter enforces required fields and abstract methods', async () => {
  assert.throws(() => new BaseAgentAdapter({ agentId: '', mode: ADAPTER_MODES.PUSH }));
  assert.throws(() => new BaseAgentAdapter({ agentId: 'x', mode: 'invalid' }));
  const base = new BaseAgentAdapter({ agentId: 'test', mode: ADAPTER_MODES.PULL });
  await assert.rejects(() => base.invoke({}, {}, null), /Not implemented/);
  await assert.rejects(() => base.abort('id'), /Not implemented/);
  await assert.rejects(() => base.healthCheck(), /Not implemented/);
});

test('buildCodexEnv strips secrets/unrelated vars and only injects proxy when explicitly configured', () => {
  const fakeEnv = {
    SystemRoot: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\tester',
    DEEPSEEK_API_KEY: 'sk-secret-deepseek',
    GEMINI_API_KEY: 'AIza-secret-gemini',
    WARROOM_CANARY_ENV: 'CANARY_SHOULD_BE_STRIPPED',
    HTTP_PROXY: 'http://stale-proxy:9999',
    NO_PROXY: 'stale.local',
  };
  const clean = buildCodexEnv({ sourceEnv: fakeEnv });
  assert.equal(clean.USERPROFILE, 'C:\\Users\\tester');
  assert.equal(clean.PYTHONUTF8, '1');
  assert.equal(clean.DEEPSEEK_API_KEY, undefined);
  assert.equal(clean.GEMINI_API_KEY, undefined);
  assert.equal(clean.WARROOM_CANARY_ENV, undefined);
  assert.equal(clean.HTTP_PROXY, undefined);
  assert.equal(clean.NO_PROXY, undefined);

  const withProxy = buildCodexEnv({
    sourceEnv: fakeEnv,
    proxyConfig: { httpsProxy: 'http://127.0.0.1:7890', noProxy: '127.0.0.1,localhost' },
  });
  assert.equal(withProxy.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(withProxy.NO_PROXY, '127.0.0.1,localhost');
});

test('buildCodexArgs includes hardening flags, fixed model, and disabled features', () => {
  const args = buildCodexArgs({ sandboxDir: 'D:\\sandbox', model: 'gpt-6-luna' });
  assert.equal(args[0], '--no-daemon');
  assert.equal(args[1], 'exec');
  assert.ok(args.includes('--ignore-user-config'));
  assert.ok(args.includes('--ignore-rules'));
  assert.ok(args.includes('--ephemeral'));
  assert.ok(args.includes('--sandbox'));
  assert.ok(args.includes('read-only'));
  assert.ok(args.includes('gpt-6-luna'));
  assert.ok(args.includes('shell_tool'));
  assert.ok(args.includes('unified_exec'));
  assert.equal(args.at(-1), '-');
});

test('createCodexJsonlParser extracts text, usage, and tool items', () => {
  const p = createCodexJsonlParser();
  p.feedLine(JSON.stringify({ type: 'thread.started', thread_id: 'th_1' }));
  p.feedLine(JSON.stringify({ type: 'turn.started' }));
  p.feedLine(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'OK' } }));
  p.feedLine(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } }));
  const st = p.getState();
  assert.equal(st.threadId, 'th_1');
  assert.equal(st.text, 'OK');
  assert.equal(st.turnCompleted, true);
  assert.equal(st.usage.totalTokens, 120);
  assert.equal(st.observedToolItems.length, 0);
});

test('CodexAdapter enforces L0-only gate when osIsolationVerified is false', async () => {
  const adapter = new CodexAdapter({ osIsolationVerified: false });
  const res = await adapter.invoke({ prompt: 'test' }, { level: 'L1' });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'OS_ISOLATION_NOT_VERIFIED');
});

test('CodexAdapter integrates StateMachine & CircuitBreaker and retries invalid_output once before succeeding', async () => {
  const tmpSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mock-sb-'));
  try {
    const mockSpawn = createMockSpawn([
      [
        { type: 'turn.started' },
        { type: 'item.completed', item: { type: 'agent_message', text: '忘记写尾部标签的正文' } },
        { type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } },
      ],
      [
        { type: 'turn.started' },
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: '修复后的方案。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal"}\n</room_meta>',
          },
        },
        { type: 'turn.completed', usage: { input_tokens: 60, output_tokens: 15 } },
      ],
    ]);

    const adapter = new CodexAdapter({ sandboxDir: tmpSandbox, spawnFn: mockSpawn });
    const sm = createTaskStateMachine();
    const cb = createCircuitBreaker({ maxCallsPerTask: 5 });

    const res = await adapter.invoke(
      { prompt: '评审方案', taskId: 'tsk_m1', stateMachine: sm, circuitBreaker: cb },
      { level: 'L0' }
    );
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 2);
    assert.equal(res.parsed.decision, 'SPEAK');
    assert.equal(cb.getStatus('tsk_m1').task.calls, 2);
    assert.equal(cb.getStatus('tsk_m1').task.totalTokens, 135);
    assert.equal(sm.getInvocation(res.invocationId).state, 'completed');
  } finally {
    fs.rmSync(tmpSandbox, { recursive: true, force: true });
  }
});

test('CodexAdapter fails closed after two invalid_output attempts', async () => {
  const tmpSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fail-sb-'));
  try {
    const badRun = [
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: '依然没有 room_meta' } },
      { type: 'turn.completed', usage: { input_tokens: 40, output_tokens: 5 } },
    ];
    const adapter = new CodexAdapter({ sandboxDir: tmpSandbox, spawnFn: createMockSpawn([badRun, badRun]) });
    const res = await adapter.invoke({ prompt: '评审' }, { level: 'L0' });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'INVALID_OUTPUT');
    assert.equal(res.parsed.canPublish, false);
    assert.equal(res.parsed.canApplySideEffects, false);
  } finally {
    fs.rmSync(tmpSandbox, { recursive: true, force: true });
  }
});

test('CodexAdapter kills real child process cleanly on idle timeout and returns verified KillReport', async () => {
  const tmpSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-kill-sb-'));
  let spawnedPid = 0;
  try {
    const adapter = new CodexAdapter({
      sandboxDir: tmpSandbox,
      binaryPath: process.execPath,
      idleTimeoutMs: 250,
      totalTimeoutMs: 2000,
      spawnFn: (_bin, _args, opts) => {
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
          cwd: opts.cwd,
          env: opts.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        spawnedPid = child.pid;
        return child;
      },
    });

    const sm = createTaskStateMachine();
    const res = await adapter.invoke({ prompt: 'hang', stateMachine: sm }, { level: 'L0' });
    assert.equal(res.ok, false);
    assert.equal(res.state, 'timed_out');
    assert.equal(res.killReport.verifiedTerminated, true);
    assert.equal(isPidAlive(spawnedPid), false);
    assert.equal(sm.getInvocation(res.invocationId).state, 'timed_out');
  } finally {
    if (spawnedPid && isPidAlive(spawnedPid)) {
      try { process.kill(spawnedPid, 'SIGKILL'); } catch {}
    }
    fs.rmSync(tmpSandbox, { recursive: true, force: true });
  }
});
