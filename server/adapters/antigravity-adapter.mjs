import crypto from 'node:crypto';
import http from 'node:http';
import { verifyLoopbackRequest } from '../core/control-auth.mjs';
import { parseRoomOutput } from '../core/protocol.mjs';
import { ADAPTER_MODES, BaseAgentAdapter } from './base-adapter.mjs';

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Pull / MCP adapter for Antigravity with per-task grant/nonce binding and disconnect revocation.
 */
export class AntigravityAdapter extends BaseAgentAdapter {
  constructor(options = {}) {
    super({
      agentId: options.agentId || 'antigravity',
      mode: ADAPTER_MODES.PULL,
      displayName: options.displayName || 'Antigravity',
    });
    this.persona = options.persona || '';
    this.controlAuth = options.controlAuth || null;
    this.grantManager = options.grantManager || null;
    this.auditLogger = options.auditLogger || null;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 25000;
    this.defaultTaskTimeoutMs = options.defaultTaskTimeoutMs ?? 120000;

    this.pendingQueue = [];
    this.inflightTasks = new Map(); // invocationId -> task entry
    this.longPollWaiters = new Set(); // { sessionId, resResolve, timer }
    this.activeSessions = new Map(); // sessionId -> { sessionId, agentId, pid, lastHeartbeatAt }
    this.cancelledIds = new Set();

    this.watchdogTimer = setInterval(() => this._checkHeartbeatTimeouts(), Math.min(5000, Math.max(50, Math.floor(this.heartbeatTimeoutMs / 3))));
    if (typeof this.watchdogTimer.unref === 'function') this.watchdogTimer.unref();
  }

  _checkHeartbeatTimeouts() {
    const now = Date.now();
    for (const [sessionId, info] of this.activeSessions.entries()) {
      if (now - info.lastHeartbeatAt > this.heartbeatTimeoutMs) {
        void this.handleSessionDisconnect(sessionId, 'heartbeat_timeout');
      }
    }
  }

  registerSession(session) {
    if (!session?.sessionId) return;
    this.activeSessions.set(session.sessionId, {
      sessionId: session.sessionId,
      agentId: session.agentId,
      pid: session.pid,
      lastHeartbeatAt: Date.now(),
    });
  }

  touchSession(sessionId) {
    const info = this.activeSessions.get(sessionId);
    if (info) info.lastHeartbeatAt = Date.now();
    this.controlAuth?.touchAdapterSession(sessionId);
  }

  async handleSessionDisconnect(sessionId, reason = 'mcp_disconnect') {
    const info = this.activeSessions.get(sessionId);
    if (!info) return { ok: true, alreadyDisconnected: true };
    this.activeSessions.delete(sessionId);
    this.controlAuth?.revokeAdapterSession(sessionId, reason);

    // Wake any long-poll waiters for this session
    for (const waiter of Array.from(this.longPollWaiters)) {
      if (waiter.sessionId === sessionId) {
        clearTimeout(waiter.timer);
        this.longPollWaiters.delete(waiter);
        waiter.resolve({ ok: false, errorCode: 'SESSION_DISCONNECTED', tasks: [] });
      }
    }

    const isL0Handoff = reason === 'watcher_handoff';

    // Revoke non-task-bound grants on real disconnects/timeouts, while preserving unexpired task-bound tickets and handoffs
    if (!isL0Handoff && this.grantManager) {
      if (typeof this.grantManager.revokeNonTaskGrants === 'function') {
        await this.grantManager.revokeNonTaskGrants({
          agentId: this.agentId,
          reason,
          actorType: 'system',
          actorId: 'antigravity-adapter',
        });
      } else {
        await this.grantManager.revokeAgent({
          agentId: this.agentId,
          reason,
          actorType: 'system',
          actorId: 'antigravity-adapter',
        });
      }
    }

    // Cancel inflight tasks bound to this disconnected session (unless handing off from authenticated watcher)
    for (const task of Array.from(this.inflightTasks.values())) {
      if (isL0Handoff) {
        task.boundSessionId = null;
        continue;
      }
      if (task.boundSessionId === sessionId || this.activeSessions.size === 0) {
        this._settleTask(task.invocationId, {
          ok: false,
          state: 'cancelled',
          errorCode: 'MCP_DISCONNECTED',
          error: `Antigravity MCP 会话断开 (${reason})，已自动撤权并取消任务`,
        });
      }
    }

    this.auditLogger?.record({
      eventType: 'adapter_session_disconnected',
      actorType: 'system',
      actorId: 'antigravity-adapter',
      agentId: this.agentId,
      action: reason,
      outcome: 'revoked',
      details: { sessionId, pid: info.pid },
    });

    return { ok: true, sessionId, reason };
  }

