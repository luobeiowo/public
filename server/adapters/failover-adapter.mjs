import crypto from 'node:crypto';
import { ADAPTER_MODES, BaseAgentAdapter } from './base-adapter.mjs';

const NON_DEGRADABLE_CODES = new Set([
  'ABORTED',
  'EMERGENCY_STOP_ACTIVE',
  'ROUND_LIMIT_EXCEEDED',
  'REVIEW_ROUND_LIMIT_EXCEEDED',
  'CALL_LIMIT_EXCEEDED',
  'DURATION_LIMIT_EXCEEDED',
  'TOKEN_LIMIT_EXCEEDED',
  'BUDGET_LIMIT_EXCEEDED',
]);

const DEGRADABLE_CODES = new Set([
  'SESSION_DISCONNECTED',
  'NO_ACTIVE_SESSION',
  'MCP_DISCONNECTED',
  'PULL_ADAPTER_OFFLINE',
  'PULL_TASK_TIMEOUT',
  'UNVERIFIED_SESSION_FOR_ELEVATED_GRANT',
  'TIMEOUT',
  'ADAPTER_TIMEOUT',
  'API_RATE_LIMITED',
  'API_HTTP_ERROR',
  'API_KEY_MISSING',
  'MISSING_API_KEY',
  'NETWORK_ERROR',
  'SPAWN_ERROR',
  'PROCESS_SPAWN_FAILED',
  'CLI_NOT_FOUND',
  'CODEX_NOT_FOUND',
  'QUOTA_EXHAUSTED',
  'PROVIDER_UNAVAILABLE',
  'ADAPTER_UNAVAILABLE',
  'ADAPTER_FAILED',
]);

const DEGRADABLE_TEXT_RE =
  /401|403|429|50\d|quota|rate.?limit|timeout|timed.?out|disconnect|ENOENT|ECONNREFUSED|ECONNRESET|ETIMEDOUT|session|offline|配额|限流|超时|断开/i;

/**
 * Determine whether an invocation result or thrown error should trigger fallback routing.
 */
export function isDegradableFailure(res = null, err = null) {
  if (err) {
    if (err.name === 'AbortError' || err.code === 'ABORTED') return false;
    return true;
  }
  if (!res) return true;
  if (res.ok) return false;
  if (res.aborted || res.state === 'cancelled' || NON_DEGRADABLE_CODES.has(res.errorCode)) {
    return false;
  }
  if (res.state === 'timed_out') return true;
  const status = Number(res.statusCode);
  if (Number.isFinite(status) && (status === 401 || status === 403 || status === 429 || status >= 500)) {
    return true;
  }
  if (DEGRADABLE_CODES.has(res.errorCode)) return true;
  const errText = `${res.errorCode || ''} ${res.error || ''}`;
  return DEGRADABLE_TEXT_RE.test(errText);
}

function normalizeFallbackEntry(entry) {
  if (!entry) return null;
  if (entry.adapter && typeof entry.adapter.invoke === 'function') {
    const type = String(entry.type || entry.adapter.adapterType || entry.adapter.agentId || 'fallback')
      .trim()
      .toLowerCase();
    return { type, adapter: entry.adapter };
  }
  if (typeof entry.invoke === 'function') {
    const type = String(entry.adapterType || entry.agentId || 'fallback').trim().toLowerCase();
    return { type, adapter: entry };
  }
  return null;
}

function normalizePolicy(rawPolicy) {
  const rawMode = String(rawPolicy?.mode || 'auto').trim().toLowerCase();
  let mode = 'auto';
  let pinnedProvider = String(rawPolicy?.pinnedProvider || '').trim().toLowerCase();
  if (rawMode.startsWith('pinned:')) {
    mode = 'pinned';
    pinnedProvider = rawMode.slice('pinned:'.length).trim().toLowerCase();
  } else if (rawMode === 'pinned') {
    mode = 'pinned';
  } else if (rawMode === 'force-fallback') {
    mode = 'force-fallback';
  }
  const fallbackOrder = Array.isArray(rawPolicy?.fallbackOrder) && rawPolicy.fallbackOrder.length > 0
    ? rawPolicy.fallbackOrder.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean)
    : ['codex', 'deepseek', 'openai-compat'];
  const cooldownMs = Number.isFinite(Number(rawPolicy?.cooldownMs))
    ? Math.max(0, Math.min(3600000, Math.floor(Number(rawPolicy.cooldownMs))))
    : 60000;
  return { mode, pinnedProvider, fallbackOrder, cooldownMs };
}

