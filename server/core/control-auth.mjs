import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_RUNTIME_DIR = path.resolve(__dirname, '..', '..', 'data', 'runtime');

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const PROXY_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'cf-connecting-ip',
  'cf-ray',
  'cdn-loop',
  'forwarded',
  'x-real-ip',
];

function timingSafeHexOrUtf8Equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verify request arrives strictly via local loopback without proxy headers or cross-origin spoofing.
 */
export function verifyLoopbackRequest(req, { allowLoopbackOrigin = false } = {}) {
  const remoteAddr = req?.socket?.remoteAddress || '';
  if (!LOOPBACK_ADDRS.has(remoteAddr)) {
    return { ok: false, statusCode: 403, errorCode: 'NON_LOOPBACK_REJECTED', error: '仅允许本机回环访问' };
  }

  const headers = req?.headers || {};
  for (const h of PROXY_HEADERS) {
    if (Object.hasOwn(headers, h)) {
      return { ok: false, statusCode: 403, errorCode: 'PROXY_HEADER_REJECTED', error: `拒绝携带代理转发头: ${h}` };
    }
  }

  const host = String(headers.host || '');
  if (!LOOPBACK_HOST_RE.test(host)) {
    return { ok: false, statusCode: 403, errorCode: 'INVALID_HOST_HEADER', error: `非法 Host 头: ${host}` };
  }

  if (Object.hasOwn(headers, 'origin')) {
    const origin = String(headers.origin || '');
    if (!allowLoopbackOrigin || !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'ORIGIN_REJECTED',
        error: `控制面拒绝跨站/异常 Origin 请求: ${origin}`,
      };
    }
  }

  return { ok: true };
}

function bestEffortRestrictFileAcl(filePath) {
  if (process.platform !== 'win32') return;
  try {
    const user = process.env.USERNAME || '';
    if (!user) return;
    execFileSync('icacls.exe', [filePath, '/inheritance:r', '/grant:r', `${user}:(R,W)`], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 2000,
    });
  } catch {}
}

/**
 * Control-plane auth manager strictly separating human tokens from short-lived MCP session tokens.
 */