  _settleTask(invocationId, result) {
    const task = this.inflightTasks.get(invocationId);
    if (!task) return;
    this.inflightTasks.delete(invocationId);
    const qIdx = this.pendingQueue.findIndex((t) => t.invocationId === invocationId);
    if (qIdx !== -1) this.pendingQueue.splice(qIdx, 1);
    if (task.timeoutTimer) clearTimeout(task.timeoutTimer);
    if (task.abortCleanup) task.abortCleanup();
    if (task.stateMachine && task.stateMachine.getInvocation(invocationId)) {
      const cur = task.stateMachine.getInvocation(invocationId);
      if (!['completed', 'failed', 'cancelled', 'timed_out'].includes(cur.state)) {
        task.stateMachine.transition(invocationId, result.state || (result.ok ? 'completed' : 'failed'), {
          reason: result.errorCode || result.parsed?.decision || 'settled',
          error: result.error || null,
          decision: result.parsed?.decision || null,
        });
      }
    }
    task.resolve(result);
  }

  _deliverNextToSession(sessionId) {
    if (this.pendingQueue.length === 0) return null;
    const task = this.pendingQueue.shift();
    task.boundSessionId = sessionId;
    return {
      invocation_id: task.invocationId,
      task_id: task.taskId,
      agent_id: this.agentId,
      grant_id: task.grantId,
      grant_level: task.grantLevel,
      allowed_paths: task.allowedPaths || [],
      nonce: task.submitNonce,
      mode: task.mode,
      round: task.round,
      prompt: task.prompt,
      blackboard: task.blackboard,
      active_tasks: task.activeTasks || [],
      recent_messages: task.recentMessages,
      attachments: task.attachments || [],
      private_memory: task.privateMemory,
      display_name: task.displayName,
      persona: task.persona || null,
      created_at: task.createdAt,
      expires_at: task.expiresAt,
    };
  }

  _notifyWaiters() {
    if (this.pendingQueue.length === 0 || this.longPollWaiters.size === 0) return;
    for (const waiter of Array.from(this.longPollWaiters)) {
      if (this.pendingQueue.length === 0) break;
      clearTimeout(waiter.timer);
      this.longPollWaiters.delete(waiter);
      const delivered = this._deliverNextToSession(waiter.sessionId);
      waiter.resolve({ ok: true, tasks: delivered ? [delivered] : [] });
    }
  }

