import crypto from 'node:crypto';
import fs from 'node:fs';

const PLACEHOLDER_KEY_RE = /^(YOUR_|PLACEHOLDER|DUMMY|REDACTED|EXAMPLE)/i;
const SHELL_META_RE = /[;&|`$\r\n]/;

export function isConfiguredApiKey(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  return !PLACEHOLDER_KEY_RE.test(trimmed);
}

export function isLocalLoopbackUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(s);
}

function hashSecretMarker(val) {
  const trimmed = typeof val === 'string' ? val.trim() : '';
  if (!trimmed) return '';
  return crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Single source-of-truth member availability evaluator shared by Onboarding and RoomOrchestrator.
 * Strictly separates:
 * - registered: mounted in active orchestrator adapter table
 * - configured: runtime prerequisites (CLI binary / non-placeholder API key / valid endpoint / command) satisfied
 * - availabilityStatus: 'online' | 'unverified' | 'offline'
 * - online: boolean (true ONLY when availabilityStatus === 'online')
 */
export function createMemberAvailabilityEvaluator({
  getRosterMember = () => null,
  getCustomAgent = () => null,
  getCustomAgents = () => [],
  getSecrets = () => ({}),
  getCustomAgentApiKey = () => '',
  isCodexAvailable = () => false,
  isPullSessionActive = () => false,
  getAdapter = () => null,
  isRegistered = () => false,
} = {}) {
  const verificationRecords = new Map(); // id -> { ok, reason, error, source, fingerprint, updatedAt }
  const healthSnapshots = new Map(); // id -> healthCheck result

  const resolveDriver = (cleanId, member, customCfg, adapter) => {
    const explicit = String(member?.driver || customCfg?.driver || customCfg?.type || '').trim().toLowerCase();
    if (explicit) return explicit;
    const adType = String(adapter?.adapterType || '').trim().toLowerCase();
    if (adType === 'demo' || adType === 'openai-compat' || adType === 'generic-cli') {
      return adType;
    }
    if (adapter?.isFailoverAdapter) return 'failover';
    if (adapter?.mode === 'pull') return 'antigravity';
    if (adapter && ('_explicitBinaryPath' in adapter || (cleanId === 'codex' && 'binaryPath' in adapter))) {
      return 'codex';
    }
    if (adapter && '_explicitApiKey' in adapter && adType !== 'openai-compat') {
      return 'deepseek';
    }
    return 'custom-push';
  };

  const checkCodexBinary = (adapter, healthSnap) => {
    if (healthSnap?.mocked === true && healthSnap?.ok === true) return true;
    if (adapter?._explicitBinaryPath) {
      try {
        return Boolean(adapter.binaryPath && fs.existsSync(adapter.binaryPath));
      } catch {
        return false;
      }
    }
    try {
      return Boolean(isCodexAvailable());
    } catch {
      return false;
    }
  };

  const checkPullHeartbeat = (cleanId, adapter, healthSnap) => {
    try {
      if (isPullSessionActive(cleanId)) return true;
    } catch {}
    if (adapter?.activeSessions instanceof Map && adapter.activeSessions.size > 0) return true;
    if (adapter?.isFailoverAdapter && adapter.primary?.activeSessions instanceof Map && adapter.primary.activeSessions.size > 0) {
      return true;
    }
    if (adapter?.mode === 'pull' && !adapter?.isFailoverAdapter && healthSnap?.ok === true) {
      return true;
    }
    return false;
  };

  const checkOpenAiCompatPrerequisites = (cleanId, memberLike, customCfg, adapter) => {
    const baseUrl = String(memberLike?.baseUrl || customCfg?.baseUrl || adapter?.baseUrl || '').trim();
    const hasEndpoint = /^https?:\/\//i.test(baseUrl);
    const isLocal = isLocalLoopbackUrl(baseUrl);
    const requiresKey =
      memberLike?.requireApiKey !== undefined
        ? Boolean(memberLike.requireApiKey)
        : customCfg?.requireApiKey !== undefined
          ? Boolean(customCfg.requireApiKey)
          : adapter?.requireApiKey !== undefined
            ? Boolean(adapter.requireApiKey)
            : !isLocal;
    const rawKey = getCustomAgentApiKey(cleanId) || adapter?._explicitApiKey || '';
    const hasKey = !requiresKey || isConfiguredApiKey(rawKey);
    return { baseUrl, hasEndpoint, requiresKey, hasKey, rawKey };
  };

  const computeFingerprint = (cleanId, { driver, member, customCfg, adapter, secrets }) => {
    const compat = driver === 'openai-compat' ? checkOpenAiCompatPrerequisites(cleanId, member, customCfg, adapter) : null;
    const codexOk = driver === 'codex' || driver === 'failover' ? checkCodexBinary(adapter, healthSnapshots.get(cleanId)) : false;
    const payload = JSON.stringify({
      driver,
      model: String(member?.model || customCfg?.model || adapter?.model || ''),
      baseUrl: compat ? compat.baseUrl : String(member?.baseUrl || customCfg?.baseUrl || ''),
      requiresKey: compat ? compat.requiresKey : null,
      command: String(member?.command || customCfg?.command || adapter?.command || ''),
      deepseekKey: hashSecretMarker(secrets?.deepseekApiKey || adapter?._explicitApiKey || ''),
      customKey: hashSecretMarker(compat ? compat.rawKey : getCustomAgentApiKey(cleanId) || ''),
      codexOk,
    });
    return crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 20);
  };

  const getValidVerification = (cleanId, expectedFingerprint) => {
    const rec = verificationRecords.get(cleanId);
    if (!rec) return null;
    if (rec.fingerprint !== expectedFingerprint) {
      verificationRecords.delete(cleanId);
      return null;
    }
    return rec;
  };

  const recordHealthSnapshot = (agentId, healthResult) => {
    const cleanId = String(agentId || '').trim().toLowerCase();
    if (!cleanId) return;
    healthSnapshots.set(cleanId, healthResult || null);
  };

  const recordVerification = (agentId, { ok, reason = null, error = null, source = 'probe' } = {}) => {
    const cleanId = String(agentId || '').trim().toLowerCase();
    if (!cleanId) return null;
    const member = getRosterMember(cleanId);
    const customCfg = getCustomAgent(cleanId);
    const adapter = getAdapter(cleanId);
    const secrets = getSecrets() || {};
    const driver = resolveDriver(cleanId, member, customCfg, adapter);
    const fingerprint = computeFingerprint(cleanId, { driver, member, customCfg, adapter, secrets });
    const record = {
      ok: Boolean(ok),
      reason: ok ? null : String(reason || 'verification_failed'),
      error: ok ? null : (error ? String(error) : null),
      source: String(source || 'probe'),
      fingerprint,
      updatedAt: new Date().toISOString(),
    };
    verificationRecords.set(cleanId, record);
    return record;
  };

  const clearVerification = (agentId = null) => {
    if (agentId === null || agentId === undefined) {
      verificationRecords.clear();
      healthSnapshots.clear();
      return;
    }
    const cleanId = String(agentId || '').trim().toLowerCase();
    verificationRecords.delete(cleanId);
    healthSnapshots.delete(cleanId);
  };

  const resolveVerifiedPushStatus = (cleanId, fp, defaultUnverifiedHint = '已配置 · 待验证') => {
    const ver = getValidVerification(cleanId, fp);
    if (ver?.ok === true) {
      return {
        availabilityStatus: 'online',
        unavailableReason: null,
        statusHint: '已验证在线',
      };
    }
    if (ver?.ok === false) {
      return {
        availabilityStatus: 'offline',
        unavailableReason: ver.reason || 'verification_failed',
        statusHint: ver.error || '最近一次测活或调用验证失败',
      };
    }
    return {
      availabilityStatus: 'unverified',
      unavailableReason: null,
      statusHint: defaultUnverifiedHint,
    };
  };

  const evaluate = (agentId, { member = undefined, adapter = undefined, registered = undefined } = {}) => {
    const cleanId = String(agentId || '').trim().toLowerCase();
    const resolvedMember = member !== undefined ? member : getRosterMember(cleanId);
    const customCfg = getCustomAgent(cleanId);
    const resolvedAdapter = adapter !== undefined ? adapter : getAdapter(cleanId);
    const reg = registered !== undefined ? Boolean(registered) : Boolean(isRegistered(cleanId));
    const secrets = getSecrets() || {};
    const healthSnap = healthSnapshots.get(cleanId) || null;
    const driver = resolveDriver(cleanId, resolvedMember, customCfg, resolvedAdapter);
    const fp = computeFingerprint(cleanId, {
      driver,
      member: resolvedMember,
      customCfg,
      adapter: resolvedAdapter,
      secrets,
    });

    let configured = false;
    let availabilityStatus = 'offline';
    let unavailableReason = null;
    let statusHint = '';
    let schedulable = false;

    if (driver === 'demo') {
      configured = true;
      if (reg) {
        availabilityStatus = 'online';
        statusHint = '离线 Demo 沙箱在线';
        schedulable = true;
      } else {
        availabilityStatus = 'offline';
        unavailableReason = 'not_registered';
        statusHint = 'Demo 适配器未挂载';
      }
    } else if (driver === 'antigravity') {
      configured = reg;
      const pullOnline = checkPullHeartbeat(cleanId, resolvedAdapter, healthSnap);
      if (!reg) {
        availabilityStatus = 'offline';
        unavailableReason = 'not_registered';
        statusHint = 'Pull 适配器未注册';
      } else if (pullOnline) {
        availabilityStatus = 'online';
        statusHint = 'MCP 会话在线';
        schedulable = true;
      } else {
        availabilityStatus = 'offline';
        unavailableReason = 'waiting_mcp_connection';
        statusHint = '等待本机 Antigravity MCP 客户端接入';
      }
    } else if (driver === 'codex') {
      configured = checkCodexBinary(resolvedAdapter, healthSnap);
      if (!configured) {
        availabilityStatus = 'offline';
        unavailableReason = 'missing_local_cli';
        statusHint = '未检测到本地 Codex CLI 可执行文件';
      } else if (!reg) {
        availabilityStatus = 'offline';
        unavailableReason = 'not_registered';
        statusHint = '成员未挂载到活跃调度表';
      } else {
        const st = resolveVerifiedPushStatus(cleanId, fp, '已检测到 Codex CLI · 待测活或调用验证');
        availabilityStatus = st.availabilityStatus;
        unavailableReason = st.unavailableReason;
        statusHint = st.statusHint;
        schedulable = true;
      }
    } else if (driver === 'deepseek') {
      const rawKey = secrets.deepseekApiKey || resolvedAdapter?._explicitApiKey || '';
      configured = isConfiguredApiKey(rawKey);
      if (!configured) {
        availabilityStatus = 'offline';
        unavailableReason = 'missing_api_key';
        statusHint = '需要配置 DeepSeek API Key';
      } else if (!reg) {
        availabilityStatus = 'offline';
        unavailableReason = 'not_registered';
        statusHint = '成员未挂载到活跃调度表';
      } else {
        const st = resolveVerifiedPushStatus(cleanId, fp, '已配置 API Key · 待测活或调用验证');
        availabilityStatus = st.availabilityStatus;
        unavailableReason = st.unavailableReason;
        statusHint = st.statusHint;
        schedulable = true;
      }
    } else if (driver === 'openai-compat') {
      const compat = checkOpenAiCompatPrerequisites(cleanId, resolvedMember, customCfg, resolvedAdapter);
      configured = Boolean(compat.hasEndpoint && compat.hasKey);
      if (!compat.hasEndpoint) {
        availabilityStatus = 'offline';
        unavailableReason = 'invalid_endpoint';
        statusHint = '需要配置合法的模型端点 URL';
      } else if (!compat.hasKey) {
        availabilityStatus = 'offline';
        unavailableReason = 'missing_api_key';
        statusHint = '需要配置专属 API Key';
      } else if (!reg) {
        availabilityStatus = 'offline';
        unavailableReason = 'not_registered';
        statusHint = '成员未挂载到活跃调度表';
      } else {
        const st = resolveVerifiedPushStatus(
          cleanId,
          fp,
          compat.requiresKey ? '已配置 API Key · 待测活或调用验证' : '本地端点已配置 · 待测活或调用验证'
        );
        availabilityStatus = st.availabilityStatus;
        unavailableReason = st.unavailableReason;
        statusHint = st.statusHint;
        schedulable = true;
      }
    } else if (driver === 'generic-cli') {
      const cmd = String(resolvedMember?.command || customCfg?.command || resolvedAdapter?.command || '').trim();
      configured = Boolean(cmd && !SHELL_META_RE.test(cmd));
      if (!configured) {
        availabilityStatus = 'offline';
        unavailableReason = 'missing_cli_command';
        statusHint = '需要配置合法的本地 CLI 命令';
      } else if (!reg) {
        availabilityStatus = 'offline';
        unavailableReason = 'not_registered';
        statusHint = '成员未挂载到活跃调度表';
      } else {
        const st = resolveVerifiedPushStatus(cleanId, fp, '本地命令已配置 · 待测活或调用验证');
        availabilityStatus = st.availabilityStatus;
        unavailableReason = st.unavailableReason;
        statusHint = st.statusHint;
        schedulable = true;
      }
    } else if (driver === 'failover') {
      const pullOnline = checkPullHeartbeat(cleanId, resolvedAdapter, healthSnap);
      const primary = String(resolvedMember?.failover?.primary || resolvedAdapter?.primaryType || 'antigravity')
        .trim()
        .toLowerCase();
      const fallbacks =
        Array.isArray(resolvedMember?.failover?.fallbackOrder) && resolvedMember.failover.fallbackOrder.length > 0
          ? resolvedMember.failover.fallbackOrder
          : ['codex', 'deepseek', 'openai-compat'];
      const chain = [primary, ...fallbacks.map((p) => String(p || '').trim().toLowerCase())];
      const hasChainChannel = chain.some((prov) => {
        if (prov === 'antigravity') return pullOnline;
        if (prov === 'codex') return checkCodexBinary(null, null);
        if (prov === 'deepseek') return isConfiguredApiKey(secrets.deepseekApiKey);
        if (prov === 'openai-compat') {
          return (getCustomAgents() || []).some((c) => {
            if (!c || c.enabled === false) return false;
            const cType = String(c.driver || c.type || '').trim().toLowerCase();
            if (cType !== 'openai-compat') return false;
            const res = checkOpenAiCompatPrerequisites(String(c.id || '').toLowerCase(), c, c, null);
            return res.hasEndpoint && res.hasKey;
          });
        }
        return false;
      });
      configured = Boolean(hasChainChannel || (!resolvedMember && healthSnap?.ok === true));
      if (!configured) {
        availabilityStatus = 'offline';
        unavailableReason = 'no_available_backend';
        statusHint = '主备驱动均未就绪（请接入 MCP、安装 Codex CLI 或配置 DeepSeek/OpenAI-Compat Key）';
      } else if (!reg) {
        availabilityStatus = 'offline';
        unavailableReason = 'not_registered';
        statusHint = '成员未挂载到活跃调度表';
      } else if (pullOnline) {
        availabilityStatus = 'online';
        statusHint = 'MCP 主通道在线';
        schedulable = true;
      } else {
        const st = resolveVerifiedPushStatus(cleanId, fp, '主通道未连接 · 备用通道待验证');
        availabilityStatus = st.availabilityStatus;
        unavailableReason = st.unavailableReason;
        statusHint = st.statusHint;
        schedulable = true;
      }
    } else {
      // Generic custom/mock push adapter (e.g. unit test StubPushAdapter)
      configured = healthSnap ? Boolean(healthSnap.ok) : true;
      if (!configured) {
        availabilityStatus = 'offline';
        unavailableReason = healthSnap?.errorCode || 'health_check_failed';
        statusHint = healthSnap?.error || '健康检查未通过';
      } else if (!reg) {
        availabilityStatus = 'offline';
        unavailableReason = 'not_registered';
        statusHint = '适配器未注册';
      } else {
        const st = resolveVerifiedPushStatus(cleanId, fp, '已配置 · 待验证');
        availabilityStatus = st.availabilityStatus;
        unavailableReason = st.unavailableReason;
        statusHint = st.statusHint;
        schedulable = true;
      }
    }

    return {
      agentId: cleanId,
      driver,
      registered: reg,
      configured,
      availabilityStatus,
      online: availabilityStatus === 'online',
      unavailableReason,
      statusHint,
      schedulable,
    };
  };

  return {
    evaluate,
    recordHealthSnapshot,
    recordVerification,
    clearVerification,
  };
}
