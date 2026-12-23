import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { killProcessTree } from '../../core/process-killer.mjs';
import { buildFileProxyPromptHint } from '../../core/security/file-proxy.mjs';
import { parseRoomOutput, stripAnsi } from '../../core/protocol.mjs';
import { ADAPTER_MODES, BaseAgentAdapter, sanitizeSubprocessEnv } from '../base-adapter.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_SANDBOX = path.resolve(__dirname, '..', '..', '..', 'memory', 'sandbox', 'generic-cli');
const DEFAULT_ENV_ALLOWLIST = ['SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'PATH', 'OS'];

/**
 * Generic CLI Wrapper plugin template with allowlisted env, L0-only gate, and process-tree kill.
 */
export class GenericCliAdapter extends BaseAgentAdapter {
  constructor(options = {}) {
    super({
      agentId: options.agentId || 'generic-cli',
      mode: ADAPTER_MODES.PUSH,
      displayName: options.displayName || options.agentId || 'Generic CLI',
    });
    this.command = options.command || '';
    this.argsTemplate = Array.isArray(options.argsTemplate) ? options.argsTemplate : [];
    this.stdinPrompt = options.stdinPrompt !== false;
    this.persona = options.persona || '';
    this.model = options.model || options.command || 'generic-cli';
    this.adapterType = 'generic-cli';
    this.isCustom = Boolean(options.isCustom);
    this.aliases = Array.isArray(options.aliases) ? options.aliases : [];
    this.autoJoinAutonomous = options.autoJoinAutonomous !== false;
    this.autoReadInWorkMode = Boolean(options.autoReadInWorkMode);
    const defaultMaxLv = this.isCustom ? 'L1' : 'L2';
    const rawMax = String(options.maxGrantLevel || defaultMaxLv).toUpperCase();
    const maxGrantLevel = ['L0', 'L1', 'L2', 'L3'].includes(rawMax) ? rawMax : defaultMaxLv;
    this.capabilities = Object.freeze({
      nativeExec: false,
      fileProxy: true,
      maxGrantLevel,
      defaultExecutionMode: 'file_proxy',
    });
    this.sandboxDir = options.sandboxDir || DEFAULT_SANDBOX;
    this.envAllowlist = Array.isArray(options.envAllowlist) ? options.envAllowlist : DEFAULT_ENV_ALLOWLIST;
    this.proxyConfig = options.proxyConfig || null;
    this.timeoutMs = options.timeoutMs ?? 60000;
    this.osIsolationVerified = Boolean(options.osIsolationVerified);
    this.spawnFn = options.spawnFn || spawn;
    this.killTreeFn = options.killTreeFn || killProcessTree;
    this.activePids = new Map();
  }

  async healthCheck() {
    if (!this.command) return { ok: false, agentId: this.agentId, mode: this.mode, error: '未配置 command' };
    return { ok: true, agentId: this.agentId, mode: this.mode, command: this.command };
  }

  async abort(invocationId) {
    const pid = this.activePids.get(invocationId);
    if (!pid) return { ok: true, invocationId, status: 'not_running', verifiedTerminated: true, survivingPids: [] };
    const report = await this.killTreeFn(pid);
    this.activePids.delete(invocationId);
    return { invocationId, ...report };
  }

  async invoke(context = {}, grant = { level: 'L0' }, abortSignal = null) {
    const grantLevel = String(grant?.level || 'L0').toUpperCase();
    const isFileProxyGrant = (grant?.execution_mode || grant?.executionMode) === 'file_proxy';
    if (grantLevel !== 'L0' && !this.osIsolationVerified && !isFileProxyGrant) {
      return {
        ok: false,
        agentId: this.agentId,
        state: 'failed',
        errorCode: 'OS_ISOLATION_NOT_VERIFIED',
        error: `${this.agentId} 未通过 OS 级隔离验收，仅允许 L0 纯文本提案`,
      };
    }
    if (!this.command) {
      return { ok: false, agentId: this.agentId, state: 'failed', errorCode: 'MISSING_COMMAND', error: '未配置 CLI 命令' };
    }

    const taskId = context.taskId || 'default';
    const budgetId = context.budgetId || taskId;
    const mode = context.mode || 'autonomous';
    const round = context.round || 1;
    const sm = context.stateMachine || null;
    const cb = context.circuitBreaker || null;
    const invocationId = context.invocationId || `inv_${crypto.randomBytes(6).toString('hex')}`;
    if (abortSignal?.aborted) {
      return { ok: false, agentId: this.agentId, invocationId, state: 'cancelled', errorCode: 'ABORTED', error: 'Aborted before spawn' };
    }
    if (cb) {
      const gate = cb.checkBeforeInvoke({ taskId: budgetId, mode, round });
      if (!gate.ok) {
        return { ok: false, agentId: this.agentId, invocationId, state: 'cancelled', errorCode: gate.errorCode, error: gate.reason };
      }
    }
    if (sm) {
      sm.createInvocation({ agentId: this.agentId, taskId, mode, grantId: grant?.grant_id || null, invocationId });
      sm.transition(invocationId, 'running', { reason: 'generic_cli_start' });
    }
    const startedAt = Date.now();
    const fileProxyHint = buildFileProxyPromptHint(grant);
    const promptText = [
      this.persona ? `【角色设定】\n${this.persona}\n` : '',
      fileProxyHint ? `${fileProxyHint}\n` : '',
      String(context.prompt || ''),
      '',
      '请在末尾输出 <room_meta>{"decision":"SPEAK"|"PASS","intent":"proposal"}</room_meta>。',
    ]
      .filter(Boolean)
      .join('\n');

    fs.mkdirSync(this.sandboxDir, { recursive: true });
    const env = sanitizeSubprocessEnv(context.sourceEnv || process.env, this.envAllowlist, {
      force: { PYTHONUTF8: '1', NO_COLOR: '1' },
      optionalProxy: this.proxyConfig,
    });
    const args = this.stdinPrompt
      ? [...this.argsTemplate]
      : this.argsTemplate.map((a) => String(a).replaceAll('{{prompt}}', promptText));

    return new Promise((resolve) => {
      const child = this.spawnFn(this.command, args, {
        cwd: this.sandboxDir,
        env,
        shell: false,
        stdio: [this.stdinPrompt ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      if (child.pid) this.activePids.set(invocationId, child.pid);
      if (this.stdinPrompt && child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(promptText, 'utf8');
      }

      const outChunks = [];
      const errChunks = [];
      let outBytes = 0;
      let errBytes = 0;
      const MAX_OUT_BYTES = 256 * 1024;
      const MAX_ERR_BYTES = 16 * 1024;
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
        this.activePids.delete(invocationId);
      };
      const finish = (payload, nextState) => {
        if (settled) return;
        settled = true;
        cleanup();
        const durationMs = Date.now() - startedAt;
        if (cb && nextState !== 'cancelled') {
          cb.recordInvocation({ taskId: budgetId, durationMs });
        }
        if (sm) {
          sm.transition(invocationId, nextState, { reason: payload.errorCode || nextState, error: payload.error || null });
        }
        resolve({ ...payload, durationMs });
      };
      const timer = setTimeout(async () => {
        if (settled) return;
        const killReport = child.pid ? await this.killTreeFn(child.pid) : null;
        finish(
          { ok: false, agentId: this.agentId, invocationId, state: 'timed_out', errorCode: 'ADAPTER_TIMEOUT', killReport, error: 'CLI timeout' },
          'timed_out'
        );
      }, this.timeoutMs);

      const onAbort = async () => {
        if (settled) return;
        const killReport = child.pid ? await this.killTreeFn(child.pid) : null;
        finish(
          { ok: false, agentId: this.agentId, invocationId, state: 'cancelled', errorCode: 'ABORTED', killReport, error: 'Aborted' },
          'cancelled'
        );
      };
      if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (c) => {
        if (outBytes < MAX_OUT_BYTES) {
          outChunks.push(c);
          outBytes += c.length;
        }
      });
      child.stderr?.on('data', (c) => {
        if (errBytes < MAX_ERR_BYTES) {
          errChunks.push(c);
          errBytes += c.length;
        }
      });
      child.on('error', (err) => {
        finish(
          { ok: false, agentId: this.agentId, invocationId, state: 'failed', errorCode: 'ADAPTER_UNAVAILABLE', error: err.message },
          'failed'
        );
      });
      child.on('close', (code) => {
        const rawText = stripAnsi(Buffer.concat(outChunks).toString('utf8')).trim();
        const stderr = stripAnsi(Buffer.concat(errChunks).toString('utf8')).trim();
        const parsed = parseRoomOutput(rawText);
        if (code === 0 && parsed.ok) {
          finish({ ok: true, agentId: this.agentId, invocationId, state: 'completed', parsed, stderr }, 'completed');
        } else {
          finish(
            {
              ok: false,
              agentId: this.agentId,
              invocationId,
              state: 'failed',
              errorCode: parsed.ok ? `EXIT_${code}` : parsed.errorCode,
              parsed,
              stderr,
              error: parsed.ok ? `Exited ${code}` : parsed.errorCode,
            },
            'failed'
          );
        }
      });
    });
  }
}

export function createGenericCliPlugin(options = {}) {
  return new GenericCliAdapter(options);
}