  async invoke(context = {}, grant = { level: 'L0' }, abortSignal = null) {
    const requestedLevel = String(grant?.level || 'L0').toUpperCase();
    if (requestedLevel !== 'L0' && this.activeSessions.size === 0) {
      return {
        ok: false,
        agentId: this.agentId,
        state: 'failed',
        errorCode: 'UNVERIFIED_SESSION_FOR_ELEVATED_GRANT',
        error: `Antigravity 未建立已认证在线会话，禁止下发 ${requestedLevel} 任务`,
      };
    }

    const taskId = context.taskId || 'default';
    const budgetId = context.budgetId || taskId;
    const mode = context.mode || 'autonomous';
    const round = context.round || 1;
    const sm = context.stateMachine || null;
    const cb = context.circuitBreaker || null;
    const invocationId = context.invocationId || `inv_${crypto.randomBytes(6).toString('hex')}`;

    if (cb) {
      const gate = cb.checkBeforeInvoke({ taskId: budgetId, mode, round });
      if (!gate.ok) {
        return { ok: false, agentId: this.agentId, invocationId, state: 'cancelled', errorCode: gate.errorCode, error: gate.reason };
      }
    }

    if (sm) {
      sm.createInvocation({ agentId: this.agentId, taskId, mode, grantId: grant?.grant_id || null, invocationId });
      sm.transition(invocationId, 'running', { reason: 'antigravity_pull_enqueued' });
    }

    const timeoutMs = Number(context.timeoutMs) || this.defaultTaskTimeoutMs;
    const submitNonce = crypto.randomBytes(16).toString('hex');
    const startedAt = Date.now();

    return new Promise((resolve) => {
      if (abortSignal?.aborted) {
        if (sm) sm.transition(invocationId, 'cancelled', { reason: 'aborted_before_enqueue' });
        return resolve({ ok: false, agentId: this.agentId, invocationId, state: 'cancelled', errorCode: 'ABORTED', error: 'Aborted' });
      }

      const taskEntry = {
        invocationId,
        taskId: String(taskId),
        grantId: grant?.grant_id || null,
        grantLevel: requestedLevel,
        allowedPaths: Array.isArray(grant?.allowed_paths) ? grant.allowed_paths : [],
        submitNonce,
        mode,
        round,
        prompt: String(context.prompt || ''),
        blackboard: context.blackboard || null,
        activeTasks: Array.isArray(context.activeTasks) ? context.activeTasks : [],
        recentMessages: Array.isArray(context.recentMessages) ? context.recentMessages : [],
        attachments: Array.isArray(context.attachments) ? context.attachments : [],
        privateMemory: context.privateMemory || null,
        displayName: this.displayName,
        persona: this.persona || '',
        boundSessionId: null,
        stateMachine: sm,
        circuitBreaker: cb,
        createdAt: new Date(startedAt).toISOString(),
        expiresAt: new Date(startedAt + timeoutMs).toISOString(),
        timeoutTimer: null,
        abortCleanup: null,
        resolve: (res) => {
          const durationMs = Date.now() - startedAt;
          if (cb) {
            cb.recordInvocation({ taskId: budgetId, durationMs });
          }
          resolve({ ...res, agentId: this.agentId, invocationId, durationMs });
        },
      };

      taskEntry.timeoutTimer = setTimeout(() => {
        this.cancelledIds.add(invocationId);
        this._settleTask(invocationId, {
          ok: false,
          state: 'timed_out',
          errorCode: 'PULL_TASK_TIMEOUT',
          error: `Antigravity Pull 任务超时 (${timeoutMs}ms)`,
        });
      }, timeoutMs);
      if (typeof taskEntry.timeoutTimer.unref === 'function') taskEntry.timeoutTimer.unref();

      const onAbort = () => {
        this.cancelledIds.add(invocationId);
        this._settleTask(invocationId, {
          ok: false,
          state: 'cancelled',
          errorCode: 'ABORTED',
          error: 'Aborted by signal',
        });
      };
      if (abortSignal) {
        abortSignal.addEventListener('abort', onAbort, { once: true });
        taskEntry.abortCleanup = () => abortSignal.removeEventListener('abort', onAbort);
      }

      this.inflightTasks.set(invocationId, taskEntry);
      this.pendingQueue.push(taskEntry);
      this._notifyWaiters();
    });
  }

  async handlePoll({ session, waitMs = 0 } = {}) {
    this.registerSession(session);
    this.touchSession(session.sessionId);

    const immediate = this._deliverNextToSession(session.sessionId);
    if (immediate) {
      return { ok: true, tasks: [immediate] };
    }

    const safeWait = Math.max(0, Math.min(25000, Number(waitMs) || 0));
    if (safeWait <= 0) {
      return { ok: true, tasks: [] };
    }

    return new Promise((resolve) => {
      const waiter = {
        sessionId: session.sessionId,
        resolve,
        timer: setTimeout(() => {
          this.longPollWaiters.delete(waiter);
          resolve({ ok: true, tasks: [] });
        }, safeWait),
      };
      if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
      this.longPollWaiters.add(waiter);
    });
  }

  handleHeartbeat({ session } = {}) {
    if (!this.activeSessions.has(session.sessionId)) {
      this.registerSession(session);
    } else {
      this.touchSession(session.sessionId);
    }
    return {
      ok: true,
      agentId: this.agentId,
      sessionId: session.sessionId,
      activeInvocationIds: Array.from(this.inflightTasks.keys()),
      cancelledInvocationIds: Array.from(this.cancelledIds),
    };
  }

  handleAckCancel({ session, invocationId } = {}) {
    this.touchSession(session.sessionId);
    this.cancelledIds.delete(invocationId);
    return { ok: true, invocationId, acknowledged: true };
  }

