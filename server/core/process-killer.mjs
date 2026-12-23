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

function collectDescendantsBfs(rootPid, pairs) {
  const childrenMap = new Map();
  for (const [p, c] of pairs) {
    if (!Number.isInteger(p) || !Number.isInteger(c) || p < 0 || c <= 0) continue;
    if (!childrenMap.has(p)) childrenMap.set(p, []);
    childrenMap.get(p).push(c);
  }
  const descendants = [];
  const visited = new Set([rootPid]);
  const queue = [rootPid];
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
}

/**
 * Snapshot descendant PIDs of rootPid via Win32_Process BFS (Windows) or ps BFS (POSIX).
 */
export async function listDescendantPids(rootPid, { timeoutMs = 10000, execRunner = defaultExecRunner, platform = process.platform } = {}) {
  const num = Number(rootPid);
  if (!Number.isInteger(num) || num <= 0) return [];

  if (platform !== 'win32') {
    const res = await execRunner('ps', ['-eo', 'pid=,ppid='], { timeoutMs });
    if (res.exitCode !== 0 || !res.stdout) return [];
    const pairs = [];
    for (const rawLine of String(res.stdout).split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 2) continue;
      const c = Number(parts[0]);
      const p = Number(parts[1]);
      if (Number.isInteger(p) && Number.isInteger(c) && p >= 0 && c > 0) {
        pairs.push([p, c]);
      }
    }
    return collectDescendantsBfs(num, pairs);
  }

  const psScript =
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress';
  const res = await execRunner('powershell.exe', ['-NoProfile', '-Command', psScript], { timeoutMs });
  if (res.exitCode !== 0 || !res.stdout) return [];

  try {
    const parsed = JSON.parse(res.stdout);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const pairs = list.map((row) => [Number(row?.ParentProcessId), Number(row?.ProcessId)]);
    return collectDescendantsBfs(num, pairs);
  } catch {
    return [];
  }
}

/**
 * Kill a process tree (taskkill /PID <pid> /T /F on Windows; SIGTERM -> grace -> SIGKILL group/tree on POSIX)
 * and verify termination via OS probe.
 */
export async function killProcessTree(pid, options = {}) {
  const {
    execRunner = defaultExecRunner,
    processProbe = isPidAlive,
    listDescendantsFn = listDescendantPids,
    killFn = (targetPid, signal) => process.kill(targetPid, signal),
    platform = process.platform,
    timeoutMs = 10000,
    graceMs = 150,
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

  const descendantPids = await listDescendantsFn(num, { timeoutMs: Math.min(timeoutMs, 10000), execRunner, platform });
  const trackedPids = Array.from(new Set([num, ...descendantPids]));

  let command = '';
  let execRes = { exitCode: 0, stdout: '', stderr: '', error: '' };
  if (platform === 'win32') {
    const args = ['/PID', String(num), '/T', '/F'];
    command = `taskkill.exe ${args.join(' ')}`;
    execRes = await execRunner('taskkill.exe', args, { timeoutMs });
  } else {
    const errors = [];
    const safeKill = (target, signal) => {
      try {
        killFn(target, signal);
        return { ok: true, esrch: false };
      } catch (err) {
        if (err && err.code === 'ESRCH') {
          return { ok: true, esrch: true };
        }
        const msg = err?.message || String(err);
        errors.push(`kill(${target}, ${signal}): ${msg}`);
        return { ok: false, error: msg };
      }
    };

    safeKill(-num, 'SIGTERM');
    for (const id of trackedPids) {
      safeKill(id, 'SIGTERM');
    }

    let aliveAfterTerm = trackedPids.filter((id) => processProbe(id));
    if (aliveAfterTerm.length > 0 && graceMs > 0) {
      await sleep(graceMs);
      aliveAfterTerm = trackedPids.filter((id) => processProbe(id));
    }

    let escalated = false;
    if (aliveAfterTerm.length > 0) {
      escalated = true;
      safeKill(-num, 'SIGKILL');
      for (const id of aliveAfterTerm) {
        safeKill(id, 'SIGKILL');
      }
    }

    command = escalated
      ? `kill -TERM/-KILL -${num} (${trackedPids.join(',')})`
      : `kill -TERM -${num} (${trackedPids.join(',')})`;
    execRes = {
      exitCode: errors.length > 0 ? 1 : 0,
      stdout: '',
      stderr: errors.join('; '),
      error: errors.join('; '),
    };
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
