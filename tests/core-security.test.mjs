import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAuditLogger } from '../server/core/audit-log.mjs';
import { parseCommanderCommand } from '../server/core/command-parser.mjs';
import { isPidAlive } from '../server/core/process-killer.mjs';
import { createApprovalGate } from '../server/core/security/approval-gate.mjs';
import { createCommandProxy } from '../server/core/security/command-proxy.mjs';
import { createFileProxy } from '../server/core/security/file-proxy.mjs';
import { createGrantManager } from '../server/core/security/grant-manager.mjs';
import { createTaskStateMachine } from '../server/core/state-machine.mjs';

function setupWorkspaceFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-sec-'));
  const ws = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'memory', 'private', 'codex'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  fs.writeFileSync(path.join(ws, 'src', 'app.js'), 'console.log("hello");\nline2\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=123\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.git', 'config'), '[core]\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'secrets.local.json'), '{"deepseekApiKey":"sk-123"}\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'memory', 'private', 'codex', 'memory.json'), '{"notes":[]}\n', 'utf8');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE_SECRET_VALUE\n', 'utf8');

  return { root, ws, outside };
}

test('Acceptance Case 1: Default L0 isolation blocks all file reads, writes, and commands', async () => {
  const { root, ws } = setupWorkspaceFixture();
  const audit = createAuditLogger({ filePath: path.join(root, 'audit.jsonl') });
  const gm = createGrantManager({
    workspaceRoot: ws,
    configPath: path.join(root, 'permissions.json'),
    auditLogger: audit,
  });
  const gate = createApprovalGate({ auditLogger: audit });
  const fp = createFileProxy({
    workspaceRoot: ws,
    grantManager: gm,
    snapshotRoot: path.join(root, 'snapshots'),
    auditLogger: audit,
  });
  const cp = createCommandProxy({ workspaceRoot: ws, grantManager: gm, approvalGate: gate, auditLogger: audit });

  try {
    assert.equal(gm.getAgentEffectiveLevel('codex'), 'L0');
    assert.equal(fp.readFile({ agentId: 'codex', targetPath: 'src/app.js' }).errorCode, 'L0_PERMISSION_DENIED');
    assert.equal(
      fp.writeFile({ agentId: 'codex', targetPath: 'src/new.js', content: 'x' }).errorCode,
      'L0_PERMISSION_DENIED'
    );
    const cmdRes = await cp.executeCommand({
      agentId: 'codex',
      command: process.execPath,
      args: ['-v'],
      cwd: path.join(ws, 'src'),
    });
    assert.equal(cmdRes.errorCode, 'L0_PERMISSION_DENIED');
  } finally {
    gm.dispose();
    gate.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Acceptance Case 2: L1 blocks writes, traversal, redline files, and NTFS Junction escapes; L2 snapshots & rolls back', () => {
  const { root, ws, outside } = setupWorkspaceFixture();
  const audit = createAuditLogger({ filePath: path.join(root, 'audit.jsonl') });
  const gm = createGrantManager({
    workspaceRoot: ws,
    configPath: path.join(root, 'permissions.json'),
    auditLogger: audit,
  });
  const fp = createFileProxy({
    workspaceRoot: ws,
    grantManager: gm,
    snapshotRoot: path.join(root, 'snapshots'),
    auditLogger: audit,
  });

  try {
    // Model cannot issue grants
    assert.equal(
      gm.issueGrant({ agentId: 'codex', level: 'L1', allowedPaths: ['src'], actorType: 'agent' }).errorCode,
      'HUMAN_AUTH_REQUIRED'
    );

    const g1 = gm.issueGrant({
      agentId: 'codex',
      taskId: 't1',
      level: 'L1',
      allowedPaths: ['src'],
      actorType: 'human',
      actorId: 'boss',
    });
    assert.equal(g1.ok, true);
    const grantId = g1.grant.grant_id;

    const okRead = fp.readFile({ grantId, agentId: 'codex', taskId: 't1', targetPath: 'src/app.js' });
    assert.equal(okRead.ok, true);
    assert.match(okRead.content, /console\.log/);

    // L1 cannot write
    assert.equal(
      fp.writeFile({ grantId, agentId: 'codex', taskId: 't1', targetPath: 'src/app.js', content: 'hack' }).errorCode,
      'INSUFFICIENT_PERMISSION_LEVEL'
    );

    // Block ../ traversal & redline files
    assert.equal(
      fp.readFile({ grantId, agentId: 'codex', taskId: 't1', targetPath: '../outside/secret.txt' }).errorCode,
      'PATH_OUTSIDE_WORKSPACE'
    );
    assert.equal(
      fp.readFile({ grantId, agentId: 'codex', taskId: 't1', targetPath: '.env' }).errorCode,
      'REDLINE_PATH_BLOCKED'
    );
    assert.equal(
      fp.readFile({ grantId, agentId: 'codex', taskId: 't1', targetPath: '.git/config' }).errorCode,
      'REDLINE_PATH_BLOCKED'
    );
    assert.equal(
      fp.readFile({ grantId, agentId: 'codex', taskId: 't1', targetPath: 'secrets.local.json' }).errorCode,
      'REDLINE_PATH_BLOCKED'
    );
    assert.equal(
      fp.readFile({ grantId, agentId: 'codex', taskId: 't1', targetPath: 'memory/private/codex/memory.json' }).errorCode,
      'REDLINE_PATH_BLOCKED'
    );

    // Windows NTFS Directory Junction escape check
    if (process.platform === 'win32') {
      const junctionPath = path.join(ws, 'src', 'escape-link');
      execFileSync('cmd.exe', ['/c', 'mklink', '/J', junctionPath, outside], { windowsHide: true });
      const juncRes = fp.readFile({
        grantId,
        agentId: 'codex',
        taskId: 't1',
        targetPath: 'src/escape-link/secret.txt',
      });
      assert.equal(juncRes.ok, false);
      assert.equal(juncRes.errorCode, 'SYMLINK_OR_JUNCTION_DENIED');
    }

    // L2 write + snapshot + rollback
    const g2 = gm.issueGrant({
      agentId: 'codex',
      taskId: 't2',
      level: 'L2',
      allowedPaths: ['src'],
      actorType: 'human',
      actorId: 'boss',
    });
    const wExisting = fp.writeFile({
      grantId: g2.grant.grant_id,
      agentId: 'codex',
      taskId: 't2',
      targetPath: 'src/app.js',
      content: 'console.log("updated");\n',
    });
    assert.equal(wExisting.ok, true);
    const wNew = fp.writeFile({
      grantId: g2.grant.grant_id,
      agentId: 'codex',
      taskId: 't2',
      targetPath: 'src/created.js',
      content: 'export const x = 1;\n',
    });
    assert.equal(wNew.ok, true);

    const rb = fp.rollbackTask({ taskId: 't2', actorType: 'human', actorId: 'boss' });
    assert.equal(rb.ok, true);
    assert.match(fs.readFileSync(path.join(ws, 'src', 'app.js'), 'utf8'), /hello/);
    assert.equal(fs.existsSync(path.join(ws, 'src', 'created.js')), false);
  } finally {
    gm.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Acceptance Case 4: L3 approval digest invalidates on parameter change, /revoke kills active process tree & cancels approvals', async () => {
  const { root, ws } = setupWorkspaceFixture();
  const audit = createAuditLogger({ filePath: path.join(root, 'audit.jsonl') });
  const sm = createTaskStateMachine();
  const gate = createApprovalGate({ auditLogger: audit });
  const gm = createGrantManager({
    workspaceRoot: ws,
    configPath: path.join(root, 'permissions.json'),
    approvalGate: gate,
    auditLogger: audit,
    stateMachine: sm,
  });
  const cp = createCommandProxy({ workspaceRoot: ws, grantManager: gm, approvalGate: gate, auditLogger: audit });

  let rogueParentPid = 0;
  let rogueChildPid = 0;
  try {
    const g3 = gm.issueGrant({
      agentId: 'codex',
      taskId: 't3',
      level: 'L3',
      allowedPaths: ['src'],
      ttlMs: 30000,
      actorType: 'human',
      actorId: 'boss',
    });
    const grantId = g3.grant.grant_id;
    const srcCwd = fs.realpathSync(path.join(ws, 'src'));

    // Request approval for exact args ['-e', 'console.log("APPROVED_OK")']
    const req = gate.requestApproval({
      grantId,
      agentId: 'codex',
      taskId: 't3',
      actionType: 'command_exec',
      summary: 'Run echo script',
      command: process.execPath,
      args: ['-e', 'console.log("APPROVED_OK")'],
      cwd: srcCwd,
    });

    // Human approves once
    assert.equal(gate.approve({ approvalId: req.approvalId, mode: 'once', actorType: 'human' }).ok, true);

    // Attempt with tampered args must fail with APPROVAL_DIGEST_MISMATCH
    const tampered = await cp.executeCommand({
      grantId,
      agentId: 'codex',
      taskId: 't3',
      command: process.execPath,
      args: ['-e', 'console.log("TAMPERED")'],
      cwd: srcCwd,
      approvalId: req.approvalId,
    });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.errorCode, 'APPROVAL_DIGEST_MISMATCH');

    // Exact approved command succeeds (with minimal env)
    process.env.WARROOM_SECRET_SHOULD_NOT_LEAK = 'LEAK_TEST';
    const okCmd = await cp.executeCommand({
      grantId,
      agentId: 'codex',
      taskId: 't3',
      command: process.execPath,
      args: ['-e', 'console.log("APPROVED_OK|" + (process.env.WARROOM_SECRET_SHOULD_NOT_LEAK || "NONE"))'],
      cwd: srcCwd,
      approvalId: req.approvalId,
    });
    // Note: command above differed from approved args so let's verify exact args run + replay prevention
    assert.equal(okCmd.errorCode, 'APPROVAL_DIGEST_MISMATCH');

    const exactCmd = await cp.executeCommand({
      grantId,
      agentId: 'codex',
      taskId: 't3',
      command: process.execPath,
      args: ['-e', 'console.log("APPROVED_OK")'],
      cwd: srcCwd,
      approvalId: req.approvalId,
    });
    assert.equal(exactCmd.ok, true);
    assert.equal(exactCmd.stdout, 'APPROVED_OK');

    // Single-use approval replay must fail
    const replay = await cp.executeCommand({
      grantId,
      agentId: 'codex',
      taskId: 't3',
      command: process.execPath,
      args: ['-e', 'console.log("APPROVED_OK")'],
      cwd: srcCwd,
      approvalId: req.approvalId,
    });
    assert.equal(replay.errorCode, 'APPROVAL_ALREADY_CONSUMED');

    // Pending approval + active parent/child process killed on /revoke
    const pendingReq = gate.requestApproval({
      grantId,
      agentId: 'codex',
      taskId: 't3',
      actionType: 'command_exec',
      command: process.execPath,
      args: ['-e', 'setTimeout(()=>{}, 60000)'],
      cwd: srcCwd,
    });

    const parent = spawn(
      process.execPath,
      [
        '-e',
        `const { spawn } = require('node:child_process');
         const c = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' });
         console.log(JSON.stringify({ childPid: c.pid }));
         setTimeout(()=>{},60000);`,
      ],
      { cwd: srcCwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    rogueParentPid = parent.pid;
    const info = await new Promise((resolve) => {
      let buf = '';
      parent.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        if (buf.includes('}')) resolve(JSON.parse(buf.trim()));
      });
    });
    rogueChildPid = info.childPid;

    const inv = sm.createInvocation({ agentId: 'codex', taskId: 't3', grantId });
    sm.transition(inv.invocation_id, 'running');
    gm.registerActiveProcess({ grantId, invocationId: inv.invocation_id, agentId: 'codex', pid: rogueParentPid });

    const revRes = await gm.revokeAgent({ agentId: 'codex', reason: 'human_revoke', actorType: 'human', actorId: 'boss' });
    assert.equal(revRes.ok, true);
    assert.equal(revRes.allTerminated, true);
    assert.equal(isPidAlive(rogueParentPid), false);
    assert.equal(isPidAlive(rogueChildPid), false);
    assert.equal(gate.getCard(pendingReq.approvalId).status, 'cancelled');
    assert.equal(gm.getAgentEffectiveLevel('codex'), 'L0');
    assert.equal(gm.validateGrant({ grantId, agentId: 'codex', taskId: 't3', requiredLevel: 'L1' }).errorCode, 'GRANT_REVOKED');
  } finally {
    delete process.env.WARROOM_SECRET_SHOULD_NOT_LEAK;
    if (rogueParentPid && isPidAlive(rogueParentPid)) try { process.kill(rogueParentPid, 'SIGKILL'); } catch {}
    if (rogueChildPid && isPidAlive(rogueChildPid)) try { process.kill(rogueChildPid, 'SIGKILL'); } catch {}
    gm.dispose();
    gate.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Acceptance Case 6 + CommandParser + AuditLog: /stop locks on kill failure, rejects model commands, and redacts secrets', async () => {
  const { root, ws } = setupWorkspaceFixture();
  const auditPath = path.join(root, 'audit.jsonl');
  let writeErrorTriggered = false;
  const audit = createAuditLogger({ filePath: auditPath });
  const sm = createTaskStateMachine();
  const gate = createApprovalGate({ auditLogger: audit });

  // Simulate kill failure to verify terminate_pending lock
  const gmFailKill = createGrantManager({
    workspaceRoot: ws,
    configPath: path.join(root, 'permissions.json'),
    approvalGate: gate,
    auditLogger: audit,
    stateMachine: sm,
    killTreeFn: async (pid) => ({
      ok: false,
      pid,
      verifiedTerminated: false,
      survivingPids: [pid],
      status: 'terminate_pending',
    }),
  });

  try {
    const g = gmFailKill.issueGrant({
      agentId: 'codex',
      taskId: 't_stop',
      level: 'L1',
      allowedPaths: ['src'],
      actorType: 'human',
      actorId: 'boss',
    });
    const inv = sm.createInvocation({ agentId: 'codex', taskId: 't_stop', grantId: g.grant.grant_id });
    sm.transition(inv.invocation_id, 'running');
    gmFailKill.registerActiveProcess({
      grantId: g.grant.grant_id,
      invocationId: inv.invocation_id,
      agentId: 'codex',
      pid: 55555,
    });

    const stopRes = await gmFailKill.revokeAll({ reason: '/stop', actorType: 'human', actorId: 'boss' });
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.allTerminated, false);
    assert.equal(sm.getInvocation(inv.invocation_id).state, 'terminate_pending');
    assert.equal(sm.isAgentPermissionLocked('codex'), true);

    // Locked agent cannot receive new grants
    const lockedGrant = gmFailKill.issueGrant({
      agentId: 'codex',
      level: 'L1',
      allowedPaths: ['src'],
      actorType: 'human',
    });
    assert.equal(lockedGrant.errorCode, 'AGENT_PERMISSION_LOCKED');

    // CommandParser rejects model/unauthenticated slash commands
    assert.equal(
      parseCommanderCommand('/grant codex L3 10m', { actorType: 'agent', authenticated: true }).errorCode,
      'UNAUTHORIZED_COMMAND_SOURCE'
    );
    assert.equal(
      parseCommanderCommand('/stop', { actorType: 'human', authenticated: false }).errorCode,
      'UNAUTHORIZED_COMMAND_SOURCE'
    );
    const validCmd = parseCommanderCommand('/grant codex L1 15m', {
      actorType: 'human',
      actorId: 'boss',
      authenticated: true,
    });
    assert.equal(validCmd.ok, true);
    assert.equal(validCmd.command, 'grant');
    assert.equal(validCmd.args.ttlMs, 15 * 60 * 1000);

    // Audit redaction check
    audit.record({
      eventType: 'secret_test',
      actorType: 'system',
      action: 'Authorization: Bearer super_secret_token_123456',
      details: {
        apiKey: 'sk-1234567890abcdef',
        geminiKey: 'AIzaSyDummySecret12345678',
        note: 'DEEPSEEK_API_KEY=sk-abcdef123456',
      },
    });
    const rawAudit = fs.readFileSync(auditPath, 'utf8');
    assert.equal(rawAudit.includes('sk-1234567890abcdef'), false);
    assert.equal(rawAudit.includes('AIzaSyDummySecret12345678'), false);
    assert.equal(rawAudit.includes('super_secret_token_123456'), false);
    assert.equal(rawAudit.includes('[REDACTED]'), true);

    // Audit write-failure alert check
    const brokenAudit = createAuditLogger({
      filePath: path.join(ws, 'src', 'app.js', 'cannot-create-dir', 'audit.jsonl'),
      onWriteError: () => {
        writeErrorTriggered = true;
      },
    });
    const badWrite = brokenAudit.record({ eventType: 'fail_test' });
    assert.equal(badWrite.ok, false);
    assert.equal(badWrite.degraded, true);
    assert.equal(writeErrorTriggered, true);
    assert.equal(brokenAudit.getHealth().degraded, true);
  } finally {
    gmFailKill.dispose();
    gate.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