  handleSubmit({ session, invocationId, grantId = null, nonce, timestampMs, rawContent = '', content = '', roomMeta = null } = {}) {
    this.touchSession(session.sessionId);
    const task = this.inflightTasks.get(invocationId);
    if (!task) {
      return { ok: false, statusCode: 404, errorCode: 'TASK_NOT_FOUND', error: `任务不存在或已结束: ${invocationId}` };
    }
    if (task.boundSessionId && task.boundSessionId !== session.sessionId) {
      return { ok: false, statusCode: 403, errorCode: 'SESSION_TASK_MISMATCH', error: '该任务未绑定到当前 MCP 会话' };
    }
    if (task.grantId && task.grantId !== grantId) {
      return { ok: false, statusCode: 403, errorCode: 'GRANT_MISMATCH', error: '提交的 grant_id 与任务授权不匹配' };
    }
    if (this.grantManager && task.grantId) {
      const gCheck = this.grantManager.validateGrant({
        grantId: task.grantId,
        agentId: this.agentId,
        taskId: task.taskId,
        requiredLevel: task.grantLevel,
      });
      if (!gCheck.ok) {
        return { ok: false, statusCode: 403, errorCode: gCheck.errorCode, error: gCheck.error };
      }
    }
    if (nonce !== task.submitNonce) {
      return { ok: false, statusCode: 409, errorCode: 'INVALID_TASK_NONCE', error: '任务单次 nonce 不匹配' };
    }
    if (this.controlAuth) {
      const nonceCheck = this.controlAuth.verifyAndConsumeNonce({
        sessionId: session.sessionId,
        nonce,
        timestampMs,
      });
      if (!nonceCheck.ok) {
        return { ok: false, statusCode: nonceCheck.statusCode || 409, errorCode: nonceCheck.errorCode, error: nonceCheck.error };
      }
    }

    let combined = String(rawContent || '');
    if (!combined && (content || roomMeta)) {
      const metaBlock = roomMeta ? `\n<room_meta>\n${typeof roomMeta === 'string' ? roomMeta : JSON.stringify(roomMeta)}\n</room_meta>` : '';
      combined = `${String(content || '').trim()}${metaBlock}`;
    }

    const parsed = parseRoomOutput(combined);
    if (!parsed.ok) {
      this._settleTask(invocationId, {
        ok: false,
        state: 'failed',
        errorCode: 'INVALID_OUTPUT',
        parsed,
        error: `Pull 提交未通过 <room_meta> 校验: ${parsed.errorCode}`,
      });
      return { ok: false, statusCode: 422, errorCode: parsed.errorCode, status: 'invalid_output', errors: parsed.errors };
    }

    this._settleTask(invocationId, {
      ok: true,
      state: 'completed',
      model: 'antigravity-pull',
      parsed,
    });

    return { ok: true, invocationId, status: 'accepted', decision: parsed.decision };
  }

  async abort(invocationId) {
    if (!this.inflightTasks.has(invocationId)) {
      return { ok: true, invocationId, status: 'not_running', verifiedTerminated: true, survivingPids: [] };
    }
    this.cancelledIds.add(invocationId);
    this._settleTask(invocationId, {
      ok: false,
      state: 'cancelled',
      errorCode: 'ABORTED',
      error: 'Aborted by adapter.abort()',
    });
    return { ok: true, invocationId, status: 'cancelled', verifiedTerminated: true, survivingPids: [] };
  }

  async healthCheck() {
    const sessions = Array.from(this.activeSessions.values());
    return {
      ok: sessions.length > 0,
      agentId: this.agentId,
      mode: this.mode,
      onlineSessions: sessions.length,
      pendingQueueLength: this.pendingQueue.length,
      inflightCount: this.inflightTasks.size,
      lastHeartbeatAt: sessions[0]?.lastHeartbeatAt || null,
    };
  }

  hasPendingTasks() {
    return this.inflightTasks.size > 0 || this.pendingQueue.length > 0;
  }

  unblockLongPollWaiters(payload = { ok: true, tasks: [], demoMode: true }) {
    let count = 0;
    for (const waiter of Array.from(this.longPollWaiters)) {
      clearTimeout(waiter.timer);
      try {
        waiter.resolve(payload);
      } catch {}
      count += 1;
    }
    this.longPollWaiters.clear();
    return count;
  }

  dispose() {
    clearInterval(this.watchdogTimer);
    for (const waiter of Array.from(this.longPollWaiters)) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, errorCode: 'ADAPTER_DISPOSED', tasks: [] });
    }
    this.longPollWaiters.clear();
  }
}

export function createAntigravityAdapter(options = {}) {
  return new AntigravityAdapter(options);
}

/**
 * Dedicated loopback-only HTTP control server for Pull / MCP adapter communication.
 */
