import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomicSync } from '../io-lock.mjs';
import { killProcessTree } from '../process-killer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_WORKSPACE_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_CONFIG_PATH = path.join(DEFAULT_WORKSPACE_ROOT, 'config', 'permissions.json');

export const PERMISSION_LEVELS = Object.freeze(['L0', 'L1', 'L2', 'L3']);
export const LEVEL_RANK = Object.freeze({ L0: 0, L1: 1, L2: 2, L3: 3 });

export const ROLE_PRESET_POLICIES = Object.freeze({
  reviewer: {
    role: 'reviewer',
    baselineLevel: 'L1',
    allowWorkspaceRead: true,
    allowTestVerify: true,
    allowWrite: false,
    requiresL2ForWrite: true,
    note: '评审/验收角色基线为只读核对与测试验证，涉及写入须另行授予 L2',
  },
  auditor: {
    role: 'auditor',
    baselineLevel: 'L1',
    allowWorkspaceRead: true,
    allowTestVerify: true,
    allowWrite: false,
    requiresL2ForWrite: true,
    note: '审计角色基线为只读核对，禁止未授权修改工作区文件',
  },
  developer: {
    role: 'developer',
    baselineLevel: 'L0',
    allowWorkspaceRead: false,
    allowTestVerify: false,
    allowWrite: false,
    requiresL2ForWrite: true,
    note: '开发角色默认 L0，须按任务申请 L2 写入票据',
  },
});

export function getRolePresetPolicy(role) {
  const key = String(role || '').trim().toLowerCase();
  return ROLE_PRESET_POLICIES[key] || ROLE_PRESET_POLICIES.developer;
}

function nowIso() {
  return new Date().toISOString();
}

function writeJsonAtomic(filePath, data) {
  return writeJsonAtomicSync(filePath, data);
}

function normalizeAllowedPath(workspaceRoot, rawPath, { allowExternalPaths = false } = {}) {
  const realRoot = fs.realpathSync(workspaceRoot);
  const str = String(rawPath || '').trim();
  if (!str) return null;
  const candidate = path.isAbsolute(str) ? path.resolve(str) : path.resolve(realRoot, str);
  const target = fs.existsSync(candidate) ? fs.realpathSync(candidate) : candidate;
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const isWin = process.platform === 'win32';
  const sameRoot = isWin ? target.toLowerCase() === realRoot.toLowerCase() : target === realRoot;
  const insideRoot = isWin
    ? target.toLowerCase().startsWith(rootPrefix.toLowerCase())
    : target.startsWith(rootPrefix);
  if (!sameRoot && !insideRoot) {
    if (allowExternalPaths && path.isAbsolute(str) && fs.existsSync(target)) {
      return target;
    }
    return null;
  }
  return target;
}

/**
 * Centralized dynamic permission grant lifecycle manager (defaults all agents to L0).
 */