/**
 * Transparent failover wrapper around a primary adapter (e.g. Antigravity Pull)
 * with hot-switchable auto / force-fallback / pinned policies and cooldown.
 */
export class FailoverAdapter extends BaseAgentAdapter {
  constructor({
    agentId,
    displayName,
    primary,
    primaryType = null,
    fallbacks = [],
    getFallbacks = null,
    getPolicy = null,
    auditLogger = null,
  } = {}) {
    if (!primary || typeof primary.invoke !== 'function') {
      throw new Error('FailoverAdapter requires a valid primary adapter');
    }
    super({
      agentId: agentId || primary.agentId || 'hakimi',
      mode: primary.mode || ADAPTER_MODES.PUSH,
      displayName: displayName || primary.displayName || '',
    });
    this.isFailoverAdapter = true;
    this.primary = primary;
    this.primaryType = String(
      primaryType || primary.adapterType || (primary.mode === 'pull' ? 'antigravity' : 'primary')
    ).toLowerCase();
    this.fallbacks = Array.isArray(fallbacks) ? fallbacks : [];
    this.getFallbacks = typeof getFallbacks === 'function' ? getFallbacks : null;
    this.getPolicy = typeof getPolicy === 'function' ? getPolicy : null;
    this.auditLogger = auditLogger || null;

    this._persona = primary.persona || '';
    this._proxyConfig = primary.proxyConfig || null;
    this._primaryCooldownUntil = 0;
    this._lastPrimaryError = null;
    this._lastActiveProvider = this.primaryType;
    this._activeInvocations = new Map();
  }

  get persona() {
    return this._persona;
  }

  set persona(val) {
    this._persona = String(val ?? '');
    if (this.primary && 'persona' in this.primary) this.primary.persona = this._persona;
    for (const fb of this._getRawFallbacks()) {
      if ('persona' in fb.adapter) fb.adapter.persona = this._persona;
    }
  }

  setPersona(val) {
    this.persona = val;
    if (typeof this.primary?.setPersona === 'function') this.primary.setPersona(this._persona);
    for (const fb of this._getRawFallbacks()) {
      if (typeof fb.adapter.setPersona === 'function') fb.adapter.setPersona(this._persona);
    }
  }

  get proxyConfig() {
    return this._proxyConfig;
  }

  set proxyConfig(val) {
    this._proxyConfig = val;
    if (this.primary && 'proxyConfig' in this.primary) this.primary.proxyConfig = val;
    for (const fb of this._getRawFallbacks()) {
      if ('proxyConfig' in fb.adapter) fb.adapter.proxyConfig = val;
    }
  }

  get activeSessions() {
    return this.primary?.activeSessions || new Map();
  }

  get inflightTasks() {
    return this.primary?.inflightTasks || new Map();
  }

  resetCooldown() {
    this._primaryCooldownUntil = 0;
    this._lastPrimaryError = null;
  }

  registerSession(session) {
    this.resetCooldown();
    return this.primary?.registerSession?.(session);
  }

  touchSession(sessionId) {
    return this.primary?.touchSession?.(sessionId);
  }

  async handleSessionDisconnect(sessionId, reason) {
    return this.primary?.handleSessionDisconnect?.(sessionId, reason);
  }

  handleHeartbeat(args) {
    return this.primary?.handleHeartbeat?.(args);
  }

  async handlePoll(args) {
    return this.primary?.handlePoll?.(args);
  }

  handleSubmit(args) {
    return this.primary?.handleSubmit?.(args);
  }

  handleAckCancel(args) {
    return this.primary?.handleAckCancel?.(args);
  }

  hasPendingTasks() {
    return Boolean(this.primary?.hasPendingTasks?.() || this.inflightTasks.size > 0);
  }

  unblockLongPollWaiters(payload = { ok: true, tasks: [], demoMode: true }) {
    return this.primary?.unblockLongPollWaiters?.(payload) || 0;
  }

