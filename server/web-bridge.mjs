import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAdapterRegistry } from './adapters/adapter-registry.mjs';
import { createAntigravityAdapter } from './adapters/antigravity-adapter.mjs';
import { createCodexAdapter } from './adapters/codex-adapter.mjs';
import { createDeepSeekAdapter } from './adapters/deepseek-adapter.mjs';
import { createDemoAdapter, DEFAULT_DEMO_MEMBERS } from './adapters/demo-adapter.mjs';
import { createFailoverAdapter } from './adapters/failover-adapter.mjs';
import { createOpenAiCompatPlugin } from './adapters/plugins/openai-compat.mjs';
import { listTaskArtifacts } from './agent-tools.mjs';
import { createConfigCenter } from './config/index.mjs';
import { createAttachmentContextService } from './core/attachment-context.mjs';
import { createAuditLogger } from './core/audit-log.mjs';
import { createControlAuth } from './core/control-auth.mjs';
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
import {
  CALLABLE_AGENT_IDS,
  DEFAULT_DB_PATH,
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
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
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

/**
 * Create the unified Warroom HTTP/SSE + RoomOrchestrator server.
 */
export function createWarroomServer(options = {}) {
  const port = options.port ?? 18960;
  const host = options.host || '127.0.0.1';
  const warroomRoot = PROJECT_ROOT;
  const storageRoot = options.workspaceRoot || PROJECT_ROOT;
  const dbPath = options.dbPath || process.env.WARROOM_DB_PATH || DEFAULT_DB_PATH;
  const remoteAuthPath = options.remoteAuthPath || DEFAULT_REMOTE_AUTH_PATH;
  const outputDir = options.outputDir || DEFAULT_OUTPUT_DIR;
  const avatarsDir = options.avatarsDir || path.join(storageRoot, 'data', 'avatars');
  const webDistDir = options.webDistDir || options.webNextDistDir || WEB_DIST_DIR;
  const runtimeDir = options.runtimeDir || path.join(storageRoot, 'data', 'runtime');
  const memoryDir = options.memoryDir || path.join(storageRoot, 'memory');

  const configCenter =
    options.configCenter ||
    createConfigCenter({
      secretsPath: options.secretsPath,
      agentProfilesPath: options.agentProfilesPath,
      roomProfilesPath: options.roomProfilesPath,
      workspaceConfigPath: options.workspaceConfigPath,
      profilePath: options.profilePath,
      customAgentsPath: options.customAgentsPath,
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
      filePath: options.escapeHatchPath || path.join(storageRoot, 'data', 'escape-hatch.json'),
    });
  const rosterService =
    options.rosterService ||
    createRosterService({
      filePath: options.rosterPath || path.join(storageRoot, 'data', 'roster.json'),
    });
  {
    const legacyProfilesPath = options.agentProfilesPath || path.join(storageRoot, 'data', 'agent-profiles.json');
    const legacyExists =
      !Array.isArray(options.adapters) ||
      fs.existsSync(legacyProfilesPath) ||
      configCenter.loadCustomAgents().length > 0;
    rosterService.migrateFromLegacyIfNeeded({
      profiles: legacyExists ? configCenter.loadAgentProfiles() : null,
      customAgents: configCenter.loadCustomAgents(),
      secrets: configCenter.loadSecrets(),
      runners: loadRunners(),
      legacyExists,
      selfPort: port,
    });
  }
  const demoModeEnv = Boolean(options.demoMode || String(process.env.WARROOM_DEMO_MODE || '').trim() === '1');
  const isConfiguredApiKey = (val) => {
    if (typeof val !== 'string') return false;
    const trimmed = val.trim();
    if (!trimmed) return false;
    return !/^(YOUR_|PLACEHOLDER|DUMMY|REDACTED|EXAMPLE)/i.test(trimmed);
  };
  const getOnboardingStatus = () => {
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
    const allMembers = rosterService.listMembers({ includeDisabled: true });
    const hasRoster = allMembers.length > 0;
    const demoMode = Boolean(demoModeEnv || allMembers.some((m) => m.driver === 'demo'));
    const needsSetup = Boolean(!hasAnyApiKey && !hasRoster && !demoMode);
    return { needsSetup, hasSecretsFile, hasAnyApiKey, hasRoster, demoMode };
  };
  const getDynamicCallableIds = () =>
    Array.from(
      new Set([
        ...rosterService.getCallableIds(),
        ...registry.list().map((a) => String(a.agentId || '').toLowerCase()).filter(Boolean),
      ])
    );
  let escapeHatchAdapter = null;
  const getEscapeHatchAdapter = () =>
    escapeHatchAdapter || registry.list().find((a) => a?.isFailoverAdapter === true) || null;
  const tunnelManager =
    options.tunnelManager ||
    createTunnelManager({
      configPath: options.tunnelConfigPath || path.join(storageRoot, 'data', 'tunnel-config.json'),
      auditLogger,
      onStatusChange: () => broadcastState(),
    });
  let actualBoundPort = port;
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
            selfPort: actualBoundPort,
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
    getUserProfile: () => configCenter.loadAgentProfiles().boss,
    getMentionAliases: () => rosterService.getMentionAliases(),
  });

  const syncCustomAgentRuntime = async (agentCfg) => {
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
      selfPort: port,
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
      await orchestrator.refreshAdapterHealth();
    }
    return adapter;
  };

  const syncRosterMemberRuntime = async (member) => {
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
      await orchestrator.refreshAdapterHealth();
      return existing;
    }

    const curSecrets = configCenter.loadSecrets();
    const curProxy = configCenter.getProxyConfig(curSecrets);
    const selfPort = actualBoundPort || port;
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
      if (curSecrets.deepseekApiKey || options.enableDeepSeekStubs) {
        adapter = createDeepSeekAdapter({
          agentId: id,
          displayName: displayFull,
          model: member.model || curSecrets.deepseekModel || 'deepseek-chat',
          persona: member.persona || '',
          apiKey: curSecrets.deepseekApiKey || '',
          secretsPath: configCenter.secretsPath,
          proxyConfig: curProxy,
        });
      }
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
      await orchestrator.refreshAdapterHealth();
    }
    return adapter;
  };

  for (const customCfg of configCenter.loadCustomAgents()) {
    void syncCustomAgentRuntime(customCfg);
  }
  if (!Array.isArray(options.adapters)) {
    for (const m of rosterService.listMembers({ includeDisabled: false })) {
      if (!registry.get(m.id)) {
        void syncRosterMemberRuntime(m);
      }
    }
  }
  if (demoModeEnv && rosterService.listMembers({ includeDisabled: true }).length === 0) {
    for (const tpl of DEFAULT_DEMO_MEMBERS) {
      const saved = rosterService.saveMember(tpl, { createOnly: false, selfPort: actualBoundPort || port });
      void syncRosterMemberRuntime(saved);
    }
  }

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

  function authenticateHumanControl(req, url) {
    if (req.headers['x-warroom-session'] !== undefined) {
      return {
        ok: false,
        errorCode: 'MCP_TOKEN_FORBIDDEN_ON_HUMAN_PLANE',
        error: 'MCP 会话请求禁止访问人类控制台接口',
      };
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
    const agents = db.prepare('SELECT * FROM agents ORDER BY id ASC').all().filter((a) => a.id !== 'gemini');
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
      agents,
      messages,
      tasks,
      uploads,
      inflight: Array.from(inflight.values()),
      queuedTargets: [],
      runtimeRoster,
      roster,
      settings: configCenter.getPublicSettings(),
      escapeHatch: escapeHatchService.getSummary(getEscapeHatchAdapter()),
      onboarding: getOnboardingStatus(),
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
    writeSseFrame(eventName, dataObj);
  }

  function broadcastLegacyState() {
    writeSseFrame('state', getFullState(), { deltaOnlyFilter: false });
  }

  function broadcastState() {
    writeSseFrame('state', getFullState());
  }

  async function executeHumanCommand(parsedCmd, { topic = 'general' } = {}) {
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
          body: { authorAgent, reviewerAgent, topic: 'general' },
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

  function syncKernelTurnToDb(turnResult) {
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
      handleToolCall(db, turnResult.agentId, 'warroom_post', {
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
        .catch(() => {});
    }
  }

  const triggerBossOrchestration = ({ rawText, chatMode, body = {} }) => {
    const turnTopic = String(body.topic || 'general').trim() || 'general';
    activeTurnController?.abort();
    const controller = new AbortController();
    activeTurnController = controller;
    lastConvergenceNotice = null;
    const myEpoch = ++turnEpoch;
    const turnTaskId = body.taskId ? String(body.taskId) : 'default';
    const turnBudgetId = `turn_${myEpoch}`;
    activeTurnTaskId = turnTaskId === 'default' ? turnBudgetId : turnTaskId;

    const runAsync = async () => {
      try {
        const setBreakerNotice = (code, msg) => {
          if (myEpoch !== turnEpoch) return;
          lastConvergenceNotice = {
            reason: code,
            message: `🛑 调度触发熔断 (${code})：${msg || '已达限额'}。可打开「🛡️ 授权中心」点击一键复位。`,
          };
        };

        const progressHook = ({ phase, target, turnRes }) => {
          if (phase === 'starting') {
            inflight.set(`turn_${target}`, {
              id: `turn_${target}`,
              target,
              status: '正在思考...',
              text: '',
              startedAt: Date.now(),
            });
            broadcastEvent('inflight:update', { inflight: Array.from(inflight.values()) });
            broadcastLegacyState();
            return;
          }
          if (phase === 'finished') {
            inflight.delete(`turn_${target}`);
            syncKernelTurnToDb(turnRes);
            broadcastEvent('inflight:update', { inflight: Array.from(inflight.values()) });
            if (turnRes?.channelFault) {
              broadcastEvent('fault:update', {
                channel_faults: chatHistory.getRollingWindow({ limit: 40 }).channel_faults || [],
              });
            }
            if (turnRes?.circuitBreakerTripped) {
              setBreakerNotice(turnRes.errorCode, turnRes.error);
              broadcastEvent('notice:update', { convergenceNotice: lastConvergenceNotice });
            } else if (turnRes?.errorCode === 'PULL_ADAPTER_OFFLINE') {
              lastConvergenceNotice = { reason: 'pull_offline', message: `ℹ️ ${turnRes.error}` };
              broadcastEvent('notice:update', { convergenceNotice: lastConvergenceNotice });
            }
            if (turnRes?.unverifiedOutput) {
              broadcastState();
            } else {
              broadcastLegacyState();
            }
          }
        };

        if (chatMode === 'mention') {
          const mentionRes = await orchestrator.runMentionTurn({
            content: rawText,
            sender: 'boss',
            taskId: turnTaskId,
            topic: turnTopic,
            budgetId: turnBudgetId,
            actorType: 'human',
            actorId: 'boss',
            authenticated: true,
            onProgress: progressHook,
            abortSignal: controller.signal,
          });
          if (mentionRes?.breakerTripped) {
            setBreakerNotice(mentionRes.errorCode, mentionRes.error);
          } else {
            const breakerHit = (mentionRes.results || []).find((t) => t.circuitBreakerTripped);
            if (breakerHit) {
              setBreakerNotice(breakerHit.errorCode, breakerHit.error);
            } else {
              const offlineHit = (mentionRes.results || []).find((r) => r.errorCode === 'PULL_ADAPTER_OFFLINE');
              if (offlineHit && myEpoch === turnEpoch) {
                lastConvergenceNotice = { reason: 'pull_offline', message: `ℹ️ ${offlineHit.error}` };
              }
            }
          }
        } else if (chatMode === 'cross-review') {
          const author = body.authorAgent || 'codex';
          const reviewer = body.reviewerAgent || 'hakimi';
          const revRes = await orchestrator.runCrossReview({
            authorAgent: author,
            reviewerAgent: reviewer,
            taskId: turnTaskId,
            topic: turnTopic,
            budgetId: turnBudgetId,
            prompt: rawText,
            abortSignal: controller.signal,
          });
          for (const t of [...(revRes.authorTurns || []), ...(revRes.reviewTurns || [])]) syncKernelTurnToDb(t);
          if (myEpoch === turnEpoch) {
            const breakerHit = [...(revRes.authorTurns || []), ...(revRes.reviewTurns || [])].find((t) => t.circuitBreakerTripped);
            if (breakerHit) setBreakerNotice(breakerHit.errorCode, breakerHit.error);
            else lastConvergenceNotice = { reason: revRes.verdict, message: `🔍 流水线互审结束 (${revRes.verdict})，共 ${revRes.roundsExecuted} 轮。` };
          }
        } else {
          const autoRes = await orchestrator.runAutonomousTurn({
            content: rawText,
            sender: 'boss',
            taskId: turnTaskId,
            topic: turnTopic,
            budgetId: turnBudgetId,
            maxRounds: body.maxRounds !== undefined ? Number(body.maxRounds) : undefined,
            actorType: 'human',
            actorId: 'boss',
            authenticated: true,
            onProgress: progressHook,
            abortSignal: controller.signal,
          });
          const breakerHit = (autoRes.turns || []).find((t) => t.circuitBreakerTripped);
          if (breakerHit) {
            setBreakerNotice(breakerHit.errorCode, breakerHit.error);
          } else if (myEpoch === turnEpoch && autoRes.convergenceMessage) {
            lastConvergenceNotice = { reason: autoRes.convergenceReason, message: autoRes.convergenceMessage };
          }
        }
      } finally {
        inflight.clear();
        if (activeTurnController === controller) activeTurnController = null;
        broadcastEvent('inflight:update', { inflight: [] });
        broadcastEvent('notice:update', { convergenceNotice: lastConvergenceNotice });
        broadcastEvent('fault:update', {
          channel_faults: chatHistory.getRollingWindow({ limit: 40 }).channel_faults || [],
        });
        broadcastLegacyState();
      }
    };

    return runAsync();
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
      body: { taskId: String(taskId) },
    });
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
    closePromise = (async () => {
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
    })();
    return closePromise;
  };

  let isRestarting = false;

  const restartServer = async () => {
    if (isRestarting) return { ok: true, restarting: true, alreadyRestarting: true };
    isRestarting = true;
    auditLogger.record({
      eventType: 'server_restart',
      actorType: 'human',
      actorId: 'boss',
      action: `${host}:${actualBoundPort}`,
    });
    if (typeof options.restartHandler === 'function') {
      await options.restartHandler({ host, port: actualBoundPort });
      return { ok: true, restarting: true };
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
        const child = spawn(
          process.execPath,
          [entryScript, '--port', String(actualBoundPort), '--host', host],
          {
            cwd: PROJECT_ROOT,
            detached: true,
            stdio: ['ignore', logFd, logFd],
            windowsHide: true,
          }
        );
        child.unref();
        fs.closeSync(logFd);
      } catch (err) {
        console.error('[agent-warroom] Failed to respawn server during restart:', err);
      }
      setTimeout(() => process.exit(0), 150);
    }, 120);
    return { ok: true, restarting: true };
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
    triggerBossOrchestration,
    triggerTaskStageHandoff,
    executeHumanCommand,
    authenticateHumanControl,
    syncCustomAgentRuntime,
    syncRosterMemberRuntime,
    rosterService,
    getOnboardingStatus,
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
      if (!secrets?.deepseekApiKey || registry.get('dafeiyu')) return false;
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
    getLastConvergenceNotice: () => lastConvergenceNotice,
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
  const featureRoutes = [
    createEscapeHatchRoutes(routeCtx),
    createOnboardingRoutes(routeCtx),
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
      // 1. Dedicated Loopback-only Pull/MCP Adapter Control Plane
      if (await adapterRoutes(req, res, url)) return;

      // 2. Dashboard / Human Control Auth Check
      const trustedLocal = isTrustedLocalRequest(req);
      if (!trustedLocal && !remoteAuth.enabled) {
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
            res.write(': ping\n\n');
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

      // 5. Modular Business Route Dispatch
      for (const routeHandler of featureRoutes) {
        if (await routeHandler(req, res, url)) return;
      }

      return sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      const code = Number(err?.statusCode) || 500;
      return sendJson(res, code, { ok: false, errorCode: err?.errorCode, error: err?.message || String(err) });
    }
  });
  server.requestTimeout = 120000;
  server.headersTimeout = 30000;

  const start = () =>
    new Promise((resolve, reject) => {
      for (const ad of registry.list()) {
        if (ad.mode === 'pull') controlAuth.rotateBootstrapKey(ad.agentId);
      }
      server.once('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        const actualPort = typeof addr === 'object' ? addr.port : port;
        actualBoundPort = actualPort;
        resolve({ host, port: actualPort, url: `http://${host}:${actualPort}` });
      });
    });

  return {
    server,
    start,
    close,
    db,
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
  const port = parsePort(process.argv.slice(2));
  const host = parseHost(process.argv.slice(2), '0.0.0.0');
  const instance = createWarroomServer({ port, host, exitOnShutdown: true });
  instance
    .start()
    .then((info) => {
      console.log(`[agent-warroom] Orchestrator & Web Console listening on ${info.url}`);
    })
    .catch((err) => {
      console.error('[agent-warroom] Failed to start server:', err);
      process.exit(1);
    });
  const gracefulExit = () => {
    void instance.close().then(() => process.exit(0));
  };
  process.on('SIGINT', gracefulExit);
  process.on('SIGTERM', gracefulExit);
  process.on('SIGBREAK', gracefulExit);
}
