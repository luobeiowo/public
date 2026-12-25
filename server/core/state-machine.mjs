import crypto from 'node:crypto';

export const INVOCATION_STATES = Object.freeze([
  'queued',
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'terminate_pending',
]);

export const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled', 'timed_out']);

export const ALLOWED_TRANSITIONS = Object.freeze({
  queued: new Set(['running', 'cancelled', 'failed']),
  running: new Set(['waiting_approval', 'completed', 'failed', 'cancelled', 'timed_out', 'terminate_pending']),
  waiting_approval: new Set(['running', 'cancelled', 'timed_out', 'failed', 'terminate_pending']),
  terminate_pending: new Set(['cancelled', 'failed', 'timed_out']),
  completed: new Set(),
  failed: new Set(),
  cancelled: new Set(),
  timed_out: new Set(),
});

function nowIso() {
  return new Date().toISOString();
}

/**
 * Deterministic invocation state machine with fail-closed terminate_pending permission locking.
 */
export function createTaskStateMachine() {
  const invocations = new Map();
  const lockedAgents = new Set();

  const createInvocation = ({
    agentId,
    taskId = null,
    mode = 'autonomous',
    grantId = null,
    invocationId = `inv_${crypto.randomBytes(6).toString('hex')}`,
  }) => {
    if (!agentId) throw new Error('agentId 必填');
    const record = {
      invocation_id: invocationId,
      agent_id: String(agentId).toLowerCase(),
      task_id: taskId,
      mode,
      grant_id: grantId,
      state: 'queued',
      decision: null,
      error: null,
      reason: null,
      kill_report: null,
      usage: null,
      permission_locked: lockedAgents.has(String(agentId).toLowerCase()),
      created_at: nowIso(),
      updated_at: nowIso(),
      history: [{ state: 'queued', at: nowIso(), reason: 'created' }],
    };
    invocations.set(invocationId, record);
    return structuredClone(record);
  };

  const transition = (invocationId, nextState, meta = {}) => {
    const rec = invocations.get(invocationId);
    if (!rec) {
      return { ok: false, errorCode: 'INVOCATION_NOT_FOUND', error: `未找到调用 ${invocationId}` };
    }
    if (!INVOCATION_STATES.includes(nextState)) {
      return { ok: false, errorCode: 'UNKNOWN_STATE', error: `非法状态: ${nextState}` };
    }
    const allowed = ALLOWED_TRANSITIONS[rec.state];
    if (!allowed || !allowed.has(nextState)) {
      return {
        ok: false,
        errorCode: 'INVALID_STATE_TRANSITION',
        error: `禁止从 ${rec.state} 流转至 ${nextState}`,
      };
    }

    if (rec.state === 'terminate_pending') {
      if (!meta.killReport || meta.killReport.verifiedTerminated !== true) {
        return {
          ok: false,
          errorCode: 'KILL_VERIFICATION_REQUIRED',
          error: 'terminate_pending 状态必须提供 verifiedTerminated === true 的强杀回执才能解除锁定',
        };
      }
      lockedAgents.delete(rec.agent_id);
      rec.permission_locked = false;
    }

    if (nextState === 'terminate_pending') {
      lockedAgents.add(rec.agent_id);
      rec.permission_locked = true;
    }

    if (nextState === 'completed' && ['timed_out', 'failed', 'cancelled'].includes(rec.state)) {
      return {
        ok: false,
        errorCode: 'INVALID_STATE_TRANSITION',
        error: '超时或失败调用禁止伪装为 completed',
      };
    }

    rec.state = nextState;
    rec.updated_at = nowIso();
    if (meta.reason !== undefined) rec.reason = meta.reason;
    if (meta.error !== undefined) rec.error = meta.error;
    if (meta.killReport !== undefined) rec.kill_report = structuredClone(meta.killReport);
    if (meta.usage !== undefined) rec.usage = structuredClone(meta.usage);
    if (meta.decision !== undefined) rec.decision = meta.decision;
    rec.history.push({ state: nextState, at: rec.updated_at, reason: meta.reason || null });

    return { ok: true, invocation: structuredClone(rec) };
  };

  const getInvocation = (invocationId) => {
    const rec = invocations.get(invocationId);
    return rec ? structuredClone(rec) : null;
  };

  const listInvocations = ({ activeOnly = false, agentId = null, taskId = null } = {}) => {
    const out = [];
    for (const rec of invocations.values()) {
      if (activeOnly && TERMINAL_STATES.has(rec.state)) continue;
      if (agentId && rec.agent_id !== String(agentId).toLowerCase()) continue;
      if (taskId !== null && rec.task_id !== taskId) continue;
      out.push(structuredClone(rec));
    }
    return out;
  };

  const isAgentPermissionLocked = (agentId) => lockedAgents.has(String(agentId || '').toLowerCase());

  const applyEmergencyStop = (killReportsByInvocationId = {}) => {
    const results = [];
    for (const rec of invocations.values()) {
      if (TERMINAL_STATES.has(rec.state)) continue;
      if (rec.state === 'queued') {
        const res = transition(rec.invocation_id, 'cancelled', { reason: 'emergency_stop_before_start' });
        results.push(res.invocation);
        continue;
      }
      const report = killReportsByInvocationId[rec.invocation_id];
      if (report && report.verifiedTerminated === true) {
        if (rec.state === 'terminate_pending') {
          const res = transition(rec.invocation_id, 'cancelled', {
            reason: 'emergency_stop_verified',
            killReport: report,
          });
          results.push(res.invocation);
        } else {
          const res = transition(rec.invocation_id, 'cancelled', {
            reason: 'emergency_stop',
            killReport: report,
          });
          results.push(res.invocation);
        }
      } else {
        const res =
          rec.state === 'terminate_pending'
            ? { ok: true, invocation: structuredClone(rec) }
            : transition(rec.invocation_id, 'terminate_pending', {
                reason: 'emergency_stop_unverified_kill',
                killReport: report || null,
              });
        results.push(res.invocation);
      }
    }
    return results;
  };

  return {
    createInvocation,
    transition,
    getInvocation,
    listInvocations,
    isAgentPermissionLocked,
    applyEmergencyStop,
  };
}

