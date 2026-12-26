import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAdapterRegistry } from './adapters/adapter-registry.mjs';
import { createAntigravityAdapter } from './adapters/antigravity-adapter.mjs';
import { createCodexAdapter, detectCodexBinary } from './adapters/codex-adapter.mjs';
import { createDeepSeekAdapter } from './adapters/deepseek-adapter.mjs';
import { createDemoAdapter } from './adapters/demo-adapter.mjs';
import { createFailoverAdapter } from './adapters/failover-adapter.mjs';
import { createOpenAiCompatPlugin } from './adapters/plugins/openai-compat.mjs';
import { listTaskArtifacts } from './agent-tools.mjs';
import { createConfigCenter, DEFAULT_AGENT_PROFILES } from './config/index.mjs';
import { createAttachmentContextService } from './core/attachment-context.mjs';
import { createAuditLogger } from './core/audit-log.mjs';
import { createControlAuth } from './core/control-auth.mjs';
import {
  createMemberAvailabilityEvaluator,
  isConfiguredApiKey,
} from './core/member-availability.mjs';
import { createBlackboardService } from './core/memory/blackboard.mjs';
import { createChatHistoryService } from './core/memory/chat-history.mjs';
import { createPrivateMemoryService } from './core/memory/private-memory.mjs';
import { createRoomOrchestrator, formatFileOpsSummary } from './core/orchestrator.mjs';
import { createApprovalGate } from './core/security/approval-gate.mjs';
import { createCommandProxy } from './core/security/command-proxy.mjs';
import { createFileProxy } from './core/security/file-proxy.mjs';
import { createGrantManager } from './core/security/grant-manager.mjs';
import { createCircuitBreaker, createTaskStateMachine } from './core/state-machine.mjs';
import { createTunnelManager } from './core/tunnel-manager.mjs';
import { acquireDataDirLock } from './core/instance-lock.mjs';
import {
  SERVICE_NAME,
  resolveDataDir,
  publishRuntimeInfo,
  cleanupRuntimeInfo,
} from './core/runtime-discovery.mjs';
import {
  CALLABLE_AGENT_IDS,
  DEFAULT_DB_PATH,
  hasMeaningfulRunnersConfig,
  loadRunners,
  normalizeMessageRow,
  normalizeTaskRow,
  openWarroomDb,
  PIPELINE_TEMPLATES,
} from './db.mjs';
import { createAdapterRoutes } from './routes/adapter.mjs';
import { createAgentsRoutes } from './routes/agents.mjs';
import { createAuthRoutes } from './routes/auth.mjs';
import { createBlackboardRoutes } from './routes/blackboard.mjs';
import { createChatRoutes } from './routes/chat.mjs';
import { createEscapeHatchRoutes } from './routes/escape-hatch.mjs';
import { createOnboardingRoutes } from './routes/onboarding.mjs';
import { createSettingsRoutes } from './routes/settings.mjs';
import { createTasksRoutes } from './routes/tasks.mjs';
import { createUploadsRoutes } from './routes/uploads.mjs';
import { createDemoRuntime } from './services/demo-runtime.mjs';
import { createEscapeHatchService } from './services/escape-hatch.mjs';
import { exportReviewInbox, formatNonEmptyBlackboardSnapshot } from './services/review-export.mjs';
import { createRosterService } from './services/roster-service.mjs';
import { handleToolCall } from './tools.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DASHBOARD_HTML_PATH = path.join(PROJECT_ROOT, 'web', 'legacy', 'dashboard.html');
const WEB_DIST_DIR = path.join(PROJECT_ROOT, 'web', 'dist');
const DEFAULT_REMOTE_AUTH_PATH = path.join(PROJECT_ROOT, 'data', 'remote-auth.json');
const DEFAULT_OUTPUT_DIR = path.join(PROJECT_ROOT, 'output');
const RESTART_EXIT_CODE = 75;
const APP_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
    return String(pkg?.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
})();

const STATIC_MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
});

function hasRawTraversalPattern(rawPath) {
  return /(^|\/)\.\.(\/|$)|%2e%2e|%5c|\\/i.test(String(rawPath || ''));
}

function resolveStaticDistFile(distDir, rawPathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(rawPathname || '/'));
  } catch {
    return { blocked: true };
  }
  if (!decoded || decoded.includes('\0') || decoded.includes('\\')) {
    return { blocked: true };
  }
  const segments = decoded.split('/');
  if (segments.some((seg) => seg === '..')) {
    return { blocked: true };
  }
  const rel = decoded.replace(/^\/+/, '');
  if (!rel) return { found: false };
  const distRoot = path.resolve(distDir);
  const candidate = path.resolve(distRoot, rel);
  if (!candidate.startsWith(distRoot + path.sep)) {
    return { blocked: true };
  }
  if (!fs.existsSync(candidate)) {
    return { found: false };
  }
  let stat;
  try {
    stat = fs.statSync(candidate);
  } catch {
    return { found: false };
  }
  if (!stat.isFile()) {
    return { found: false };
  }
  let realRoot;
  let realCandidate;
  try {
    realRoot = fs.realpathSync(distRoot);
    realCandidate = fs.realpathSync(candidate);
  } catch {
    return { blocked: true };
  }
  if (!realCandidate.startsWith(realRoot + path.sep)) {
    return { blocked: true };
  }
  return {
    found: true,
    filePath: realCandidate,
    ext: path.extname(realCandidate).toLowerCase(),
  };
}

function parsePort(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && i + 1 < argv.length) return Number(argv[i + 1]);
  }
  return Number(process.env.WARROOM_PORT || 18960);
}

function parseHost(argv, defaultHost = '127.0.0.1') {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--host' && i + 1 < argv.length) return argv[i + 1];
  }
  return process.env.WARROOM_HOST || defaultHost;
}

function parseDesktopMode(argv) {
  if (argv.includes('--desktop-mode')) return true;
  return String(process.env.WARROOM_DESKTOP_MODE || '').trim() === '1';
}

function parseDataDirArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-dir' && i + 1 < argv.length) return argv[i + 1];
  }
  return process.env.WARROOM_DATA_DIR || '';
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    req.on('data', (c) => {
      if (settled) return;
      totalBytes += c.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error(`请求体超过大小限制 (${Math.round(maxBytes / (1024 * 1024))}MB)`);
        err.statusCode = 413;
        err.errorCode = 'PAYLOAD_TOO_LARGE';
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, statusCode, data) {
  const payload = JSON.stringify(data ?? null);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {}
}

function saveRemoteAuth(remoteAuthPath, nextAuth) {
  const payload = {
    token: String(nextAuth?.token || '').toLowerCase(),
    enabled: typeof nextAuth?.enabled === 'boolean' ? nextAuth.enabled : true,
    updatedAt: nextAuth?.updatedAt || new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(remoteAuthPath), { recursive: true });
  const tmpPath = `${remoteAuthPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, remoteAuthPath);
        return payload;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt === 3) throw err;
        sleepSyncMs(15 * (attempt + 1));
      }
    }
    throw lastErr;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function loadOrCreateRemoteAuth(remoteAuthPath) {
  const exists = fs.existsSync(remoteAuthPath);
  if (exists) {
    try {
      const saved = JSON.parse(fs.readFileSync(remoteAuthPath, 'utf8'));
      if (/^[a-f0-9]{32}$/i.test(saved?.token || '')) {
        return {
          token: saved.token.toLowerCase(),
          enabled: typeof saved.enabled === 'boolean' ? saved.enabled : true,
          updatedAt: saved.updatedAt || null,
        };
      }
    } catch {}
    // Fail-Closed (F-08): if remote-auth.json exists but is corrupt/invalid, back it up and disable remote access
    try {
      fs.copyFileSync(remoteAuthPath, `${remoteAuthPath}.corrupt.${Date.now()}`);
    } catch {}
    const lockedAuth = {
      token: crypto.randomBytes(16).toString('hex'),
      enabled: false,
      updatedAt: new Date().toISOString(),
    };
    return saveRemoteAuth(remoteAuthPath, lockedAuth);
  }
  const auth = {
    token: crypto.randomBytes(16).toString('hex'),
    enabled: true,
    updatedAt: new Date().toISOString(),
  };
  return saveRemoteAuth(remoteAuthPath, auth);
}

const REMOTE_LOGIN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<meta name="theme-color" content="#f7f7f6" />
<title>🔒 登录 · 人机工作室</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100dvh; display: flex; align-items: center; justify-content: center; padding: 20px; background: #f6f6f5; color: #292524; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .card { width: 100%; max-width: 380px; background: #fff; border: 1px solid #e7e5e4; border-radius: 20px; padding: 24px; box-shadow: 0 8px 24px rgba(0,0,0,0.05); }
  .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
  .badge { width: 38px; height: 38px; border-radius: 12px; background: linear-gradient(135deg, #f97316, #ea580c); color: #fff; display: grid; place-items: center; font-size: 18px; }
  h1 { font-size: 18px; margin: 0; font-weight: 700; }
  p { margin: 8px 0 18px; font-size: 13px; color: #78716c; line-height: 1.5; }
  .field { position: relative; margin-bottom: 12px; }
  input { width: 100%; padding: 12px 44px 12px 14px; border: 1px solid #d6d3d1; border-radius: 12px; font-size: 16px; outline: none; background: #fafaf9; color: #1c1917; font-family: ui-monospace, SFMono-Regular, monospace; }
  input:focus { border-color: #f97316; background: #fff; }
  .eye { position: absolute; right: 10px; top: 50%; transform: translateY(-50%); border: 0; background: transparent; color: #78716c; cursor: pointer; font-size: 14px; padding: 4px 6px; }
  button.submit { width: 100%; padding: 12px; border: 0; border-radius: 12px; background: #292524; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
  button.submit:disabled { opacity: 0.55; }
  .err { margin-top: 10px; font-size: 12px; color: #dc2626; min-height: 18px; }
</style>
</head>
<body>
  <main class="card">
    <div class="brand"><div class="badge">🔒</div><h1>人机工作室 · 远端验证</h1></div>
    <p>请输入主机「设置 → 手机与远端访问」中展示的 32 位远端口令，或直接用手机扫描主机二维码进入。</p>
    <form id="loginForm">
      <div class="field">
        <input id="tokenInput" name="token" type="password" autocomplete="off" placeholder="请输入 32 位十六进制口令" required />
        <button type="button" class="eye" id="toggleEye" title="显示/隐藏">👁</button>
      </div>
      <button class="submit" id="submitBtn" type="submit">验证并进入工作室</button>
      <div class="err" id="errBox"></div>
    </form>
  </main>
  <script>
    const input = document.getElementById('tokenInput');
    const errBox = document.getElementById('errBox');
    const submitBtn = document.getElementById('submitBtn');
    document.getElementById('toggleEye').onclick = () => {
      input.type = input.type === 'password' ? 'text' : 'password';
    };
    document.getElementById('loginForm').onsubmit = async (e) => {
      e.preventDefault();
      errBox.textContent = '';
      submitBtn.disabled = true;
      try {
        const res = await fetch('/api/remote/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: input.value.trim() }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          errBox.textContent = data.error || ('登录失败 (HTTP ' + res.status + ')');
          return;
        }
        window.location.replace('/');
      } catch (err) {
        errBox.textContent = '网络请求失败：' + String(err);
      } finally {
        submitBtn.disabled = false;
      }
    };
  </script>
</body>
</html>`;

const REMOTE_DISABLED_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>远端访问已关闭 · 人机工作室</title>
<style>body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;background:#f6f6f5;color:#292524;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.card{max-width:380px;background:#fff;border:1px solid #e7e5e4;border-radius:18px;padding:24px;text-align:center}h1{font-size:17px;margin:0 0 8px}p{font-size:13px;color:#78716c;margin:0;line-height:1.6}</style>
</head>
<body><div class="card"><h1>⛔ 本机已关闭远端访问</h1><p>请在电脑主机的人机工作室「设置 → 手机与远端访问」中重新开启远端连接。</p></div></body>
</html>`;

const PROXY_INDICATOR_HEADERS = [
  'x-forwarded-for',
  'cf-connecting-ip',
  'x-real-ip',
  'cf-ray',
  'cdn-loop',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
];

function isTrustedLocalRequest(req) {
  const address = req.socket?.remoteAddress;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) return false;
  if (PROXY_INDICATOR_HEADERS.some((n) => Object.hasOwn(req.headers, n))) return false;
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '');
}

function isHttpsRequest(req) {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  if (xfProto === 'https') return true;
  const cfVisitor = String(req.headers['cf-visitor'] || '').toLowerCase();
  return cfVisitor.includes('"https"');
}

function buildAuthCookies(req, remoteToken, humanToken, sameSite = 'Lax') {
  const sec = isHttpsRequest(req) ? '; Secure' : '';
  return [
    `warroom_token=${remoteToken}; HttpOnly; Path=/; Max-Age=2592000; SameSite=${sameSite}${sec}`,
    `warroom_human_token=${humanToken}; HttpOnly; Path=/; Max-Age=86400; SameSite=${sameSite}${sec}`,
  ];
}

function parseCookies(req) {
  const map = new Map();
  for (const part of String(req.headers.cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
  }
  return map;
}

const DEMO_WRITE_ALLOWLIST_PATHS = new Set([
  '/api/post',
  '/api/stop',
  '/api/chat/stop',
  '/api/command',
  '/api/circuit-breaker/reset',
  '/api/blackboard/decide',
  '/api/blackboard/pin',
  '/api/blackboard/unpin',
  '/api/unverified/resolve',
  '/api/faults/dismiss',
]);

async function dispatchDemoApiRequest({ req, res, url, demoRuntime, authenticateHumanControl }) {
  if (!demoRuntime || demoRuntime.isDisposed()) {
    sendJson(res, 409, {
      ok: false,
      errorCode: 'CONTEXT_CHANGED',
      error: '离线演示会话已结束，请刷新状态后重试',
    });
    return true;
  }

  // Allowed Demo read endpoint: GET /api/messages
  if (req.method === 'GET' && url.pathname === '/api/messages') {
    const reqCtx = String(req.headers['x-warroom-context'] || url.searchParams.get('context_id') || '').trim();
    if (reqCtx && reqCtx !== demoRuntime.contextId) {
      sendJson(res, 409, {
        ok: false,
        errorCode: 'CONTEXT_CHANGED',
        expectedContextId: demoRuntime.contextId,
        contextMode: 'demo',
        error: '工作区上下文已切换，请刷新后再加载消息',
      });
      return true;
    }
    const topicParam = url.searchParams.get('topic');
    const topic = topicParam !== null && topicParam.trim() !== '' ? topicParam.trim() : null;
    const beforeRaw = url.searchParams.get('before_seq_id');
    const beforeSeqId = beforeRaw !== null && beforeRaw.trim() !== '' ? Number(beforeRaw) : null;
    const limitRaw = Number(url.searchParams.get('limit')?.trim() || 40);
    const result = demoRuntime.getMessages({ topic, beforeSeqId, limit: limitRaw });
    sendJson(res, result.ok ? 200 : 409, result);
    return true;
  }

  // Strict method + pathname allowlist: anything outside Demo write list is rejected fail-closed
  if (req.method !== 'POST' || !DEMO_WRITE_ALLOWLIST_PATHS.has(url.pathname)) {
    sendJson(res, 403, {
      ok: false,
      errorCode: 'DEMO_OPERATION_DISABLED',
      error: '当前处于离线演示模式，该操作已禁用，避免影响正式工作区数据',
    });
    return true;
  }

  const humanAuth = authenticateHumanControl(req, url);
  if (url.pathname !== '/api/post' && !humanAuth.ok) {
    sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
    return true;
  }

  // Demo write endpoints MUST present the active Demo contextId
  const reqCtx = String(req.headers['x-warroom-context'] || '').trim();
  if (!reqCtx || reqCtx !== demoRuntime.contextId) {
    sendJson(res, 409, {
      ok: false,
      errorCode: 'CONTEXT_CHANGED',
      expectedContextId: demoRuntime.contextId,
      contextMode: 'demo',
      error: '当前工作区上下文已切换，请刷新页面后再试',
    });
    return true;
  }

  const body = await readJsonBody(req);

  if (url.pathname === '/api/post') {
    const out = await demoRuntime.handlePost({ body, humanAuth });
    sendJson(res, out.statusCode, out.payload);
    return true;
  }
  if (url.pathname === '/api/stop' || url.pathname === '/api/chat/stop') {
    const out = await demoRuntime.stopTurn({ actorId: humanAuth.actorId, reason: '/stop' });
    sendJson(res, out.ok ? 200 : 409, out);
    return true;
  }
  if (url.pathname === '/api/command') {
    const out = await demoRuntime.handleCommand({ body, humanAuth });
    sendJson(res, out.statusCode, out.payload);
    return true;
  }
  if (url.pathname === '/api/circuit-breaker/reset') {
    const out = demoRuntime.resetCircuitBreaker();
    sendJson(res, out.ok ? 200 : 409, out);
    return true;
  }
  if (url.pathname === '/api/blackboard/decide') {
    const out = demoRuntime.handleBlackboardDecide({ body, humanAuth });
    sendJson(res, out.statusCode, out.payload);
    return true;
  }
  if (url.pathname === '/api/blackboard/pin') {
    const out = demoRuntime.handleBlackboardPin({ body, humanAuth });
    sendJson(res, out.statusCode, out.payload);
    return true;
  }
  if (url.pathname === '/api/blackboard/unpin') {
    const out = demoRuntime.handleBlackboardUnpin({ body, humanAuth });
    sendJson(res, out.statusCode, out.payload);
    return true;
  }
  if (url.pathname === '/api/unverified/resolve') {
    const out = demoRuntime.handleUnverifiedResolve({ body, humanAuth });
    sendJson(res, out.statusCode, out.payload);
    return true;
  }
  if (url.pathname === '/api/faults/dismiss') {
    const out = demoRuntime.handleFaultsDismiss({ body, humanAuth });
    sendJson(res, out.statusCode, out.payload);
    return true;
  }

  sendJson(res, 403, {
    ok: false,
    errorCode: 'DEMO_OPERATION_DISABLED',
    error: '当前处于离线演示模式，该操作已禁用',
  });
  return true;
}

/**
 * Pure in-memory server branch for forced WARROOM_DEMO_MODE=1 / options.demoMode.
 * Never opens, creates, locks, or migrates real warroom.db, roster.json, secrets.local.json, memory/, or audit files.
 */
function createForcedDemoWarroomServer({
  options,
  desktopMode,
  mode,
  port,
  host,
  bootId,
  instanceToken,
  dataDir,
  webDistDir,
  runtimeDir,
}) {
  let actualBoundPort = port > 0 ? port : 0;
  let serverReady = false;
  let isShuttingDown = false;
  let isRestarting = false;
  const desktopTickets = new Map();
  const desktopSessions = new Map();
  const sseClients = new Map();
  const controlAuth = options.controlAuth || createControlAuth({ runtimeDir });

  let demoRuntime = null;
  const getRuntimeMeta = () => ({
    service: SERVICE_NAME,
    version: APP_VERSION,
    mode,
    port: actualBoundPort,
    bootId,
  });

  function writeSseFrame(eventName, dataObj, { deltaOnlyFilter = null } = {}) {
    if (sseClients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`;
    for (const [res, meta] of sseClients.entries()) {
      if (deltaOnlyFilter !== null && Boolean(meta?.deltaOnly) !== deltaOnlyFilter) continue;
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const getFullState = () => {
    if (!demoRuntime) {
      return {
        ok: true,
        runtime: { ...getRuntimeMeta(), contextId: '', contextMode: 'demo', forcedDemo: true },
        agents: [],
        agentDirectory: [],
        messages: [],
        tasks: [],
        uploads: [],
        inflight: [],
        queuedTargets: [],
        runtimeRoster: {},
        roster: { version: 1, members: [] },
        settings: { demoReadOnly: true },
        escapeHatch: { enabled: false, active: false, primary: 'demo', fallbackOrder: [], demoDisabled: true },
        onboarding: {
          needsSetup: false,
          hasSecretsFile: false,
          hasAnyApiKey: false,
          hasRoster: true,
          demoMode: true,
          forcedDemo: true,
          statusMode: 'ready',
          hasUsableMember: false,
          usableMemberIds: [],
          configIssue: false,
          missingConfigMembers: [],
        },
        kernel: { adapterRoster: [], grants: [], approvals: [], invocations: [], blackboard: null, chatHistory: null },
      };
    }
    return demoRuntime.getFullState(getRuntimeMeta());
  };

  const broadcastState = () => writeSseFrame('state', getFullState());

  const bootPromise = createDemoRuntime({
    demoDelayMs: options.demoDelayMs ?? 180,
    onBeforeMountDemoMember: options.onBeforeMountDemoMember || null,
    isContextActive: (ctxId) => Boolean(demoRuntime && demoRuntime.contextId === ctxId),
    onBroadcastEvent: (eventName, dataObj, ctxId) => {
      if (!demoRuntime || demoRuntime.contextId !== ctxId) return;
      writeSseFrame(eventName, { ...dataObj, contextId: ctxId });
    },
    onBroadcastState: (ctxId) => {
      if (!demoRuntime || demoRuntime.contextId !== ctxId) return;
      writeSseFrame('state', getFullState());
    },
    onBroadcastLegacyState: (ctxId) => {
      if (!demoRuntime || demoRuntime.contextId !== ctxId) return;
      writeSseFrame('state', getFullState(), { deltaOnlyFilter: false });
    },
    getRuntimeMeta,
    forcedDemo: true,
  }).then((rt) => {
    demoRuntime = rt;
    return rt;
  });

  function timingSafeStrEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
  }

  function hasValidInstanceToken(req) {
    const raw = req.headers['x-instance-token'];
    if (raw === undefined || !instanceToken) return false;
    return timingSafeStrEqual(String(Array.isArray(raw) ? raw[0] : raw).trim(), instanceToken);
  }

  function verifyDesktopHostAndOrigin(req) {
    if (!isTrustedLocalRequest(req)) {
      return { ok: false, statusCode: 403, errorCode: 'DESKTOP_LOOPBACK_REQUIRED', error: '桌面模式仅允许本机回环访问' };
    }
    const hostHeader = String(req.headers.host || '').trim().toLowerCase();
    const expectedHost = actualBoundPort > 0 ? `127.0.0.1:${actualBoundPort}` : '';
    const hostOk = expectedHost
      ? hostHeader === expectedHost || hostHeader === `localhost:${actualBoundPort}`
      : /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(hostHeader);
    if (!hostOk) {
      return { ok: false, statusCode: 403, errorCode: 'INVALID_HOST_HEADER', error: `桌面模式拒绝非法 Host: ${hostHeader}` };
    }
    if (req.headers.origin !== undefined) {
      const originStr = String(req.headers.origin || '').trim();
      let originOk = false;
      try {
        const parsed = new URL(originStr);
        originOk =
          parsed.protocol === 'http:' &&
          (expectedHost
            ? parsed.host.toLowerCase() === expectedHost || parsed.host.toLowerCase() === `localhost:${actualBoundPort}`
            : parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
      } catch {
        originOk = false;
      }
      if (!originOk) {
        return { ok: false, statusCode: 403, errorCode: 'ORIGIN_REJECTED', error: `桌面模式拒绝跨站 Origin: ${originStr}` };
      }
    }
    return { ok: true };
  }

  function issueDesktopTicket(ttlMs = 30000) {
    const now = Date.now();
    for (const [tk, meta] of desktopTickets.entries()) {
      if (meta.expiresAt <= now) desktopTickets.delete(tk);
    }
    const ticket = `dtk_${crypto.randomBytes(24).toString('hex')}`;
    const expiresAt = now + ttlMs;
    desktopTickets.set(ticket, { expiresAt });
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  function consumeDesktopTicket(rawTicket) {
    const ticket = String(rawTicket || '').trim();
    if (!ticket) return null;
    const rec = desktopTickets.get(ticket);
    if (!rec) return null;
    desktopTickets.delete(ticket);
    if (Date.now() > rec.expiresAt) return null;
    const sessionId = `dsess_${crypto.randomBytes(24).toString('hex')}`;
    desktopSessions.set(sessionId, { createdAt: Date.now() });
    return sessionId;
  }

  function hasValidDesktopSession(req) {
    const cookies = parseCookies(req);
    const sid = cookies.get('warroom_desktop_session');
    return Boolean(sid && desktopSessions.has(sid));
  }

  function authenticateHumanControl(req) {
    if (req.headers['x-warroom-session'] !== undefined) {
      return { ok: false, errorCode: 'MCP_TOKEN_FORBIDDEN_ON_HUMAN_PLANE', error: 'MCP 会话请求禁止访问人类控制台接口' };
    }
    if (desktopMode) {
      const hostCheck = verifyDesktopHostAndOrigin(req);
      if (!hostCheck.ok) return hostCheck;
      if (req.headers['x-instance-token'] !== undefined) {
        if (hasValidInstanceToken(req)) {
          return { ok: true, actorType: 'desktop_manager', actorId: 'tauri', authenticated: true };
        }
        return { ok: false, errorCode: 'INVALID_INSTANCE_TOKEN', error: '桌面管理凭据无效' };
      }
      if (!hasValidDesktopSession(req)) {
        return { ok: false, errorCode: 'DESKTOP_SESSION_REQUIRED', error: '桌面会话未认证或已失效' };
      }
      const cookies = parseCookies(req);
      const headerHuman = req.headers['x-human-token'];
      if (headerHuman !== undefined) return controlAuth.authenticateHumanToken(String(headerHuman));
      const cookieHuman = cookies.get('warroom_human_token');
      if (cookieHuman) return controlAuth.authenticateHumanToken(String(cookieHuman));
      return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '缺少桌面人类控制台认证' };
    }
    const originHeader = req.headers.origin;
    if (originHeader !== undefined) {
      const originStr = String(originHeader || '').trim();
      const hostHeader = String(req.headers.host || '').trim();
      let originAllowed = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(originStr);
      if (!originAllowed && originStr && hostHeader) {
        try {
          originAllowed = new URL(originStr).host.toLowerCase() === hostHeader.toLowerCase();
        } catch {
          originAllowed = false;
        }
      }
      if (!originAllowed) {
        return { ok: false, errorCode: 'ORIGIN_REJECTED', error: `拒绝跨站 Origin 请求: ${originStr}` };
      }
    }
    const cookies = parseCookies(req);
    const headerHuman = req.headers['x-human-token'];
    if (headerHuman !== undefined) return controlAuth.authenticateHumanToken(String(headerHuman));
    const cookieHuman = cookies.get('warroom_human_token');
    if (cookieHuman) {
      const check = controlAuth.authenticateHumanToken(String(cookieHuman));
      if (check.ok) return check;
    }
    if (isTrustedLocalRequest(req)) {
      return { ok: true, actorType: 'human', actorId: 'boss', authenticated: true };
    }
    return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '缺少人类控制台认证' };
  }

  const serveHtmlFile = (req, res, filePath, trustedLocal) => {
    if (trustedLocal) {
      const sec = isHttpsRequest(req) ? '; Secure' : '';
      res.setHeader(
        'Set-Cookie',
        `warroom_human_token=${controlAuth.getHumanToken()}; HttpOnly; Path=/; Max-Age=86400; SameSite=Strict${sec}`
      );
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(fs.readFileSync(filePath, 'utf8'));
  };

  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    serverReady = false;
    closePromise = (async () => {
      try {
        await bootPromise.catch(() => null);
      } catch {}
      if (demoRuntime) {
        try {
          await demoRuntime.dispose({ waitMs: 1000 });
        } catch {}
        demoRuntime = null;
      }
      for (const res of sseClients.keys()) {
        try {
          res.end();
        } catch {}
      }
      sseClients.clear();
      desktopTickets.clear();
      desktopSessions.clear();
      try {
        server.closeAllConnections?.();
      } catch {}
      await new Promise((resolve) => server.close(() => resolve()));
    })();
    return closePromise;
  };

  const restartServer = async () => {
    if (isRestarting) return { ok: true, restarting: true, alreadyRestarting: true, mode, bootId };
    isRestarting = true;
    if (typeof options.restartHandler === 'function') {
      await options.restartHandler({ host, port: actualBoundPort, mode, bootId });
      return { ok: true, restarting: true, mode, bootId };
    }
    if (desktopMode) {
      setTimeout(async () => {
        try {
          await close();
        } catch {}
        process.exit(RESTART_EXIT_CODE);
      }, 120);
      return { ok: true, restarting: true, mode: 'desktop', bootId };
    }
    return { ok: true, restarting: false, mode: 'web', bootId };
  };

  const server = http.createServer(async (req, res) => {
    const rawRequestPath = String(req.url || '/').split('?')[0];
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    try {
      if (req.method === 'GET' && url.pathname === '/api/health') {
        const trustedLocalProbe = isTrustedLocalRequest(req);
        if (req.headers['x-instance-token'] !== undefined) {
          if (!trustedLocalProbe || !hasValidInstanceToken(req)) {
            return sendJson(res, 401, { ok: false, errorCode: 'INVALID_INSTANCE_TOKEN', error: '管理凭据无效' });
          }
          return sendJson(res, 200, {
            ok: true,
            ready: serverReady,
            service: SERVICE_NAME,
            version: APP_VERSION,
            mode,
            forcedDemo: true,
            pid: process.pid,
            port: actualBoundPort,
            bootId,
          });
        }
        const authedCaller = desktopMode ? trustedLocalProbe && hasValidDesktopSession(req) : trustedLocalProbe;
        return sendJson(res, 200, {
          ok: true,
          ready: serverReady,
          service: SERVICE_NAME,
          version: APP_VERSION,
          mode,
          forcedDemo: true,
          port: actualBoundPort,
          bootId,
          ...(authedCaller ? { pid: process.pid } : {}),
        });
      }

      if (desktopMode && req.method === 'POST' && url.pathname === '/api/desktop/ticket') {
        const hostCheck = verifyDesktopHostAndOrigin(req);
        if (!hostCheck.ok) {
          return sendJson(res, hostCheck.statusCode || 403, { ok: false, errorCode: hostCheck.errorCode, error: hostCheck.error });
        }
        if (!hasValidInstanceToken(req)) {
          return sendJson(res, 401, { ok: false, errorCode: 'INVALID_INSTANCE_TOKEN', error: '需要桌面管理凭据' });
        }
        return sendJson(res, 200, { ok: true, ...issueDesktopTicket() });
      }

      if (url.pathname.startsWith('/api/adapter/')) {
        return sendJson(res, 403, {
          ok: false,
          errorCode: 'DEMO_OPERATION_DISABLED',
          error: '强制离线演示模式不接入本地 MCP 通道',
        });
      }

      const trustedLocal = isTrustedLocalRequest(req);
      if (desktopMode) {
        const hostCheck = verifyDesktopHostAndOrigin(req);
        if (!hostCheck.ok) {
          return sendJson(res, hostCheck.statusCode || 403, { ok: false, errorCode: hostCheck.errorCode, error: hostCheck.error });
        }
        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html') && url.searchParams.has('ticket')) {
          const sid = consumeDesktopTicket(url.searchParams.get('ticket'));
          if (!sid) {
            res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end('<!doctype html><meta charset="utf-8"><title>桌面会话无效</title><p>桌面访问票据无效或已过期。</p>');
            return;
          }
          res.writeHead(302, {
            Location: '/',
            'Cache-Control': 'no-store',
            'Set-Cookie': [
              `warroom_desktop_session=${sid}; HttpOnly; Path=/; SameSite=Strict`,
              `warroom_human_token=${controlAuth.getHumanToken()}; HttpOnly; Path=/; SameSite=Strict`,
            ],
          });
          res.end();
          return;
        }
        if (!hasValidDesktopSession(req) && !hasValidInstanceToken(req)) {
          return sendJson(res, 401, { ok: false, errorCode: 'DESKTOP_SESSION_REQUIRED', error: '桌面会话未认证或已失效' });
        }
      } else if (!trustedLocal) {
        return sendJson(res, 403, { ok: false, errorCode: 'REMOTE_DISABLED', error: '强制离线演示模式仅允许本机访问' });
      }

      if (req.method === 'GET' && (url.pathname === '/legacy' || url.pathname === '/legacy/')) {
        return serveHtmlFile(req, res, DASHBOARD_HTML_PATH, trustedLocal);
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const distIndex = path.join(webDistDir, 'index.html');
        const targetHtml = fs.existsSync(distIndex) ? distIndex : DASHBOARD_HTML_PATH;
        return serveHtmlFile(req, res, targetHtml, trustedLocal);
      }
      if (
        (req.method === 'GET' || req.method === 'HEAD') &&
        !url.pathname.startsWith('/api/') &&
        url.pathname !== '/' &&
        url.pathname !== '/index.html' &&
        url.pathname !== '/legacy' &&
        url.pathname !== '/legacy/'
      ) {
        if (hasRawTraversalPattern(rawRequestPath)) {
          return sendJson(res, 403, { ok: false, errorCode: 'PATH_TRAVERSAL_BLOCKED', error: 'Forbidden path' });
        }
        const staticRes = resolveStaticDistFile(webDistDir, url.pathname);
        if (staticRes.blocked) {
          return sendJson(res, 403, { ok: false, errorCode: 'PATH_TRAVERSAL_BLOCKED', error: 'Forbidden path' });
        }
        if (staticRes.found) {
          res.writeHead(200, {
            'Content-Type': STATIC_MIME_TYPES[staticRes.ext] || 'application/octet-stream',
            'Cache-Control': staticRes.ext === '.html' ? 'no-store' : 'no-cache',
            'X-Content-Type-Options': 'nosniff',
          });
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          fs.createReadStream(staticRes.filePath).pipe(res);
          return;
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/stream') {
        if (typeof req.setTimeout === 'function') req.setTimeout(0);
        if (typeof res.setTimeout === 'function') res.setTimeout(0);
        const deltaOnly = url.searchParams.get('mode') === 'delta';
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        sseClients.set(res, { deltaOnly, isRemote: false });
        res.write(`event: state\ndata: ${JSON.stringify(getFullState())}\n\n`);
        const keepaliveTimer = setInterval(() => {
          try {
            res.write(`event: ping\ndata: ${JSON.stringify({ ts: Date.now(), bootId })}\n\n`);
          } catch {
            clearInterval(keepaliveTimer);
            sseClients.delete(res);
          }
        }, 15000);
        if (typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref();
        req.on('close', () => {
          clearInterval(keepaliveTimer);
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/state') {
        return sendJson(res, 200, getFullState());
      }

      if (req.method === 'POST' && url.pathname === '/api/onboarding/demo') {
        const humanAuth = authenticateHumanControl(req);
        if (!humanAuth.ok) {
          return sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        }
        return sendJson(res, 200, {
          ok: true,
          demoMode: true,
          forcedDemo: true,
          alreadyActive: true,
          contextId: demoRuntime?.contextId || null,
          members: demoRuntime?.members || [],
          onboarding: demoRuntime?.getOnboardingStatus() || null,
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/onboarding/demo/exit') {
        const humanAuth = authenticateHumanControl(req);
        if (!humanAuth.ok) {
          return sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        }
        return sendJson(res, 409, {
          ok: false,
          errorCode: 'FORCED_DEMO_MODE',
          error: '当前以强制离线演示模式 (WARROOM_DEMO_MODE=1) 启动，请取消该启动选项并重启工作室后返回正式环境。',
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/restart') {
        const humanAuth = authenticateHumanControl(req);
        if (!humanAuth.ok) {
          return sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        }
        const resRestart = await restartServer();
        return sendJson(res, 200, {
          ok: true,
          restarting: Boolean(resRestart.restarting),
          mode: resRestart.mode || mode,
          bootId: resRestart.bootId || bootId,
          message: '正在重启服务，请稍候...',
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/shutdown') {
        const humanAuth = authenticateHumanControl(req);
        if (!humanAuth.ok) {
          return sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        }
        if (!isTrustedLocalRequest(req)) {
          return sendJson(res, 403, { ok: false, errorCode: 'LOCAL_ONLY_OPERATION', error: '仅允许本机关闭服务' });
        }
        if (isShuttingDown) {
          return sendJson(res, 200, { ok: true, alreadyShuttingDown: true, message: 'Shutdown already in progress...' });
        }
        isShuttingDown = true;
        sendJson(res, 200, { ok: true, message: 'Shutting down forced Demo bridge...' });
        setTimeout(() => {
          void close().then(() => {
            if (options.exitOnShutdown) process.exit(0);
          });
        }, 120);
        return;
      }

      if (url.pathname.startsWith('/api/')) {
        await dispatchDemoApiRequest({
          req,
          res,
          url,
          demoRuntime,
          authenticateHumanControl: (r) => authenticateHumanControl(r),
        });
        return;
      }

      return sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      const code = Number(err?.statusCode) || 500;
      return sendJson(res, code, { ok: false, errorCode: err?.errorCode, error: err?.message || String(err) });
    }
  });
  server.requestTimeout = 120000;
  server.headersTimeout = 30000;

  const start = async () => {
    await bootPromise;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        actualBoundPort = typeof addr === 'object' ? addr.port : port;
        serverReady = true;
        resolve({
          host,
          port: actualBoundPort,
          url: `http://${host}:${actualBoundPort}`,
          service: SERVICE_NAME,
          version: APP_VERSION,
          mode,
          forcedDemo: true,
          pid: process.pid,
          bootId,
          dataDir,
        });
      });
    });
  };

  return {
    server,
    start,
    close,
    get db() {
      return demoRuntime?.db || null;
    },
    dataDir,
    bootId,
    mode,
    forcedDemo: true,
    version: APP_VERSION,
    issueDesktopTicket: desktopMode ? issueDesktopTicket : null,
    configCenter: null,
    controlAuth,
    get auditLogger() {
      return demoRuntime?.auditLogger || null;
    },
    get stateMachine() {
      return demoRuntime?.stateMachine || null;
    },
    get circuitBreaker() {
      return demoRuntime?.circuitBreaker || null;
    },
    get approvalGate() {
      return demoRuntime?.approvalGate || null;
    },
    get grantManager() {
      return demoRuntime?.grantManager || null;
    },
    fileProxy: null,
    commandProxy: null,
    get blackboard() {
      return demoRuntime?.blackboard || null;
    },
    get chatHistory() {
      return demoRuntime?.chatHistory || null;
    },
    get privateMemory() {
      return demoRuntime?.privateMemory || null;
    },
    get registry() {
      return demoRuntime?.registry || null;
    },
    get orchestrator() {
      return demoRuntime?.orchestrator || null;
    },
    tunnelManager: null,
    rosterService: null,
    getFullState,
    broadcastState,
  };
}

/**
 * Create the unified Warroom HTTP/SSE + RoomOrchestrator server.
 */
export function createWarroomServer(options = {}) {
  const desktopMode = Boolean(options.desktopMode);
  const mode = desktopMode ? 'desktop' : 'web';
  const port = options.port ?? 18960;
  const host = desktopMode ? '127.0.0.1' : options.host || '127.0.0.1';
  const bootId = options.bootId || `boot_${crypto.randomBytes(12).toString('hex')}`;
  const forcedDemoMode = Boolean(options.demoMode || String(process.env.WARROOM_DEMO_MODE || '').trim() === '1');

  // Read management token once and immediately scrub from process.env so child processes never inherit it
  const envInstanceToken = String(process.env.WARROOM_INSTANCE_TOKEN || '').trim();
  if (Object.hasOwn(process.env, 'WARROOM_INSTANCE_TOKEN')) {
    delete process.env.WARROOM_INSTANCE_TOKEN;
  }
  const instanceToken =
    typeof options.instanceToken === 'string' && options.instanceToken.trim()
      ? options.instanceToken.trim()
      : envInstanceToken || (desktopMode ? crypto.randomBytes(32).toString('hex') : '');

  const warroomRoot = PROJECT_ROOT;
  const storageRoot = options.workspaceRoot || PROJECT_ROOT;
  const dataDir = resolveDataDir({
    dataDir: options.dataDir,
    workspaceRoot: options.workspaceRoot,
    projectRoot: PROJECT_ROOT,
  });
  const dbPath = options.dbPath || process.env.WARROOM_DB_PATH || path.join(dataDir, 'warroom.db');
  const remoteAuthPath = options.remoteAuthPath || path.join(dataDir, 'remote-auth.json');
  const outputDir = options.outputDir || (options.dataDir ? path.join(dataDir, 'output') : DEFAULT_OUTPUT_DIR);
  const avatarsDir = options.avatarsDir || path.join(dataDir, 'avatars');
  const webDistDir = options.webDistDir || options.webNextDistDir || WEB_DIST_DIR;
  const runtimeDir = options.runtimeDir || path.join(dataDir, 'runtime');
  const memoryDir = options.memoryDir || (options.dataDir ? path.join(dataDir, 'memory') : path.join(storageRoot, 'memory'));

  // Top-level split for forced WARROOM_DEMO_MODE=1 / options.demoMode BEFORE any real data directory lock or DB access
  if (forcedDemoMode) {
    return createForcedDemoWarroomServer({
      options,
      desktopMode,
      mode,
      port,
      host,
      bootId,
      instanceToken,
      dataDir,
      webDistDir,
      runtimeDir,
    });
  }

  const shouldLockDataDir = options.disableDataDirLock !== true && dbPath !== ':memory:';
  const dataDirLock = shouldLockDataDir
    ? acquireDataDirLock({ dataDir, mode, port: port > 0 ? port : 0, bootId })
    : null;

  let actualBoundPort = port > 0 ? port : 0;
  const getSelfPort = () => actualBoundPort || (port > 0 ? port : 18960);
  let serverReady = false;
  let runtimePublished = false;

  // Desktop one-time tickets & independent browser sessions (cleared on every restart)
  const desktopTickets = new Map();
  const desktopSessions = new Map();

  const configCenter =
    options.configCenter ||
    createConfigCenter({
      secretsPath: options.secretsPath || path.join(dataDir, 'secrets.local.json'),
      agentProfilesPath: options.agentProfilesPath || path.join(dataDir, 'agent-profiles.json'),
      roomProfilesPath: options.roomProfilesPath || path.join(dataDir, 'room-profiles.json'),
      workspaceConfigPath: options.workspaceConfigPath || path.join(dataDir, 'workspace-config.json'),
      profilePath: options.profilePath || path.join(dataDir, 'profile.md'),
      customAgentsPath: options.customAgentsPath || path.join(dataDir, 'custom-agents.json'),
    });

  let activeWorkspaceRoot = options.workspaceRoot
    ? path.resolve(options.workspaceRoot)
    : configCenter.loadWorkspaceConfig(PROJECT_ROOT).workspaceRoot;
  const getWorkspaceRoot = () => activeWorkspaceRoot;
  const setWorkspaceRoot = (nextRoot) => {
    if (!nextRoot || !fs.existsSync(nextRoot)) {
      throw new Error(`工作区目录不存在: ${nextRoot}`);
    }
    activeWorkspaceRoot = fs.realpathSync(nextRoot);
    grantManager?.setWorkspaceRoot?.(activeWorkspaceRoot);
    fileProxy?.setWorkspaceRoot?.(activeWorkspaceRoot);
    commandProxy?.setWorkspaceRoot?.(activeWorkspaceRoot);
    return activeWorkspaceRoot;
  };

  const legacyProfilesPath = options.agentProfilesPath || path.join(dataDir, 'agent-profiles.json');
  const legacyRunnersPath = options.runnersPath || path.join(dataDir, 'runners.json');
  const rosterFilePath = options.rosterPath || path.join(dataDir, 'roster.json');

  const readJsonFileSafe = (filePath) => {
    try {
      if (!filePath || !fs.existsSync(filePath)) return null;
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return null;
    }
  };

  const hasModifiedAgentProfiles = (rawProfiles) => {
    if (!rawProfiles || typeof rawProfiles !== 'object' || Array.isArray(rawProfiles)) return false;
    for (const [rawId, prof] of Object.entries(rawProfiles)) {
      if (!prof || typeof prof !== 'object') continue;
      const id = String(rawId || '').trim().toLowerCase();
      const def = DEFAULT_AGENT_PROFILES[id];
      if (!def) return true;
      for (const field of ['displayName', 'emoji', 'role', 'persona', 'avatarUrl']) {
        if (prof[field] !== undefined && String(prof[field] || '').trim() !== String(def[field] || '').trim()) {
          return true;
        }
      }
    }
    return false;
  };

  // Capture read-only legacy file snapshot BEFORE openWarroomDb(dbPath) touches the data directory
  const preBootSnapshot = (() => {
    const profilesExisted = fs.existsSync(legacyProfilesPath);
    const rawRunners = readJsonFileSafe(legacyRunnersPath);
    const hasMeaningfulRunners = hasMeaningfulRunnersConfig(rawRunners);
    const secrets = configCenter.loadSecrets() || {};
    const customAgents = configCenter.loadCustomAgents() || [];
    const hasConfiguredKey = [
      secrets.deepseekApiKey,
      secrets.openaiApiKey,
      secrets.geminiApiKey,
      ...Object.values(secrets.customAgentKeys || {}),
    ].some(isConfiguredApiKey);
    const legacyExists = Boolean(
      profilesExisted || hasMeaningfulRunners || hasConfiguredKey || customAgents.length > 0
    );
    return {
      profilesExisted,
      rawRunners: hasMeaningfulRunners ? rawRunners : {},
      hasMeaningfulRunners,
      secrets,
      customAgents,
      hasConfiguredKey,
      legacyExists,
    };
  })();

  const db = openWarroomDb(dbPath);
  let remoteAuth = loadOrCreateRemoteAuth(remoteAuthPath);
  const remoteLoginFailures = new Map();
  const sseClients = new Map();
  const inflight = new Map();
  let activeTurnController = null;
  let lastConvergenceNotice = null;
  let lastEmergencyStop = null;
  let turnEpoch = 0;
  let activeTurnTaskId = 'default';

  // Serialized REAL <-> DEMO switching state machine (never tears down real runtime)
  let modePhase = 'REAL'; // 'REAL' | 'ENTERING' | 'DEMO' | 'EXITING' | 'DEGRADED_READONLY'
  let activeDemoRuntime = null;
  let realContextId = `real_${crypto.randomBytes(12).toString('hex')}`;
  const rotateRealContextId = () => {
    realContextId = `real_${crypto.randomBytes(12).toString('hex')}`;
    return realContextId;
  };
  const isDemoModeActive = () => modePhase === 'DEMO' && activeDemoRuntime !== null;
  const getActiveContextId = () => (isDemoModeActive() ? activeDemoRuntime.contextId : realContextId);
  const getRuntimeMeta = () => ({
    service: SERVICE_NAME,
    version: APP_VERSION,
    mode,
    port: actualBoundPort,
    bootId,
  });
  let activeRealBusinessRequests = 0;
  let activeRealTurnPromise = null;
  const pendingRealHandoffs = new Set();
  const pendingRealWrites = new Set();
  let transitionPromise = null;
  let transitionKind = null; // 'enter' | 'exit'
  let isHostShuttingDown = false;

  const auditLogger =
    options.auditLogger ||
    createAuditLogger({
      filePath: path.join(storageRoot, 'logs', 'audit.jsonl'),
    });
  const controlAuth =
    options.controlAuth ||
    createControlAuth({
      runtimeDir,
    });
  const stateMachine = options.stateMachine || createTaskStateMachine();
  const circuitBreaker = options.circuitBreaker || createCircuitBreaker();
  const approvalGate =
    options.approvalGate ||
    createApprovalGate({
      auditLogger,
    });
  const registry = options.registry || createAdapterRegistry();
  const escapeHatchService =
    options.escapeHatchService ||
    createEscapeHatchService({
      filePath: options.escapeHatchPath || path.join(dataDir, 'escape-hatch.json'),
    });
  const rosterService =
    options.rosterService ||
    createRosterService({
      filePath: rosterFilePath,
    });
  {
    rosterService.migrateFromLegacyIfNeeded({
      profiles: preBootSnapshot.legacyExists ? configCenter.loadAgentProfiles() : null,
      customAgents: preBootSnapshot.customAgents,
      secrets: preBootSnapshot.legacyExists ? preBootSnapshot.secrets : {},
      runners: preBootSnapshot.rawRunners,
      legacyExists: preBootSnapshot.legacyExists,
      selfPort: getSelfPort(),
    });
  }
  const checkCodexAvailable = () => {
    if (typeof options.isCodexAvailable === 'function') return Boolean(options.isCodexAvailable());
    if (typeof options.isCodexAvailable === 'boolean') return options.isCodexAvailable;
    try {
      const bin = detectCodexBinary();
      return Boolean(bin && path.isAbsolute(bin) && fs.existsSync(bin));
    } catch {
      return false;
    }
  };
  const isPullSessionActive = (agentId) => {
    const ad = registry.get(agentId);
    if (!ad) return false;
    if (ad.activeSessions instanceof Map && ad.activeSessions.size > 0) return true;
    if (ad.isFailoverAdapter && ad.primary?.activeSessions instanceof Map && ad.primary.activeSessions.size > 0) {
      return true;
    }
    return false;
  };

  let orchestratorRef = null;
  const memberAvailability = createMemberAvailabilityEvaluator({
    getRosterMember: (id) => rosterService.getMember(id),
    getCustomAgent: (id) =>
      (configCenter.loadCustomAgents() || []).find((c) => String(c?.id || '').toLowerCase() === id) || null,
    getCustomAgents: () => configCenter.loadCustomAgents() || [],
    getSecrets: () => configCenter.loadSecrets() || {},
    getCustomAgentApiKey: (id) => configCenter.getCustomAgentApiKey(id),
    isCodexAvailable: () => checkCodexAvailable(),
    isPullSessionActive: (id) => isPullSessionActive(id),
    getAdapter: (id) => orchestratorRef?.getAdapter?.(id) || registry.get(id) || null,
    isRegistered: (id) => Boolean(orchestratorRef?.getAdapter?.(id)),
  });

  const isUntouched017AutoRosterState = (allMembers, hasAnyApiKey, customAgents) => {
    if (Array.isArray(options.adapters)) return false;
    if (hasAnyApiKey || (Array.isArray(customAgents) && customAgents.length > 0)) return false;
    if (!Array.isArray(allMembers) || allMembers.length !== 3) return false;

    const byId = new Map(allMembers.map((m) => [m.id, m]));
    const hakimi = byId.get('hakimi');
    const codex = byId.get('codex');
    const dafeiyu = byId.get('dafeiyu');
    if (!hakimi || !codex || !dafeiyu) return false;

    const matchesDefaultProfile = (m, defKey) => {
      const def = DEFAULT_AGENT_PROFILES[defKey];
      return (
        m.displayName === def.displayName &&
        m.emoji === def.emoji &&
        m.role === def.role &&
        !m.avatarUrl &&
        (!m.persona || m.persona === def.persona)
      );
    };

    if (
      hakimi.driver !== 'failover' ||
      hakimi.enabled === false ||
      hakimi.maxGrantLevel !== 'L3' ||
      !matchesDefaultProfile(hakimi, 'hakimi')
    ) {
      return false;
    }
    if (
      codex.driver !== 'codex' ||
      codex.enabled === false ||
      codex.maxGrantLevel !== 'L2' ||
      codex.model !== 'gpt-6-luna' ||
      !matchesDefaultProfile(codex, 'codex')
    ) {
      return false;
    }
    if (
      dafeiyu.driver !== 'deepseek' ||
      dafeiyu.maxGrantLevel !== 'L2' ||
      (dafeiyu.model && dafeiyu.model !== 'deepseek-chat') ||
      !matchesDefaultProfile(dafeiyu, 'dafeiyu')
    ) {
      return false;
    }

    if (hasModifiedAgentProfiles(readJsonFileSafe(legacyProfilesPath))) return false;
    if (hasMeaningfulRunnersConfig(readJsonFileSafe(legacyRunnersPath))) return false;
    if (isPullSessionActive('hakimi')) return false;

    try {
      const row = db.prepare('SELECT COUNT(1) AS cnt FROM messages').get();
      if (Number(row?.cnt || 0) > 0) return false;
    } catch {}

    return true;
  };

  const getRealOnboardingStatus = () => {
    const curSecrets = configCenter.loadSecrets() || {};
    const hasSecretsFile = Boolean(configCenter.secretsPath && fs.existsSync(configCenter.secretsPath));
    const customKeys =
      curSecrets.customAgentKeys && typeof curSecrets.customAgentKeys === 'object'
        ? Object.values(curSecrets.customAgentKeys)
        : [];
    const hasAnyApiKey = [
      curSecrets.deepseekApiKey,
      curSecrets.openaiApiKey,
      curSecrets.geminiApiKey,
      ...customKeys,
    ].some(isConfiguredApiKey);
    const customAgents = configCenter.loadCustomAgents() || [];
    const allMembers = rosterService.listMembers({ includeDisabled: true });
    const enabledMembers = allMembers.filter((m) => m.enabled !== false);
    const rawHasRoster = allMembers.length > 0;
    // Only actual isolated Demo runtime sets demoMode=true; manual driver='demo' members remain in real workspace
    const demoMode = false;
    const untouched017 = isUntouched017AutoRosterState(allMembers, hasAnyApiKey, customAgents);
    const hasRoster = Boolean(rawHasRoster && !untouched017);

    const usableMemberIds = [];
    const missingConfigMembers = [];

    if (!untouched017) {
      for (const member of enabledMembers) {
        const evalRes = memberAvailability.evaluate(member.id, {
          member,
          registered: true,
        });
        if (evalRes.configured) {
          usableMemberIds.push(member.id);
        } else if (evalRes.unavailableReason) {
          missingConfigMembers.push({
            id: member.id,
            displayName: member.displayName || member.id,
            driver: evalRes.driver,
            reason: evalRes.unavailableReason,
            hint: evalRes.statusHint,
          });
        }
      }
    }

    const hasUsableMember = usableMemberIds.length > 0;
    const needsSetup = Boolean(!hasRoster && !hasAnyApiKey && !isPullSessionActive('hakimi'));
    const configIssue = Boolean(
      !needsSetup && hasRoster && (missingConfigMembers.length > 0 || enabledMembers.length === 0)
    );
    const statusMode = needsSetup ? 'needs_setup' : configIssue ? 'config_issue' : 'ready';
    return {
      needsSetup,
      hasSecretsFile,
      hasAnyApiKey,
      hasRoster,
      demoMode,
      forcedDemo: false,
      statusMode,
      hasUsableMember,
      usableMemberIds,
      configIssue,
      missingConfigMembers,
    };
  };
  const getOnboardingStatus = () => {
    if (isDemoModeActive()) {
      return activeDemoRuntime.getOnboardingStatus();
    }
    return getRealOnboardingStatus();
  };
  const getDynamicCallableIds = () => {
    if (isDemoModeActive()) {
      return [...activeDemoRuntime.callableIds];
    }
    return Array.from(
      new Set([
        ...rosterService.getCallableIds(),
        ...(orchestratorRef ? orchestratorRef.listAdapters() : registry.list())
          .map((a) => String(a.agentId || '').toLowerCase())
          .filter(Boolean),
      ])
    );
  };
  let escapeHatchAdapter = null;
  const getEscapeHatchAdapter = () =>
    escapeHatchAdapter || registry.list().find((a) => a?.isFailoverAdapter === true) || null;
  const tunnelManager =
    options.tunnelManager ||
    createTunnelManager({
      configPath: options.tunnelConfigPath || path.join(dataDir, 'tunnel-config.json'),
      auditLogger,
      onStatusChange: () => broadcastState(),
    });
  const getAgentMaxGrantLevel = (agentId) => {
    const ad = registry.get(agentId);
    if (ad?.capabilities?.maxGrantLevel) return ad.capabilities.maxGrantLevel;
    return 'L3';
  };
  const grantManager =
    options.grantManager ||
    createGrantManager({
      configPath: options.permissionsConfigPath || path.join(storageRoot, 'config', 'permissions.json'),
      workspaceRoot: activeWorkspaceRoot,
      getWorkspaceRoot,
      getAgentMaxGrantLevel,
      approvalGate,
      auditLogger,
      stateMachine,
    });
  const fileProxy =
    options.fileProxy ||
    createFileProxy({
      workspaceRoot: activeWorkspaceRoot,
      getWorkspaceRoot,
      warroomRoot,
      grantManager,
      snapshotRoot: path.join(memoryDir, 'snapshots'),
      auditLogger,
      approvalGate,
    });
  const attachmentResolver =
    options.attachmentResolver ||
    createAttachmentContextService({
      db,
      outputDir,
    });
  const commandProxy =
    options.commandProxy ||
    createCommandProxy({
      workspaceRoot: activeWorkspaceRoot,
      getWorkspaceRoot,
      grantManager,
      approvalGate,
      auditLogger,
    });

  const blackboard =
    options.blackboard ||
    createBlackboardService({
      filePath: path.join(memoryDir, 'shared', 'blackboard.json'),
      initialGoal: '人机工作室协同工程',
    });
  const chatHistory =
    options.chatHistory ||
    createChatHistoryService({
      filePath: path.join(memoryDir, 'shared', 'chat-history.json'),
    });
  const privateMemory =
    options.privateMemory ||
    createPrivateMemoryService({
      rootDir: path.join(memoryDir, 'private'),
    });

  // Adapter Bus Registration (driven by Unified Config Center)
  if (Array.isArray(options.adapters)) {
    for (const ad of options.adapters) registry.register(ad);
    escapeHatchAdapter = registry.list().find((a) => a?.isFailoverAdapter === true) || null;
  } else {
    const secrets = configCenter.loadSecrets();
    const startupProfiles = configCenter.loadAgentProfiles();
    const startupProxy = configCenter.getProxyConfig(secrets);
    const hakimiPrimary = createAntigravityAdapter({
      agentId: 'hakimi',
      displayName: `${startupProfiles.hakimi.emoji} ${startupProfiles.hakimi.displayName}`.trim(),
      persona: startupProfiles.hakimi.persona,
      controlAuth,
      grantManager,
      auditLogger,
    });
    const hakimiCodexFallback = createCodexAdapter({
      agentId: 'codex',
      displayName: `${startupProfiles.hakimi.emoji} ${startupProfiles.hakimi.displayName}`.trim(),
      persona: startupProfiles.hakimi.persona,
      sandboxDir: path.join(memoryDir, 'sandbox', 'hakimi-codex'),
      proxyConfig: startupProxy,
    });
    const hakimiDeepSeekFallback = createDeepSeekAdapter({
      agentId: 'deepseek',
      displayName: `${startupProfiles.hakimi.emoji} ${startupProfiles.hakimi.displayName}`.trim(),
      model: secrets.deepseekModel || 'deepseek-chat',
      persona: startupProfiles.hakimi.persona,
      apiKey: '',
      secretsPath: configCenter.secretsPath,
      proxyConfig: startupProxy,
    });
    const getHakimiFallbacks = () => {
      const curSecrets = configCenter.loadSecrets();
      const curProfiles = configCenter.loadAgentProfiles();
      const curProxy = configCenter.getProxyConfig(curSecrets);
      hakimiCodexFallback.proxyConfig = curProxy;
      hakimiCodexFallback.persona = curProfiles.hakimi.persona;
      hakimiDeepSeekFallback.proxyConfig = curProxy;
      hakimiDeepSeekFallback.model = curSecrets.deepseekModel || 'deepseek-chat';
      hakimiDeepSeekFallback.persona = curProfiles.hakimi.persona;
      const list = [
        { type: 'codex', adapter: hakimiCodexFallback },
        { type: 'deepseek', adapter: hakimiDeepSeekFallback },
      ];
      const customOpenAi = (configCenter.loadCustomAgents?.() || []).find(
        (c) => c?.enabled !== false && c?.type === 'openai-compat' && c?.baseUrl
      );
      if (customOpenAi) {
        try {
          const compatFallback = createOpenAiCompatPlugin({
            agentId: 'openai-compat',
            displayName: `${curProfiles.hakimi.emoji} ${curProfiles.hakimi.displayName}`.trim(),
            baseUrl: customOpenAi.baseUrl,
            model: customOpenAi.model || 'gpt-4o-mini',
            persona: curProfiles.hakimi.persona,
            apiKeyResolver: () => customOpenAi.apiKey || '',
            proxyConfig: curProxy,
            selfPort: getSelfPort(),
          });
          list.push({ type: 'openai-compat', adapter: compatFallback });
        } catch {}
      }
      return list;
    };
    escapeHatchAdapter = createFailoverAdapter({
      agentId: 'hakimi',
      displayName: `${startupProfiles.hakimi.emoji} ${startupProfiles.hakimi.displayName}`.trim(),
      primaryType: 'antigravity',
      primary: hakimiPrimary,
      getFallbacks: getHakimiFallbacks,
      getPolicy: () => escapeHatchService.getConfig(),
      auditLogger,
    });
    registry.register(escapeHatchAdapter);
    registry.register(
      createCodexAdapter({
        agentId: 'codex',
        displayName: `${startupProfiles.codex.emoji} ${startupProfiles.codex.displayName}`.trim(),
        persona: startupProfiles.codex.persona,
        sandboxDir: path.join(memoryDir, 'sandbox', 'codex'),
        proxyConfig: startupProxy,
      })
    );
    if (secrets.deepseekApiKey || options.enableDeepSeekStubs) {
      registry.register(
        createDeepSeekAdapter({
          agentId: 'dafeiyu',
          displayName: `${startupProfiles.dafeiyu.emoji} ${startupProfiles.dafeiyu.displayName}`.trim(),
          model: secrets.deepseekModel || 'deepseek-chat',
          persona: startupProfiles.dafeiyu.persona,
          apiKey: secrets.deepseekApiKey || '',
          secretsPath: configCenter.secretsPath,
          proxyConfig: startupProxy,
        })
      );
    }
  }
  for (const ad of registry.list()) {
    if (ad.mode === 'pull') controlAuth.rotateBootstrapKey(ad.agentId);
  }
  configCenter.applyToRuntime({
    db,
    registry: Array.isArray(options.adapters) ? null : registry,
  });
  configCenter.onChange?.((evt) => {
    const patch = evt?.profilePatch;
    if (!patch || typeof patch !== 'object') return;
    for (const [rawId, prof] of Object.entries(evt.agentProfiles || {})) {
      if (!Object.hasOwn(patch, rawId)) continue;
      const id = String(rawId || '').trim().toLowerCase();
      if (!rosterService.getMember(id) || !prof || typeof prof !== 'object') continue;
      try {
        rosterService.updateMember(id, {
          displayName: prof.displayName,
          emoji: prof.emoji,
          role: prof.role,
          persona: prof.persona,
          avatarUrl: prof.avatarUrl || '',
        });
      } catch {}
    }
  });

  const getActiveTasks = () => {
    try {
      return db
        .prepare(
          "SELECT id, title, description, status, priority, assignee, reviewer, updated_at FROM tasks WHERE status != 'done' ORDER BY id DESC LIMIT 6"
        )
        .all()
        .map((t) => ({
          id: t.id,
          title: t.title,
          description: String(t.description || '').slice(0, 800),
          status: t.status,
          priority: t.priority,
          assignee: t.assignee,
          reviewer: t.reviewer,
          updated_at: t.updated_at,
        }));
    } catch {
      return [];
    }
  };

  const orchestrator = createRoomOrchestrator({
    adapters: Object.fromEntries(registry.list().map((a) => [a.agentId, a])),
    blackboard,
    chatHistory,
    privateMemory,
    stateMachine,
    circuitBreaker,
    grantManager,
    approvalGate,
    auditLogger,
    getActiveTasks,
    attachmentResolver,
    fileProxy,
    memberAvailability,
    getUserProfile: () => configCenter.loadAgentProfiles().boss,
    getMentionAliases: () => rosterService.getMentionAliases(),
  });
  orchestratorRef = orchestrator;

  const syncCustomAgentRuntime = async (agentCfg, { skipHealthRefresh = false } = {}) => {
    if (!agentCfg?.id) return null;
    const id = String(agentCfg.id).trim().toLowerCase();
    try {
      db.prepare(
        'INSERT INTO agents (id, display_name, emoji, role, avatar_url, last_seen_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name, emoji=excluded.emoji, role=excluded.role, avatar_url=excluded.avatar_url'
      ).run(
        id,
        agentCfg.displayName || id,
        agentCfg.emoji || '🧩',
        agentCfg.role || '自定义协作顾问',
        agentCfg.avatarUrl || null,
        new Date().toISOString()
      );
    } catch {}

    if (agentCfg.enabled === false) {
      registry.unregister(id);
      orchestrator.unregisterAdapter(id);
      return null;
    }

    const adapter = registry.create(agentCfg.type, {
      agentId: id,
      displayName: `${agentCfg.emoji || '🧩'} ${agentCfg.displayName || id}`.trim(),
      persona: agentCfg.persona || '',
      aliases: agentCfg.aliases || [],
      autoJoinAutonomous: agentCfg.autoJoinAutonomous !== false,
      autoReadInWorkMode: Boolean(agentCfg.autoReadInWorkMode),
      maxGrantLevel: agentCfg.maxGrantLevel || 'L1',
      isCustom: true,
      selfPort: getSelfPort(),
      baseUrl: agentCfg.baseUrl,
      model: agentCfg.model,
      requireApiKey: agentCfg.requireApiKey !== false,
      apiKeyResolver: () => configCenter.getCustomAgentApiKey(id),
      proxyConfig: configCenter.getProxyConfig(),
      command: agentCfg.command,
      argsTemplate: agentCfg.argsTemplate,
      timeoutMs: agentCfg.timeoutMs,
      sandboxDir: path.join(memoryDir, 'sandbox', id),
    });
    if (adapter) {
      registry.register(adapter);
      orchestrator.registerAdapter(adapter);
      if (!skipHealthRefresh) {
        await orchestrator.refreshAdapterHealth();
      }
    }
    return adapter;
  };

  const syncRosterMemberRuntime = async (member, { skipHealthRefresh = false } = {}) => {
    if (!member?.id) return null;
    const id = String(member.id).trim().toLowerCase();
    const displayFull = `${member.emoji || ''} ${member.displayName || id}`.trim();
    try {
      db.prepare(
        'INSERT INTO agents (id, display_name, emoji, role, avatar_url, last_seen_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name, emoji=excluded.emoji, role=excluded.role, avatar_url=excluded.avatar_url'
      ).run(
        id,
        member.displayName || id,
        member.emoji || '🧩',
        member.role || '协作顾问',
        member.avatarUrl || null,
        new Date().toISOString()
      );
    } catch {}

    if (member.enabled === false) {
      registry.unregister(id);
      orchestrator.unregisterAdapter(id);
      return null;
    }

    const existing = registry.get(id);
    const samePullInPlace =
      existing &&
      ((existing.isFailoverAdapter && member.driver === 'failover') ||
        (existing.mode === 'pull' && !existing.isFailoverAdapter && member.driver === 'antigravity'));
    if (samePullInPlace) {
      existing.displayName = displayFull;
      if ('persona' in existing) existing.persona = member.persona || '';
      if (typeof existing.setPersona === 'function') existing.setPersona(member.persona || '');
      existing.aliases = Array.isArray(member.aliases) ? member.aliases : [];
      existing.autoJoinAutonomous = member.autoJoinAutonomous !== false;
      existing.autoReadInWorkMode = Boolean(member.autoReadInWorkMode);
      existing.capabilities = Object.freeze({
        ...(existing.capabilities || {}),
        maxGrantLevel: member.maxGrantLevel || 'L3',
      });
      if (!skipHealthRefresh) {
        await orchestrator.refreshAdapterHealth();
      }
      return existing;
    }

    const curSecrets = configCenter.loadSecrets();
    const curProxy = configCenter.getProxyConfig(curSecrets);
    const selfPort = getSelfPort();
    let adapter = null;

    if (member.driver === 'antigravity') {
      adapter = createAntigravityAdapter({
        agentId: id,
        displayName: displayFull,
        persona: member.persona || '',
        controlAuth,
        grantManager,
        auditLogger,
      });
      controlAuth.rotateBootstrapKey(id);
    } else if (member.driver === 'failover') {
      const primary = createAntigravityAdapter({
        agentId: id,
        displayName: displayFull,
        persona: member.persona || '',
        controlAuth,
        grantManager,
        auditLogger,
      });
      const fbCodex = createCodexAdapter({
        agentId: 'codex',
        displayName: displayFull,
        persona: member.persona || '',
        sandboxDir: path.join(memoryDir, 'sandbox', `${id}-codex`),
        proxyConfig: curProxy,
      });
      const fbDeepSeek = createDeepSeekAdapter({
        agentId: 'deepseek',
        displayName: displayFull,
        model: curSecrets.deepseekModel || 'deepseek-chat',
        persona: member.persona || '',
        apiKey: '',
        secretsPath: configCenter.secretsPath,
        proxyConfig: curProxy,
      });
      adapter = createFailoverAdapter({
        agentId: id,
        displayName: displayFull,
        primaryType: member.failover?.primary || 'antigravity',
        primary,
        fallbacks: [
          { type: 'codex', adapter: fbCodex },
          { type: 'deepseek', adapter: fbDeepSeek },
        ],
        getPolicy: () => escapeHatchService.getConfig(),
        auditLogger,
      });
      controlAuth.rotateBootstrapKey(id);
    } else if (member.driver === 'codex') {
      adapter = createCodexAdapter({
        agentId: id,
        displayName: displayFull,
        persona: member.persona || '',
        model: member.model || undefined,
        sandboxDir: path.join(memoryDir, 'sandbox', id),
        proxyConfig: curProxy,
      });
    } else if (member.driver === 'deepseek') {
      adapter = createDeepSeekAdapter({
        agentId: id,
        displayName: displayFull,
        model: member.model || curSecrets.deepseekModel || 'deepseek-chat',
        persona: member.persona || '',
        apiKey: curSecrets.deepseekApiKey || '',
        secretsPath: configCenter.secretsPath,
        proxyConfig: curProxy,
      });
    } else if (member.driver === 'openai-compat') {
      adapter = createOpenAiCompatPlugin({
        agentId: id,
        displayName: displayFull,
        baseUrl: member.baseUrl,
        model: member.model || 'llama3',
        persona: member.persona || '',
        aliases: member.aliases || [],
        autoJoinAutonomous: member.autoJoinAutonomous !== false,
        autoReadInWorkMode: Boolean(member.autoReadInWorkMode),
        maxGrantLevel: member.maxGrantLevel || 'L1',
        requireApiKey: member.requireApiKey,
        isCustom: true,
        selfPort,
        apiKeyResolver: () => configCenter.getCustomAgentApiKey(id),
        proxyConfig: curProxy,
      });
    } else if (member.driver === 'demo') {
      adapter = createDemoAdapter({
        agentId: id,
        displayName: displayFull,
        role: member.role || '',
        persona: member.persona || '',
        model: member.model || 'demo-offline-v1',
        aliases: member.aliases || [],
        autoJoinAutonomous: member.autoJoinAutonomous !== false,
        delayMs: options.demoDelayMs ?? 180,
      });
    } else if (member.driver === 'generic-cli') {
      adapter = registry.create('generic-cli', {
        agentId: id,
        displayName: displayFull,
        persona: member.persona || '',
        aliases: member.aliases || [],
        autoJoinAutonomous: member.autoJoinAutonomous !== false,
        autoReadInWorkMode: Boolean(member.autoReadInWorkMode),
        maxGrantLevel: member.maxGrantLevel || 'L1',
        command: member.command,
        argsTemplate: member.args || [],
        sandboxDir: path.join(memoryDir, 'sandbox', id),
      });
    }

    if (adapter) {
      adapter.aliases = Array.isArray(member.aliases) ? member.aliases : [];
      adapter.autoJoinAutonomous = member.autoJoinAutonomous !== false;
      adapter.autoReadInWorkMode = member.driver === 'demo' ? false : Boolean(member.autoReadInWorkMode);
      adapter.capabilities = Object.freeze({
        ...(adapter.capabilities || {}),
        maxGrantLevel: member.driver === 'demo' ? 'L0' : member.maxGrantLevel || adapter.capabilities?.maxGrantLevel || 'L1',
      });
      registry.register(adapter);
      orchestrator.registerAdapter(adapter);
      if (!skipHealthRefresh) {
        await orchestrator.refreshAdapterHealth();
      }
    }
    return adapter;
  };

  const materializeLegacyMembersIfEmpty = (profilesOverride = null, secretsOverride = null) => {
    if (Array.isArray(options.adapters) || modePhase !== 'REAL') return false;
    if (rosterService.listMembers({ includeDisabled: true }).length > 0) return false;
    const profs = profilesOverride || configCenter.loadAgentProfiles();
    const secs = secretsOverride || configCenter.loadSecrets() || {};
    const hasCustomProf = hasModifiedAgentProfiles(profs);
    const hasDeepSeek = isConfiguredApiKey(secs.deepseekApiKey);
    if (!hasCustomProf && !hasDeepSeek) return false;

    const selfPort = getSelfPort();
    const defaults = [
      {
        id: 'hakimi',
        displayName: profs?.hakimi?.displayName || '哈基米 (Antigravity)',
        emoji: profs?.hakimi?.emoji || '🐱',
        role: profs?.hakimi?.role || '全栈主控 / 架构与实现',
        persona: profs?.hakimi?.persona || '',
        aliases: ['哈基米', '猫猫', 'antigravity'],
        driver: 'failover',
        model: 'antigravity-mcp',
        maxGrantLevel: 'L3',
        enabled: true,
        autoJoinAutonomous: true,
        avatarUrl: profs?.hakimi?.avatarUrl || '',
        failover: { primary: 'antigravity', fallbackOrder: ['codex', 'deepseek', 'openai-compat'] },
      },
      {
        id: 'codex',
        displayName: profs?.codex?.displayName || 'Codex++',
        emoji: profs?.codex?.emoji || '🤖',
        role: profs?.codex?.role || '硬核编码 / 补丁重构与单测',
        persona: profs?.codex?.persona || '',
        aliases: [],
        driver: 'codex',
        model: 'gpt-6-luna',
        maxGrantLevel: 'L2',
        enabled: true,
        autoJoinAutonomous: true,
        avatarUrl: profs?.codex?.avatarUrl || '',
      },
      {
        id: 'dafeiyu',
        displayName: profs?.dafeiyu?.displayName || '大肥鱼 (DSH)',
        emoji: profs?.dafeiyu?.emoji || '🐟',
        role: profs?.dafeiyu?.role || '深度推理 / 摸底审查与锐评',
        persona: profs?.dafeiyu?.persona || '',
        aliases: ['大肥鱼'],
        driver: 'deepseek',
        model: secs?.deepseekModel || 'deepseek-chat',
        maxGrantLevel: 'L2',
        enabled: Boolean(hasDeepSeek || hasCustomProf),
        autoJoinAutonomous: true,
        avatarUrl: profs?.dafeiyu?.avatarUrl || '',
      },
    ];
    for (const item of defaults) {
      rosterService.saveMember(item, { createOnly: false, selfPort });
    }
    return true;
  };

  const syncActiveRuntimeAdapters = async () => {
    if (Array.isArray(options.adapters)) {
      for (const customCfg of configCenter.loadCustomAgents()) {
        if (customCfg?.enabled !== false) {
          await syncCustomAgentRuntime(customCfg, { skipHealthRefresh: true });
        }
      }
      for (const m of rosterService.listMembers({ includeDisabled: false })) {
        if (!orchestrator.getAdapter(m.id)) {
          await syncRosterMemberRuntime(m, { skipHealthRefresh: true });
        }
      }
      await orchestrator.refreshAdapterHealth();
      return;
    }

    const onboarding = getRealOnboardingStatus();
    if (onboarding.needsSetup) {
      for (const ad of [...orchestrator.listAdapters()]) {
        orchestrator.unregisterAdapter(ad.agentId);
      }
      for (const ad of [...registry.list()]) {
        if (escapeHatchAdapter && ad.agentId === escapeHatchAdapter.agentId) continue;
        registry.unregister(ad.agentId);
      }
      if (escapeHatchAdapter && !registry.get(escapeHatchAdapter.agentId)) {
        registry.register(escapeHatchAdapter);
      }
      return;
    }

    const enabledRoster = rosterService.listMembers({ includeDisabled: false });
    const enabledCustom = (configCenter.loadCustomAgents() || []).filter((c) => c?.enabled !== false);
    const activeIds = new Set();

    for (const m of enabledRoster) {
      activeIds.add(m.id);
      await syncRosterMemberRuntime(m, { skipHealthRefresh: true });
    }
    for (const c of enabledCustom) {
      const cid = String(c.id || '').trim().toLowerCase();
      if (!activeIds.has(cid)) {
        activeIds.add(cid);
        await syncCustomAgentRuntime(c, { skipHealthRefresh: true });
      }
    }
    if (activeIds.size === 0 && isPullSessionActive('hakimi') && escapeHatchAdapter) {
      activeIds.add('hakimi');
      if (!registry.get('hakimi')) registry.register(escapeHatchAdapter);
      if (!orchestrator.getAdapter('hakimi')) orchestrator.registerAdapter(escapeHatchAdapter);
    }

    for (const ad of [...orchestrator.listAdapters()]) {
      if (!activeIds.has(ad.agentId)) {
        orchestrator.unregisterAdapter(ad.agentId);
      }
    }
    for (const ad of [...registry.list()]) {
      if (!activeIds.has(ad.agentId) && !(escapeHatchAdapter && ad.agentId === escapeHatchAdapter.agentId)) {
        registry.unregister(ad.agentId);
      }
    }
    await orchestrator.refreshAdapterHealth();
  };

  const checkRealBusy = () => {
    const reasons = [];
    if (activeRealBusinessRequests > 0) reasons.push('active_http_requests');
    if (activeTurnController !== null || activeRealTurnPromise !== null || inflight.size > 0) {
      reasons.push('active_orchestration_turn');
    }
    if (pendingRealHandoffs.size > 0) reasons.push('pending_task_handoff');
    if (pendingRealWrites.size > 0) reasons.push('pending_db_write');
    if (stateMachine.listInvocations({ activeOnly: true }).length > 0) reasons.push('active_invocations');
    if (typeof grantManager.hasActiveProcesses === 'function' && grantManager.hasActiveProcesses()) {
      reasons.push('active_managed_processes');
    }
    if (approvalGate.listCards().some((c) => c.status === 'pending')) {
      reasons.push('pending_approval_cards');
    }
    for (const ad of registry.list()) {
      if (typeof ad.hasPendingTasks === 'function' && ad.hasPendingTasks()) {
        reasons.push(`mcp_pending:${ad.agentId}`);
      }
    }
    return { busy: reasons.length > 0, reasons };
  };

  const makeModeError = (statusCode, errorCode, message, extra = {}) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    err.errorCode = errorCode;
    Object.assign(err, extra);
    return err;
  };

  const broadcastTransitionState = () => {
    writeSseFrame('state', getFullState());
  };

  const enterDemoMode = async () => {
    if (transitionPromise) {
      if (transitionKind === 'enter') {
        return transitionPromise;
      }
      await transitionPromise.catch(() => null);
    }

    if (modePhase === 'DEGRADED_READONLY') {
      throw makeModeError(
        503,
        'DEMO_CLEANUP_DEGRADED',
        '上次演示退出清理未确认完成，工作室处于只读保护状态，请先重启服务。'
      );
    }

    if (isDemoModeActive()) {
      return {
        ok: true,
        demoMode: true,
        forcedDemo: false,
        alreadyActive: true,
        contextId: activeDemoRuntime.contextId,
        members: activeDemoRuntime.members,
        onboarding: activeDemoRuntime.getOnboardingStatus(),
      };
    }

    transitionKind = 'enter';
    const run = (async () => {
      // 1. Freeze new real business requests before busy inspection
      modePhase = 'ENTERING';

      // 2. Check for active real turns, managed processes, MCP inflight tasks, handoffs, or pending writes
      const busyCheck = checkRealBusy();
      if (busyCheck.busy) {
        modePhase = 'REAL';
        throw makeModeError(
          409,
          'REAL_BUSY',
          '真实工作区当前有正在执行的任务、受管进程或写回操作，请等待完成后再进入离线演示。',
          { reasons: busyCheck.reasons }
        );
      }

      // 3. Construct isolated pure in-memory DemoRuntime without touching real runtime/grants/adapters
      let candidate = null;
      try {
        candidate = await createDemoRuntime({
          demoDelayMs: options.demoDelayMs ?? 180,
          onBeforeMountDemoMember: options.onBeforeMountDemoMember || null,
          isContextActive: (ctxId) =>
            modePhase === 'DEMO' && activeDemoRuntime !== null && activeDemoRuntime.contextId === ctxId,
          onBroadcastEvent: (eventName, dataObj, ctxId) => {
            if (modePhase !== 'DEMO' || !activeDemoRuntime || activeDemoRuntime.contextId !== ctxId) return;
            writeSseFrame(eventName, { ...dataObj, contextId: ctxId });
          },
          onBroadcastState: (ctxId) => {
            if (modePhase !== 'DEMO' || !activeDemoRuntime || activeDemoRuntime.contextId !== ctxId) return;
            writeSseFrame('state', getFullState());
          },
          onBroadcastLegacyState: (ctxId) => {
            if (modePhase !== 'DEMO' || !activeDemoRuntime || activeDemoRuntime.contextId !== ctxId) return;
            writeSseFrame('state', getFullState(), { deltaOnlyFilter: false });
          },
          getRuntimeMeta,
          forcedDemo: false,
        });
      } catch (err) {
        modePhase = 'REAL';
        throw err;
      }

      // 4. Atomically switch active context to Demo and unblock idle real MCP long-pollers
      activeDemoRuntime = candidate;
      modePhase = 'DEMO';
      for (const ad of registry.list()) {
        if (typeof ad.unblockLongPollWaiters === 'function') {
          try {
            ad.unblockLongPollWaiters({ ok: true, tasks: [], demoMode: true });
          } catch {}
        }
      }
      broadcastTransitionState();

      return {
        ok: true,
        demoMode: true,
        forcedDemo: false,
        alreadyActive: false,
        contextId: activeDemoRuntime.contextId,
        members: activeDemoRuntime.members,
        onboarding: activeDemoRuntime.getOnboardingStatus(),
      };
    })();

    transitionPromise = run;
    try {
      return await run;
    } finally {
      if (transitionPromise === run) {
        transitionPromise = null;
        transitionKind = null;
      }
    }
  };

  const exitDemoMode = async () => {
    if (transitionPromise) {
      if (transitionKind === 'exit') {
        return transitionPromise;
      }
      await transitionPromise.catch(() => null);
    }

    if (modePhase === 'REAL' && !activeDemoRuntime) {
      return {
        ok: true,
        demoMode: false,
        alreadyReal: true,
        contextId: realContextId,
        restoredMemberIds: orchestrator.listAdapters().map((a) => a.agentId),
        onboarding: getRealOnboardingStatus(),
      };
    }

    transitionKind = 'exit';
    const run = (async () => {
      modePhase = 'EXITING';
      const dying = activeDemoRuntime;
      activeDemoRuntime = null;

      let drained = true;
      if (dying) {
        dying.stopAccepting();
        try {
          const disposeRes = await dying.dispose({ waitMs: 1500 });
          drained = Boolean(disposeRes?.drained !== false);
        } catch {
          drained = false;
        }
      }

      if (!drained) {
        modePhase = 'DEGRADED_READONLY';
        broadcastTransitionState();
        throw makeModeError(
          503,
          'DEMO_CLEANUP_DEGRADED',
          '离线演示后台任务未能及时收敛，工作室已切换至只读保护状态，请重试退出或重启服务。'
        );
      }

      rotateRealContextId();
      modePhase = 'REAL';
      await orchestrator.refreshAdapterHealth();
      broadcastTransitionState();
      const restoredMemberIds = orchestrator.listAdapters().map((a) => a.agentId);
      return {
        ok: true,
        demoMode: false,
        alreadyReal: false,
        contextId: realContextId,
        restoredMemberIds,
        onboarding: getRealOnboardingStatus(),
      };
    })();

    transitionPromise = run;
    try {
      return await run;
    } finally {
      if (transitionPromise === run) {
        transitionPromise = null;
        transitionKind = null;
      }
    }
  };

  const bootSyncPromise = (async () => {
    await syncActiveRuntimeAdapters();
  })();

  function tokenMatches(candidate) {
    if (typeof candidate !== 'string' || !/^[a-f0-9]{32}$/i.test(candidate)) return false;
    const expected = Buffer.from(remoteAuth.token, 'hex');
    const provided = Buffer.from(candidate, 'hex');
    return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
  }

  function requestHasValidToken(req, url) {
    if (tokenMatches(url.searchParams.get('token'))) return true;
    const cookies = parseCookies(req);
    if (tokenMatches(cookies.get('warroom_token'))) return true;
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    return Boolean(bearer && tokenMatches(bearer[1].trim()));
  }

  function timingSafeStrEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
  }

  function instanceTokenMatches(candidate) {
    if (!instanceToken) return false;
    return timingSafeStrEqual(String(candidate || '').trim(), instanceToken);
  }

  function hasValidInstanceToken(req) {
    const raw = req.headers['x-instance-token'];
    if (raw === undefined) return false;
    return instanceTokenMatches(Array.isArray(raw) ? raw[0] : raw);
  }

  function verifyDesktopHostAndOrigin(req) {
    if (!isTrustedLocalRequest(req)) {
      return { ok: false, statusCode: 403, errorCode: 'DESKTOP_LOOPBACK_REQUIRED', error: '桌面模式仅允许本机回环访问' };
    }
    const hostHeader = String(req.headers.host || '').trim().toLowerCase();
    const expectedHost = actualBoundPort > 0 ? `127.0.0.1:${actualBoundPort}` : '';
    const hostOk = expectedHost
      ? hostHeader === expectedHost || hostHeader === `localhost:${actualBoundPort}`
      : /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(hostHeader);
    if (!hostOk) {
      return { ok: false, statusCode: 403, errorCode: 'INVALID_HOST_HEADER', error: `桌面模式拒绝非法 Host: ${hostHeader}` };
    }
    if (req.headers.origin !== undefined) {
      const originStr = String(req.headers.origin || '').trim();
      let originOk = false;
      try {
        const parsed = new URL(originStr);
        originOk =
          parsed.protocol === 'http:' &&
          (expectedHost
            ? parsed.host.toLowerCase() === expectedHost || parsed.host.toLowerCase() === `localhost:${actualBoundPort}`
            : parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
      } catch {
        originOk = false;
      }
      if (!originOk) {
        return { ok: false, statusCode: 403, errorCode: 'ORIGIN_REJECTED', error: `桌面模式拒绝跨站 Origin: ${originStr}` };
      }
    }
    return { ok: true };
  }

  function issueDesktopTicket(ttlMs = 30000) {
    const now = Date.now();
    for (const [tk, meta] of desktopTickets.entries()) {
      if (meta.expiresAt <= now) desktopTickets.delete(tk);
    }
    const ticket = `dtk_${crypto.randomBytes(24).toString('hex')}`;
    const expiresAt = now + ttlMs;
    desktopTickets.set(ticket, { expiresAt });
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  function consumeDesktopTicket(rawTicket) {
    const ticket = String(rawTicket || '').trim();
    if (!ticket) return null;
    const rec = desktopTickets.get(ticket);
    if (!rec) return null;
    desktopTickets.delete(ticket);
    if (Date.now() > rec.expiresAt) return null;
    const sessionId = `dsess_${crypto.randomBytes(24).toString('hex')}`;
    desktopSessions.set(sessionId, { createdAt: Date.now() });
    return sessionId;
  }

  function hasValidDesktopSession(req) {
    const cookies = parseCookies(req);
    const sid = cookies.get('warroom_desktop_session');
    if (!sid) return false;
    return desktopSessions.has(sid);
  }

  function authenticateHumanControl(req, url) {
    if (req.headers['x-warroom-session'] !== undefined) {
      return {
        ok: false,
        errorCode: 'MCP_TOKEN_FORBIDDEN_ON_HUMAN_PLANE',
        error: 'MCP 会话请求禁止访问人类控制台接口',
      };
    }

    if (desktopMode) {
      const hostCheck = verifyDesktopHostAndOrigin(req);
      if (!hostCheck.ok) return hostCheck;
      if (req.headers['x-instance-token'] !== undefined) {
        if (hasValidInstanceToken(req)) {
          return { ok: true, actorType: 'desktop_manager', actorId: 'tauri', authenticated: true };
        }
        return { ok: false, errorCode: 'INVALID_INSTANCE_TOKEN', error: '桌面管理凭据无效' };
      }
      if (!hasValidDesktopSession(req)) {
        return { ok: false, errorCode: 'DESKTOP_SESSION_REQUIRED', error: '桌面会话未认证或已失效，请重新打开窗口' };
      }
      const cookies = parseCookies(req);
      const headerHuman = req.headers['x-human-token'];
      if (headerHuman !== undefined) {
        return controlAuth.authenticateHumanToken(String(headerHuman));
      }
      const cookieHuman = cookies.get('warroom_human_token');
      if (cookieHuman) {
        return controlAuth.authenticateHumanToken(String(cookieHuman));
      }
      return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '缺少桌面人类控制台认证' };
    }

    const originHeader = req.headers.origin;
    if (originHeader !== undefined) {
      const originStr = String(originHeader || '').trim();
      const hostHeader = String(req.headers.host || '').trim();
      let originAllowed = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(originStr);
      if (!originAllowed && originStr && hostHeader) {
        try {
          originAllowed = new URL(originStr).host.toLowerCase() === hostHeader.toLowerCase();
        } catch {
          originAllowed = false;
        }
      }
      if (!originAllowed) {
        return {
          ok: false,
          errorCode: 'ORIGIN_REJECTED',
          error: `拒绝跨站 Origin 请求: ${originStr}`,
        };
      }
    }
    const cookies = parseCookies(req);
    const headerHuman = req.headers['x-human-token'];
    if (headerHuman !== undefined) {
      return controlAuth.authenticateHumanToken(String(headerHuman));
    }
    const cookieHuman = cookies.get('warroom_human_token');
    if (cookieHuman) {
      const humanCheck = controlAuth.authenticateHumanToken(String(cookieHuman));
      if (humanCheck.ok) return humanCheck;
    }
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1]?.trim();
    if (bearer) {
      const bearerHuman = controlAuth.authenticateHumanToken(bearer);
      if (bearerHuman.ok) return bearerHuman;
      if (remoteAuth.enabled && tokenMatches(bearer)) {
        return { ok: true, actorType: 'human', actorId: 'boss', authenticated: true };
      }
      return bearerHuman;
    }
    if (isTrustedLocalRequest(req) || (remoteAuth.enabled && requestHasValidToken(req, url))) {
      return { ok: true, actorType: 'human', actorId: 'boss', authenticated: true };
    }
    return { ok: false, errorCode: 'HUMAN_AUTH_REQUIRED', error: '缺少人类控制台认证' };
  }

  function disconnectRemoteSseClients() {
    let closed = 0;
    for (const [clientRes, meta] of sseClients.entries()) {
      if (meta?.isRemote) {
        try {
          clientRes.end();
        } catch {}
        sseClients.delete(clientRes);
        closed += 1;
      }
    }
    return closed;
  }

  function getOnlineRemoteCount() {
    let count = 0;
    for (const meta of sseClients.values()) {
      if (meta?.isRemote) count += 1;
    }
    return count;
  }

  function getFullState() {
    if (isDemoModeActive()) {
      return activeDemoRuntime.getFullState(getRuntimeMeta());
    }

    const allDbAgents = db.prepare('SELECT * FROM agents ORDER BY id ASC').all().filter((a) => a.id !== 'gemini');
    const dbAgentById = new Map(allDbAgents.map((a) => [a.id, a]));
    const bossRow = dbAgentById.get('boss') || {
      id: 'boss',
      display_name: '老大',
      emoji: '👑',
      role: '最高指挥官',
      avatar_url: null,
      last_seen_at: null,
    };
    const onboarding = getRealOnboardingStatus();

    let agents;
    if (onboarding.needsSetup && !Array.isArray(options.adapters)) {
      agents = [bossRow];
    } else if (onboarding.needsSetup && Array.isArray(options.adapters) && orchestrator.listAdapters().length === 0) {
      agents = [bossRow];
    } else {
      const activeIds = new Set(['boss']);
      for (const ad of orchestrator.listAdapters()) {
        if (ad?.agentId) activeIds.add(String(ad.agentId).toLowerCase());
      }
      if (!Array.isArray(options.adapters) || rosterService.listMembers({ includeDisabled: false }).length > 0) {
        for (const m of rosterService.listMembers({ includeDisabled: false })) {
          activeIds.add(m.id);
        }
      }
      agents = Array.from(activeIds)
        .sort()
        .map((id) => {
          if (id === 'boss') return bossRow;
          const fromDb = dbAgentById.get(id);
          if (fromDb) return fromDb;
          const member = rosterService.getMember(id);
          const ad = orchestrator.getAdapter(id);
          return {
            id,
            display_name: member?.displayName || ad?.displayName || id,
            emoji: member?.emoji || '🤖',
            role: member?.role || '协作顾问',
            avatar_url: member?.avatarUrl || null,
            last_seen_at: null,
          };
        });
    }

    const messages = db
      .prepare('SELECT * FROM messages ORDER BY COALESCE(seq_id, id) DESC, id DESC LIMIT 200')
      .all()
      .reverse()
      .map((row) => normalizeMessageRow(row));
    const tasks = db
      .prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT 40')
      .all()
      .map((row) => {
        const t = normalizeTaskRow(row);
        return { ...t, artifacts: listTaskArtifacts(t.id) };
      });
    const runners = loadRunners();
    const curSecrets = configCenter.loadSecrets();
    const runtimeRoster = Object.fromEntries(
      getDynamicCallableIds().map((id) => [
        id,
        configCenter.getAgentRuntimeInfo(id, runners, curSecrets, rosterService.getMember(id)),
      ])
    );
    const roster = rosterService.getPublicRoster({
      hasKeyFn: (id) => Boolean(configCenter.getCustomAgentApiKey(id)),
    });
    const uploads = db
      .prepare(
        'SELECT id, original_name, relative_path, mime_type, size_bytes, task_id, uploaded_by, created_at, version, revoked_at, revoked_by, revoke_reason, content_kind, extracted_text_path, extract_status, extract_note FROM uploads ORDER BY created_at DESC LIMIT 40'
      )
      .all();
    return {
      ok: true,
      runtime: {
        ...getRuntimeMeta(),
        contextId: realContextId,
        contextMode: 'real',
        forcedDemo: false,
        ...(modePhase === 'DEGRADED_READONLY' ? { degradedReadOnly: true } : {}),
      },
      agents,
      agentDirectory: allDbAgents,
      messages,
      tasks,
      uploads,
      inflight: Array.from(inflight.values()),
      queuedTargets: [],
      runtimeRoster,
      roster,
      settings: configCenter.getPublicSettings(),
      escapeHatch: escapeHatchService.getSummary(getEscapeHatchAdapter()),
      onboarding,
      kernel: {
        ...orchestrator.getRoomSnapshot(activeTurnTaskId),
        workspaceRoot: getWorkspaceRoot(),
        warroomRoot,
        workspaceDirs: typeof fileProxy?.listTopLevelDirs === 'function' ? fileProxy.listTopLevelDirs() : [],
        convergenceNotice: lastConvergenceNotice,
        lastEmergencyStop,
      },
    };
  }

  function writeSseFrame(eventName, dataObj, { deltaOnlyFilter = null } = {}) {
    if (sseClients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`;
    for (const [res, meta] of sseClients.entries()) {
      if (deltaOnlyFilter !== null && Boolean(meta?.deltaOnly) !== deltaOnlyFilter) {
        continue;
      }
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function broadcastEvent(eventName, dataObj) {
    if (modePhase !== 'REAL') return;
    writeSseFrame(eventName, { ...dataObj, contextId: realContextId });
  }

  function broadcastLegacyState() {
    if (modePhase !== 'REAL') return;
    writeSseFrame('state', getFullState(), { deltaOnlyFilter: false });
  }

  function broadcastState() {
    if (modePhase !== 'REAL') return;
    writeSseFrame('state', getFullState());
  }

  async function executeHumanCommand(parsedCmd, { topic = 'general', taskId = 'default' } = {}) {
    switch (parsedCmd.command) {
      case 'stop': {
        turnEpoch += 1;
        activeTurnController?.abort();
        activeTurnController = null;
        inflight.clear();
        const res = await orchestrator.emergencyStop({
          actorType: 'human',
          actorId: parsedCmd.actorId || 'boss',
          authenticated: true,
          reason: '/stop',
        });
        lastEmergencyStop = { at: new Date().toISOString(), ...res };
        lastConvergenceNotice = { reason: 'emergency_stop', message: '🛑 已执行全局急停 (/stop)，全部权限已收回。' };
        broadcastState();
        return res;
      }
      case 'grant': {
        const { agentId, level, ttlMs } = parsedCmd.args;
        const cleanTarget = String(agentId || '').trim().toLowerCase();
        const upperLv = String(level || 'L1').trim().toUpperCase();
        const targetAdapter = registry.get(cleanTarget);
        const executionMode =
          targetAdapter && targetAdapter.osIsolationVerified === false && upperLv !== 'L0'
            ? 'file_proxy'
            : 'native';
        if (executionMode === 'file_proxy' && upperLv === 'L3') {
          return {
            ok: false,
            errorCode: 'FILE_PROXY_MAX_L2',
            error: `${cleanTarget} 在当前环境仅支持 FileProxy 最高 L2 授权，拒绝 L3`,
          };
        }
        const activeWsRoot = getWorkspaceRoot();
        const res = grantManager.issueGrant({
          agentId: cleanTarget,
          taskId: 'default',
          executionMode,
          level: upperLv,
          allowedPaths: [activeWsRoot],
          ttlMs,
          actorType: 'human',
          actorId: parsedCmd.actorId || 'boss',
        });
        broadcastState();
        return res;
      }
      case 'revoke': {
        const { target } = parsedCmd.args;
        const res =
          target === 'all'
            ? await grantManager.revokeAll({ reason: '/revoke all', actorType: 'human', actorId: parsedCmd.actorId || 'boss' })
            : await grantManager.revokeAgent({ agentId: target, reason: '/revoke', actorType: 'human', actorId: parsedCmd.actorId || 'boss' });
        broadcastState();
        return res;
      }
      case 'approve': {
        const { approvalId, mode, leaseMs } = parsedCmd.args;
        const res = approvalGate.approve({ approvalId, mode, leaseMs, actorType: 'human', actorId: parsedCmd.actorId || 'boss' });
        broadcastState();
        return res;
      }
      case 'reject': {
        const { approvalId, reason } = parsedCmd.args;
        const res = approvalGate.reject({ approvalId, reason, actorType: 'human', actorId: parsedCmd.actorId || 'boss' });
        broadcastState();
        return res;
      }
      case 'review': {
        const { authorAgent, reviewerAgent, note } = parsedCmd.args;
        void triggerBossOrchestration({
          rawText: note || '请针对当前白板目标进行交叉互审',
          chatMode: 'cross-review',
          body: { authorAgent, reviewerAgent, topic: 'general', taskId },
        });
        return { ok: true, started: 'cross-review', authorAgent, reviewerAgent };
      }
      case 'r': {
        const { mode = 'incremental', count = null, hint = '' } = parsedCmd.args || {};
        const cleanTopic = String(topic || 'general').trim() || 'general';
        const blackboardText = formatNonEmptyBlackboardSnapshot(blackboard?.getSnapshot?.());
        const exportRes = exportReviewInbox({
          db,
          topic: cleanTopic,
          mode,
          count,
          hint,
          outputDir,
          blackboardText,
        });
        const noticeText = [
          `📦 已无损导出送审包至 output/review_inbox.md`,
          `Review-ID: ${exportRes.reviewId} | 频道: ${exportRes.channel} | 模式: ${exportRes.mode}`,
          `消息统计: 过渡 ${exportRes.counts.context} 条 / 新增 ${exportRes.counts.new} 条 / 合计 ${exportRes.counts.total} 条（水位 ${exportRes.watermark.prevSeq} -> ${exportRes.watermark.newSeq}）`,
          `归档副本: ${exportRes.historyRelativePath}`,
          `可切到 Gemini 输入 /a 进行终审`,
        ].join('\n');
        const postRes = await handleToolCall(db, 'boss', 'warroom_post', {
          as_agent: 'boss',
          topic: cleanTopic,
          content: noticeText,
          meta: {
            kind: 'review_export_notice',
            system_notice: true,
            review_id: exportRes.reviewId,
            export_mode: exportRes.mode,
            channel: exportRes.channel,
          },
        });
        if (postRes?.ok && postRes?.message) {
          broadcastEvent('message:new', { message: postRes.message });
        }
        broadcastLegacyState();
        auditLogger.record({
          eventType: 'review_export',
          actorType: 'human',
          actorId: parsedCmd.actorId || 'boss',
          action: `/r ${exportRes.mode}`,
          details: {
            reviewId: exportRes.reviewId,
            channel: exportRes.channel,
            counts: exportRes.counts,
          },
        });
        return { ...exportRes, message: postRes?.message || null };
      }
      default:
        return { ok: false, errorCode: 'UNKNOWN_COMMAND', error: '未知指令' };
    }
  }

  function syncKernelTurnToDb(turnResult, epoch = turnEpoch) {
    if (!turnResult?.ok) return;
    if (turnResult.decision === 'SPEAK' && turnResult.message) {
      let displayContent = turnResult.message.content;
      const toolCalls = [];
      if (Array.isArray(turnResult.fileOpsRes?.results) && turnResult.fileOpsRes.results.length > 0) {
        for (const r of turnResult.fileOpsRes.results) {
          toolCalls.push({
            name: `file_proxy_${r.op}`,
            ok: Boolean(r.ok),
            path: r.path || r.requestedPath,
            snapshotId: r.snapshotId || null,
            errorCode: r.errorCode || null,
          });
        }
        if (!displayContent.includes('[FileProxy 代理执行结果]')) {
          const summaryLine = formatFileOpsSummary(turnResult.fileOpsRes);
          if (summaryLine) displayContent = `${displayContent}\n\n${summaryLine}`;
        }
      }
      const writePromise = handleToolCall(db, turnResult.agentId, 'warroom_post', {
        as_agent: turnResult.agentId,
        topic: turnResult.message.topic || 'general',
        content: displayContent,
        model_id: turnResult.model || null,
        meta: {
          status: 'ok',
          intent: turnResult.intent,
          mode: turnResult.message.mode,
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        },
      })
        .then((postRes) => {
          if (postRes?.ok && postRes?.message) {
            broadcastEvent('message:new', { message: postRes.message });
          }
        })
        .catch(error => reportOrchestrationFailure(error, { action: 'publish', topic: turnResult.message.topic, epoch }));
      pendingRealWrites.add(writePromise);
      writePromise.finally(() => pendingRealWrites.delete(writePromise));
    }
  }

  // 后台路径不能依赖 HTTP 请求的 try/catch。仅展示通用提示，诊断信息写入脱敏审计。
  function reportOrchestrationFailure(error, { action, taskId, topic, epoch = turnEpoch }) {
    try {
      auditLogger.record({
        eventType: 'orchestration_failed', actorId: 'web-bridge', taskId, action, outcome: 'failed',
        details: { name: error?.name, code: error?.code, message: error?.message },
      });
    } catch { /* 审计故障不能导致二次拒绝 */ }
    if (epoch !== turnEpoch) return;
    lastConvergenceNotice = {
      reason: 'orchestration_failed', topic,
      message: '本轮调度失败，请检查通道状态和审计记录后重试。',
    };
    broadcastEvent('notice:update', { convergenceNotice: lastConvergenceNotice });
  }

  const triggerBossOrchestration = ({ rawText, chatMode, body = {}, targetAgent = null }) => {
    const topic = String(body.topic || 'general').trim() || 'general';
    const taskId = String(body.taskId ?? '').trim().replace(/^0+(?=\d+$)/, '') || 'default';
    const epoch = ++turnEpoch;
    const budgetId = taskId === 'default' ? `turn_${epoch}` : taskId;
    const controller = new AbortController();
    activeTurnController?.abort();
    activeTurnController = controller;
    activeTurnTaskId = budgetId;
    lastConvergenceNotice = null;
    const isCurrent = () => epoch === turnEpoch && !controller.signal.aborted;
    const publishInflight = () => broadcastEvent('inflight:update', { inflight: Array.from(inflight.values()) });
    const clearBossProgress = () => {
      for (const key of inflight.keys()) {
        if (key.startsWith('turn_')) inflight.delete(key);
      }
      publishInflight();
    };
    clearBossProgress();
    broadcastEvent('notice:update', { convergenceNotice: null });

    const progressHook = ({ phase, target, turnRes }) => {
      if (!isCurrent()) return;
      const key = `turn_${epoch}_${target}`;
      if (phase === 'starting') {
        inflight.set(key, { id: key, target, status: '正在思考...', text: '', startedAt: Date.now() });
      } else if (phase === 'finished') {
        inflight.delete(key);
        syncKernelTurnToDb(turnRes, epoch);
        if (turnRes?.channelFault) {
          broadcastEvent('fault:update', { channel_faults: chatHistory.getRollingWindow().channel_faults });
        }
      }
      publishInflight();
      if (turnRes?.unverifiedOutput) broadcastState();
      else broadcastLegacyState();
    };

    let reviewVerdict = null;
    const runAsync = async () => {
      const common = { taskId, budgetId, topic, onProgress: progressHook, abortSignal: controller.signal };
      let result;
      if (chatMode === 'cross-review') {
        const task = taskId === 'default' ? null : db.prepare('SELECT assignee, reviewer FROM tasks WHERE id = ?').get(taskId);
        const author = body.authorAgent || task?.assignee || (registry.get('codex') ? 'codex' : 'coder');
        const reviewer = body.reviewerAgent || task?.reviewer || (registry.get('hakimi') ? 'hakimi' : 'reviewer');
        result = await orchestrator.runCrossReview({ ...common, authorAgent: author, reviewerAgent: reviewer, prompt: rawText });
        reviewVerdict = result.verdict;
      } else if (chatMode === 'mention') {
        result = await orchestrator.runMentionTurn({ ...common, content: rawText, targetAgent });
      } else {
        result = await orchestrator.runAutonomousTurn({ ...common, content: rawText, maxRounds: body.maxRounds });
      }
      if (!isCurrent()) return;
      const turns = result.results ?? result.rounds?.flatMap(r => r.turns)
        ?? [...(result.authorTurns || []), ...(result.reviewTurns || [])];
      const breaker = result.breakerTripped || (result.verdict === 'circuit_breaker_tripped' && result.errorCode)
        ? result : turns.find(t => t.circuitBreakerTripped);
      const offline = turns.find(t => t.errorCode === 'PULL_ADAPTER_OFFLINE');
      if (breaker) {
        lastConvergenceNotice = {
          reason: breaker.errorCode, topic,
          message: `🛑 调度触发熔断 (${breaker.errorCode})，${breaker.error || '已达限额'}。可在授权中心复位。`,
        };
      } else if (chatMode === 'cross-review') {
        const label = result.ok ? '互审通过' : result.verdict === 'max_rework_reached'
          ? '已达返工上限，互审未通过，请人工处理' : result.error || '互审未通过';
        lastConvergenceNotice = { reason: result.verdict, topic, message: `${label}（审查 ${result.roundsExecuted} 轮）` };
      } else if (offline) {
        lastConvergenceNotice = { reason: 'pull_offline', topic, message: `ℹ️ ${offline.error}` };
      } else if (result.convergenceMessage || result.error) {
        lastConvergenceNotice = { reason: result.convergenceReason || result.errorCode, topic, message: result.convergenceMessage || result.error };
      }
    };

    const trackedTurn = runAsync()
      .catch(error => reportOrchestrationFailure(error, { action: chatMode, taskId, topic, epoch }))
      .finally(() => {
        if (activeRealTurnPromise === trackedTurn) activeRealTurnPromise = null;
        if (!isCurrent()) return;
        activeTurnController = null;
        clearBossProgress();
        broadcastEvent('notice:update', {
          convergenceNotice: lastConvergenceNotice,
          circuitBreaker: circuitBreaker.getStatus(budgetId),
        });
        broadcastEvent('fault:update', { channel_faults: chatHistory.getRollingWindow().channel_faults });
        broadcastLegacyState();
      })
      .then(() => ({
        budgetId,
        notice: isCurrent() ? lastConvergenceNotice : null,
        reviewVerdict: isCurrent() ? reviewVerdict : 'cancelled',
      }));
    activeRealTurnPromise = trackedTurn;
    return trackedTurn;
  };

  const triggerTaskStageHandoff = async ({ actor, taskId, action, taskUpdateRes, wait = false } = {}) => {
    if (!taskUpdateRes?.ok || !taskUpdateRes?.notice_message?.content) return { triggered: false };
    const tplKey = taskUpdateRes.task?.pipeline_template || 'standard';
    if (PIPELINE_TEMPLATES[tplKey]?.autoHandoffOnReview === false) {
      return { triggered: false, reason: 'pipeline_disabled' };
    }
    const target = String(taskUpdateRes.handoff_target || '').trim().toLowerCase();
    const callableIds = getDynamicCallableIds();
    if (!target || !callableIds.includes(target) || target === String(actor || '').toLowerCase()) {
      return { triggered: false, reason: 'no_distinct_target' };
    }
    if (action === 'submit_for_review') {
      const ad = registry.get(target);
      if (ad && ad.osIsolationVerified !== false && typeof grantManager.issuePipelineReadonlyGrant === 'function') {
        const artifactDir = path.join(outputDir, `task-${Number(taskId)}`);
        fs.mkdirSync(artifactDir, { recursive: true });
        grantManager.issuePipelineReadonlyGrant({
          agentId: target,
          taskId: String(taskId),
          allowedPaths: [artifactDir],
          ttlMs: 900000,
        });
      }
    }
    const p = triggerBossOrchestration({
      rawText: taskUpdateRes.notice_message.content,
      chatMode: 'mention',
      targetAgent: target,
      body: { taskId: String(taskId) },
    });
    pendingRealHandoffs.add(p);
    p.finally(() => pendingRealHandoffs.delete(p));
    if (wait) await p;
    else void p;
    return { triggered: true, target };
  };

  const getRemoteClientKey = (req) => {
    const rawAddr = String(req.socket?.remoteAddress || 'unknown');
    const tStatus = tunnelManager.getStatus().status;
    if (
      ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(rawAddr) &&
      (tStatus === 'running' || tStatus === 'starting') &&
      typeof req.headers['cf-connecting-ip'] === 'string' &&
      req.headers['cf-connecting-ip'].trim()
    ) {
      return `cf:${req.headers['cf-connecting-ip'].trim()}`;
    }
    return rawAddr;
  };

  const serveHtmlFile = (req, res, filePath, trustedLocal, validToken = false) => {
    if (trustedLocal || validToken) {
      const sec = isHttpsRequest(req) ? '; Secure' : '';
      res.setHeader(
        'Set-Cookie',
        `warroom_human_token=${controlAuth.getHumanToken()}; HttpOnly; Path=/; Max-Age=86400; SameSite=${
          trustedLocal ? 'Strict' : 'Lax'
        }${sec}`
      );
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(fs.readFileSync(filePath, 'utf8'));
  };

  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    serverReady = false;
    closePromise = (async () => {
      if (transitionPromise) {
        await Promise.race([
          transitionPromise.catch(() => null),
          new Promise((r) => setTimeout(r, 800)),
        ]);
      }
      if (activeDemoRuntime) {
        const dyingDemo = activeDemoRuntime;
        activeDemoRuntime = null;
        try {
          await dyingDemo.dispose({ waitMs: 1000 });
        } catch {}
      }
      activeTurnController?.abort();
      await tunnelManager.dispose();
      try {
        await grantManager.revokeAll({
          reason: 'server_close',
          actorType: 'system',
          actorId: 'web-bridge',
        });
      } catch {}
      for (const res of sseClients.keys()) {
        try {
          res.end();
        } catch {}
      }
      sseClients.clear();
      desktopTickets.clear();
      desktopSessions.clear();
      grantManager.dispose();
      approvalGate.dispose();
      for (const ad of registry.list()) {
        if (typeof ad.dispose === 'function') ad.dispose();
      }
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {}
      try {
        db.close();
      } catch {}
      try {
        server.closeAllConnections?.();
      } catch {}
      await new Promise((resolve) => server.close(() => resolve()));
      if (runtimePublished) {
        try {
          cleanupRuntimeInfo(dataDir, bootId);
        } catch {}
        runtimePublished = false;
      }
      try {
        dataDirLock?.release();
      } catch {}
    })();
    return closePromise;
  };

  let isRestarting = false;

  const restartServer = async () => {
    if (isRestarting) return { ok: true, restarting: true, alreadyRestarting: true, mode, bootId };
    isRestarting = true;
    auditLogger.record({
      eventType: 'server_restart',
      actorType: 'human',
      actorId: 'boss',
      action: `${host}:${actualBoundPort}`,
    });
    if (typeof options.restartHandler === 'function') {
      await options.restartHandler({ host, port: actualBoundPort, mode, bootId });
      return { ok: true, restarting: true, mode, bootId };
    }
    if (desktopMode) {
      // Desktop mode: never detached-spawn; exit with code 75 so Tauri BackendManager restarts cleanly
      setTimeout(async () => {
        try {
          await close();
        } catch {}
        process.exit(RESTART_EXIT_CODE);
      }, 120);
      return { ok: true, restarting: true, mode: 'desktop', bootId };
    }
    setTimeout(async () => {
      try {
        await close();
      } catch {}
      try {
        const logDir = path.join(PROJECT_ROOT, 'logs');
        fs.mkdirSync(logDir, { recursive: true });
        const logFd = fs.openSync(path.join(logDir, 'web-bridge.log'), 'a');
        const entryScript = fileURLToPath(import.meta.url);
        const spawnArgs = [entryScript, '--port', String(actualBoundPort), '--host', host];
        if (options.dataDir) {
          spawnArgs.push('--data-dir', dataDir);
        }
        const child = spawn(process.execPath, spawnArgs, {
          cwd: PROJECT_ROOT,
          detached: true,
          stdio: ['ignore', logFd, logFd],
          windowsHide: true,
        });
        child.unref();
        fs.closeSync(logFd);
      } catch (err) {
        console.error('[agent-warroom] Failed to respawn server during restart:', err);
      }
      setTimeout(() => process.exit(0), 150);
    }, 120);
    return { ok: true, restarting: true, mode: 'web', bootId };
  };

  const routeCtx = {
    sendJson,
    readJsonBody,
    db,
    registry,
    orchestrator,
    controlAuth,
    grantManager,
    approvalGate,
    circuitBreaker,
    auditLogger,
    blackboard,
    chatHistory,
    attachmentResolver,
    configCenter,
    inflight,
    workspaceRoot: activeWorkspaceRoot,
    getWorkspaceRoot,
    setWorkspaceRoot,
    isTrustedLocalRequest,
    outputDir,
    avatarsDir,
    port,
    getPort: () => actualBoundPort,
    getBindHost: () => host,
    remoteAuthPath,
    broadcastState,
    broadcastEvent,
    broadcastLegacyState,
    syncKernelTurnToDb,
    reportOrchestrationFailure,
    getTurnEpoch: () => turnEpoch,
    triggerBossOrchestration,
    triggerTaskStageHandoff,
    executeHumanCommand,
    authenticateHumanControl,
    syncCustomAgentRuntime,
    syncRosterMemberRuntime,
    rosterService,
    memberAvailability,
    enterDemoMode,
    exitDemoMode,
    getOnboardingStatus,
    getActiveContextId,
    isDemoMode: () => modePhase !== 'REAL',
    onPullSessionChanged: async () => {
      if (modePhase === 'REAL') {
        await syncActiveRuntimeAdapters();
      }
    },
    onSettingsUpdated: async (updated) => {
      materializeLegacyMembersIfEmpty(updated?.agentProfiles, updated?.secrets);
      if (modePhase === 'REAL') {
        await syncActiveRuntimeAdapters();
      }
    },
    getRemoteAuth: () => remoteAuth,
    setRemoteAuth: (nextAuth) => {
      remoteAuth = saveRemoteAuth(remoteAuthPath, nextAuth);
    },
    disconnectRemoteSseClients,
    getOnlineRemoteCount,
    tunnelManager,
    escapeHatchService,
    getEscapeHatchAdapter,
    restartServer,
    exitOnShutdown: Boolean(options.exitOnShutdown),
    ensureDafeiyuAdapter: (secrets) => {
      if (modePhase !== 'REAL') return false;
      if (!isConfiguredApiKey(secrets?.deepseekApiKey) || registry.get('dafeiyu')) return false;
      const profs = configCenter.loadAgentProfiles();
      const adapter = createDeepSeekAdapter({
        agentId: 'dafeiyu',
        displayName: `${profs.dafeiyu.emoji} ${profs.dafeiyu.displayName}`.trim(),
        model: secrets.deepseekModel || 'deepseek-chat',
        persona: profs.dafeiyu.persona,
        apiKey: secrets.deepseekApiKey,
        secretsPath: configCenter.secretsPath,
        proxyConfig: configCenter.getProxyConfig(secrets),
      });
      registry.register(adapter);
      orchestrator.registerAdapter(adapter);
      return true;
    },
    setLastConvergenceNotice: (val) => {
      lastConvergenceNotice = val;
    },
    setLastEmergencyStop: (val) => {
      lastEmergencyStop = val;
    },
    getActiveTurnTaskId: () => activeTurnTaskId,
    setActiveTurnTaskId: (val) => {
      activeTurnTaskId = val;
    },
    close,
  };

  const adapterRoutes = createAdapterRoutes(routeCtx);
  const onboardingRoutes = createOnboardingRoutes(routeCtx);
  const featureRoutes = [
    createEscapeHatchRoutes(routeCtx),
    createSettingsRoutes(routeCtx),
    createAgentsRoutes(routeCtx),
    createAuthRoutes(routeCtx),
    createBlackboardRoutes(routeCtx),
    createChatRoutes(routeCtx),
    createTasksRoutes(routeCtx),
    createUploadsRoutes(routeCtx),
  ];

  const server = http.createServer(async (req, res) => {
    const rawRequestPath = String(req.url || '/').split('?')[0];
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    try {
      // 0. Health & Desktop Management Plane (always no-store)
      if (req.method === 'GET' && url.pathname === '/api/health') {
        const trustedLocalProbe = isTrustedLocalRequest(req);
        if (req.headers['x-instance-token'] !== undefined) {
          if (!trustedLocalProbe || !hasValidInstanceToken(req)) {
            return sendJson(res, 401, { ok: false, errorCode: 'INVALID_INSTANCE_TOKEN', error: '管理凭据无效' });
          }
          return sendJson(res, 200, {
            ok: true,
            ready: serverReady,
            service: SERVICE_NAME,
            version: APP_VERSION,
            mode,
            pid: process.pid,
            port: actualBoundPort,
            bootId,
          });
        }
        const authedCaller = desktopMode
          ? trustedLocalProbe && hasValidDesktopSession(req)
          : trustedLocalProbe || (remoteAuth.enabled && requestHasValidToken(req, url));
        const payload = {
          ok: true,
          ready: serverReady,
          service: SERVICE_NAME,
          version: APP_VERSION,
          mode,
          port: actualBoundPort,
          bootId,
        };
        if (authedCaller) {
          payload.pid = process.pid;
        }
        return sendJson(res, 200, payload);
      }

      if (desktopMode && req.method === 'POST' && url.pathname === '/api/desktop/ticket') {
        const hostCheck = verifyDesktopHostAndOrigin(req);
        if (!hostCheck.ok) {
          return sendJson(res, hostCheck.statusCode || 403, {
            ok: false,
            errorCode: hostCheck.errorCode,
            error: hostCheck.error,
          });
        }
        if (!hasValidInstanceToken(req)) {
          return sendJson(res, 401, { ok: false, errorCode: 'INVALID_INSTANCE_TOKEN', error: '需要桌面管理凭据' });
        }
        const issued = issueDesktopTicket();
        return sendJson(res, 200, { ok: true, ...issued });
      }

      // 1. Dedicated Loopback-only Pull/MCP Adapter Control Plane
      if (await adapterRoutes(req, res, url)) return;

      // 2. Dashboard / Human Control Auth Check
      const trustedLocal = isTrustedLocalRequest(req);
      if (desktopMode) {
        const hostCheck = verifyDesktopHostAndOrigin(req);
        if (!hostCheck.ok) {
          return sendJson(res, hostCheck.statusCode || 403, {
            ok: false,
            errorCode: hostCheck.errorCode,
            error: hostCheck.error,
          });
        }
        // Single-use ticket redemption -> HttpOnly desktop session + human token cookies -> 302 clean URL
        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html') && url.searchParams.has('ticket')) {
          const sid = consumeDesktopTicket(url.searchParams.get('ticket'));
          if (!sid) {
            res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end('<!doctype html><meta charset="utf-8"><title>桌面会话无效</title><p>桌面访问票据无效或已过期，请从托盘或主窗口重新打开。</p>');
            return;
          }
          res.writeHead(302, {
            Location: '/',
            'Cache-Control': 'no-store',
            'Set-Cookie': [
              `warroom_desktop_session=${sid}; HttpOnly; Path=/; SameSite=Strict`,
              `warroom_human_token=${controlAuth.getHumanToken()}; HttpOnly; Path=/; SameSite=Strict`,
            ],
          });
          res.end();
          return;
        }
        const desktopAuthed = hasValidDesktopSession(req) || hasValidInstanceToken(req);
        if (!desktopAuthed) {
          if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
            res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end('<!doctype html><meta charset="utf-8"><title>需要桌面认证</title><p>请通过 Human-AI Studio 桌面应用或托盘入口打开本页面。</p>');
            return;
          }
          return sendJson(res, 401, {
            ok: false,
            errorCode: 'DESKTOP_SESSION_REQUIRED',
            error: '桌面会话未认证或已失效',
          });
        }
      } else if (!trustedLocal && !remoteAuth.enabled) {
        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
          res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(REMOTE_DISABLED_HTML);
          return;
        }
        return sendJson(res, 403, { ok: false, errorCode: 'REMOTE_DISABLED', error: '本机已关闭远端访问' });
      }

      if (req.method === 'POST' && url.pathname === '/api/remote/login') {
        const clientIp = getRemoteClientKey(req);
        const now = Date.now();
        const recent = (remoteLoginFailures.get(clientIp) || []).filter((ts) => now - ts < 60_000);
        if (recent.length >= 10) {
          remoteLoginFailures.set(clientIp, recent);
          return sendJson(res, 429, {
            ok: false,
            errorCode: 'RATE_LIMITED',
            error: '口令错误次数过多，请 1 分钟后再试',
          });
        }
        const body = await readJsonBody(req, 64 * 1024);
        const candidate = String(body.token || '').trim();
        if (!tokenMatches(candidate)) {
          recent.push(now);
          remoteLoginFailures.set(clientIp, recent);
          auditLogger.record({
            eventType: 'remote_login_failed',
            actorType: 'human',
            actorId: 'remote',
            action: clientIp,
            outcome: 'denied',
          });
          return sendJson(res, 401, { ok: false, errorCode: 'INVALID_REMOTE_TOKEN', error: '远端口令不正确' });
        }
        remoteLoginFailures.delete(clientIp);
        auditLogger.record({
          eventType: 'remote_login_success',
          actorType: 'human',
          actorId: 'boss',
          action: clientIp,
          outcome: 'allowed',
        });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Set-Cookie': buildAuthCookies(req, remoteAuth.token, controlAuth.getHumanToken(), 'Lax'),
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/remote/logout') {
        const sec = isHttpsRequest(req) ? '; Secure' : '';
        auditLogger.record({
          eventType: 'remote_logout',
          actorType: 'human',
          actorId: 'boss',
          action: getRemoteClientKey(req),
        });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Set-Cookie': [
            `warroom_token=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${sec}`,
            `warroom_human_token=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${sec}`,
          ],
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      const validToken = requestHasValidToken(req, url);
      if (!trustedLocal && !validToken) {
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(REMOTE_LOGIN_HTML);
          return;
        }
        return sendJson(res, 401, { ok: false, error: 'Unauthorized: remote token required' });
      }

      if (validToken && url.searchParams.has('token')) {
        res.writeHead(302, {
          Location: '/',
          'Set-Cookie': buildAuthCookies(req, remoteAuth.token, controlAuth.getHumanToken(), 'Lax'),
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }

      // 3. Single-Service Static Hosting & Legacy Fallback
      if (req.method === 'GET' && (url.pathname === '/legacy' || url.pathname === '/legacy/')) {
        return serveHtmlFile(req, res, DASHBOARD_HTML_PATH, trustedLocal, validToken);
      }

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const distIndex = path.join(webDistDir, 'index.html');
        const targetHtml = fs.existsSync(distIndex) ? distIndex : DASHBOARD_HTML_PATH;
        return serveHtmlFile(req, res, targetHtml, trustedLocal, validToken);
      }

      if (
        (req.method === 'GET' || req.method === 'HEAD') &&
        !url.pathname.startsWith('/api/') &&
        url.pathname !== '/' &&
        url.pathname !== '/index.html' &&
        url.pathname !== '/legacy' &&
        url.pathname !== '/legacy/'
      ) {
        if (hasRawTraversalPattern(rawRequestPath)) {
          return sendJson(res, 403, { ok: false, errorCode: 'PATH_TRAVERSAL_BLOCKED', error: 'Forbidden path' });
        }
        const staticRes = resolveStaticDistFile(webDistDir, url.pathname);
        if (staticRes.blocked) {
          return sendJson(res, 403, { ok: false, errorCode: 'PATH_TRAVERSAL_BLOCKED', error: 'Forbidden path' });
        }
        if (staticRes.found) {
          const contentType = STATIC_MIME_TYPES[staticRes.ext] || 'application/octet-stream';
          const isImmutable =
            url.pathname.startsWith('/assets/') ||
            /-[A-Za-z0-9_-]{6,}\.[a-z0-9]+$/i.test(path.basename(staticRes.filePath));
          const cacheControl = isImmutable
            ? 'public, max-age=31536000, immutable'
            : staticRes.ext === '.html'
              ? 'no-store'
              : 'no-cache';
          res.writeHead(200, {
            'Content-Type': contentType,
            'Cache-Control': cacheControl,
            'X-Content-Type-Options': 'nosniff',
          });
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          fs.createReadStream(staticRes.filePath).pipe(res);
          return;
        }
      }

      // 4. SSE Stream & Full State Snapshot
      if (req.method === 'GET' && url.pathname === '/api/stream') {
        if (typeof req.setTimeout === 'function') req.setTimeout(0);
        if (typeof res.setTimeout === 'function') res.setTimeout(0);
        const deltaOnly = url.searchParams.get('mode') === 'delta';
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        sseClients.set(res, { deltaOnly, isRemote: !trustedLocal });
        res.write(`event: state\ndata: ${JSON.stringify(getFullState())}\n\n`);
        const keepaliveTimer = setInterval(() => {
          try {
            res.write(`event: ping\ndata: ${JSON.stringify({ ts: Date.now(), bootId })}\n\n`);
          } catch {
            clearInterval(keepaliveTimer);
            sseClients.delete(res);
          }
        }, 15000);
        if (typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref();
        req.on('close', () => {
          clearInterval(keepaliveTimer);
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/state') {
        return sendJson(res, 200, getFullState());
      }

      // 4.5 Onboarding Demo enter/exit & Host lifecycle routes (available in both Real and Demo)
      if (await onboardingRoutes(req, res, url)) return;

      if (req.method === 'POST' && url.pathname === '/api/restart') {
        const humanAuth = authenticateHumanControl(req, url);
        if (!humanAuth.ok) {
          return sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        }
        const resRestart = await restartServer();
        return sendJson(res, 200, {
          ok: true,
          restarting: true,
          mode: resRestart?.mode || 'web',
          bootId: resRestart?.bootId || null,
          alreadyRestarting: Boolean(resRestart?.alreadyRestarting),
          message: `正在重启后端服务（端口 ${actualBoundPort}），请稍候...`,
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/shutdown') {
        const humanAuth = authenticateHumanControl(req, url);
        if (!humanAuth.ok) {
          return sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        }
        if (!isTrustedLocalRequest(req)) {
          return sendJson(res, 403, {
            ok: false,
            errorCode: 'LOCAL_ONLY_OPERATION',
            error: '仅允许在电脑本机关闭后端服务',
          });
        }
        if (isHostShuttingDown) {
          return sendJson(res, 200, { ok: true, alreadyShuttingDown: true, message: 'Shutdown already in progress...' });
        }
        isHostShuttingDown = true;
        sendJson(res, 200, { ok: true, message: 'Shutting down Warroom bridge...' });
        setTimeout(() => {
          void close().then(() => {
            if (options.exitOnShutdown) process.exit(0);
          });
        }, 120);
        return;
      }

      // 4.6 Mode Gate: enforce switching lock, degraded read-only protection, or strict Demo allowlist
      if (modePhase === 'ENTERING' || modePhase === 'EXITING') {
        return sendJson(res, 409, {
          ok: false,
          errorCode: 'MODE_TRANSITION_IN_PROGRESS',
          error: '正在切换离线演示模式，请稍后重试',
        });
      }

      if (modePhase === 'DEGRADED_READONLY') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return sendJson(res, 503, {
            ok: false,
            errorCode: 'DEMO_CLEANUP_DEGRADED',
            error: '离线演示清理未确认完成，工作室已进入只读保护状态，请重试退出或重启服务',
          });
        }
      }

      if (modePhase === 'DEMO') {
        await dispatchDemoApiRequest({
          req,
          res,
          url,
          demoRuntime: activeDemoRuntime,
          authenticateHumanControl,
        });
        return;
      }

      // 4.7 Real Mode Context Guard: reject stale X-Warroom-Context / context_id from previous modes
      if (
        url.pathname.startsWith('/api/') &&
        ((req.method !== 'GET' && req.method !== 'HEAD') || url.pathname === '/api/messages')
      ) {
        const reqCtx = String(
          req.headers['x-warroom-context'] || (url.pathname === '/api/messages' ? url.searchParams.get('context_id') || '' : '')
        ).trim();
        if (reqCtx && reqCtx !== realContextId) {
          return sendJson(res, 409, {
            ok: false,
            errorCode: 'CONTEXT_CHANGED',
            expectedContextId: realContextId,
            contextMode: 'real',
            error: '当前工作区上下文已切换，请刷新状态后重新操作',
          });
        }
      }

      // 5. Modular Business Route Dispatch (Real Mode)
      activeRealBusinessRequests += 1;
      try {
        for (const routeHandler of featureRoutes) {
          if (await routeHandler(req, res, url)) return;
        }
      } finally {
        activeRealBusinessRequests = Math.max(0, activeRealBusinessRequests - 1);
      }

      return sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      const code = Number(err?.statusCode) || 500;
      return sendJson(res, code, { ok: false, errorCode: err?.errorCode, error: err?.message || String(err) });
    }
  });
  server.requestTimeout = 120000;
  server.headersTimeout = 30000;

  const start = async () => {
    await bootSyncPromise;
    return new Promise((resolve, reject) => {
      const onListenError = (err) => {
        try {
          dataDirLock?.release();
        } catch {}
        reject(err);
      };
      server.once('error', onListenError);
      server.listen(port, host, () => {
        server.removeListener('error', onListenError);
        const addr = server.address();
        const actualPort = typeof addr === 'object' ? addr.port : port;
        actualBoundPort = actualPort;
        try {
          dataDirLock?.updatePort(actualPort);
          for (const ad of registry.list()) {
            if (ad.mode === 'pull') controlAuth.rotateBootstrapKey(ad.agentId);
          }
          if (dbPath !== ':memory:' && options.publishRuntime !== false) {
            publishRuntimeInfo(dataDir, {
              version: APP_VERSION,
              mode,
              pid: process.pid,
              port: actualPort,
              bootId,
            });
            runtimePublished = true;
          }
          serverReady = true;
        } catch (err) {
          void close().finally(() => reject(err));
          return;
        }
        resolve({
          host,
          port: actualPort,
          url: `http://${host}:${actualPort}`,
          service: SERVICE_NAME,
          version: APP_VERSION,
          mode,
          pid: process.pid,
          bootId,
          dataDir,
        });
      });
    });
  };

  return {
    server,
    start,
    close,
    db,
    dataDir,
    bootId,
    mode,
    version: APP_VERSION,
    issueDesktopTicket: desktopMode ? issueDesktopTicket : null,
    configCenter,
    controlAuth,
    auditLogger,
    stateMachine,
    circuitBreaker,
    approvalGate,
    grantManager,
    fileProxy,
    commandProxy,
    blackboard,
    chatHistory,
    privateMemory,
    registry,
    orchestrator,
    tunnelManager,
    rosterService,
    getFullState,
    broadcastState,
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const argv = process.argv.slice(2);
  const desktopMode = parseDesktopMode(argv);
  const port = parsePort(argv);
  const host = desktopMode ? '127.0.0.1' : parseHost(argv, '0.0.0.0');
  const dataDirArg = parseDataDirArg(argv);
  let instance;
  try {
    instance = createWarroomServer({
      port,
      host,
      desktopMode,
      dataDir: dataDirArg || undefined,
      exitOnShutdown: true,
    });
  } catch (err) {
    console.error(`[agent-warroom] Startup aborted (${err?.errorCode || 'INIT_ERROR'}):`, err?.message || err);
    process.exit(err?.errorCode === 'DATA_DIR_LOCKED' ? 74 : 1);
  }
  const gracefulExit = (code = 0) => {
    void instance.close().then(() => process.exit(code));
  };
  instance
    .start()
    .then((info) => {
      console.log(`[agent-warroom] Orchestrator & Web Console listening on ${info.url} (mode=${info.mode})`);
      if (!desktopMode && host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
        const remoteState = instance.getFullState ? '已启用远端口令鉴权（仅本机免口令）' : '请确认远端访问开关状态';
        console.log(`[agent-warroom] [安全提示] 当前绑定非回环地址 ${host}:${info.port}，${remoteState}。`);
      }
      if (desktopMode) {
        const readyPayload = {
          event: 'ready',
          service: info.service,
          version: info.version,
          mode: info.mode,
          pid: info.pid,
          port: info.port,
          bootId: info.bootId,
        };
        process.stdout.write(`${JSON.stringify(readyPayload)}\n`);
      }
    })
    .catch((err) => {
      console.error('[agent-warroom] Failed to start server:', err);
      process.exit(1);
    });
  process.on('SIGINT', () => gracefulExit(0));
  process.on('SIGTERM', () => gracefulExit(0));
  process.on('SIGBREAK', () => gracefulExit(0));
  if (desktopMode) {
    process.stdin.resume();
    process.stdin.on('end', () => gracefulExit(0));
    process.stdin.on('close', () => gracefulExit(0));
  }
}
