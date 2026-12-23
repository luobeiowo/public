import crypto from 'node:crypto';

function nowIso() {
  return new Date().toISOString();
}

/**
 * Deterministic SHA-256 fingerprint binding an approval card to exact action parameters.
 */
export function computeActionDigest({
  grantId = '',
  agentId = '',
  actionType = '',
  targetPath = '',
  command = '',
  args = [],
  cwd = '',
  contentSha256 = '',
} = {}) {
  const canonical = JSON.stringify({
    grantId: String(grantId || ''),
    agentId: String(agentId || '').toLowerCase(),
    actionType: String(actionType || ''),
    targetPath: String(targetPath || ''),
    command: String(command || ''),
    args: Array.isArray(args) ? args.map((a) => String(a)) : [],
    cwd: String(cwd || ''),
    contentSha256: String(contentSha256 || ''),
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Pending human approval gate with parameter-bound digests and immediate revocation wake-up.
 */
export function createApprovalGate({ defaultTimeoutMs = 120000, auditLogger = null } = {}) {
  const cards = new Map();
  const waiters = new Map();
  const timers = new Map();

  const clearTimer = (approvalId) => {
    const t = timers.get(approvalId);
    if (t) {
      clearTimeout(t);
      timers.delete(approvalId);
    }
  };

  const settleWaiters = (approvalId, payload) => {
    const list = waiters.get(approvalId);
    if (!list) return;
    waiters.delete(approvalId);
    for (const resolve of list) {
      try {
        resolve(structuredClone(payload));
      } catch {}
    }
  };

  const expireCard = (approvalId) => {
    const card = cards.get(approvalId);
    clearTimer(approvalId);
    if (!card || ['rejected', 'cancelled', 'expired', 'consumed'].includes(card.status)) return;
    card.status = 'expired';
    card.updated_at = nowIso();
    settleWaiters(approvalId, { ok: false, status: 'expired', approvalId, errorCode: 'APPROVAL_EXPIRED' });
    auditLogger?.record({
      eventType: 'approval_expired',
      actorType: 'system',
      actorId: 'approval-gate',
      agentId: card.agent_id,
      taskId: card.task_id,
      grantId: card.grant_id,
      action: card.action_type,
      outcome: 'expired',
    });
  };

  const requestApproval = ({
    grantId,
    agentId,
    taskId = 'default',
    actionType,
    summary = '',
    targetPath = '',
    command = '',
    args = [],
    cwd = '',
    contentSha256 = '',
    timeoutMs = defaultTimeoutMs,
  } = {}) => {
    const approvalId = `apr_${crypto.randomBytes(12).toString('hex')}`;
    const safeTimeout = Math.max(50, Math.min(3600 * 1000, Number(timeoutMs) || defaultTimeoutMs));
    const actionDigest = computeActionDigest({
      grantId,
      agentId,
      actionType,
      targetPath,
      command,
      args,
      cwd,
      contentSha256,
    });

    const card = {
      approval_id: approvalId,
      grant_id: String(grantId || ''),
      agent_id: String(agentId || '').toLowerCase(),
      task_id: String(taskId || 'default'),
      action_type: String(actionType || ''),
      summary: String(summary || ''),
      target_path: String(targetPath || ''),
      command: String(command || ''),
      args: Array.isArray(args) ? args.map((a) => String(a)) : [],
      cwd: String(cwd || ''),
      action_digest: actionDigest,
      status: 'pending',
      mode: null,
      consumed: false,
      reject_reason: null,
      decided_by: null,
      expires_at_ms: Date.now() + safeTimeout,
      expires_at: new Date(Date.now() + safeTimeout).toISOString(),
      created_at: nowIso(),
      updated_at: nowIso(),
    };

    if (cards.size > 500) {
      for (const [cid, c] of cards.entries()) {
        if (cards.size <= 400) break;
        if (['consumed', 'rejected', 'cancelled', 'expired'].includes(c.status)) {
          clearTimer(cid);
          cards.delete(cid);
        }
      }
    }
    cards.set(approvalId, card);
    const timer = setTimeout(() => expireCard(approvalId), safeTimeout);
    if (typeof timer.unref === 'function') timer.unref();
    timers.set(approvalId, timer);

    auditLogger?.record({
      eventType: 'approval_requested',
      actorType: 'agent',
      actorId: card.agent_id,
      agentId: card.agent_id,
      taskId: card.task_id,
      grantId: card.grant_id,
      action: card.action_type,
      outcome: 'pending',
      details: { approvalId, actionDigest, targetPath: card.target_path, command: card.command, args: card.args },
    });

    const waitForDecision = () => {
      const cur = cards.get(approvalId);
      if (!cur) return Promise.resolve({ ok: false, status: 'not_found', errorCode: 'APPROVAL_NOT_FOUND' });
      if (cur.status !== 'pending') {
        return Promise.resolve({
          ok: cur.status === 'approved',
          status: cur.status,
          approvalId,
          card: structuredClone(cur),
        });
      }
      return new Promise((resolve) => {
        if (!waiters.has(approvalId)) waiters.set(approvalId, []);
        waiters.get(approvalId).push(resolve);
      });
    };

    return {
      approvalId,
      card: structuredClone(card),
      waitForDecision,
    };
  };

  const approve = ({
    approvalId,
    mode = 'once',
    leaseMs = 60000,
    expectedDigest = null,
    actorType = 'agent',
    actorId = 'unknown',
  } = {}) => {
    if (actorType !== 'human') {
      return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '仅人类操作者有权审批放行' };
    }
    const card = cards.get(approvalId);
    if (!card) return { ok: false, errorCode: 'APPROVAL_NOT_FOUND', error: `未找到审批单 ${approvalId}` };
    if (card.status !== 'pending') {
      return { ok: false, errorCode: 'APPROVAL_NOT_PENDING', error: `审批单当前状态为 ${card.status}` };
    }
    if (Date.now() > card.expires_at_ms) {
      expireCard(approvalId);
      return { ok: false, errorCode: 'APPROVAL_EXPIRED', error: '审批单已超时失效' };
    }
    if (expectedDigest && expectedDigest !== card.action_digest) {
      return { ok: false, errorCode: 'APPROVAL_DIGEST_MISMATCH', error: '审批单动作指纹不匹配' };
    }

    clearTimer(approvalId);
    const cleanMode = mode === 'timed' ? 'timed' : 'once';
    const lease = cleanMode === 'timed' ? Math.max(50, Math.min(3600 * 1000, Number(leaseMs) || 60000)) : 60000;
    card.status = 'approved';
    card.mode = cleanMode;
    card.decided_by = String(actorId || 'human');
    card.expires_at_ms = Date.now() + lease;
    card.expires_at = new Date(card.expires_at_ms).toISOString();
    card.updated_at = nowIso();

    const timer = setTimeout(() => expireCard(approvalId), lease);
    if (typeof timer.unref === 'function') timer.unref();
    timers.set(approvalId, timer);

    settleWaiters(approvalId, { ok: true, status: 'approved', approvalId, card });
    auditLogger?.record({
      eventType: 'approval_granted',
      actorType,
      actorId,
      agentId: card.agent_id,
      taskId: card.task_id,
      grantId: card.grant_id,
      action: card.action_type,
      outcome: 'approved',
      details: { approvalId, mode: cleanMode, actionDigest: card.action_digest },
    });

    return { ok: true, card: structuredClone(card) };
  };

  const reject = ({ approvalId, reason = 'rejected_by_human', actorType = 'agent', actorId = 'unknown' } = {}) => {
    if (actorType !== 'human') {
      return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '仅人类操作者有权拒绝审批' };
    }
    const card = cards.get(approvalId);
    if (!card) return { ok: false, errorCode: 'APPROVAL_NOT_FOUND', error: `未找到审批单 ${approvalId}` };
    if (card.status !== 'pending') {
      return { ok: false, errorCode: 'APPROVAL_NOT_PENDING', error: `审批单当前状态为 ${card.status}` };
    }
    clearTimer(approvalId);
    card.status = 'rejected';
    card.reject_reason = String(reason || 'rejected_by_human');
    card.decided_by = String(actorId || 'human');
    card.updated_at = nowIso();

    settleWaiters(approvalId, {
      ok: false,
      status: 'rejected',
      approvalId,
      reason: card.reject_reason,
      errorCode: 'APPROVAL_REJECTED',
    });
    auditLogger?.record({
      eventType: 'approval_rejected',
      actorType,
      actorId,
      agentId: card.agent_id,
      taskId: card.task_id,
      grantId: card.grant_id,
      action: card.action_type,
      outcome: 'rejected',
      details: { approvalId, reason: card.reject_reason },
    });

    return { ok: true, card: structuredClone(card) };
  };

  const verifyAndConsumeApproval = ({ approvalId, actionPayload } = {}) => {
    if (!approvalId) {
      return { ok: false, errorCode: 'APPROVAL_REQUIRED', error: '缺少 approval_id' };
    }
    const card = cards.get(approvalId);
    if (!card) {
      return { ok: false, errorCode: 'APPROVAL_NOT_FOUND', error: `未找到审批单 ${approvalId}` };
    }
    if (card.status === 'cancelled') {
      return { ok: false, errorCode: 'APPROVAL_CANCELLED', error: '审批单已因撤权或急停作废' };
    }
    if (card.status === 'rejected') {
      return { ok: false, errorCode: 'APPROVAL_REJECTED', error: `审批单已被拒绝: ${card.reject_reason || ''}` };
    }
    if (card.status === 'consumed' || (card.mode === 'once' && card.consumed)) {
      return { ok: false, errorCode: 'APPROVAL_ALREADY_CONSUMED', error: '单次审批凭证已被消费' };
    }
    if (card.status !== 'approved') {
      return { ok: false, errorCode: 'APPROVAL_NOT_APPROVED', error: `审批单未放行 (${card.status})` };
    }
    if (Date.now() > card.expires_at_ms) {
      expireCard(approvalId);
      return { ok: false, errorCode: 'APPROVAL_EXPIRED', error: '审批单已过期' };
    }

    const actualDigest = computeActionDigest(actionPayload);
    if (actualDigest !== card.action_digest) {
      auditLogger?.record({
        eventType: 'approval_digest_mismatch',
        actorType: 'system',
        actorId: 'approval-gate',
        agentId: actionPayload?.agentId,
        grantId: actionPayload?.grantId,
        action: actionPayload?.actionType,
        outcome: 'denied',
        details: { approvalId, expected: card.action_digest, actual: actualDigest },
      });
      return {
        ok: false,
        errorCode: 'APPROVAL_DIGEST_MISMATCH',
        error: '动作参数与审批卡片指纹不一致，原审批已失效',
      };
    }

    if (card.mode === 'once') {
      card.consumed = true;
      card.status = 'consumed';
      card.updated_at = nowIso();
      clearTimer(approvalId);
    }

    return { ok: true, card: structuredClone(card) };
  };

  const cancelByGrantId = (grantId, reason = 'grant_revoked') => {
    const cancelled = [];
    for (const card of cards.values()) {
      if (card.grant_id === grantId && ['pending', 'approved'].includes(card.status)) {
        clearTimer(card.approval_id);
        card.status = 'cancelled';
        card.reject_reason = reason;
        card.updated_at = nowIso();
        settleWaiters(card.approval_id, {
          ok: false,
          status: 'cancelled',
          approvalId: card.approval_id,
          reason,
          errorCode: 'APPROVAL_CANCELLED',
        });
        cancelled.push(card.approval_id);
      }
    }
    return cancelled;
  };

  const cancelAll = (reason = 'emergency_stop') => {
    const cancelled = [];
    for (const card of cards.values()) {
      if (['pending', 'approved'].includes(card.status)) {
        clearTimer(card.approval_id);
        card.status = 'cancelled';
        card.reject_reason = reason;
        card.updated_at = nowIso();
        settleWaiters(card.approval_id, {
          ok: false,
          status: 'cancelled',
          approvalId: card.approval_id,
          reason,
          errorCode: 'APPROVAL_CANCELLED',
        });
        cancelled.push(card.approval_id);
      }
    }
    return cancelled;
  };

  const listCards = ({ status = null } = {}) =>
    Array.from(cards.values())
      .filter((c) => !status || c.status === status)
      .map((c) => structuredClone(c));

  const getCard = (approvalId) => {
    const c = cards.get(approvalId);
    return c ? structuredClone(c) : null;
  };

  const dispose = () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    for (const approvalId of waiters.keys()) {
      settleWaiters(approvalId, { ok: false, status: 'cancelled', approvalId, errorCode: 'GATE_DISPOSED' });
    }
  };

  return {
    requestApproval,
    approve,
    reject,
    verifyAndConsumeApproval,
    cancelByGrantId,
    cancelAll,
    listCards,
    getCard,
    dispose,
  };
}
