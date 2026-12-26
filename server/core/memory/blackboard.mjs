import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKeyedWriteQueue, sharedWriteQueue, writeJsonAtomicSync } from '../io-lock.mjs';
import { validateBoardPatch } from '../protocol.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_BLACKBOARD_PATH = path.resolve(__dirname, '..', '..', '..', 'memory', 'shared', 'blackboard.json');
const AGENT_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/i;

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function writeJsonAtomic(filePath, data) {
  return writeJsonAtomicSync(filePath, data);
}

function backupCorruptFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      fs.renameSync(filePath, `${filePath}.corrupt.${Date.now()}`);
    }
  } catch {}
}

function createInitialBoard(initialGoal = '') {
  return {
    version: 0,
    updated_at: nowIso(),
    goal: String(initialGoal || ''),
    confirmed_constraints: [],
    pinned_cards: [],
    agent_status: {},
    pending_proposals: [],
    open_risks: [],
    conflict_queue: [],
    applied_keys: [],
  };
}

/**
 * Single-writer shared blackboard service with optimistic version locking and source isolation.
 */
export function createBlackboardService({
  filePath = DEFAULT_BLACKBOARD_PATH,
  initialGoal = '',
  inMemory = false,
} = {}) {
  const writeQueue = inMemory ? createKeyedWriteQueue() : sharedWriteQueue;
  const lockKey = inMemory ? `mem:blackboard:${makeId('q')}` : filePath;
  let state;
  if (inMemory) {
    state = createInitialBoard(initialGoal);
  } else if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      state = parsed && typeof parsed === 'object' ? parsed : createInitialBoard(initialGoal);
      if (!Array.isArray(state.pinned_cards)) state.pinned_cards = [];
    } catch {
      backupCorruptFile(filePath);
      state = createInitialBoard(initialGoal);
      writeJsonAtomic(filePath, state);
    }
  } else {
    state = createInitialBoard(initialGoal);
    writeJsonAtomic(filePath, state);
  }

  const persist = () => {
    state.updated_at = nowIso();
    if (!inMemory) {
      writeJsonAtomic(filePath, state);
    }
  };

  const getSnapshot = () => structuredClone(state);

  const getAgentView = (_agentId = null, { taskId = null } = {}) => {
    const snap = structuredClone(state);
    delete snap.applied_keys;
    const cleanTaskId = taskId !== null && taskId !== undefined && String(taskId).trim() !== '' && String(taskId).trim() !== 'default'
      ? String(taskId).trim()
      : null;
    snap.pinned_cards = (snap.pinned_cards || []).filter(
      (p) => p.task_id === null || p.task_id === undefined || (cleanTaskId && String(p.task_id) === cleanTaskId)
    );
    return snap;
  };

  const applyPatchFields = (agentId, patch) => {
    const ts = nowIso();
    if (patch.agent_status_update) {
      state.agent_status[agentId] = {
        status: 'active',
        summary: patch.agent_status_update,
        updated_at: ts,
      };
    }
    if (patch.proposal) {
      state.pending_proposals.push({
        id: makeId('prop'),
        agent_id: agentId,
        text: patch.proposal,
        status: 'pending_human_decision',
        created_at: ts,
      });
    }
    if (patch.open_risk) {
      const exists = state.open_risks.some((r) => r.text === patch.open_risk && r.status === 'open');
      if (!exists) {
        state.open_risks.push({
          id: makeId('risk'),
          agent_id: agentId,
          text: patch.open_risk,
          status: 'open',
          created_at: ts,
        });
      }
    }
    state.version += 1;
  };

  const applyAgentPatch = ({ agentId, patch, idempotencyKey = null }) => {
    if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId.trim())) {
      return { ok: false, errorCode: 'INVALID_AGENT_ID', error: '无效的 agentId' };
    }
    const cleanAgentId = agentId.trim().toLowerCase();

    const validation = validateBoardPatch(patch);
    if (!validation.ok) {
      return {
        ok: false,
        conflict: false,
        errorCode: validation.errorCode,
        errors: validation.errors,
        blackboard: getAgentView(),
      };
    }
    const cleanPatch = validation.patch;

    if (idempotencyKey && state.applied_keys.includes(idempotencyKey)) {
      return {
        ok: true,
        idempotentReplay: true,
        conflict: false,
        version: state.version,
        blackboard: getAgentView(),
      };
    }

    if (cleanPatch.base_version !== state.version) {
      const conflictEntry = {
        id: makeId('conf'),
        agent_id: cleanAgentId,
        base_version: cleanPatch.base_version,
        current_version: state.version,
        patch: cleanPatch,
        reason: 'base_version_mismatch',
        status: 'pending_human_decision',
        created_at: nowIso(),
      };
      state.conflict_queue.push(conflictEntry);
      persist();
      return {
        ok: false,
        conflict: true,
        currentVersion: state.version,
        conflictEntry: structuredClone(conflictEntry),
        blackboard: getAgentView(),
      };
    }

    applyPatchFields(cleanAgentId, cleanPatch);
    if (idempotencyKey) {
      state.applied_keys.push(idempotencyKey);
      if (state.applied_keys.length > 100) {
        state.applied_keys = state.applied_keys.slice(-100);
      }
    }
    persist();
    return {
      ok: true,
      idempotentReplay: false,
      conflict: false,
      version: state.version,
      blackboard: getAgentView(),
    };
  };

  const requireHuman = (actorType) => {
    if (actorType !== 'human') {
      return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '仅人类操作者有权执行白板裁决' };
    }
    return null;
  };

  const setGoal = ({ goal, actorType, actorId = 'human' }) => {
    const denied = requireHuman(actorType);
    if (denied) return denied;
    state.goal = String(goal || '').trim();
    state.version += 1;
    state.last_human_actor = actorId;
    persist();
    return { ok: true, version: state.version, blackboard: getSnapshot() };
  };

  const addConfirmedConstraint = ({ text, actorType, actorId = 'human' }) => {
    const denied = requireHuman(actorType);
    if (denied) return denied;
    const cleanText = String(text || '').trim();
    if (!cleanText) return { ok: false, errorCode: 'EMPTY_CONSTRAINT', error: '约束内容不能为空' };
    const constraint = {
      id: `C${state.confirmed_constraints.length + 1}`,
      text: cleanText,
      confirmed_by: actorId,
      created_at: nowIso(),
    };
    state.confirmed_constraints.push(constraint);
    state.version += 1;
    persist();
    return { ok: true, constraint, version: state.version, blackboard: getSnapshot() };
  };

  const promoteProposalToConstraint = ({ proposalId, actorType, actorId = 'human' }) => {
    const denied = requireHuman(actorType);
    if (denied) return denied;
    const prop = state.pending_proposals.find((p) => p.id === proposalId);
    if (!prop) return { ok: false, errorCode: 'PROPOSAL_NOT_FOUND', error: `未找到提案 ${proposalId}` };
    prop.status = 'promoted';
    prop.resolved_by = actorId;
    prop.resolved_at = nowIso();
    const constraint = {
      id: `C${state.confirmed_constraints.length + 1}`,
      text: prop.text,
      source_proposal_id: prop.id,
      proposed_by: prop.agent_id,
      confirmed_by: actorId,
      created_at: nowIso(),
    };
    state.confirmed_constraints.push(constraint);
    state.version += 1;
    persist();
    return { ok: true, constraint, version: state.version, blackboard: getSnapshot() };
  };

  const rejectProposal = ({ proposalId, reason = '', actorType, actorId = 'human' }) => {
    const denied = requireHuman(actorType);
    if (denied) return denied;
    const prop = state.pending_proposals.find((p) => p.id === proposalId);
    if (!prop) return { ok: false, errorCode: 'PROPOSAL_NOT_FOUND', error: `未找到提案 ${proposalId}` };
    prop.status = 'rejected';
    prop.reject_reason = String(reason || '').trim();
    prop.resolved_by = actorId;
    prop.resolved_at = nowIso();
    state.version += 1;
    persist();
    return { ok: true, version: state.version, blackboard: getSnapshot() };
  };

  const resolveConflict = ({ conflictId, resolution, actorType, actorId = 'human' }) => {
    const denied = requireHuman(actorType);
    if (denied) return denied;
    if (resolution !== 'apply' && resolution !== 'discard') {
      return { ok: false, errorCode: 'INVALID_RESOLUTION', error: 'resolution 必须为 apply 或 discard' };
    }
    const item = state.conflict_queue.find((c) => c.id === conflictId);
    if (!item) return { ok: false, errorCode: 'CONFLICT_NOT_FOUND', error: `未找到冲突 ${conflictId}` };
    if (item.status !== 'pending_human_decision') {
      return { ok: false, errorCode: 'CONFLICT_ALREADY_RESOLVED', error: '该冲突已裁决' };
    }
    if (resolution === 'apply') {
      applyPatchFields(item.agent_id, item.patch);
      item.status = 'applied_by_human';
    } else {
      item.status = 'discarded_by_human';
    }
    item.resolved_by = actorId;
    item.resolved_at = nowIso();
    persist();
    return { ok: true, version: state.version, conflict: structuredClone(item), blackboard: getSnapshot() };
  };

  const resolveRisk = ({ riskId, actorType, actorId = 'human' }) => {
    const denied = requireHuman(actorType);
    if (denied) return denied;
    const risk = state.open_risks.find((r) => r.id === riskId);
    if (!risk) return { ok: false, errorCode: 'RISK_NOT_FOUND', error: `未找到风险 ${riskId}` };
    risk.status = 'resolved';
    risk.resolved_by = actorId;
    risk.resolved_at = nowIso();
    state.version += 1;
    persist();
    return { ok: true, version: state.version, blackboard: getSnapshot() };
  };

  const pinCard = ({
    text,
    sourceMessageId = null,
    taskId = null,
    actorType = 'human',
    actorId = 'human',
  } = {}) => {
    if (actorType !== 'human' && actorType !== 'agent') {
      return { ok: false, errorCode: 'INVALID_ACTOR', error: '未知 Pin 操作者' };
    }
    const cleanText = String(text || '').trim().slice(0, 280);
    if (!cleanText) {
      return { ok: false, errorCode: 'EMPTY_PIN', error: '置顶内容不能为空' };
    }
    const cleanMsgId = sourceMessageId !== null && sourceMessageId !== undefined && Number.isFinite(Number(sourceMessageId))
      ? Number(sourceMessageId)
      : null;
    const cleanTaskId = taskId !== null && taskId !== undefined && String(taskId).trim() !== '' && String(taskId).trim() !== 'default'
      ? String(taskId).trim()
      : null;

    if (!Array.isArray(state.pinned_cards)) state.pinned_cards = [];
    if (cleanMsgId !== null) {
      const existing = state.pinned_cards.find((p) => p.source_message_id === cleanMsgId && (p.task_id ?? null) === cleanTaskId);
      if (existing) {
        return { ok: true, alreadyPinned: true, pin: structuredClone(existing), version: state.version, blackboard: getSnapshot() };
      }
    }

    const pin = {
      id: makeId('pin'),
      text: cleanText,
      source_message_id: cleanMsgId,
      task_id: cleanTaskId,
      author_type: actorType,
      pinned_by: String(actorId || (actorType === 'human' ? 'boss' : 'agent')),
      created_at: nowIso(),
    };
    state.pinned_cards.push(pin);
    while (state.pinned_cards.length > 16) {
      const agentIdx = state.pinned_cards.findIndex((p) => p.author_type === 'agent');
      state.pinned_cards.splice(agentIdx >= 0 ? agentIdx : 0, 1);
    }
    state.version += 1;
    persist();
    return { ok: true, alreadyPinned: false, pin: structuredClone(pin), version: state.version, blackboard: getSnapshot() };
  };

  const unpinCard = ({ pinId, actorType = 'human', actorId = 'human' } = {}) => {
    if (actorType !== 'human' && actorType !== 'agent') {
      return { ok: false, errorCode: 'INVALID_ACTOR', error: '未知取消 Pin 操作者' };
    }
    if (!Array.isArray(state.pinned_cards)) state.pinned_cards = [];
    const idx = state.pinned_cards.findIndex((p) => p.id === pinId);
    if (idx < 0) {
      return { ok: false, errorCode: 'PIN_NOT_FOUND', error: `未找到置顶卡片 ${pinId}` };
    }
    const target = state.pinned_cards[idx];
    if (actorType === 'agent' && String(target.pinned_by || '').toLowerCase() !== String(actorId || '').toLowerCase()) {
      return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '仅人类或原 Pin 创建者可移除该置顶卡片' };
    }
    state.pinned_cards.splice(idx, 1);
    state.version += 1;
    persist();
    return { ok: true, removedId: pinId, version: state.version, blackboard: getSnapshot() };
  };

  const dispose = () => {
    if (inMemory) {
      state = createInitialBoard('');
    }
  };

  return {
    filePath: inMemory ? ':memory:' : filePath,
    inMemory: Boolean(inMemory),
    getSnapshot,
    getAgentView,
    applyAgentPatch,
    setGoal,
    addConfirmedConstraint,
    promoteProposalToConstraint,
    rejectProposal,
    resolveConflict,
    resolveRisk,
    pinCard,
    unpinCard,
    dispose,
    withWriteLock: (fn) => writeQueue.enqueue(lockKey, fn),
  };
}
