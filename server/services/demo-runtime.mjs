import crypto from 'node:crypto';
import { createAdapterRegistry } from '../adapters/adapter-registry.mjs';
import { createDemoAdapter, DEFAULT_DEMO_MEMBERS } from '../adapters/demo-adapter.mjs';
import { redactSensitiveData } from '../core/audit-log.mjs';
import { parseCommanderCommand } from '../core/command-parser.mjs';
import { createMemberAvailabilityEvaluator } from '../core/member-availability.mjs';
import { createBlackboardService } from '../core/memory/blackboard.mjs';
import { createChatHistoryService } from '../core/memory/chat-history.mjs';
import { createPrivateMemoryService } from '../core/memory/private-memory.mjs';
import { createRoomOrchestrator } from '../core/orchestrator.mjs';
import { createCircuitBreaker, createTaskStateMachine } from '../core/state-machine.mjs';
import { normalizeMessageRow, openWarroomDb } from '../db.mjs';
import { handleToolCall } from '../tools.mjs';

export const DEMO_CALLABLE_IDS = Object.freeze(['planner', 'coder', 'reviewer']);

export const DEMO_MENTION_ALIASES = Object.freeze({
  全体成员: 'all',
  所有人: 'all',
  全体: 'all',
  architect: 'planner',
  plan: 'planner',
  dev: 'coder',
  eng: 'coder',
  audit: 'reviewer',
  qa: 'reviewer',
});

const DEMO_BOSS_ROW = Object.freeze({
  id: 'boss',
  display_name: '老大',
  emoji: '👑',
  role: '最高指挥官',
  avatar_url: null,
  last_seen_at: null,
});

function createInMemoryDemoAuditLogger() {
  const entries = [];
  const record = ({
    eventType,
    actorType = 'system',
    actorId = 'demo',
    agentId = null,
    taskId = null,
    grantId = null,
    action = '',
    outcome = 'ok',
    details = null,
  } = {}) => {
    const entry = {
      ts: new Date().toISOString(),
      mode: 'demo',
      eventType: String(eventType || 'unknown'),
      actorType: String(actorType || 'system'),
      actorId: String(actorId || 'demo'),
      ...(agentId ? { agentId: String(agentId) } : {}),
      ...(taskId !== null && taskId !== undefined ? { taskId: String(taskId) } : {}),
      ...(grantId ? { grantId: String(grantId) } : {}),
      ...(action ? { action: String(action).slice(0, 200) } : {}),
      outcome: String(outcome || 'ok'),
      ...(details !== null && details !== undefined ? { details: redactSensitiveData(details) } : {}),
    };
    entries.push(entry);
    if (entries.length > 200) entries.splice(0, entries.length - 200);
    return { ok: true, degraded: false, entry };
  };
  return {
    filePath: ':memory:',
    record,
    readRecent: (limit = 50) => entries.slice(-Math.max(1, Math.min(200, Number(limit) || 50))),
    getHealth: () => ({
      filePath: ':memory:',
      degraded: false,
      writeErrors: 0,
      lastWriteError: null,
      totalWritten: entries.length,
    }),
    dispose: () => {
      entries.length = 0;
    },
  };
}

function createFixedL0GrantManager() {
  const denied = (error = '离线演示模式固定锁定 L0，禁止发放或变更权限') => ({
    ok: false,
    errorCode: 'DEMO_OPERATION_DISABLED',
    error,
  });
  return {
    configPath: ':memory:',
    getWorkspaceRoot: () => '',
    setWorkspaceRoot: () => '',
    issueGrant: () => denied(),
    issuePipelineReadonlyGrant: () => denied(),
    issueAutoReadonlyGrant: () => denied(),
    validateGrant: () => denied('离线演示模式无有效权限票据'),
    registerActiveProcess: () => {},
    unregisterActiveProcess: () => {},
    hasActiveProcesses: () => false,
    getActiveProcessCount: () => 0,
    revokeGrant: async () => ({ ok: true, revokedCount: 0, killReports: [] }),
    revokeAgent: async () => ({ ok: true, revokedCount: 0, killReports: [] }),
    revokeNonTaskGrants: async () => ({ ok: true, revokedCount: 0, killReports: [] }),
    revokeTaskGrants: async () => ({ ok: true, revokedCount: 0, killReports: [] }),
    reconcileCompletedTasks: async () => ({ ok: true, revokedCount: 0, killReports: [] }),
    revokeAll: async () => ({ ok: true, revokedCount: 0, killReports: [] }),
    getAgentEffectiveLevel: () => 'L0',
    listGrants: () => [],
    getRolePresetPolicy: () => ({ maxLevel: 'L0', defaultMode: 'file_proxy' }),
    dispose: () => {},
  };
}

function createDisabledApprovalGate() {
  const denied = () => ({
    ok: false,
    errorCode: 'DEMO_OPERATION_DISABLED',
    error: '离线演示模式不支持高危命令审批',
  });
  return {
    listCards: () => [],
    requestApproval: async () => denied(),
    approve: () => denied(),
    reject: () => denied(),
    cancelByGrant: () => 0,
    cancelAll: () => 0,
    dispose: () => {},
  };
}