  dispose() {
    try {
      this.primary?.dispose?.();
    } catch {}
    for (const fb of this._getRawFallbacks()) {
      try {
        fb.adapter?.dispose?.();
      } catch {}
    }
  }

  _resolvePolicy() {
    return normalizePolicy(this.getPolicy ? this.getPolicy() : null);
  }

  _getRawFallbacks() {
    const raw = this.getFallbacks ? this.getFallbacks() : this.fallbacks;
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const norm = normalizeFallbackEntry(item);
      if (norm && !seen.has(norm.type)) {
        seen.add(norm.type);
        out.push(norm);
      }
    }
    return out;
  }

  _orderedFallbacks(policy) {
    const list = this._getRawFallbacks();
    const byType = new Map(list.map((e) => [e.type, e]));
    const ordered = [];
    for (const name of policy.fallbackOrder) {
      const hit = byType.get(name);
      if (hit) {
        ordered.push(hit);
        byType.delete(name);
      }
    }
    for (const rest of byType.values()) ordered.push(rest);
    return ordered;
  }

  _clampGrantForTarget(grant, isPrimary, targetAdapter) {
    if (isPrimary) return grant;
    const reqLevel = String(grant?.level || 'L0').toUpperCase();
    const execMode = grant?.execution_mode || grant?.executionMode;
    if (reqLevel !== 'L0' && execMode !== 'file_proxy' && targetAdapter?.osIsolationVerified !== true) {
      return { level: 'L0' };
    }
    return grant;
  }

  _syncTargetMetadata(targetAdapter) {
    if (!targetAdapter) return;
    if (this.displayName) targetAdapter.displayName = this.displayName;
    if (this._persona && 'persona' in targetAdapter && !targetAdapter.persona) {
      targetAdapter.persona = this._persona;
    }
  }

  async invoke(context = {}, grant = { level: 'L0' }, abortSignal = null) {
    const policy = this._resolvePolicy();
    const invocationId = context.invocationId || `inv_${crypto.randomBytes(6).toString('hex')}`;
    const ctx = { ...context, invocationId };
    const fallbacks = this._orderedFallbacks(policy);
    const primaryEntry = { type: this.primaryType, adapter: this.primary, isPrimary: true };

    const attemptedProviders = [];
    let primaryError = null;
    let plan = [];

    if (policy.mode === 'pinned') {
      const target = policy.pinnedProvider;
      if (target === this.primaryType) {
        plan = [primaryEntry];
      } else {
        const hit = fallbacks.find((f) => f.type === target);
        if (!hit) {
          return {
            ok: false,
            agentId: this.agentId,
            invocationId,
            state: 'failed',
            errorCode: 'PINNED_PROVIDER_NOT_FOUND',
            error: `指定的备用适配器不可用: ${target}`,
            _routing: {
              activeProvider: null,
              fallbackUsed: false,
              primaryError: null,
              attemptedProviders: [],
              mode: 'pinned',
            },
          };
        }
        plan = [{ ...hit, isPrimary: false }];
      }
    } else if (policy.mode === 'force-fallback') {
      plan = fallbacks.map((f) => ({ ...f, isPrimary: false }));
    } else {
      const now = Date.now();
      const hasLivePullSession =
        this.primary?.mode === 'pull' && this.primary?.activeSessions && this.primary.activeSessions.size > 0;
      const inCooldown = now < this._primaryCooldownUntil && !hasLivePullSession;
      const pullOffline =
        this.primary?.mode === 'pull' && this.primary?.activeSessions && this.primary.activeSessions.size === 0;

      if (inCooldown) {
        primaryError = this._lastPrimaryError || 'PRIMARY_IN_COOLDOWN';
        plan = fallbacks.map((f) => ({ ...f, isPrimary: false }));
      } else if (pullOffline) {
        attemptedProviders.push(this.primaryType);
        primaryError = 'NO_ACTIVE_SESSION';
        this._lastPrimaryError = primaryError;
        this._primaryCooldownUntil = now + policy.cooldownMs;
        plan = fallbacks.map((f) => ({ ...f, isPrimary: false }));
      } else {
        plan = [primaryEntry, ...fallbacks.map((f) => ({ ...f, isPrimary: false }))];
      }
    }

    if (plan.length === 0) {
      return {
        ok: false,
        agentId: this.agentId,
        invocationId,
        state: 'failed',
        errorCode: 'NO_FALLBACK_AVAILABLE',
        error: '当前策略下没有可用的模型适配器',
        _routing: {
          activeProvider: null,
          fallbackUsed: false,
          primaryError,
          attemptedProviders,
          mode: policy.mode,
        },
      };
    }

    let lastResult = null;
    for (const entry of plan) {
      if (abortSignal?.aborted) {
        return {
          ok: false,
          agentId: this.agentId,
          invocationId,
          state: 'cancelled',
          aborted: true,
          errorCode: 'ABORTED',
          error: 'Aborted before fallback invocation',
          _routing: {
            activeProvider: null,
            fallbackUsed: attemptedProviders.some((p) => p !== this.primaryType),
            primaryError,
            attemptedProviders,
            mode: policy.mode,
          },
        };
      }

      attemptedProviders.push(entry.type);
      this._syncTargetMetadata(entry.adapter);
      const effectiveGrant = this._clampGrantForTarget(grant, entry.isPrimary, entry.adapter);
      const fallbackUsed = !entry.isPrimary;

      let res = null;
      let thrownErr = null;
      this._activeInvocations.set(invocationId, { providerType: entry.type, adapter: entry.adapter });
      try {
        res = await entry.adapter.invoke(ctx, effectiveGrant, abortSignal);
      } catch (err) {
        thrownErr = err;
        res = {
          ok: false,
          agentId: this.agentId,
          invocationId,
          state: err?.name === 'AbortError' ? 'cancelled' : 'failed',
          errorCode: err?.name === 'AbortError' ? 'ABORTED' : 'ADAPTER_EXCEPTION',
          error: err?.message || String(err),
        };
      } finally {
        this._activeInvocations.delete(invocationId);
      }

      if (res?.ok) {
        if (entry.isPrimary) {
          this.resetCooldown();
        }
        this._lastActiveProvider = entry.type;
        if (fallbackUsed) {
          this.auditLogger?.record({
            eventType: 'failover_routed',
            actorType: 'system',
            actorId: 'failover-adapter',
            agentId: this.agentId,
            taskId: context.taskId || 'default',
            action: `${this.primaryType}->${entry.type}`,
            outcome: 'ok',
            details: { mode: policy.mode, primaryError, attemptedProviders },
          });
        }
        return {
          ...res,
          agentId: this.agentId,
          invocationId,
          _routing: {
            activeProvider: entry.type,
            fallbackUsed,
            primaryError,
            attemptedProviders,
            mode: policy.mode,
          },
        };
      }

      lastResult = res;
      if (entry.isPrimary && isDegradableFailure(res, thrownErr)) {
        primaryError = res?.errorCode || res?.error || 'PRIMARY_FAILED';
        this._lastPrimaryError = primaryError;
        this._primaryCooldownUntil = Date.now() + policy.cooldownMs;
      }

      if (!isDegradableFailure(res, thrownErr)) {
        return {
          ...res,
          agentId: this.agentId,
          invocationId,
          _routing: {
            activeProvider: entry.type,
            fallbackUsed,
            primaryError,
            attemptedProviders,
            mode: policy.mode,
          },
        };
      }
    }

    this.auditLogger?.record({
      eventType: 'failover_exhausted',
      actorType: 'system',
      actorId: 'failover-adapter',
      agentId: this.agentId,
      taskId: context.taskId || 'default',
      action: `${this.primaryType}->none`,
      outcome: 'failed',
      details: { mode: policy.mode, primaryError, attemptedProviders },
    });

    return {
      ...(lastResult || {
        ok: false,
        state: 'failed',
        errorCode: 'ALL_PROVIDERS_FAILED',
        error: '主备适配器均不可用',
      }),
      agentId: this.agentId,
      invocationId,
      _routing: {
        activeProvider: null,
        fallbackUsed: attemptedProviders.some((p) => p !== this.primaryType),
        primaryError,
        attemptedProviders,
        mode: policy.mode,
      },
    };
  }

  async abort(invocationId) {
    const active = this._activeInvocations.get(invocationId);
    if (active?.adapter?.abort) {
      return active.adapter.abort(invocationId);
    }
    const reports = [];
    if (typeof this.primary?.abort === 'function') {
      reports.push(await this.primary.abort(invocationId));
    }
    for (const fb of this._getRawFallbacks()) {
      if (typeof fb.adapter?.abort === 'function') {
        reports.push(await fb.adapter.abort(invocationId));
      }
    }
    const terminated = reports.every((r) => r?.verifiedTerminated !== false);
    return {
      ok: reports.every((r) => r?.ok !== false),
      invocationId,
      verifiedTerminated: terminated,
      status: terminated ? 'aborted' : 'terminate_pending',
      reports,
    };
  }

  getRoutingStatus() {
    const policy = this._resolvePolicy();
    const now = Date.now();
    const hasLivePullSession =
      this.primary?.mode === 'pull' && this.primary?.activeSessions && this.primary.activeSessions.size > 0;
    const inCooldown = now < this._primaryCooldownUntil && !hasLivePullSession;
    const cooldownRemainingMs = inCooldown ? Math.max(0, this._primaryCooldownUntil - now) : 0;
    const fallbackTypes = this._orderedFallbacks(policy).map((f) => f.type);
    return {
      mode: policy.mode,
      pinnedProvider: policy.pinnedProvider || null,
      fallbackOrder: policy.fallbackOrder,
      cooldownMs: policy.cooldownMs,
      primaryType: this.primaryType,
      activeProvider: this._lastActiveProvider,
      fallbackActive: Boolean(this._lastActiveProvider && this._lastActiveProvider !== this.primaryType),
      inCooldown,
      cooldownRemainingMs,
      lastPrimaryError: this._lastPrimaryError,
      availableProviders: [this.primaryType, ...fallbackTypes],
    };
  }

  async healthCheck() {
    const policy = this._resolvePolicy();
    const fallbacks = this._orderedFallbacks(policy);

    const safeProbe = async (type, adapter) => {
      try {
        const res = await adapter.healthCheck();
        return { type, ...res, ok: Boolean(res?.ok) };
      } catch (err) {
        return { type, ok: false, agentId: adapter?.agentId || type, error: err?.message || String(err) };
      }
    };

    const [primaryHealth, ...fallbackHealths] = await Promise.all([
      safeProbe(this.primaryType, this.primary),
      ...fallbacks.map((f) => safeProbe(f.type, f.adapter)),
    ]);

    const now = Date.now();
    const inCooldown = now < this._primaryCooldownUntil && !primaryHealth.ok;
    const cooldownRemainingMs = inCooldown ? Math.max(0, this._primaryCooldownUntil - now) : 0;
    const firstHealthyFallback = fallbackHealths.find((f) => f.ok) || null;

    let activeProvider = null;
    if (policy.mode === 'pinned') {
      if (policy.pinnedProvider === this.primaryType) {
        activeProvider = primaryHealth.ok ? this.primaryType : null;
      } else {
        const hit = fallbackHealths.find((f) => f.type === policy.pinnedProvider);
        activeProvider = hit?.ok ? hit.type : null;
      }
    } else if (policy.mode === 'force-fallback') {
      activeProvider = firstHealthyFallback ? firstHealthyFallback.type : null;
    } else {
      if (primaryHealth.ok && !inCooldown) {
        activeProvider = this.primaryType;
      } else if (firstHealthyFallback) {
        activeProvider = firstHealthyFallback.type;
      }
    }

    if (activeProvider) {
      this._lastActiveProvider = activeProvider;
    }

    return {
      ok: Boolean(activeProvider),
      agentId: this.agentId,
      mode: this.mode,
      routingMode: policy.mode,
      pinnedProvider: policy.pinnedProvider || null,
      activeProvider,
      fallbackActive: Boolean(activeProvider && activeProvider !== this.primaryType),
      inCooldown,
      cooldownRemainingMs,
      lastPrimaryError: this._lastPrimaryError,
      onlineSessions: primaryHealth.onlineSessions ?? 0,
      primary: primaryHealth,
      fallbacks: fallbackHealths,
    };
  }
}

export function createFailoverAdapter(options = {}) {
  return new FailoverAdapter(options);
}
