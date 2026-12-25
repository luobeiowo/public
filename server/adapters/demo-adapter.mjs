import crypto from 'node:crypto';
import { parseRoomOutput } from '../core/protocol.mjs';
import { ADAPTER_MODES, BaseAgentAdapter } from './base-adapter.mjs';

export const DEFAULT_DEMO_MEMBERS = Object.freeze([
  Object.freeze({
    id: 'planner',
    displayName: 'Planner',
    emoji: '🧭',
    role: 'Architecture & task breakdown',
    persona: 'Demo planner agent: breaks goals into clear steps and updates the blackboard proposal.',
    aliases: ['architect', 'plan'],
    driver: 'demo',
    model: 'demo-offline-v1',
    maxGrantLevel: 'L0',
    enabled: true,
    autoJoinAutonomous: true,
    autoReadInWorkMode: false,
    avatarUrl: '',
  }),
  Object.freeze({
    id: 'coder',
    displayName: 'Coder',
    emoji: '🛠️',
    role: 'Implementation & unit tests',
    persona: 'Demo coder agent: drafts conceptual implementation notes and test checklists without touching disk.',
    aliases: ['dev', 'eng'],
    driver: 'demo',
    model: 'demo-offline-v1',
    maxGrantLevel: 'L0',
    enabled: true,
    autoJoinAutonomous: true,
    autoReadInWorkMode: false,
    avatarUrl: '',
  }),
  Object.freeze({
    id: 'reviewer',
    displayName: 'Reviewer',
    emoji: '🔍',
    role: 'Code review & security audit',
    persona: 'Demo reviewer agent: highlights boundary checks, concurrency risks, and verification steps.',
    aliases: ['audit', 'qa'],
    driver: 'demo',
    model: 'demo-offline-v1',
    maxGrantLevel: 'L0',
    enabled: true,
    autoJoinAutonomous: true,
    autoReadInWorkMode: false,
    avatarUrl: '',
  }),
]);