export function createControlAuth({
  runtimeDir = DEFAULT_RUNTIME_DIR,
  humanToken = crypto.randomBytes(24).toString('hex'),
  sessionTtlMs = 3600000,
  nonceWindowMs = 60000,
} = {}) {
  const bootstrapKeys = new Map(); // agentId -> { key, keyPath, createdAt }
  const sessions = new Map(); // sessionId -> session record
  const consumedNonces = new Map(); // `${sessionId}:${nonce}` -> expiresAtMs

  const getHumanToken = () => humanToken;

  const authenticateHumanToken = (candidate) => {
    if (!candidate || typeof candidate !== 'string') {
      return { ok: false, errorCode: 'HUMAN_TOKEN_REQUIRED', error: '缺少人类控制台口令' };
    }
    // Explicitly reject any MCP session token on the human control plane
    for (const s of sessions.values()) {
      if (timingSafeHexOrUtf8Equal(candidate, s.sessionToken)) {
        return {
          ok: false,
          errorCode: 'MCP_TOKEN_FORBIDDEN_ON_HUMAN_PLANE',
          error: 'MCP 客户端会话令牌禁止用于人类控制台接口',
        };
      }
    }
    if (!timingSafeHexOrUtf8Equal(candidate, humanToken)) {
      return { ok: false, errorCode: 'INVALID_HUMAN_TOKEN', error: '人类控制台口令无效' };
    }
    return { ok: true, actorType: 'human', actorId: 'boss', authenticated: true };
  };

  const rotateBootstrapKey = (agentId) => {
    const cleanAgent = String(agentId || '').trim().toLowerCase();
    if (!cleanAgent) throw new Error('agentId 必填');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const key = crypto.randomBytes(32).toString('hex');
    const keyPath = path.join(runtimeDir, `mcp-${cleanAgent}.key`);
    fs.writeFileSync(keyPath, `${key}\n`, { encoding: 'utf8', mode: 0o600 });
    bestEffortRestrictFileAcl(keyPath);
    bootstrapKeys.set(cleanAgent, { key, keyPath, createdAt: Date.now() });
    return { agentId: cleanAgent, keyPath, key };
  };

  const openAdapterSession = ({ agentId, pid, bootstrapKey } = {}) => {
    const cleanAgent = String(agentId || '').trim().toLowerCase();
    const numPid = Number(pid);
    if (!cleanAgent || !Number.isInteger(numPid) || numPid <= 0) {
      return { ok: false, statusCode: 400, errorCode: 'INVALID_SESSION_PARAMS', error: 'agent_id 和合法 pid 必填' };
    }

    const stored = bootstrapKeys.get(cleanAgent);
    if (!stored || !timingSafeHexOrUtf8Equal(String(bootstrapKey || '').trim(), stored.key)) {
      return { ok: false, statusCode: 401, errorCode: 'INVALID_BOOTSTRAP_KEY', error: '启动密钥无效或已轮换' };
    }

    const sessionId = `sess_${crypto.randomBytes(12).toString('hex')}`;
    const sessionToken = `mcptok_${crypto.randomBytes(24).toString('hex')}`;
    const now = Date.now();
    if (sessions.size > 200) {
      for (const [sid, sRec] of sessions.entries()) {
        if (sRec.revoked || now > sRec.expiresAt) sessions.delete(sid);
      }
    }
    const record = {
      sessionId,
      sessionToken,
      agentId: cleanAgent,
      pid: numPid,
      revoked: false,
      revokeReason: null,
      createdAt: now,
      lastHeartbeatAt: now,
      expiresAt: now + sessionTtlMs,
    };
    sessions.set(sessionId, record);
    return {
      ok: true,
      sessionId,
      sessionToken,
      agentId: cleanAgent,
      pid: numPid,
      expiresAt: new Date(record.expiresAt).toISOString(),
    };
  };

  const authenticateAdapterSession = ({ sessionId, bearerToken, expectedAgentId = null } = {}) => {
    if (!sessionId || !bearerToken) {
      return { ok: false, statusCode: 401, errorCode: 'MISSING_SESSION_CREDENTIALS', error: '缺少适配器会话凭证' };
    }
    const rec = sessions.get(sessionId);
    if (!rec) {
      return { ok: false, statusCode: 401, errorCode: 'SESSION_NOT_FOUND', error: '会话不存在或服务已重启' };
    }
    if (rec.revoked) {
      return { ok: false, statusCode: 401, errorCode: 'SESSION_REVOKED', error: `会话已吊销 (${rec.revokeReason || 'revoked'})` };
    }
    if (Date.now() > rec.expiresAt) {
      rec.revoked = true;
      rec.revokeReason = 'expired';
      return { ok: false, statusCode: 401, errorCode: 'SESSION_EXPIRED', error: '会话已过期' };
    }
    if (!timingSafeHexOrUtf8Equal(bearerToken, rec.sessionToken)) {
      return { ok: false, statusCode: 401, errorCode: 'INVALID_SESSION_TOKEN', error: '会话令牌无效' };
    }
    if (expectedAgentId && rec.agentId !== String(expectedAgentId).toLowerCase()) {
      return { ok: false, statusCode: 403, errorCode: 'SESSION_AGENT_MISMATCH', error: '会话身份不匹配' };
    }
    return { ok: true, session: { ...rec } };
  };

  const touchAdapterSession = (sessionId) => {
    const rec = sessions.get(sessionId);
    if (!rec || rec.revoked) return false;
    const now = Date.now();
    rec.lastHeartbeatAt = now;
    rec.expiresAt = now + sessionTtlMs;
    return true;
  };

  const revokeAdapterSession = (sessionId, reason = 'revoked') => {
    const rec = sessions.get(sessionId);
    if (!rec) return false;
    rec.revoked = true;
    rec.revokeReason = reason;
    return true;
  };

  const revokeAgentSessions = (agentId, reason = 'agent_revoked') => {
    const cleanAgent = String(agentId || '').trim().toLowerCase();
    let count = 0;
    for (const rec of sessions.values()) {
      if (rec.agentId === cleanAgent && !rec.revoked) {
        rec.revoked = true;
        rec.revokeReason = reason;
        count += 1;
      }
    }
    return count;
  };

  const verifyAndConsumeNonce = ({ sessionId, nonce, timestampMs } = {}) => {
    if (!nonce || typeof nonce !== 'string') {
      return { ok: false, statusCode: 400, errorCode: 'MISSING_NONCE', error: '缺少单次 nonce' };
    }
    const ts = Number(timestampMs);
    const now = Date.now();
    if (!Number.isFinite(ts) || Math.abs(now - ts) > nonceWindowMs) {
      return {
        ok: false,
        statusCode: 409,
        errorCode: 'TIMESTAMP_OUT_OF_WINDOW',
        error: `请求时间戳超出允许窗口 (±${nonceWindowMs}ms)`,
      };
    }

    // Prune expired nonces opportunistically
    for (const [k, exp] of consumedNonces.entries()) {
      if (exp < now) consumedNonces.delete(k);
    }

    const key = `${sessionId}:${nonce}`;
    if (consumedNonces.has(key)) {
      return { ok: false, statusCode: 409, errorCode: 'NONCE_REPLAY_DETECTED', error: '检测到重放请求 (nonce 已消费)' };
    }
    consumedNonces.set(key, now + nonceWindowMs * 2);
    return { ok: true };
  };

  return {
    runtimeDir,
    getHumanToken,
    authenticateHumanToken,
    rotateBootstrapKey,
    openAdapterSession,
    authenticateAdapterSession,
    touchAdapterSession,
    revokeAdapterSession,
    revokeAgentSessions,
    verifyAndConsumeNonce,
  };
}