export function createGrantManager({
  configPath = DEFAULT_CONFIG_PATH,
  workspaceRoot = DEFAULT_WORKSPACE_ROOT,
  getWorkspaceRoot = null,
  getAgentMaxGrantLevel = null,
  approvalGate = null,
  auditLogger = null,
  killTreeFn = killProcessTree,
  stateMachine = null,
  persist = true,
} = {}) {
  let currentWorkspaceRoot = workspaceRoot;
  const resolveWorkspaceRoot = () => {
    const raw = typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : currentWorkspaceRoot;
    return raw || DEFAULT_WORKSPACE_ROOT;
  };
  const setWorkspaceRoot = (nextRoot) => {
    currentWorkspaceRoot = nextRoot || DEFAULT_WORKSPACE_ROOT;
    return currentWorkspaceRoot;
  };
  const grants = new Map();
  const timers = new Map();
  const activeProcesses = new Map(); // invocationId -> { grantId, agentId, pid }

  const persistSnapshot = () => {
    if (!persist) return;
    const summary = {
      default_level: 'L0',
      updated_at: nowIso(),
      grants: Array.from(grants.values()).map((g) => ({
        grant_id: g.grant_id,
        agent_id: g.agent_id,
        task_id: g.task_id,
        task_bound: Boolean(g.task_bound),
        execution_mode: g.execution_mode || 'native',
        level: g.level,
        allowed_paths: g.allowed_paths,
        single_use: g.single_use,
        consumed: g.consumed,
        revoked: g.revoked,
        revoke_reason: g.revoke_reason || null,
        revoked_at: g.revoked_at || null,
        issued_at: g.issued_at || g.created_at,
        expires_at_ms: g.expires_at_ms,
        expires_at: g.expires_at,
        granted_by: g.granted_by,
        created_at: g.created_at,
      })),
    };
    try {
      writeJsonAtomic(configPath, summary);
    } catch {}
  };

  const clearGrantTimer = (grantId) => {
    const t = timers.get(grantId);
    if (t) {
      clearTimeout(t);
      timers.delete(grantId);
    }
  };

  const killBoundProcesses = async (targetIdSet, reason) => {
    const procsToKill = [];
    for (const proc of activeProcesses.values()) {
      if (targetIdSet.has(proc.grantId)) {
        procsToKill.push(proc);
      }
    }
    const killReports = [];
    for (const proc of procsToKill) {
      let report;
      try {
        report = await killTreeFn(proc.pid);
      } catch (err) {
        report = { ok: false, pid: proc.pid, verifiedTerminated: false, survivingPids: [proc.pid], error: err?.message || String(err) };
      }
      killReports.push({ invocationId: proc.invocationId, agentId: proc.agentId, grantId: proc.grantId, ...report });
      if (report.verifiedTerminated) {
        activeProcesses.delete(proc.invocationId);
      }
      if (stateMachine && stateMachine.getInvocation(proc.invocationId)) {
        const cur = stateMachine.getInvocation(proc.invocationId);
        if (!['completed', 'failed', 'cancelled', 'timed_out'].includes(cur.state)) {
          stateMachine.transition(
            proc.invocationId,
            report.verifiedTerminated ? 'cancelled' : 'terminate_pending',
            { reason, killReport: report }
          );
        }
      }
    }
    return killReports;
  };

  const expireGrantInternal = (grantId) => {
    const g = grants.get(grantId);
    clearGrantTimer(grantId);
    if (!g || g.revoked) return;
    g.revoked = true;
    g.revoke_reason = 'expired';
    g.revoked_at = nowIso();
    if (approvalGate) {
      approvalGate.cancelByGrantId(grantId, 'grant_expired');
    }
    persistSnapshot();
    const hasProcs = Array.from(activeProcesses.values()).some((p) => p.grantId === grantId);
    if (!hasProcs) {
      auditLogger?.record({
        eventType: 'grant_expired',
        actorType: 'system',
        actorId: 'grant-manager',
        agentId: g.agent_id,
        taskId: g.task_id,
        grantId,
        action: 'auto_expire',
        outcome: 'ok',
      });
      return;
    }
    void killBoundProcesses(new Set([grantId]), 'grant_expired')
      .then((killReports) => {
        const allTerminated = killReports.every((r) => r.verifiedTerminated);
        auditLogger?.record({
          eventType: 'grant_expired',
          actorType: 'system',
          actorId: 'grant-manager',
          agentId: g.agent_id,
          taskId: g.task_id,
          grantId,
          action: 'auto_expire',
          outcome: allTerminated ? 'ok' : 'terminate_pending',
          details: { killReports },
        });
      })
      .catch(() => {});
  };

  const issueGrant = ({
    agentId,
    taskId = 'default',
    taskBound = false,
    executionMode = 'native',
    level = 'L0',
    allowedPaths = [],
    allowExternalPaths = false,
    singleUse = false,
    ttlMs = 600000,
    actorType = 'agent',
    actorId = 'unknown',
  } = {}) => {
    if (actorType !== 'human' && actorType !== 'system') {
      auditLogger?.record({
        eventType: 'grant_denied',
        actorType,
        actorId,
        agentId,
        taskId,
        action: `issue_${level}`,
        outcome: 'denied',
        details: { errorCode: 'HUMAN_AUTH_REQUIRED' },
      });
      return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '仅人类操作者有权发放权限' };
    }

    const cleanAgent = String(agentId || '').trim().toLowerCase();
    if (!cleanAgent) {
      return { ok: false, errorCode: 'INVALID_AGENT_ID', error: 'agentId 必填' };
    }

    const upperLevel = String(level || '').toUpperCase();
    if (!PERMISSION_LEVELS.includes(upperLevel)) {
      return { ok: false, errorCode: 'INVALID_LEVEL', error: `无效权限等级: ${level}` };
    }

    if (typeof getAgentMaxGrantLevel === 'function') {
      const maxLv = String(getAgentMaxGrantLevel(cleanAgent) || 'L3').toUpperCase();
      if (PERMISSION_LEVELS.includes(maxLv) && LEVEL_RANK[upperLevel] > LEVEL_RANK[maxLv]) {
        auditLogger?.record({
          eventType: 'grant_denied',
          actorType,
          actorId,
          agentId: cleanAgent,
          taskId,
          action: `issue_${upperLevel}`,
          outcome: 'denied',
          details: { errorCode: 'GRANT_EXCEEDS_MAX_LEVEL', maxLevel: maxLv },
        });
        return {
          ok: false,
          errorCode: 'GRANT_EXCEEDS_MAX_LEVEL',
          error: `成员 ${cleanAgent} 的权限上限为 ${maxLv}，拒绝签发 ${upperLevel}`,
        };
      }
    }

    if (stateMachine?.isAgentPermissionLocked(cleanAgent)) {
      return {
        ok: false,
        errorCode: 'AGENT_PERMISSION_LOCKED',
        error: `${cleanAgent} 处于 terminate_pending 权限锁定状态，须确认进程终止后方可重新授权`,
      };
    }

    const activeRoot = resolveWorkspaceRoot();
    const normalizedPaths = [];
    for (const p of allowedPaths || []) {
      const norm = normalizeAllowedPath(activeRoot, p, { allowExternalPaths });
      if (!norm) {
        return {
          ok: false,
          errorCode: 'INVALID_ALLOWED_PATH',
          error: `白名单路径越界或非法: ${p}`,
        };
      }
      normalizedPaths.push(norm);
    }

    const safeTtl = Math.max(50, Math.min(24 * 3600 * 1000, Number(ttlMs) || 600000));
    const grantId = `grant_${crypto.randomBytes(16).toString('hex')}`;
    const createdAtMs = Date.now();
    const cleanTaskId = String(taskId || 'default').trim() || 'default';
    const isTaskBound = Boolean(taskBound) && cleanTaskId !== 'default';
    const cleanExecutionMode = executionMode === 'file_proxy' ? 'file_proxy' : 'native';
    const grant = {
      grant_id: grantId,
      agent_id: cleanAgent,
      task_id: cleanTaskId,
      task_bound: isTaskBound,
      execution_mode: cleanExecutionMode,
      level: upperLevel,
      allowed_paths: normalizedPaths,
      single_use: Boolean(singleUse),
      consumed: false,
      revoked: false,
      revoke_reason: null,
      revoked_at: null,
      issued_at: new Date(createdAtMs).toISOString(),
      expires_at_ms: createdAtMs + safeTtl,
      expires_at: new Date(createdAtMs + safeTtl).toISOString(),
      granted_by: String(actorId || 'human'),
      created_at: new Date(createdAtMs).toISOString(),
    };

    grants.set(grantId, grant);
    const timer = setTimeout(() => expireGrantInternal(grantId), safeTtl);
    if (typeof timer.unref === 'function') timer.unref();
    timers.set(grantId, timer);

    persistSnapshot();
    auditLogger?.record({
      eventType: 'grant_issued',
      actorType,
      actorId,
      agentId: cleanAgent,
      taskId: grant.task_id,
      grantId,
      action: `grant_${upperLevel}`,
      outcome: 'ok',
      details: { allowedPaths: normalizedPaths, singleUse: grant.single_use, ttlMs: safeTtl },
    });

    return { ok: true, grant: structuredClone(grant) };
  };

  /**
   * System pipeline helper: grant strictly L1 read-only access to a task's output artifact dir upon review handoff.
   */
  const issuePipelineReadonlyGrant = ({ agentId, taskId, allowedPaths = [], ttlMs = 1800000 } = {}) => {
    const cleanTaskId = String(taskId || '').trim();
    if (!cleanTaskId || cleanTaskId === 'default') {
      return { ok: false, errorCode: 'INVALID_TASK_ID', error: '流水线只读授权必须绑定具体任务 ID' };
    }
    return issueGrant({
      agentId,
      taskId: cleanTaskId,
      taskBound: true,
      level: 'L1',
      allowedPaths,
      ttlMs,
      actorType: 'human',
      actorId: 'pipeline-handoff',
    });
  };

  const validateGrant = ({
    grantId,
    agentId,
    taskId = null,
    requiredLevel = 'L0',
    consumeSingleUse = false,
  } = {}) => {
    const cleanAgent = String(agentId || '').trim().toLowerCase();
    if (stateMachine?.isAgentPermissionLocked(cleanAgent)) {
      return { ok: false, errorCode: 'AGENT_PERMISSION_LOCKED', error: '当前成员处于强杀锁定态，禁止权限操作' };
    }

    const reqUpper = String(requiredLevel || 'L0').toUpperCase();
    const reqRank = LEVEL_RANK[reqUpper] ?? 0;

    if (!grantId) {
      if (reqRank === 0) {
        return { ok: true, effectiveLevel: 'L0', grant: null };
      }
      return { ok: false, errorCode: 'L0_PERMISSION_DENIED', error: `默认 L0 权限禁止执行 ${reqUpper} 操作` };
    }

    const g = grants.get(grantId);
    if (!g) {
      return { ok: false, errorCode: 'GRANT_NOT_FOUND', error: '无效的 grant_id' };
    }
    if (g.revoked) {
      if (g.revoke_reason === 'expired') {
        return { ok: false, errorCode: 'GRANT_EXPIRED', error: '授权已过期' };
      }
      return { ok: false, errorCode: 'GRANT_REVOKED', error: `授权已撤销 (${g.revoke_reason || 'revoked'})` };
    }
    if (Date.now() > g.expires_at_ms) {
      expireGrantInternal(grantId);
      return { ok: false, errorCode: 'GRANT_EXPIRED', error: '授权已过期' };
    }
    if (g.single_use && g.consumed) {
      return { ok: false, errorCode: 'GRANT_CONSUMED', error: '单次授权凭证已使用' };
    }
    if (g.agent_id !== cleanAgent) {
      return { ok: false, errorCode: 'GRANT_AGENT_MISMATCH', error: '授权与当前 agent_id 不匹配' };
    }
    if (taskId !== null && taskId !== undefined && g.task_id !== String(taskId)) {
      return { ok: false, errorCode: 'GRANT_TASK_MISMATCH', error: '授权与当前 task_id 不匹配' };
    }

    const grantRank = LEVEL_RANK[g.level] ?? 0;
    if (typeof getAgentMaxGrantLevel === 'function') {
      const maxLv = String(getAgentMaxGrantLevel(cleanAgent) || 'L3').toUpperCase();
      if (PERMISSION_LEVELS.includes(maxLv) && grantRank > LEVEL_RANK[maxLv]) {
        return {
          ok: false,
          errorCode: 'GRANT_EXCEEDS_MAX_LEVEL',
          error: `成员 ${cleanAgent} 的权限上限已收紧为 ${maxLv}，当前 ${g.level} 票据已即时失效`,
        };
      }
    }
    if (grantRank < reqRank) {
      return {
        ok: false,
        errorCode: 'INSUFFICIENT_PERMISSION_LEVEL',
        error: `当前授权等级 ${g.level} 低于所需等级 ${reqUpper}`,
      };
    }

    if (consumeSingleUse && g.single_use) {
      g.consumed = true;
      persistSnapshot();
    }

    return { ok: true, effectiveLevel: g.level, grant: structuredClone(g) };
  };

  const registerActiveProcess = ({ grantId, invocationId, agentId, pid }) => {
    if (!invocationId || !pid) return;
    activeProcesses.set(invocationId, {
      grantId: grantId || null,
      invocationId,
      agentId: String(agentId || '').toLowerCase(),
      pid: Number(pid),
    });
  };

  const unregisterActiveProcess = (invocationId) => {
    activeProcesses.delete(invocationId);
  };

  const revokeGrantsAndKill = async ({ targetGrantIds, reason = 'revoked_by_human', actorType = 'agent', actorId = 'unknown' }) => {
    if (actorType !== 'human' && actorType !== 'system') {
      return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '仅人类操作者或系统安全模块有权撤销权限' };
    }

    const revokedIds = [];
    let cancelledApprovals = [];
    for (const gid of targetGrantIds) {
      const g = grants.get(gid);
      if (!g) continue;
      clearGrantTimer(gid);
      if (!g.revoked) {
        g.revoked = true;
        g.revoke_reason = reason;
        g.revoked_at = nowIso();
        revokedIds.push(gid);
      }
      if (approvalGate) {
        cancelledApprovals = cancelledApprovals.concat(approvalGate.cancelByGrantId(gid, reason));
      }
    }

    if (revokedIds.length > 0) {
      persistSnapshot();
    }

    const targetIdSet = new Set(targetGrantIds);
    const killReports = await killBoundProcesses(targetIdSet, reason);

    persistSnapshot();
    const allTerminated = killReports.every((r) => r.verifiedTerminated);
    auditLogger?.record({
      eventType: 'grant_revoked',
      actorType,
      actorId,
      action: reason,
      outcome: allTerminated ? 'ok' : 'terminate_pending',
      details: {
        revokedGrantIds: revokedIds,
        cancelledApprovalsCount: cancelledApprovals.length,
        killReports,
      },
    });

    return {
      ok: true,
      revokedGrantIds: revokedIds,
      cancelledApprovals,
      killReports,
      allTerminated,
    };
  };

  const revokeGrant = async ({ grantId, reason = 'revoked_by_human', actorType = 'agent', actorId = 'unknown' } = {}) => {
    return revokeGrantsAndKill({ targetGrantIds: [grantId], reason, actorType, actorId });
  };

  const revokeAgent = async ({ agentId, reason = 'revoked_by_human', actorType = 'agent', actorId = 'unknown' } = {}) => {
    const cleanAgent = String(agentId || '').trim().toLowerCase();
    const ids = Array.from(grants.values())
      .filter((g) => g.agent_id === cleanAgent && !g.revoked)
      .map((g) => g.grant_id);
    return revokeGrantsAndKill({ targetGrantIds: ids, reason, actorType, actorId });
  };

  const revokeNonTaskGrants = async ({ agentId, reason = 'mcp_disconnect', actorType = 'system', actorId = 'antigravity-adapter' } = {}) => {
    const cleanAgent = String(agentId || '').trim().toLowerCase();
    const ids = Array.from(grants.values())
      .filter((g) => g.agent_id === cleanAgent && !g.revoked && !g.task_bound)
      .map((g) => g.grant_id);
    return revokeGrantsAndKill({ targetGrantIds: ids, reason, actorType, actorId });
  };

  const revokeTaskGrants = async ({ taskId, reason = 'task_completed', actorType = 'system', actorId = 'warroom-task' } = {}) => {
    const cleanTaskId = String(taskId ?? '').trim();
    if (!cleanTaskId) return { ok: true, revokedGrantIds: [], cancelledApprovals: [], killReports: [], allTerminated: true };
    const ids = Array.from(grants.values())
      .filter((g) => String(g.task_id) === cleanTaskId && !g.revoked)
      .map((g) => g.grant_id);
    return revokeGrantsAndKill({ targetGrantIds: ids, reason, actorType, actorId });
  };

  const reconcileCompletedTasks = async (completedTaskIds = []) => {
    const doneSet = new Set((completedTaskIds || []).map((id) => String(id)));
    if (doneSet.size === 0) return { ok: true, revokedGrantIds: [] };
    const ids = Array.from(grants.values())
      .filter((g) => !g.revoked && g.task_bound && doneSet.has(String(g.task_id)))
      .map((g) => g.grant_id);
    if (ids.length === 0) return { ok: true, revokedGrantIds: [] };
    return revokeGrantsAndKill({ targetGrantIds: ids, reason: 'task_completed', actorType: 'system', actorId: 'grant-reconcile' });
  };

  const revokeAll = async ({ reason = 'emergency_stop', actorType = 'agent', actorId = 'unknown' } = {}) => {
    const ids = Array.from(grants.values())
      .filter((g) => !g.revoked)
      .map((g) => g.grant_id);
    const res = await revokeGrantsAndKill({ targetGrantIds: ids, reason, actorType, actorId });
    if (!res.ok) return res;

    // Also kill any active processes not tied to an active grant
    const remainingProcs = Array.from(activeProcesses.values());
    for (const proc of remainingProcs) {
      const report = await killTreeFn(proc.pid);
      res.killReports.push({ invocationId: proc.invocationId, agentId: proc.agentId, grantId: proc.grantId, ...report });
      if (report.verifiedTerminated) {
        activeProcesses.delete(proc.invocationId);
      }
      if (stateMachine && stateMachine.getInvocation(proc.invocationId)) {
        const cur = stateMachine.getInvocation(proc.invocationId);
        if (!['completed', 'failed', 'cancelled', 'timed_out'].includes(cur.state)) {
          stateMachine.transition(
            proc.invocationId,
            report.verifiedTerminated ? 'cancelled' : 'terminate_pending',
            { reason, killReport: report }
          );
        }
      }
    }
    if (approvalGate) {
      res.cancelledApprovals = res.cancelledApprovals.concat(approvalGate.cancelAll(reason));
    }
    res.allTerminated = res.killReports.every((r) => r.verifiedTerminated);
    return res;
  };

  const getAgentEffectiveLevel = (agentId) => {
    const cleanAgent = String(agentId || '').trim().toLowerCase();
    const now = Date.now();
    let maxRank = 0;
    let bestLevel = 'L0';
    for (const g of grants.values()) {
      if (g.agent_id === cleanAgent && !g.revoked && (!g.single_use || !g.consumed) && now <= g.expires_at_ms) {
        const rank = LEVEL_RANK[g.level] ?? 0;
        if (rank > maxRank) {
          maxRank = rank;
          bestLevel = g.level;
        }
      }
    }
    return bestLevel;
  };

  const listGrants = ({ activeOnly = false } = {}) => {
    const now = Date.now();
    return Array.from(grants.values())
      .filter((g) => !activeOnly || (!g.revoked && (!g.single_use || !g.consumed) && now <= g.expires_at_ms))
      .map((g) => structuredClone(g));
  };

  const dispose = () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  };

  // Restore unexpired, non-revoked persisted task tickets on startup WITHOUT extending expires_at
  if (persist && fs.existsSync(configPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const savedList = Array.isArray(raw?.grants) ? raw.grants : [];
      const nowMs = Date.now();
      let dirtySnapshot = false;
      for (const item of savedList) {
        if (!item?.grant_id || !item?.agent_id || item.revoked || (item.single_use && item.consumed)) {
          continue;
        }
        const expiresAtMs = Number(item.expires_at_ms) || Date.parse(item.expires_at);
        const cleanTaskId = String(item.task_id || 'default').trim() || 'default';
        const isTaskBound = item.task_bound !== undefined ? Boolean(item.task_bound) : cleanTaskId !== 'default';
        if (!Number.isFinite(expiresAtMs) || nowMs > expiresAtMs) {
          dirtySnapshot = true;
          auditLogger?.record({
            eventType: 'grant_expired',
            actorType: 'system',
            actorId: 'grant-manager',
            agentId: String(item.agent_id).toLowerCase(),
            taskId: cleanTaskId,
            grantId: item.grant_id,
            action: 'expired_before_restart',
            outcome: 'ok',
          });
          continue;
        }
        if (!isTaskBound) {
          dirtySnapshot = true;
          continue;
        }
        const restoredLevel = String(item.level || 'L0').toUpperCase();
        const restoredAgent = String(item.agent_id).trim().toLowerCase();
        if (typeof getAgentMaxGrantLevel === 'function') {
          const maxLv = String(getAgentMaxGrantLevel(restoredAgent) || 'L3').toUpperCase();
          if (PERMISSION_LEVELS.includes(maxLv) && (LEVEL_RANK[restoredLevel] ?? 0) > LEVEL_RANK[maxLv]) {
            dirtySnapshot = true;
            continue;
          }
        }
        const remainingMs = Math.max(10, expiresAtMs - nowMs);
        const restored = {
          grant_id: String(item.grant_id),
          agent_id: restoredAgent,
          task_id: cleanTaskId,
          task_bound: true,
          execution_mode: item.execution_mode === 'file_proxy' ? 'file_proxy' : 'native',
          level: restoredLevel,
          allowed_paths: Array.isArray(item.allowed_paths) ? item.allowed_paths : [],
          single_use: Boolean(item.single_use),
          consumed: Boolean(item.consumed),
          revoked: false,
          revoke_reason: null,
          revoked_at: null,
          issued_at: item.issued_at || item.created_at || new Date(nowMs).toISOString(),
          expires_at_ms: expiresAtMs,
          expires_at: item.expires_at || new Date(expiresAtMs).toISOString(),
          granted_by: String(item.granted_by || 'human'),
          created_at: item.created_at || item.issued_at || new Date(nowMs).toISOString(),
        };
        grants.set(restored.grant_id, restored);
        const t = setTimeout(() => expireGrantInternal(restored.grant_id), remainingMs);
        if (typeof t.unref === 'function') t.unref();
        timers.set(restored.grant_id, t);
      }
      if (dirtySnapshot) persistSnapshot();
    } catch {}
  }

  const issueAutoReadonlyGrant = ({ agentId, taskId = 'default', allowedPaths = [], ttlMs = 120000 } = {}) => {
    const activeRoot = resolveWorkspaceRoot();
    const res = issueGrant({
      agentId,
      taskId,
      taskBound: false,
      executionMode: 'file_proxy',
      level: 'L1',
      allowedPaths: allowedPaths.length > 0 ? allowedPaths : [activeRoot],
      singleUse: false,
      ttlMs: Math.min(300000, Math.max(5000, Number(ttlMs) || 120000)),
      actorType: 'system',
      actorId: 'auto_read_in_work_mode',
    });
    if (res.ok) {
      auditLogger?.record({
        eventType: 'auto_readonly_grant',
        actorType: 'system',
        actorId: 'auto_read_in_work_mode',
        agentId,
        taskId,
        grantId: res.grant.grant_id,
        action: 'grant_L1_auto',
        outcome: 'ok',
      });
    }
    return res;
  };

  const hasActiveProcesses = () => activeProcesses.size > 0;
  const getActiveProcessCount = () => activeProcesses.size;

  return {
    configPath,
    getWorkspaceRoot: resolveWorkspaceRoot,
    setWorkspaceRoot,
    issueGrant,
    issuePipelineReadonlyGrant,
    issueAutoReadonlyGrant,
    validateGrant,
    registerActiveProcess,
    unregisterActiveProcess,
    hasActiveProcesses,
    getActiveProcessCount,
    revokeGrant,
    revokeAgent,
    revokeNonTaskGrants,
    revokeTaskGrants,
    reconcileCompletedTasks,
    revokeAll,
    getAgentEffectiveLevel,
    listGrants,
    getRolePresetPolicy,
    dispose,
  };
}