/**
 * Four-fold circuit breaker: round limit, per-task call/duration/token/budget caps, and global stop.
 */
export function createCircuitBreaker(limits = {}) {
  const cfg = {
    maxAutonomousRounds: 5,
    maxCrossReviewRounds: 3, // 初审 + 两次修订后的复审
    maxCallsPerTask: 20,
    maxTotalDurationMs: 600000,
    maxTotalTokens: 200000,
    maxBudgetUsd: 2.0,
    ...limits,
  };

  let emergencyStopped = false;
  let emergencyReason = '';
  const taskStats = new Map();

  const ensureTask = (taskId) => {
    const key = String(taskId ?? 'default');
    if (!taskStats.has(key)) {
      taskStats.set(key, {
        calls: 0,
        durationMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        unpricedCalls: 0,
      });
    }
    return taskStats.get(key);
  };

  const checkBeforeInvoke = ({ taskId = 'default', mode = 'autonomous', round = 1 } = {}) => {
    if (emergencyStopped) {
      return { ok: false, errorCode: 'EMERGENCY_STOP_ACTIVE', reason: emergencyReason || '全局急停已激活' };
    }
    if (mode === 'autonomous' && round > cfg.maxAutonomousRounds) {
      return {
        ok: false,
        errorCode: 'ROUND_LIMIT_EXCEEDED',
        reason: `自由群聊已达最大自动轮次上限 (${cfg.maxAutonomousRounds})`,
      };
    }
    if (mode === 'cross-review' && round > cfg.maxCrossReviewRounds) {
      return {
        ok: false,
        errorCode: 'REVIEW_ROUND_LIMIT_EXCEEDED',
        reason: `交叉互审已达审查轮次上限 (${cfg.maxCrossReviewRounds})`,
      };
    }
    const st = ensureTask(taskId);
    if (st.calls >= cfg.maxCallsPerTask) {
      return { ok: false, errorCode: 'CALL_LIMIT_EXCEEDED', reason: `单任务调用次数已达上限 (${cfg.maxCallsPerTask})` };
    }
    if (st.durationMs >= cfg.maxTotalDurationMs) {
      return { ok: false, errorCode: 'DURATION_LIMIT_EXCEEDED', reason: `单任务总耗时已达上限 (${cfg.maxTotalDurationMs}ms)` };
    }
    if (st.totalTokens >= cfg.maxTotalTokens) {
      return { ok: false, errorCode: 'TOKEN_LIMIT_EXCEEDED', reason: `单任务 Token 预算已耗尽 (${cfg.maxTotalTokens})` };
    }
    if (st.costUsd >= cfg.maxBudgetUsd) {
      return { ok: false, errorCode: 'BUDGET_LIMIT_EXCEEDED', reason: `单任务费用预算已达上限 ($${cfg.maxBudgetUsd})` };
    }
    return { ok: true };
  };

  const recordInvocation = ({ taskId = 'default', durationMs = 0, inputTokens = 0, outputTokens = 0, costUsd = null } = {}) => {
    const st = ensureTask(taskId);
    st.calls += 1;
    st.durationMs += Math.max(0, Number(durationMs) || 0);
    const inTok = Math.max(0, Number(inputTokens) || 0);
    const outTok = Math.max(0, Number(outputTokens) || 0);
    st.inputTokens += inTok;
    st.outputTokens += outTok;
    st.totalTokens += inTok + outTok;
    if (Number.isFinite(costUsd) && costUsd >= 0) st.costUsd += costUsd;
    else st.unpricedCalls += 1;
    return structuredClone(st);
  };

  const tripEmergencyStop = (reason = 'human_stop') => {
    emergencyStopped = true;
    emergencyReason = String(reason || 'human_stop');
    return { emergencyStopped, emergencyReason };
  };

  const resetEmergencyStop = ({ actorType } = {}) => {
    if (actorType !== 'human') {
      return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '仅人类操作者可解除急停' };
    }
    emergencyStopped = false;
    emergencyReason = '';
    return { ok: true, emergencyStopped };
  };

  const resetAll = ({ actorType } = {}) => {
    if (actorType !== 'human') {
      return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '仅人类操作者可复位熔断器' };
    }
    emergencyStopped = false;
    emergencyReason = '';
    taskStats.clear();
    return { ok: true, emergencyStopped, clearedTasks: true };
  };

  const getStatus = (taskId = 'default') => ({
    emergencyStopped,
    emergencyReason,
    budgetId: String(taskId),
    limits: structuredClone(cfg),
    task: structuredClone(ensureTask(taskId)),
  });

  return {
    checkBeforeInvoke,
    recordInvocation,
    tripEmergencyStop,
    resetEmergencyStop,
    resetAll,
    getStatus,
  };
}
