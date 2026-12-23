import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuditLogger } from '../server/core/audit-log.mjs';
import { killProcessTree, listDescendantPids } from '../server/core/process-killer.mjs';
import { createFileProxy } from '../server/core/security/file-proxy.mjs';
import { createGrantManager } from '../server/core/security/grant-manager.mjs';
import {
  findAppBrowser,
  openBrowser,
  resolveOpenBrowserCommand,
} from '../scripts/launch-dashboard.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

test('POSIX listDescendantPids parses ps output via BFS without infinite loops on cycles', async () => {
  const seenCalls = [];
  const fakePsOutput = [
    '    1     0',
    '   50     1',
    '  100    50',
    '  100   100', // self-loop
    '  110   100',
    '  111   100',
    '  120   110',
    '  121   110',
    '  200   110',
    '  201   200',
    '  200   201', // cycle 200 <-> 201
    '  999     1', // unrelated process
  ].join('\n');

  const descendants = await listDescendantPids(100, {
    platform: 'linux',
    execRunner: async (cmd, args) => {
      seenCalls.push({ cmd, args });
      return { exitCode: 0, stdout: fakePsOutput, stderr: '', error: '' };
    },
  });

  assert.deepEqual(seenCalls, [{ cmd: 'ps', args: ['-eo', 'pid=,ppid='] }]);
  assert.deepEqual([...descendants].sort((a, b) => a - b), [110, 111, 120, 121, 200, 201]);

  const emptyOnFailure = await listDescendantPids(100, {
    platform: 'darwin',
    execRunner: async () => ({ exitCode: 1, stdout: '', stderr: 'ps failed', error: 'ps failed' }),
  });
  assert.deepEqual(emptyOnFailure, []);

  assert.deepEqual(await listDescendantPids(0, { platform: 'linux' }), []);
  assert.deepEqual(await listDescendantPids(-5, { platform: 'linux' }), []);
});

test('POSIX killProcessTree escalates SIGTERM to SIGKILL, cleans process group, and ignores ESRCH', async () => {
  const alive = new Set([1000, 1001, 1002]);
  const calls = [];

  const report = await killProcessTree(1000, {
    platform: 'linux',
    graceMs: 10,
    verifyDelayMs: 5,
    verifyRetries: 2,
    listDescendantsFn: async () => [1001, 1002],
    processProbe: (pid) => alive.has(pid),
    killFn: (target, signal) => {
      calls.push({ target, signal });
      if (target === -1000 && signal === 'SIGTERM') {
        const err = new Error('No such process');
        err.code = 'ESRCH';
        throw err;
      }
      if (target === 1001 && signal === 'SIGTERM') {
        alive.delete(1001);
        return;
      }
      if ((target === 1000 || target === 1002) && signal === 'SIGKILL') {
        alive.delete(target);
      }
    },
  });

  assert.equal(report.ok, true);
  assert.equal(report.verifiedTerminated, true);
  assert.equal(report.status, 'terminated');
  assert.deepEqual(report.survivingPids, []);
  assert.deepEqual(report.descendantPids, [1001, 1002]);

  const firstKillIdx = calls.findIndex((c) => c.signal === 'SIGKILL');
  assert.ok(firstKillIdx > 0, 'SIGKILL must be sent after SIGTERM');
  assert.ok(calls.slice(0, firstKillIdx).every((c) => c.signal === 'SIGTERM'));

  assert.ok(calls.some((c) => c.target === -1000 && c.signal === 'SIGTERM'));
  assert.ok(calls.some((c) => c.target === -1000 && c.signal === 'SIGKILL'));
  assert.equal(calls.some((c) => c.target === 1001 && c.signal === 'SIGKILL'), false);
  assert.match(report.command, /kill -TERM\/-KILL -1000/);
});

test('POSIX killProcessTree skips SIGKILL on clean SIGTERM exit and flags stubborn survivors', async () => {
  const cleanAlive = new Set([2000, 2001]);
  const cleanCalls = [];

  const cleanReport = await killProcessTree(2000, {
    platform: 'darwin',
    graceMs: 10,
    verifyDelayMs: 5,
    verifyRetries: 2,
    listDescendantsFn: async () => [2001],
    processProbe: (pid) => cleanAlive.has(pid),
    killFn: (target, signal) => {
      cleanCalls.push({ target, signal });
      if (signal === 'SIGTERM' && target > 0) {
        cleanAlive.delete(target);
      }
    },
  });

  assert.equal(cleanReport.ok, true);
  assert.equal(cleanReport.verifiedTerminated, true);
  assert.equal(cleanCalls.some((c) => c.signal === 'SIGKILL'), false);
  assert.match(cleanReport.command, /kill -TERM -2000/);

  const stubbornAlive = new Set([3000, 3001]);
  const stubbornReport = await killProcessTree(3000, {
    platform: 'linux',
    graceMs: 5,
    verifyDelayMs: 5,
    verifyRetries: 1,
    listDescendantsFn: async () => [3001],
    processProbe: (pid) => stubbornAlive.has(pid),
    killFn: (target, signal) => {
      if (target === 3000 && signal === 'SIGKILL') stubbornAlive.delete(3000);
    },
  });

  assert.equal(stubbornReport.ok, false);
  assert.equal(stubbornReport.verifiedTerminated, false);
  assert.equal(stubbornReport.status, 'terminate_pending');
  assert.deepEqual(stubbornReport.survivingPids, [3001]);
});

