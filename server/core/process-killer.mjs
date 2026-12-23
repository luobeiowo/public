import { execFile } from 'node:child_process';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Probe whether a PID is currently alive (cross-platform via signal 0).
 */
export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function defaultExecRunner(file, args, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
      (err, stdout = '', stderr = '') => {
        const exitCode = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolve({
          exitCode,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
          error: err ? err.message : '',
        });
      }
    );
  });
}

/**
 * Snapshot descendant PIDs of rootPid on Windows via Win32_Process BFS.
 */
export async function listDescendantPids(rootPid, { timeoutMs = 3000, execRunner = defaultExecRunner, platform = process.platform } = {}) {
  const num = Number(rootPid);
  if (!Number.isInteger(num) || num <= 0 || platform !== 'win32') return [];

  const psScript =
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress';
  const res = await execRunner('powershell.exe', ['-NoProfile', '-Command', psScript], { timeoutMs });
  if (res.exitCode !== 0 || !res.stdout) return [];

  try {
    const parsed = JSON.parse(res.stdout);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const childrenMap = new Map();
    for (const row of list) {
      const p = Number(row?.ParentProcessId);
      const c = Number(row?.ProcessId);
      if (!Number.isInteger(p) || !Number.isInteger(c)) continue;
      if (!childrenMap.has(p)) childrenMap.set(p, []);
      childrenMap.get(p).push(c);
    }
    const descendants = [];
    const visited = new Set([num]);
    const queue = [num];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const child of childrenMap.get(cur) || []) {
        if (!visited.has(child)) {
          visited.add(child);
          descendants.push(child);
          queue.push(child);
        }
      }
    }
    return descendants;
  } catch {
    return [];
  }
}

/**
 * Force-kill a process tree (taskkill /PID <pid> /T /F on Windows) and verify termination via OS probe.
 */
export async function killProcessTree(pid, options = {}) {
  const {
    execRunner = defaultExecRunner,
    processProbe = isPidAlive,
    listDescendantsFn = listDescendantPids,
    platform = process.platform,
    timeoutMs = 5000,
    verifyDelayMs = 120,
    verifyRetries = 5,
  } = options;

  const startedAt = Date.now();
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) {
    return {
      ok: false,
      pid,
      descendantPids: [],
      survivingPids: [],
      verifiedTerminated: false,
      status: 'invalid_pid',
      command: '',
      exitCode: null,
      durationMs: 0,
      stdout: '',
      stderr: '',
      error: '无效的 PID',
      timestamp: new Date().toISOString(),
    };
  }

  if (!processProbe(num)) {
    return {
      ok: true,
      pid: num,
      descendantPids: [],
      survivingPids: [],
      verifiedTerminated: true,
      status: 'already_exited',
      command: '',
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      stdout: '',
      stderr: '',
      error: '',
      timestamp: new Date().toISOString(),
    };
  }

  const descendantPids = await listDescendantsFn(num, { timeoutMs: Math.min(timeoutMs, 3000), execRunner, platform });
  const trackedPids = [num, ...descendantPids];

  let command = '';
  let execRes = { exitCode: 0, stdout: '', stderr: '', error: '' };
  if (platform === 'win32') {
    const args = ['/PID', String(num), '/T', '/F'];
    command = `taskkill.exe ${args.join(' ')}`;
    execRes = await execRunner('taskkill.exe', args, { timeoutMs });
  } else {
    command = `process.kill(${num}, SIGKILL)`;
    try {
      process.kill(num, 'SIGKILL');
    } catch (err) {
      execRes = { exitCode: 1, stdout: '', stderr: err.message, error: err.message };
    }
  }

  let survivingPids = trackedPids.filter((id) => processProbe(id));
  for (let attempt = 0; attempt < verifyRetries && survivingPids.length > 0; attempt++) {
    await sleep(verifyDelayMs);
    survivingPids = trackedPids.filter((id) => processProbe(id));
  }

  const verifiedTerminated = survivingPids.length === 0;
  return {
    ok: verifiedTerminated,
    pid: num,
    descendantPids,
    survivingPids,
    verifiedTerminated,
    status: verifiedTerminated ? 'terminated' : 'terminate_pending',
    command,
    exitCode: execRes.exitCode,
    durationMs: Date.now() - startedAt,
    stdout: execRes.stdout,
    stderr: execRes.stderr,
    error: verifiedTerminated ? '' : execRes.error || `仍有存活进程: ${survivingPids.join(', ')}`,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Parallel tree kill across all active targets for emergency /stop.
 */
export async function killAllProcessTrees(targets = [], options = {}) {
  const entries = await Promise.all(
    targets.map(async (item) => {
      const pid = typeof item === 'object' ? item.pid : item;
      const report = await killProcessTree(pid, options);
      return {
        ...(typeof item === 'object' ? item : { pid }),
        killReport: report,
      };
    })
  );
  return {
    allTerminated: entries.every((e) => e.killReport.verifiedTerminated),
    reports: entries,
  };
}
