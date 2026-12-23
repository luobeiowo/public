import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createCircuitBreaker, createTaskStateMachine } from '../server/core/state-machine.mjs';
import { isPidAlive, killProcessTree } from '../server/core/process-killer.mjs';

test('TaskStateMachine enforces valid transitions, terminate_pending lock, and never masks timeouts as completed', () => {
  const sm = createTaskStateMachine();
  const inv = sm.createInvocation({ agentId: 'codex', taskId: 'tsk_1', mode: 'autonomous' });
  assert.equal(inv.state, 'queued');

  assert.equal(sm.transition(inv.invocation_id, 'running').ok, true);
  assert.equal(sm.transition(inv.invocation_id, 'timed_out', { reason: '90s idle' }).ok, true);

  // Terminal timed_out cannot become completed
  const maskAttempt = sm.transition(inv.invocation_id, 'completed');
  assert.equal(maskAttempt.ok, false);
  assert.equal(maskAttempt.errorCode, 'INVALID_STATE_TRANSITION');

  // Unverified emergency stop puts agent into terminate_pending + permissionLocked
  const inv2 = sm.createInvocation({ agentId: 'codex', taskId: 'tsk_1' });
  sm.transition(inv2.invocation_id, 'running');
  sm.applyEmergencyStop({
    [inv2.invocation_id]: { verifiedTerminated: false, survivingPids: [99999] },
  });
  assert.equal(sm.getInvocation(inv2.invocation_id).state, 'terminate_pending');
  assert.equal(sm.isAgentPermissionLocked('codex'), true);

  // Cannot unlock without verifiedTerminated: true
  const badUnlock = sm.transition(inv2.invocation_id, 'cancelled', {
    killReport: { verifiedTerminated: false },
  });
  assert.equal(badUnlock.ok, false);
  assert.equal(badUnlock.errorCode, 'KILL_VERIFICATION_REQUIRED');

  const goodUnlock = sm.transition(inv2.invocation_id, 'cancelled', {
    killReport: { verifiedTerminated: true },
  });
  assert.equal(goodUnlock.ok, true);
  assert.equal(sm.isAgentPermissionLocked('codex'), false);
});

test('CircuitBreaker enforces round, call, token, budget, and emergency stop limits', () => {
  const cb = createCircuitBreaker({
    maxAutonomousRounds: 3,
    maxCrossReviewRounds: 2,
    maxCallsPerTask: 2,
    maxTotalTokens: 1000,
    maxBudgetUsd: 0.5,
  });

  assert.equal(cb.checkBeforeInvoke({ taskId: 't1', mode: 'autonomous', round: 3 }).ok, true);
  assert.equal(cb.checkBeforeInvoke({ taskId: 't1', mode: 'autonomous', round: 4 }).errorCode, 'ROUND_LIMIT_EXCEEDED');
  assert.equal(cb.checkBeforeInvoke({ taskId: 't1', mode: 'cross-review', round: 3 }).errorCode, 'REVIEW_ROUND_LIMIT_EXCEEDED');

  cb.recordInvocation({ taskId: 't1', durationMs: 500, inputTokens: 600, outputTokens: 500, costUsd: 0.1 });
  assert.equal(cb.checkBeforeInvoke({ taskId: 't1', mode: 'autonomous', round: 1 }).errorCode, 'TOKEN_LIMIT_EXCEEDED');

  cb.tripEmergencyStop('boss_stop');
  assert.equal(cb.checkBeforeInvoke({ taskId: 't2', mode: 'autonomous', round: 1 }).errorCode, 'EMERGENCY_STOP_ACTIVE');
  assert.equal(cb.resetEmergencyStop({ actorType: 'agent' }).errorCode, 'HUMAN_AUTH_REQUIRED');
  assert.equal(cb.resetEmergencyStop({ actorType: 'human' }).ok, true);
});

test('killProcessTree terminates a real spawned parent + child process tree on Windows and returns KillReport', async () => {
  // Spawn a parent node process that spawns a long-lived child node process and prints child PID
  const parentScript = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    console.log(JSON.stringify({ parentPid: process.pid, childPid: child.pid }));
    setTimeout(() => {}, 60000);
  `;

  const parent = spawn(process.execPath, ['-e', parentScript], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let childPid = 0;
  try {
    const info = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Timed out waiting for child PID')), 5000);
      parent.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const line = buf.trim().split(/\r?\n/)[0];
        if (line && line.endsWith('}')) {
          clearTimeout(timer);
          resolve(JSON.parse(line));
        }
      });
      parent.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    childPid = info.childPid;
    assert.equal(isPidAlive(parent.pid), true);
    assert.equal(isPidAlive(childPid), true);

    const report = await killProcessTree(parent.pid);
    assert.equal(report.ok, true);
    assert.equal(report.verifiedTerminated, true);
    assert.equal(report.status, 'terminated');
    assert.deepEqual(report.survivingPids, []);
    assert.equal(report.descendantPids.includes(childPid), true);
    assert.equal(isPidAlive(parent.pid), false);
    assert.equal(isPidAlive(childPid), false);
  } finally {
    if (isPidAlive(parent.pid)) {
      try { process.kill(parent.pid, 'SIGKILL'); } catch {}
    }
    if (childPid && isPidAlive(childPid)) {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  }
});

test('killProcessTree reports terminate_pending when surviving processes remain', async () => {
  const report = await killProcessTree(42424, {
    platform: 'win32',
    verifyDelayMs: 10,
    verifyRetries: 1,
    processProbe: () => true,
    listDescendantsFn: async () => [42425],
    execRunner: async () => ({ exitCode: 5, stdout: '', stderr: 'Access is denied', error: 'Access is denied' }),
  });

  assert.equal(report.ok, false);
  assert.equal(report.verifiedTerminated, false);
  assert.equal(report.status, 'terminate_pending');
  assert.deepEqual(report.survivingPids, [42424, 42425]);
});