test('start.sh uses LF endings, bash shebang, Node >= 22 check, frontend build fallback, and exec launch', () => {
  const startShPath = path.join(PROJECT_ROOT, 'start.sh');
  assert.equal(fs.existsSync(startShPath), true, 'start.sh must exist at repo root');

  const raw = fs.readFileSync(startShPath, 'utf8');
  assert.equal(raw.includes('\r'), false, 'start.sh must strictly use LF line endings (no CR)');
  assert.equal(raw.startsWith('#!/usr/bin/env bash\n'), true, 'start.sh must start with bash shebang');
  assert.match(raw, /node -v/);
  assert.match(raw, /-lt 22/);
  assert.match(raw, /web-next\/dist\/index\.html/);
  assert.match(raw, /npm --prefix "\$SCRIPT_DIR\/web-next" run build/);
  assert.match(raw, /exec node "\$SCRIPT_DIR\/server\/web-bridge\.mjs" "\$@"/);
});

test('launch-dashboard.mjs supports Windows, macOS, and Linux browser discovery and fallback commands', async () => {
  const url = 'http://127.0.0.1:18960';

  assert.deepEqual(resolveOpenBrowserCommand(url, 'win32'), {
    command: 'cmd.exe',
    args: ['/c', 'start', '', url],
  });
  assert.deepEqual(resolveOpenBrowserCommand(url, 'darwin'), {
    command: 'open',
    args: [url],
  });
  assert.deepEqual(resolveOpenBrowserCommand(url, 'linux'), {
    command: 'xdg-open',
    args: [url],
  });

  const captured = [];
  for (const plat of ['win32', 'darwin', 'linux']) {
    await openBrowser(url, {
      platform: plat,
      execRunner: async (cmd, args) => {
        captured.push({ plat, cmd, args });
      },
    });
  }
  assert.deepEqual(captured, [
    { plat: 'win32', cmd: 'cmd.exe', args: ['/c', 'start', '', url] },
    { plat: 'darwin', cmd: 'open', args: [url] },
    { plat: 'linux', cmd: 'xdg-open', args: [url] },
  ]);

  assert.equal(
    findAppBrowser({
      platform: 'darwin',
      env: {},
      existsSync: (p) => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    }),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  );
  assert.equal(
    findAppBrowser({
      platform: 'linux',
      env: {},
      existsSync: (p) => p === '/usr/bin/chromium',
    }),
    '/usr/bin/chromium'
  );
});

test('FileProxy blocks file, directory, and dangling symlink escapes outside workspace', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-symlink-'));
  const ws = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  fs.writeFileSync(path.join(ws, 'src', 'safe.txt'), 'safe content\n', 'utf8');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP_SECRET_VALUE\n', 'utf8');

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
    const fileLink = path.join(ws, 'src', 'escape-file.txt');
    const dirLink = path.join(ws, 'src', 'escape-dir');
    const danglingLink = path.join(ws, 'src', 'dangling-out.txt');
    const outsideTarget = path.join(outside, 'created.txt');

    try {
      fs.symlinkSync(path.join(outside, 'secret.txt'), fileLink, 'file');
      fs.symlinkSync(outside, dirLink, 'dir');
      fs.symlinkSync(outsideTarget, danglingLink, 'file');
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        t.skip('Current Windows account lacks symlink privilege (EPERM/EACCES)');
        return;
      }
      throw err;
    }

    const granted = gm.issueGrant({
      agentId: 'codex',
      taskId: 'symlink-check',
      level: 'L2',
      allowedPaths: ['src'],
      actorType: 'human',
      actorId: 'boss',
    });
    assert.equal(granted.ok, true);
    const grantId = granted.grant.grant_id;

    const readFileLink = fp.readFile({
      grantId,
      agentId: 'codex',
      taskId: 'symlink-check',
      targetPath: 'src/escape-file.txt',
    });
    assert.equal(readFileLink.ok, false);
    assert.equal(readFileLink.errorCode, 'SYMLINK_OR_JUNCTION_DENIED');

    const readDirLink = fp.readFile({
      grantId,
      agentId: 'codex',
      taskId: 'symlink-check',
      targetPath: 'src/escape-dir/secret.txt',
    });
    assert.equal(readDirLink.ok, false);
    assert.equal(readDirLink.errorCode, 'SYMLINK_OR_JUNCTION_DENIED');

    const writeDangling = fp.writeFile({
      grantId,
      agentId: 'codex',
      taskId: 'symlink-check',
      targetPath: 'src/dangling-out.txt',
      content: 'escape',
    });
    assert.equal(writeDangling.ok, false);
    assert.equal(writeDangling.errorCode, 'SYMLINK_OR_JUNCTION_DENIED');
    assert.equal(fs.existsSync(outsideTarget), false);
  } finally {
    gm.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
