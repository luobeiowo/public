import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeSubprocessEnv } from '../../adapters/base-adapter.mjs';
import { killProcessTree } from '../process-killer.mjs';
import { stripAnsi } from '../protocol.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_WORKSPACE_ROOT = path.resolve(__dirname, '..', '..', '..');

const COMMAND_ENV_ALLOWLIST = Object.freeze([
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'PATH',
  'PATHEXT',
  'TEMP',
  'TMP',
  'OS',
]);

function isPathInside(target, base) {
  const isWin = process.platform === 'win32';
  const t = isWin ? target.toLowerCase() : target;
  const b = isWin ? base.toLowerCase() : base;
  const prefix = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
  return t === b || t.startsWith(prefix);
}

/**
 * Controlled L3 command execution proxy requiring an active L3 grant and valid approval card.
 */
export function createCommandProxy({
  workspaceRoot = DEFAULT_WORKSPACE_ROOT,
  getWorkspaceRoot = null,
  grantManager,
  approvalGate,
  auditLogger = null,
  killTreeFn = killProcessTree,
  spawnFn = spawn,
  defaultTimeoutMs = 30000,
} = {}) {
  let currentWorkspaceRoot = workspaceRoot;
  const resolveWorkspaceRoot = () => {
    const raw = typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : currentWorkspaceRoot;
    return fs.realpathSync(raw || DEFAULT_WORKSPACE_ROOT);
  };
  const setWorkspaceRoot = (nextRoot) => {
    if (!nextRoot || !fs.existsSync(nextRoot)) {
      throw new Error(`工作区目录不存在: ${nextRoot}`);
    }
    currentWorkspaceRoot = fs.realpathSync(nextRoot);
    return currentWorkspaceRoot;
  };

  const executeCommand = async ({
    grantId,
    agentId,
    taskId = 'default',
    command,
    args = [],
    cwd = null,
    approvalId,
    timeoutMs = defaultTimeoutMs,
    abortSignal = null,
  } = {}) => {
    const realWorkspaceRoot = resolveWorkspaceRoot();
    const effectiveCwd = cwd || realWorkspaceRoot;
    const auth = grantManager.validateGrant({ grantId, agentId, taskId, requiredLevel: 'L3' });
    if (!auth.ok) {
      auditLogger?.record({
        eventType: 'command_denied',
        actorType: 'agent',
        actorId: agentId,
        agentId,
        taskId,
        grantId,
        action: `${command || ''} ${(args || []).join(' ')}`,
        outcome: 'denied',
        details: { errorCode: auth.errorCode },
      });
      return auth;
    }

    if (!command || typeof command !== 'string') {
      return { ok: false, errorCode: 'INVALID_COMMAND', error: 'command 必填' };
    }

    const candidateCwd = path.isAbsolute(effectiveCwd)
      ? path.resolve(effectiveCwd)
      : path.resolve(realWorkspaceRoot, effectiveCwd);
    if (!fs.existsSync(candidateCwd)) {
      return { ok: false, errorCode: 'INVALID_CWD', error: '工作目录不存在' };
    }
    const realCwd = fs.realpathSync(candidateCwd);
    if (!isPathInside(realCwd, realWorkspaceRoot)) {
      return { ok: false, errorCode: 'CWD_OUTSIDE_WORKSPACE', error: '工作目录越界' };
    }
    const inAllowlist = (auth.grant.allowed_paths || []).some((allowed) => {
      const realAllowed = fs.existsSync(allowed) ? fs.realpathSync(allowed) : allowed;
      return isPathInside(realCwd, realAllowed);
    });
    if (!inAllowlist) {
      return { ok: false, errorCode: 'CWD_NOT_IN_ALLOWLIST', error: '工作目录不在授权白名单内' };
    }

    if (abortSignal?.aborted) {
      return { ok: false, errorCode: 'ABORTED', error: 'Aborted before approval consume', aborted: true };
    }

    const apr = approvalGate.verifyAndConsumeApproval({
      approvalId,
      actionPayload: {
        grantId,
        agentId,
        actionType: 'command_exec',
        command,
        args: Array.isArray(args) ? args : [],
        cwd: realCwd,
      },
    });
    if (!apr.ok) {
      auditLogger?.record({
        eventType: 'command_approval_failed',
        actorType: 'agent',
        actorId: agentId,
        agentId,
        taskId,
        grantId,
        action: `${command} ${(args || []).join(' ')}`,
        outcome: 'denied',
        details: { approvalId, errorCode: apr.errorCode },
      });
      return apr;
    }

    const invocationId = `cmd_${crypto.randomBytes(6).toString('hex')}`;
    const env = sanitizeSubprocessEnv(process.env, COMMAND_ENV_ALLOWLIST, {
      force: { PYTHONUTF8: '1', NO_COLOR: '1' },
    });

    const safeTimeout = Math.max(100, Math.min(300000, Number(timeoutMs) || defaultTimeoutMs));
    const startedAt = Date.now();

    return new Promise((resolve) => {
      if (abortSignal?.aborted) {
        return resolve({ ok: false, errorCode: 'ABORTED', error: 'Aborted before spawn', aborted: true });
      }

      const child = spawnFn(command, Array.isArray(args) ? args : [], {
        cwd: realCwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      if (child.pid) {
        grantManager.registerActiveProcess({ grantId, invocationId, agentId, pid: child.pid });
      }

      const outChunks = [];
      const errChunks = [];
      let outBytes = 0;
      let errBytes = 0;
      const MAX_STREAM_BYTES = 256 * 1024;
      let settled = false;
      let timer = null;

      const finish = async ({ ok, exitCode = null, timedOut = false, aborted = false, error = '', needKill = false }) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);

        let killReport = null;
        if (needKill && child.pid) {
          killReport = await killTreeFn(child.pid);
        }
        grantManager.unregisterActiveProcess(invocationId);

        const stdout = stripAnsi(Buffer.concat(outChunks).toString('utf8')).trim().slice(0, 8000);
        const stderr = stripAnsi(Buffer.concat(errChunks).toString('utf8')).trim().slice(0, 4000);
        const durationMs = Date.now() - startedAt;

        auditLogger?.record({
          eventType: 'command_executed',
          actorType: 'agent',
          actorId: agentId,
          agentId,
          taskId,
          grantId,
          action: `${command} ${(args || []).join(' ')}`,
          outcome: ok ? 'ok' : timedOut ? 'timed_out' : aborted ? 'aborted' : 'failed',
          details: { approvalId, invocationId, exitCode, durationMs, cwd: realCwd },
        });

        resolve({
          ok,
          invocationId,
          exitCode,
          stdout,
          stderr,
          durationMs,
          timedOut,
          aborted,
          killReport,
          error,
        });
      };

      timer = setTimeout(() => {
        void finish({
          ok: false,
          timedOut: true,
          needKill: true,
          error: `受控命令执行超时 (${safeTimeout}ms)`,
        });
      }, safeTimeout);

      const onAbort = () => {
        void finish({
          ok: false,
          aborted: true,
          needKill: true,
          error: 'Aborted by signal',
        });
      };
      if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (c) => {
        if (outBytes < MAX_STREAM_BYTES) {
          outChunks.push(c);
          outBytes += c.length;
        }
      });
      child.stderr?.on('data', (c) => {
        if (errBytes < MAX_STREAM_BYTES) {
          errChunks.push(c);
          errBytes += c.length;
        }
      });
      child.on('error', (err) => {
        void finish({ ok: false, error: err.message });
      });
      child.on('close', (code) => {
        void finish({
          ok: code === 0,
          exitCode: code,
          error: code === 0 ? '' : `Exited with code ${code}`,
        });
      });
    });
  };

  return {
    getWorkspaceRoot: resolveWorkspaceRoot,
    setWorkspaceRoot,
    executeCommand,
  };
}