function buildDemoMembersList() {
  return DEFAULT_DEMO_MEMBERS.map((tpl) => ({
    id: String(tpl.id).trim().toLowerCase(),
    displayName: tpl.displayName || tpl.id,
    emoji: tpl.emoji || '🤖',
    role: tpl.role || '离线演示成员',
    persona: tpl.persona || '',
    aliases: Array.isArray(tpl.aliases) ? [...tpl.aliases] : [],
    driver: 'demo',
    model: tpl.model || 'demo-offline-v1',
    maxGrantLevel: 'L0',
    enabled: true,
    autoJoinAutonomous: tpl.autoJoinAutonomous !== false,
    autoReadInWorkMode: false,
    avatarUrl: '',
  }));
}

function buildNeutralSettings() {
  return {
    workspaceRoot: '',
    proxyUrl: '',
    proxyConfigured: false,
    hasDeepseekKey: false,
    hasOpenaiKey: false,
    hasGeminiKey: false,
    deepseekModel: '',
    openaiModel: '',
    geminiModel: '',
    codexModel: '',
    userProfile: '',
    agentProfiles: {},
    roomProfiles: {},
    customAgents: [],
    demoReadOnly: true,
  };
}

/**
 * Create a completely self-contained, pure in-memory offline Demo runtime.
 * Zero reads/writes against real SQLite, blackboard, chatHistory, privateMemory, roster, secrets, or audit files.
 */