function waitWithAbort(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function summarizePrompt(rawPrompt) {
  const clean = String(rawPrompt || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '当前协作主题';
  return clean.length > 60 ? `${clean.slice(0, 60)}…` : clean;
}

function buildDemoOutput({ agentId, role, context }) {
  const mode = String(context?.mode || 'autonomous').toLowerCase();
  const round = Number(context?.round || 1);

  if (mode === 'autonomous' && round >= 2) {
    const meta = {
      decision: 'PASS',
      intent: 'supplement',
      reason: '[Demo] 首轮方案与评审已对齐，本轮静默收敛',
    };
    return `<room_meta>${JSON.stringify(meta)}</room_meta>`;
  }

  const promptHint = summarizePrompt(context?.prompt);
  const roleLow = `${agentId} ${role || ''}`.toLowerCase();
  let body = '';
  const meta = {
    decision: 'SPEAK',
    intent: 'proposal',
    reason: '[Demo] 离线演示响应',
  };

  if (roleLow.includes('plan') || roleLow.includes('architect')) {
    body =
      `[Demo 离线演示] 收到「${promptHint}」。建议分 3 步推进：\n` +
      `1) 明确接口契约与最小改动边界；\n` +
      `2) 优先补齐核心实现与离线单测；\n` +
      `3) 完成边界校验后再做联调确认。（注：本消息由离线 Demo 生成，未调用真实模型或修改磁盘）`;
    if (Number.isInteger(context?.blackboard?.version)) {
      meta.board_patch = {
        base_version: context.blackboard.version,
        proposal: `[Demo] 围绕「${promptHint}」按契约→实现→验收三步拆分推进`,
      };
    }
  } else if (roleLow.includes('cod') || roleLow.includes('dev') || roleLow.includes('eng')) {
    meta.intent = 'supplement';
    body =
      `[Demo 离线演示] 我这边接棒实现视角：针对「${promptHint}」，建议先写最小可验证模块，并配套 1 组正常路径与 1 组异常兜底单测。` +
      `（离线演示模式固定锁定 L0，未执行真实文件写入或命令）`;
  } else if (roleLow.includes('review') || roleLow.includes('audit') || roleLow.includes('qa')) {
    meta.intent = 'supplement';
    body =
      `[Demo 离线演示] 从审查视角补充两个检查点：一是确认「${promptHint}」在空输入/超时场景下能 fail-closed；二是验证权限边界（L0–L3）与白板版本号不会串写。` +
      `（离线演示回复，无真实代码改动）`;
  } else {
    meta.intent = 'chat';
    body =
      `[Demo 离线演示] 已收到「${promptHint}」。当前运行在零 API Key 离线演示模式（固定锁定 L0 沙箱），你可以继续体验 @点名、自由接龙收敛与白板更新流程。`;
  }

  return `${body}\n<room_meta>${JSON.stringify(meta)}</room_meta>`;
}

/**
 * Zero-API-Key offline Demo/Mock adapter strictly locked to L0 pure-text sandbox.
 * Never performs network requests, subprocess execution, or real disk modifications.
 */
export class DemoAdapter extends BaseAgentAdapter {
  constructor(options = {}) {
    super({
      agentId: options.agentId || 'demo',
      mode: ADAPTER_MODES.PUSH,
      displayName: options.displayName || options.agentId || 'Demo Agent',
    });
    this.adapterType = 'demo';
    this.model = options.model || 'demo-offline-v1';
    this.role = String(options.role || '');
    this.persona = String(options.persona || '');
    this.delayMs = Number.isFinite(Number(options.delayMs)) ? Math.max(0, Number(options.delayMs)) : 180;
    this.aliases = Array.isArray(options.aliases) ? options.aliases : [];
    this.autoJoinAutonomous = options.autoJoinAutonomous !== false;
    this.autoReadInWorkMode = false;
    // Security invariant: Demo adapter is unconditionally locked to L0.
    this.maxGrantLevel = 'L0';
    this.capabilities = Object.freeze({
      nativeExec: false,
      fileProxy: false,
      maxGrantLevel: 'L0',
      defaultExecutionMode: 'file_proxy',
    });
    this.activeControllers = new Map();
  }

  setPersona(val) {
    this.persona = String(val ?? '');
  }

  async healthCheck() {
    return {
      ok: true,
      agentId: this.agentId,
      mode: 'demo',
      offline: true,
      model: this.model,
      maxGrantLevel: 'L0',
    };
  }

  async abort(invocationId) {
    const ctrl = this.activeControllers.get(invocationId);
    if (!ctrl) {
      return { ok: true, invocationId, status: 'not_running', verifiedTerminated: true, survivingPids: [] };
    }
    ctrl.abort();
    this.activeControllers.delete(invocationId);
    return { ok: true, invocationId, status: 'aborted', verifiedTerminated: true, survivingPids: [] };
  }

  async invoke(context = {}, grant = { level: 'L0' }, abortSignal = null) {
    const taskId = context.taskId || 'default';
    const budgetId = context.budgetId || taskId;
    const mode = context.mode || 'autonomous';
    const round = context.round || 1;
    const sm = context.stateMachine || null;
    const cb = context.circuitBreaker || null;
    const invocationId = context.invocationId || `inv_demo_${crypto.randomBytes(6).toString('hex')}`;

    if (cb) {
      const gate = cb.checkBeforeInvoke({ taskId: budgetId, mode, round });
      if (!gate.ok) {
        return {
          ok: false,
          agentId: this.agentId,
          invocationId,
          state: 'cancelled',
          errorCode: gate.errorCode,
          error: gate.reason,
        };
      }
    }

    if (sm) {
      sm.createInvocation({ agentId: this.agentId, taskId, mode, grantId: grant?.grant_id || null, invocationId });
      sm.transition(invocationId, 'running', { reason: 'demo_start' });
    }

    const ctrl = new AbortController();
    this.activeControllers.set(invocationId, ctrl);
    const onExternalAbort = () => ctrl.abort();
    if (abortSignal) abortSignal.addEventListener('abort', onExternalAbort, { once: true });

    const startedAt = Date.now();
    try {
      await waitWithAbort(this.delayMs, ctrl.signal);
      if (ctrl.signal.aborted) {
        if (sm) sm.transition(invocationId, 'cancelled', { reason: 'aborted' });
        return {
          ok: false,
          agentId: this.agentId,
          invocationId,
          state: 'cancelled',
          errorCode: 'ABORTED',
          error: 'Aborted',
        };
      }

      const rawText = buildDemoOutput({
        agentId: this.agentId,
        role: this.role,
        context,
      });
      const parsed = parseRoomOutput(rawText);
      const durationMs = Date.now() - startedAt;

      if (cb) {
        cb.recordInvocation({ taskId: budgetId, durationMs, inputTokens: 0, outputTokens: 0, costUsd: 0 });
      }
      if (!parsed.ok) {
        if (sm) sm.transition(invocationId, 'failed', { reason: 'invalid_output', error: parsed.errorCode });
        return {
          ok: false,
          agentId: this.agentId,
          invocationId,
          state: 'failed',
          errorCode: parsed.errorCode || 'INVALID_OUTPUT',
          parsed,
          durationMs,
          error: `Demo output failed protocol validation: ${parsed.errorCode}`,
        };
      }

      if (sm) {
        sm.transition(invocationId, 'completed', {
          reason: parsed.decision,
          decision: parsed.decision,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        });
      }

      return {
        ok: true,
        agentId: this.agentId,
        invocationId,
        state: 'completed',
        attempts: 1,
        durationMs,
        model: this.model,
        rawText,
        parsed,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        offline: true,
      };
    } finally {
      this.activeControllers.delete(invocationId);
      if (abortSignal) abortSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export function createDemoAdapter(options = {}) {
  return new DemoAdapter(options);
}