export function createAdapterControlServer({
  controlAuth,
  adapter,
  blackboard = null,
  chatHistory = null,
  host = '127.0.0.1',
  port = 0,
} = {}) {
  if (!LOOPBACK_HOSTS_CHECK(host)) {
    throw new Error(`Adapter control server must bind only to loopback, got: ${host}`);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const loopCheck = verifyLoopbackRequest(req, { allowLoopbackOrigin: false });
      if (!loopCheck.ok) {
        return sendJson(res, loopCheck.statusCode, { ok: false, errorCode: loopCheck.errorCode, error: loopCheck.error });
      }

      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

      if (req.method === 'POST' && url.pathname === '/api/adapter/session/open') {
        const body = await readJsonBody(req);
        const opened = controlAuth.openAdapterSession({
          agentId: body.agent_id || adapter.agentId,
          pid: body.pid,
          bootstrapKey: body.bootstrap_key,
        });
        if (!opened.ok) {
          return sendJson(res, opened.statusCode || 401, { ok: false, errorCode: opened.errorCode, error: opened.error });
        }
        adapter.registerSession(opened);
        return sendJson(res, 200, opened);
      }

      // All other /api/adapter/* routes require valid Bearer sessionToken + X-Warroom-Session
      const sessionId = String(req.headers['x-warroom-session'] || '');
      const authHeader = String(req.headers.authorization || '');
      const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader);
      const auth = controlAuth.authenticateAdapterSession({
        sessionId,
        bearerToken: bearerMatch?.[1] || '',
        expectedAgentId: adapter.agentId,
      });
      if (!auth.ok) {
        return sendJson(res, auth.statusCode || 401, { ok: false, errorCode: auth.errorCode, error: auth.error });
      }

      if (req.method === 'POST' && url.pathname === '/api/adapter/session/close') {
        const closed = await adapter.handleSessionDisconnect(auth.session.sessionId, 'client_closed');
        return sendJson(res, 200, closed);
      }

      if (req.method === 'POST' && url.pathname === '/api/adapter/heartbeat') {
        const hb = adapter.handleHeartbeat({ session: auth.session });
        return sendJson(res, 200, hb);
      }

      if (req.method === 'POST' && url.pathname === '/api/adapter/poll') {
        const body = await readJsonBody(req);
        const resPoll = await adapter.handlePoll({ session: auth.session, waitMs: body.wait_ms || 0 });
        return sendJson(res, 200, resPoll);
      }

      if (req.method === 'POST' && url.pathname === '/api/adapter/submit') {
        const body = await readJsonBody(req);
        const sub = adapter.handleSubmit({
          session: auth.session,
          invocationId: body.invocation_id,
          grantId: body.grant_id || null,
          nonce: body.nonce,
          timestampMs: body.timestamp_ms,
          rawContent: body.raw_content || '',
          content: body.content || '',
          roomMeta: body.room_meta || null,
        });
        return sendJson(res, sub.ok ? 200 : sub.statusCode || 400, sub);
      }

      if (req.method === 'POST' && url.pathname === '/api/adapter/ack-cancel') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, adapter.handleAckCancel({ session: auth.session, invocationId: body.invocation_id }));
      }

      if (req.method === 'GET' && url.pathname === '/api/adapter/status') {
        adapter.touchSession(auth.session.sessionId);
        const health = await adapter.healthCheck();
        return sendJson(res, 200, {
          ok: true,
          agent_id: auth.session.agentId,
          health,
          blackboard: blackboard ? blackboard.getAgentView(auth.session.agentId) : null,
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/adapter/read') {
        adapter.touchSession(auth.session.sessionId);
        const limit = Number(url.searchParams.get('limit')) || 20;
        return sendJson(res, 200, {
          ok: true,
          agent_id: auth.session.agentId,
          blackboard: blackboard ? blackboard.getAgentView(auth.session.agentId) : null,
          chat: chatHistory ? chatHistory.getRollingWindow({ limit }) : null,
        });
      }

      return sendJson(res, 404, { ok: false, errorCode: 'NOT_FOUND', error: 'Not Found' });
    } catch (err) {
      return sendJson(res, 500, { ok: false, errorCode: 'INTERNAL_ERROR', error: err?.message || String(err) });
    }
  });

  return {
    server,
    start: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          resolve({ host, port: typeof addr === 'object' ? addr.port : port, url: `http://${host}:${typeof addr === 'object' ? addr.port : port}` });
        });
      }),
    close: () =>
      new Promise((resolve) => {
        adapter.dispose();
        server.close(() => resolve());
      }),
  };
}

function LOOPBACK_HOSTS_CHECK(host) {
  return ['127.0.0.1', 'localhost', '::1'].includes(String(host || '').trim());
}