export async function createDemoRuntime({
  demoDelayMs = 180,
  onBeforeMountDemoMember = null,
  isContextActive = null,
  onBroadcastEvent = null,
  onBroadcastState = null,
  onBroadcastLegacyState = null,
  getRuntimeMeta = null,
  forcedDemo = false,
} = {}) {
  const contextId = `demo_${crypto.randomBytes(12).toString('hex')}`;
  const members = buildDemoMembersList();
  const membersById = new Map(members.map((m) => [m.id, m]));
  const callableSet = new Set(members.map((m) => m.id));
  const callableIds = members.map((m) => m.id);

  const initialSqlAgents = [
    { ...DEMO_BOSS_ROW },
    ...members.map((m) => ({
      id: m.id,
      display_name: m.displayName,
      emoji: m.emoji,
      role: m.role,
    })),
  ];

  const db = openWarroomDb(':memory:', { initialAgents: initialSqlAgents });
  const blackboard = createBlackboardService({
    inMemory: true,
    initialGoal: '离线演示协同目标（退出后演示内容自动丢弃）',
  });
  const chatHistory = createChatHistoryService({ inMemory: true });
  const privateMemory = createPrivateMemoryService({ inMemory: true });
  const auditLogger = createInMemoryDemoAuditLogger();
  const stateMachine = createTaskStateMachine();
  const circuitBreaker = createCircuitBreaker();
  const grantManager = createFixedL0GrantManager();
  const approvalGate = createDisabledApprovalGate();
  const registry = createAdapterRegistry();

  const memberAvailability = createMemberAvailabilityEvaluator({
    getRosterMember: (id) => membersById.get(String(id || '').trim().toLowerCase()) || null,
    getCustomAgent: () => null,
    getCustomAgents: () => [],
    getSecrets: () => ({}),
    getCustomAgentApiKey: () => '',
    isCodexAvailable: () => false,
    isPullSessionActive: () => false,
    getAdapter: (id) => registry.get(id),
    isRegistered: (id) => Boolean(registry.get(id)),
  });

  const orchestrator = createRoomOrchestrator({
    adapters: {},
    blackboard,
    chatHistory,
    privateMemory,
    stateMachine,
    circuitBreaker,
    grantManager,
    approvalGate,
    auditLogger,
    getActiveTasks: () => [],
    attachmentResolver: null,
    fileProxy: null,
    getUserProfile: () => '',
    getMentionAliases: () => ({ ...DEMO_MENTION_ALIASES }),
    includeLegacyAliases: false,
    memberAvailability,
  });

  let disposed = false;
  let accepting = true;
  let turnEpoch = 0;
  let activeTurnController = null;
  let activeTurnPromise = null;
  let activeTurnTaskId = 'default';
  let lastConvergenceNotice = null;
  let lastEmergencyStop = null;
  const inflight = new Map();
  const pendingWrites = new Set();

  const isValid = () => {
    if (disposed) return false;
    if (typeof isContextActive === 'function') {
      try {
        return Boolean(isContextActive(contextId));
      } catch {
        return false;
      }
    }
    return true;
  };

  const trackWrite = (promise) => {
    pendingWrites.add(promise);
    const done = () => pendingWrites.delete(promise);
    promise.then(done, done);
    return promise;
  };

  const emitEvent = (eventName, payload) => {
    if (!isValid()) return;
    if (typeof onBroadcastEvent === 'function') {
      onBroadcastEvent(eventName, { ...payload, contextId }, contextId);
    }
  };

  const emitState = () => {
    if (!isValid()) return;
    if (typeof onBroadcastState === 'function') {
      onBroadcastState(contextId);
    }
  };

  const emitLegacyState = () => {
    if (!isValid()) return;
    if (typeof onBroadcastLegacyState === 'function') {
      onBroadcastLegacyState(contextId);
    }
  };

  const syncDemoTurnToDb = (turnResult, epoch) => {
    if (!turnResult?.ok) return;
    if (!isValid() || epoch !== turnEpoch) return;
    if (turnResult.decision === 'SPEAK' && turnResult.message) {
      const p = Promise.resolve()
        .then(async () => {
          if (!isValid() || epoch !== turnEpoch) return null;
          const postRes = await handleToolCall(
            db,
            turnResult.agentId,
            'warroom_post',
            {
              as_agent: turnResult.agentId,
              topic: turnResult.message.topic || 'general',
              content: turnResult.message.content,
              model_id: turnResult.model || 'demo-offline-v1',
              meta: {
                status: 'ok',
                intent: turnResult.intent,
                mode: turnResult.message.mode,
                demo: true,
              },
            },
            {
              callableIds,
              mentionAliases: DEMO_MENTION_ALIASES,
            }
          );
          if (!isValid() || epoch !== turnEpoch) return null;
          if (postRes?.ok && postRes?.message) {
            emitEvent('message:new', { message: postRes.message });
          }
          return postRes;
        })
        .catch(() => null);
      trackWrite(p);
    }
  };

  const triggerDemoOrchestration = ({ rawText, chatMode, body = {}, targetAgent = null }) => {
    if (!isValid() || !accepting) {
      return Promise.resolve({ budgetId: 'cancelled', notice: null, reviewVerdict: 'cancelled' });
    }
    const topic = String(body.topic || 'general').trim() || 'general';
    const epoch = ++turnEpoch;
    const budgetId = `demo_turn_${epoch}`;
    const controller = new AbortController();
    activeTurnController?.abort();
    activeTurnController = controller;
    activeTurnTaskId = budgetId;
    lastConvergenceNotice = null;

    const isCurrent = () => isValid() && epoch === turnEpoch && !controller.signal.aborted;
    const publishInflight = () => {
      if (!isCurrent()) return;
      emitEvent('inflight:update', { inflight: Array.from(inflight.values()) });
    };
    const clearDemoProgress = () => {
      for (const key of Array.from(inflight.keys())) {
        if (key.startsWith('demo_turn_')) inflight.delete(key);
      }
      publishInflight();
    };
    clearDemoProgress();
    emitEvent('notice:update', { convergenceNotice: null });

    const progressHook = ({ phase, target, turnRes }) => {
      if (!isCurrent()) return;
      const key = `demo_turn_${epoch}_${target}`;
      if (phase === 'starting') {
        inflight.set(key, { id: key, target, status: '正在演示推演...', text: '', startedAt: Date.now() });
      } else if (phase === 'finished') {
        inflight.delete(key);
        syncDemoTurnToDb(turnRes, epoch);
        if (turnRes?.boardPatchResult?.ok && isCurrent()) {
          emitEvent('blackboard:update', { blackboard: blackboard.getSnapshot() });
        }
        if (turnRes?.channelFault && isCurrent()) {
          emitEvent('fault:update', { channel_faults: chatHistory.getRollingWindow().channel_faults });
        }
      }
      publishInflight();
      if (turnRes?.unverifiedOutput) emitState();
      else emitLegacyState();
    };

    let reviewVerdict = null;
    const runAsync = async () => {
      const common = { taskId: 'default', budgetId, topic, onProgress: progressHook, abortSignal: controller.signal };
      let result;
      if (chatMode === 'cross-review') {
        const author = callableSet.has(String(body.authorAgent || '').toLowerCase())
          ? String(body.authorAgent).toLowerCase()
          : 'coder';
        const reviewer = callableSet.has(String(body.reviewerAgent || '').toLowerCase())
          ? String(body.reviewerAgent).toLowerCase()
          : 'reviewer';
        result = await orchestrator.runCrossReview({
          ...common,
          authorAgent: author,
          reviewerAgent: reviewer,
          prompt: rawText,
        });
        reviewVerdict = result.verdict;
      } else if (chatMode === 'mention') {
        result = await orchestrator.runMentionTurn({ ...common, content: rawText, targetAgent });
      } else {
        result = await orchestrator.runAutonomousTurn({ ...common, content: rawText, maxRounds: body.maxRounds });
      }
      if (!isCurrent()) return;
      const turns =
        result.results ??
        result.rounds?.flatMap((r) => r.turns) ??
        [...(result.authorTurns || []), ...(result.reviewTurns || [])];
      const breaker =
        result.breakerTripped || (result.verdict === 'circuit_breaker_tripped' && result.errorCode)
          ? result
          : turns.find((t) => t.circuitBreakerTripped);
      if (breaker) {
        lastConvergenceNotice = {
          reason: breaker.errorCode,
          topic,
          message: `🛑 演示调度触发熔断 (${breaker.errorCode})，${breaker.error || '已达限额'}。`,
        };
      } else if (chatMode === 'cross-review') {
        const label = result.ok
          ? '互审通过'
          : result.verdict === 'max_rework_reached'
            ? '已达返工上限，互审未通过'
            : result.error || '互审未通过';
        lastConvergenceNotice = { reason: result.verdict, topic, message: `${label}（审查 ${result.roundsExecuted} 轮）` };
      } else if (result.convergenceMessage || result.error) {
        lastConvergenceNotice = {
          reason: result.convergenceReason || result.errorCode,
          topic,
          message: result.convergenceMessage || result.error,
        };
      }
    };

    const runPromise = runAsync()
      .catch((error) => {
        if (!isCurrent()) return;
        auditLogger.record({
          eventType: 'demo_orchestration_failed',
          actorId: 'demo-runtime',
          action: chatMode,
          outcome: 'failed',
          details: { name: error?.name, message: error?.message },
        });
        lastConvergenceNotice = {
          reason: 'orchestration_failed',
          topic,
          message: '演示调度异常，请重试。',
        };
      })
      .finally(async () => {
        if (pendingWrites.size > 0) {
          await Promise.allSettled(Array.from(pendingWrites));
        }
        if (activeTurnController === controller) {
          activeTurnController = null;
        }
        if (!isCurrent()) return;
        clearDemoProgress();
        emitEvent('blackboard:update', { blackboard: blackboard.getSnapshot() });
        emitEvent('notice:update', {
          convergenceNotice: lastConvergenceNotice,
          circuitBreaker: circuitBreaker.getStatus(budgetId),
        });
        emitEvent('fault:update', { channel_faults: chatHistory.getRollingWindow().channel_faults });
        emitLegacyState();
      })
      .then(() => ({
        budgetId,
        notice: isCurrent() ? lastConvergenceNotice : null,
        reviewVerdict: isCurrent() ? reviewVerdict : 'cancelled',
      }));

    activeTurnPromise = runPromise;
    runPromise.finally(() => {
      if (activeTurnPromise === runPromise) activeTurnPromise = null;
    });
    return runPromise;
  };

  const stopTurn = async ({ actorId = 'boss', reason = '/stop' } = {}) => {
    if (!isValid()) {
      return { ok: false, errorCode: 'CONTEXT_CHANGED', error: '演示会话已结束' };
    }
    turnEpoch += 1;
    activeTurnController?.abort();
    activeTurnController = null;
    inflight.clear();
    const res = await orchestrator.emergencyStop({
      actorType: 'human',
      actorId: actorId || 'boss',
      authenticated: true,
      reason,
    });
    if (!isValid()) return { ok: true, stopped: true, demoOnly: true };
    lastEmergencyStop = { at: new Date().toISOString(), ...res, demoOnly: true };
    lastConvergenceNotice = { reason: 'emergency_stop', message: '🛑 已停止离线演示当前轮次（不影响正式环境）。' };
    emitEvent('inflight:update', { inflight: [] });
    emitState();
    return { ...res, demoOnly: true };
  };

  const resetCircuitBreaker = () => {
    if (!isValid()) {
      return { ok: false, errorCode: 'CONTEXT_CHANGED', error: '演示会话已结束' };
    }
    const resReset = circuitBreaker.resetAll({ actorType: 'human' });
    lastEmergencyStop = null;
    activeTurnTaskId = 'default';
    lastConvergenceNotice = {
      reason: 'breaker_reset',
      message: '✅ 已复位离线演示熔断状态。',
    };
    emitState();
    return {
      ...resReset,
      demoOnly: true,
      circuitBreaker: circuitBreaker.getStatus(activeTurnTaskId),
    };
  };

  const isAllowedDemoTopic = (topic) => {
    if (!topic || topic === 'general' || topic === 'note:self') return true;
    if (topic.startsWith('dm:')) {
      const target = topic.slice(3).trim().toLowerCase();
      return callableSet.has(target);
    }
    return false;
  };

  const executeDemoCommand = async (parsedCmd, { topic = 'general' } = {}) => {
    if (!isValid() || !accepting) {
      return { statusCode: 409, payload: { ok: false, errorCode: 'CONTEXT_CHANGED', error: '演示会话已结束' } };
    }
    if (parsedCmd.command === 'stop') {
      const res = await stopTurn({ actorId: parsedCmd.actorId || 'boss', reason: '/stop' });
      return { statusCode: 200, payload: { ...res, executedCommand: 'stop' } };
    }
    if (parsedCmd.command === 'review') {
      const author = String(parsedCmd.args?.authorAgent || '').trim().toLowerCase();
      const reviewer = String(parsedCmd.args?.reviewerAgent || '').trim().toLowerCase();
      if (!callableSet.has(author) || !callableSet.has(reviewer)) {
        return {
          statusCode: 403,
          payload: {
            ok: false,
            errorCode: 'DEMO_OPERATION_DISABLED',
            error: '离线演示模式仅支持在 Planner / Coder / Reviewer 三名演示成员间互审',
          },
        };
      }
      void triggerDemoOrchestration({
        rawText: parsedCmd.args?.note || '请针对当前离线演示目标进行交叉互审',
        chatMode: 'cross-review',
        body: { authorAgent: author, reviewerAgent: reviewer, topic: isAllowedDemoTopic(topic) ? topic : 'general' },
      });
      return {
        statusCode: 200,
        payload: { ok: true, started: 'cross-review', authorAgent: author, reviewerAgent: reviewer, executedCommand: 'review' },
      };
    }
    return {
      statusCode: 403,
      payload: {
        ok: false,
        errorCode: 'DEMO_OPERATION_DISABLED',
        error: `离线演示模式不支持 /${parsedCmd.command} 指令`,
      },
    };
  };

  const handleCommand = async ({ body = {}, humanAuth }) => {
    if (!isValid() || !accepting) {
      return { statusCode: 409, payload: { ok: false, errorCode: 'CONTEXT_CHANGED', error: '演示会话已结束' } };
    }
    const parsed = parseCommanderCommand(body.text || '', humanAuth);
    if (!parsed.isCommand || !parsed.ok) {
      return {
        statusCode: 400,
        payload: {
          ok: false,
          errorCode: parsed.errorCode || 'INVALID_COMMAND',
          error: parsed.error || '非法的快捷指令',
        },
      };
    }
    const topic = String(body.topic || 'general').trim() || 'general';
    return executeDemoCommand(parsed, { topic });
  };

  const handlePost = async ({ body = {}, humanAuth }) => {
    if (!isValid() || !accepting) {
      return { statusCode: 409, payload: { ok: false, errorCode: 'CONTEXT_CHANGED', error: '演示会话已结束' } };
    }
    const rawSender = body.sender !== undefined && body.sender !== null ? String(body.sender).trim().toLowerCase() : 'boss';
    if (rawSender && rawSender !== 'boss') {
      return {
        statusCode: 403,
        payload: {
          ok: false,
          errorCode: 'DEMO_OPERATION_DISABLED',
          error: '离线演示模式禁止指定非人类发送者身份',
        },
      };
    }

    const topic = String(body.topic || 'general').trim() || 'general';
    if (!isAllowedDemoTopic(topic)) {
      return {
        statusCode: 403,
        payload: {
          ok: false,
          errorCode: 'DEMO_OPERATION_DISABLED',
          error: `离线演示模式不支持向频道 ${topic} 发送消息`,
        },
      };
    }

    const rawTaskId = String(body.taskId ?? '').trim();
    if (rawTaskId && rawTaskId !== 'default') {
      return {
        statusCode: 403,
        payload: {
          ok: false,
          errorCode: 'DEMO_OPERATION_DISABLED',
          error: '离线演示模式不支持绑定正式任务',
        },
      };
    }

    if (
      (Array.isArray(body.attachments) && body.attachments.length > 0) ||
      (Array.isArray(body.attachmentIds) && body.attachmentIds.length > 0)
    ) {
      return {
        statusCode: 403,
        payload: {
          ok: false,
          errorCode: 'DEMO_OPERATION_DISABLED',
          error: '离线演示模式不支持引用附件',
        },
      };
    }

    const rawText = String(body.content || '').trim();
    if (!rawText) {
      return { statusCode: 400, payload: { ok: false, error: '消息内容不能为空' } };
    }

    if (rawText.startsWith('/')) {
      const parsed = parseCommanderCommand(rawText, humanAuth);
      if (!parsed.ok) {
        return {
          statusCode: 403,
          payload: { ok: false, errorCode: parsed.errorCode, error: parsed.error },
        };
      }
      return executeDemoCommand(parsed, { topic });
    }

    const modeMap = { group: 'autonomous', duty: 'mention', parallel: 'cross-review' };
    const chatMode =
      modeMap[body.chatMode] ||
      (['autonomous', 'mention', 'cross-review'].includes(body.chatMode) ? body.chatMode : 'autonomous');

    if (chatMode === 'cross-review') {
      if (body.authorAgent && !callableSet.has(String(body.authorAgent).trim().toLowerCase())) {
        return {
          statusCode: 403,
          payload: { ok: false, errorCode: 'DEMO_OPERATION_DISABLED', error: '离线演示模式仅支持演示成员互审' },
        };
      }
      if (body.reviewerAgent && !callableSet.has(String(body.reviewerAgent).trim().toLowerCase())) {
        return {
          statusCode: 403,
          payload: { ok: false, errorCode: 'DEMO_OPERATION_DISABLED', error: '离线演示模式仅支持演示成员互审' },
        };
      }
    }

    const result = await handleToolCall(
      db,
      'boss',
      'warroom_post',
      {
        as_agent: 'boss',
        content: rawText,
        topic,
        reply_to: body.reply_to ?? null,
      },
      {
        callableIds,
        mentionAliases: DEMO_MENTION_ALIASES,
      }
    );

    if (!isValid()) {
      return { statusCode: 409, payload: { ok: false, errorCode: 'CONTEXT_CHANGED', error: '演示会话已切换' } };
    }

    if (result?.ok && result?.message) {
      emitEvent('message:new', { message: result.message });
    }
    emitLegacyState();

    if (topic === 'note:self') {
      return { statusCode: 200, payload: { ...result, orchestrated: false, chatMode, contextId } };
    }

    const runPromise = triggerDemoOrchestration({ rawText, chatMode, body: { ...body, topic } });
    if (body.wait === true) {
      const turn = await runPromise;
      const verdict = chatMode === 'cross-review' ? turn.reviewVerdict || 'failed' : null;
      return {
        statusCode: 200,
        payload: {
          ...result,
          ...(verdict ? { verdict, ok: verdict === 'approved' } : {}),
          ...(verdict && verdict !== 'approved' ? { error: turn.notice?.message || '互审已取消' } : {}),
          orchestrated: true,
          chatMode,
          contextId,
          kernel: isValid() ? orchestrator.getRoomSnapshot(turn.budgetId) : null,
          convergenceNotice: turn.notice,
        },
      };
    }
    void runPromise;
    return { statusCode: 200, payload: { ...result, orchestrated: true, chatMode, contextId } };
  };

  const getMessages = ({ topic = null, beforeSeqId = null, limit = 40 } = {}) => {
    if (!isValid()) {
      return { ok: false, errorCode: 'CONTEXT_CHANGED', error: '演示会话已结束' };
    }
    const safeLimit = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(100, Math.floor(Number(limit)))) : 40;
    const where = [];
    const params = [];
    if (topic !== null && topic !== '') {
      where.push('topic = ?');
      params.push(topic);
    }
    if (Number.isInteger(beforeSeqId) && beforeSeqId > 0) {
      where.push('COALESCE(seq_id, id) < ?');
      params.push(beforeSeqId);
    }
    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db
      .prepare(`SELECT * FROM messages ${whereClause} ORDER BY COALESCE(seq_id, id) DESC, id DESC LIMIT ?`)
      .all(...params, safeLimit + 1);
    const hasMore = rows.length > safeLimit;
    const sliced = (hasMore ? rows.slice(0, safeLimit) : rows).reverse().map(normalizeMessageRow);
    const oldestSeqId = sliced.length > 0 ? sliced[0].seq_id ?? sliced[0].id : null;
    return {
      ok: true,
      contextId,
      topic: topic || null,
      messages: sliced,
      hasMore,
      oldestSeqId,
    };
  };

  const handleBlackboardDecide = ({ body = {}, humanAuth }) => {
    if (!isValid() || !accepting) {
      return { statusCode: 409, payload: { ok: false, errorCode: 'CONTEXT_CHANGED', error: '演示会话已结束' } };
    }
    let resBb;
    if (body.kind === 'proposal') {
      resBb =
        body.action === 'promote'
          ? blackboard.promoteProposalToConstraint({ proposalId: body.id, actorType: 'human', actorId: humanAuth.actorId })
          : blackboard.rejectProposal({ proposalId: body.id, reason: body.reason || '', actorType: 'human', actorId: humanAuth.actorId });
    } else if (body.kind === 'conflict') {
      resBb = blackboard.resolveConflict({
        conflictId: body.id,
        resolution: body.action === 'apply' ? 'apply' : 'discard',
        actorType: 'human',
        actorId: humanAuth.actorId,
      });
    } else if (body.kind === 'goal') {
      resBb = blackboard.setGoal({ goal: body.goal, actorType: 'human', actorId: humanAuth.actorId });
    } else {
      resBb = { ok: false, errorCode: 'INVALID_BLACKBOARD_KIND', error: '未知白板裁决类型' };
    }
    emitEvent('blackboard:update', { blackboard: blackboard.getSnapshot() });
    emitLegacyState();
    return { statusCode: resBb.ok ? 200 : 400, payload: resBb };
  };

  const handleBlackboardPin = ({ body = {}, humanAuth }) => {
    if (!isValid() || !accepting) {
      return { statusCode: 409, payload: { ok: false, errorCode: 'CONTEXT_CHANGED', error: '演示会话已结束' } };
    }
    let pinText = String(body.text || '').trim();
    const sourceMsgId = body.messageId !== undefined && body.messageId !== null ? Number(body.messageId) : null;
    if (!pinText && Number.isInteger(sourceMsgId) && sourceMsgId > 0) {
      const msgRow = db.prepare('SELECT id, sender, content FROM messages WHERE id = ?').get(sourceMsgId);
      if (!msgRow) {
        return { statusCode: 404, payload: { ok: false, errorCode: 'MESSAGE_NOT_FOUND', error: `消息 #${sourceMsgId} 不存在` } };
      }
      pinText = `[#${msgRow.id} ${msgRow.sender}] ${String(msgRow.content || '').replace(/\s+/g, ' ').slice(0, 220)}`;
    }
    const pinRes = blackboard.pinCard({
      text: pinText,
      sourceMessageId: sourceMsgId,
      taskId: null,
      actorType: 'human',
      actorId: humanAuth.actorId,
    });
    if (pinRes.ok) {
      auditLogger.record({
        eventType: 'blackboard_pin',
        actorType: 'human',
        actorId: humanAuth.actorId,
        action: 'pin',
        details: { pinId: pinRes.pin?.id, sourceMessageId: sourceMsgId },
      });
      emitEvent('blackboard:update', { blackboard: blackboard.getSnapshot() });
      emitLegacyState();
    }
    return { statusCode: pinRes.ok ? 200 : 400, payload: pinRes };
  };

  const handleBlackboardUnpin = ({ body = {}, humanAuth }) => {
    if (!isValid() || !accepting) {
      return { statusCode: 409, payload: { ok: false, errorCode: 'CONTEXT_CHANGED', error: '演示会话已结束' } };
    }
    const unpinRes = blackboard.unpinCard({
      pinId: body.pinId,
      actorType: 'human',
      actorId: humanAuth.actorId,
    });
    if (unpinRes.ok) {
      auditLogger.record({
        eventType: 'blackboard_unpin',
        actorType: 'human',
        actorId: humanAuth.actorId,
        action: 'unpin',
        details: { pinId: body.pinId },
      });
      emitEvent('blackboard:update', { blackboard: blackboard.getSnapshot() });
      emitLegacyState();
    }
    return { statusCode: unpinRes.ok ? 200 : 400, payload: unpinRes };
  };

  const handleUnverifiedResolve = ({ body = {}, humanAuth }) => {
    if (!isValid() || !accepting) {
      return { statusCode: 409, payload: { ok: false, errorCode: 'CONTEXT_CHANGED', error: '演示会话已结束' } };
    }
    const resUnv = orchestrator.resolveUnverifiedOutput({
      id: body.id,
      action: body.action === 'confirm' ? 'confirm' : 'discard',
      ...humanAuth,
    });
    emitState();
    return { statusCode: resUnv.ok ? 200 : 400, payload: resUnv };
  };

  const handleFaultsDismiss = ({ body = {}, humanAuth }) => {
    if (!isValid() || !accepting) {
      return { statusCode: 409, payload: { ok: false, errorCode: 'CONTEXT_CHANGED', error: '演示会话已结束' } };
    }
    const resDismiss = orchestrator.dismissChannelFault({
      id: body.id || 'all',
      ...humanAuth,
    });
    emitEvent('fault:update', {
      channel_faults: chatHistory.getRollingWindow({ limit: 40 }).channel_faults || [],
    });
    emitLegacyState();
    return { statusCode: resDismiss.ok ? 200 : 400, payload: resDismiss };
  };

  const getOnboardingStatus = () => ({
    needsSetup: false,
    hasSecretsFile: false,
    hasAnyApiKey: false,
    hasRoster: true,
    demoMode: true,
    forcedDemo: Boolean(forcedDemo),
    statusMode: 'ready',
    hasUsableMember: true,
    usableMemberIds: [...callableIds],
    configIssue: false,
    missingConfigMembers: [],
  });

  const getFullState = (runtimeMetaOverride = null) => {
    const baseRuntime = runtimeMetaOverride || (typeof getRuntimeMeta === 'function' ? getRuntimeMeta() : {}) || {};
    const agents = [
      { ...DEMO_BOSS_ROW },
      ...members.map((m) => ({
        id: m.id,
        display_name: m.displayName,
        emoji: m.emoji,
        role: m.role,
        avatar_url: null,
        last_seen_at: null,
      })),
    ];
    const messages = disposed
      ? []
      : db
          .prepare('SELECT * FROM messages ORDER BY COALESCE(seq_id, id) DESC, id DESC LIMIT 200')
          .all()
          .reverse()
          .map(normalizeMessageRow);

    const runtimeRoster = Object.fromEntries(
      members.map((m) => [
        m.id,
        {
          id: m.id,
          displayName: m.displayName,
          emoji: m.emoji,
          role: m.role,
          driver: 'demo',
          model: m.model,
          offline: true,
          maxGrantLevel: 'L0',
        },
      ])
    );

    const roster = members.map((m) => ({
      ...m,
      aliases: [...m.aliases],
      hasApiKey: false,
    }));

    return {
      ok: true,
      runtime: {
        ...baseRuntime,
        contextId,
        contextMode: 'demo',
        forcedDemo: Boolean(forcedDemo),
      },
      agents,
      agentDirectory: agents,
      messages,
      tasks: [],
      uploads: [],
      inflight: Array.from(inflight.values()),
      queuedTargets: [],
      runtimeRoster,
      roster,
      settings: buildNeutralSettings(),
      escapeHatch: {
        enabled: false,
        active: false,
        primary: 'demo',
        fallbackOrder: [],
        demoDisabled: true,
      },
      onboarding: getOnboardingStatus(),
      kernel: {
        ...orchestrator.getRoomSnapshot(activeTurnTaskId),
        workspaceRoot: '',
        warroomRoot: '',
        workspaceDirs: [],
        convergenceNotice: lastConvergenceNotice,
        lastEmergencyStop,
      },
    };
  };

  const dispose = async ({ waitMs = 1500 } = {}) => {
    accepting = false;
    if (disposed) return { ok: true, drained: true };
    disposed = true;
    turnEpoch += 1;

    try {
      activeTurnController?.abort();
    } catch {}
    activeTurnController = null;

    for (const ad of registry.list()) {
      if (ad?.activeControllers instanceof Map) {
        for (const [invId] of Array.from(ad.activeControllers.entries())) {
          try {
            await ad.abort(invId);
          } catch {}
        }
      }
    }

    let drained = true;
    const waitList = [];
    if (activeTurnPromise) waitList.push(activeTurnPromise);
    for (const p of pendingWrites) waitList.push(p);
    if (waitList.length > 0) {
      let timeoutHandle = null;
      const race = await Promise.race([
        Promise.allSettled(waitList).then(() => 'drained'),
        new Promise((resolve) => {
          timeoutHandle = setTimeout(() => resolve('timeout'), Math.max(50, Number(waitMs) || 1500));
          if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref();
        }),
      ]);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (race !== 'drained') drained = false;
    }

    inflight.clear();
    pendingWrites.clear();
    for (const ad of registry.list()) {
      try {
        if (typeof ad.dispose === 'function') ad.dispose();
      } catch {}
      orchestrator.unregisterAdapter(ad.agentId);
      registry.unregister(ad.agentId);
    }
    try {
      blackboard.dispose();
    } catch {}
    try {
      chatHistory.dispose();
    } catch {}
    try {
      privateMemory.dispose();
    } catch {}
    try {
      grantManager.dispose();
    } catch {}
    try {
      approvalGate.dispose();
    } catch {}
    try {
      auditLogger.dispose();
    } catch {}
    try {
      db.close();
    } catch {}

    return { ok: drained, drained };
  };

  // Mount and self-verify all 3 Demo members; rollback completely on any error
  try {
    for (let index = 0; index < members.length; index++) {
      const member = members[index];
      const adapter = createDemoAdapter({
        agentId: member.id,
        displayName: `${member.emoji} ${member.displayName}`.trim(),
        role: member.role,
        persona: member.persona,
        model: member.model,
        aliases: member.aliases,
        autoJoinAutonomous: member.autoJoinAutonomous,
        delayMs: demoDelayMs,
      });
      adapter.capabilities = Object.freeze({
        nativeExec: false,
        fileProxy: false,
        maxGrantLevel: 'L0',
        defaultExecutionMode: 'file_proxy',
      });
      if (typeof onBeforeMountDemoMember === 'function') {
        await onBeforeMountDemoMember({ index, member, adapter });
      }
      registry.register(adapter);
      orchestrator.registerAdapter(adapter);
    }

    await orchestrator.refreshAdapterHealth();
    const healthMap = await registry.healthCheckAll();
    const mountedIds = orchestrator.listAdapters().map((a) => a.agentId);
    if (mountedIds.length !== members.length) {
      throw new Error(`Demo 成员挂载数量异常 (${mountedIds.length}/${members.length})`);
    }
    for (const m of members) {
      if (!healthMap[m.id] || healthMap[m.id].ok !== true) {
        throw new Error(`Demo 成员 ${m.id} 健康检查未通过`);
      }
    }

    const snap = getFullState();
    const rosterList = snap?.kernel?.adapterRoster || [];
    if (rosterList.length !== members.length) {
      throw new Error(`Demo 快照成员数量异常 (${rosterList.length}/${members.length})`);
    }
    for (const r of rosterList) {
      if (r.level !== 'L0' || !r.online || !r.registered) {
        throw new Error(`Demo 成员 ${r.agentId} 初始状态校验失败 (level=${r.level}, online=${r.online})`);
      }
    }
  } catch (err) {
    await dispose({ waitMs: 500 });
    throw err;
  }

  return {
    contextId,
    contextMode: 'demo',
    forcedDemo: Boolean(forcedDemo),
    members: members.map((m) => ({ ...m, aliases: [...m.aliases] })),
    callableIds: [...callableIds],
    db,
    blackboard,
    chatHistory,
    privateMemory,
    stateMachine,
    circuitBreaker,
    grantManager,
    approvalGate,
    auditLogger,
    registry,
    orchestrator,
    isDisposed: () => disposed,
    isAccepting: () => accepting && !disposed,
    stopAccepting: () => {
      accepting = false;
    },
    getOnboardingStatus,
    getFullState,
    getMessages,
    handlePost,
    handleCommand,
    stopTurn,
    resetCircuitBreaker,
    handleBlackboardDecide,
    handleBlackboardPin,
    handleBlackboardUnpin,
    handleUnverifiedResolve,
    handleFaultsDismiss,
    dispose,
  };
}
