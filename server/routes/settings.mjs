import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getJsonHttps } from '../adapters/deepseek-adapter.mjs';

function listWindowsDrives() {
  if (process.platform !== 'win32') return ['/'];
  const drives = [];
  for (let code = 67; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`;
    try {
      if (fs.existsSync(drive)) drives.push(drive);
    } catch {}
  }
  return drives;
}

function pickFolderOnWindows(initialPath = '') {
  return new Promise((resolve, reject) => {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$dlg.Description = "选择目标工作区文件夹（Human-AI Studio）"',
      '$dlg.ShowNewFolderButton = $true',
      '$init = $env:WARROOM_PICK_INITIAL',
      'if ($init -and (Test-Path -LiteralPath $init -PathType Container)) { $dlg.SelectedPath = $init }',
      'if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($dlg.SelectedPath) }',
      '$owner.Dispose()',
    ].join('; ');

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', psScript],
      {
        env: {
          ...process.env,
          WARROOM_PICK_INITIAL: String(initialPath || ''),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );

    const out = [];
    const err = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {}
      reject(new Error('文件夹选择窗口超时（120 秒）'));
    }, 120000);

    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const selected = Buffer.concat(out).toString('utf8').trim();
      const errText = Buffer.concat(err).toString('utf8').trim();
      if (code !== 0 && !selected && errText) {
        return reject(new Error(errText));
      }
      resolve(selected);
    });
  });
}

function isPrivateLanIpv4(address) {
  if (/^192\.168\./.test(address)) return true;
  if (/^10\./.test(address)) return true;
  const m = /^172\.(\d+)\./.exec(address);
  if (m) {
    const oct2 = Number(m[1]);
    return oct2 >= 16 && oct2 <= 31;
  }
  return false;
}

function isCgnatIpv4(address) {
  const m = /^100\.(\d+)\./.exec(address);
  if (!m) return false;
  const oct2 = Number(m[1]);
  return oct2 >= 64 && oct2 <= 127;
}

function classifyLanInterface(name, address) {
  const lowName = String(name || '').toLowerCase();
  if (
    /^198\.18\./.test(address) ||
    /^169\.254\./.test(address) ||
    /vpn|clash|mihomo|tun|tap|vmware|virtual|vbox|wsl|hyper-v|vethernet|docker|loopback|ikuuu/i.test(lowName)
  ) {
    return {
      category: 'virtual',
      priority: 3,
      recommended: false,
      label: '虚拟/代理网卡（手机通常不可直连）',
    };
  }
  if (isCgnatIpv4(address) || /tailscale|zerotier|wireguard|headscale/i.test(lowName)) {
    return {
      category: 'vpn_mesh',
      priority: 2,
      recommended: false,
      label: '异地组网 / VPN',
    };
  }
  if (isPrivateLanIpv4(address)) {
    return {
      category: 'lan',
      priority: 1,
      recommended: true,
      label: '推荐 · 局域网直连',
    };
  }
  return {
    category: 'other',
    priority: 2,
    recommended: false,
    label: '局域网地址',
  };
}

export function createSettingsRoutes(ctx) {
  const {
    sendJson,
    readJsonBody,
    db,
    registry,
    configCenter,
    grantManager,
    getWorkspaceRoot,
    setWorkspaceRoot,
    authenticateHumanControl,
    isTrustedLocalRequest,
    broadcastState,
    port,
    getPort,
    getBindHost,
    auditLogger,
    getRemoteAuth,
    setRemoteAuth,
    disconnectRemoteSseClients,
    getOnlineRemoteCount,
    tunnelManager,
    restartServer,
    exitOnShutdown,
    onSettingsUpdated,
    close,
  } = ctx;

  let isPickingFolder = false;
  let isShuttingDown = false;

  return async function handleSettingsRoute(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/api/settings') {
      sendJson(res, 200, { ok: true, settings: configCenter.getPublicSettings() });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const humanAuth = typeof authenticateHumanControl === 'function' ? authenticateHumanControl(req, url) : { ok: true };
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const body = await readJsonBody(req);
      const prevWorkspace = configCenter.loadWorkspaceConfig().workspaceRoot;
      let updated;
      try {
        updated = configCenter.updateSettings(body || {}, { db, registry });
      } catch (err) {
        sendJson(res, 400, { ok: false, errorCode: 'INVALID_SETTINGS', error: err?.message || String(err) });
        return true;
      }
      if (updated.refreshAdapters && typeof onSettingsUpdated === 'function') {
        await onSettingsUpdated(updated);
      }
      if (updated.workspaceRoot && updated.workspaceRoot !== prevWorkspace) {
        if (typeof setWorkspaceRoot === 'function') {
          setWorkspaceRoot(updated.workspaceRoot);
        }
        if (grantManager) {
          await grantManager.revokeAll({ reason: 'workspace_switched', actorType: 'human', actorId: 'boss' });
        }
      }
      if (updated.changed) broadcastState();
      sendJson(res, 200, {
        ok: true,
        changed: updated.changed,
        settings: updated.publicSettings,
        agentProfiles: updated.agentProfiles,
        roomProfiles: updated.roomProfiles,
        workspaceRoot: updated.workspaceRoot,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/workspace/pick') {
      const humanAuth = typeof authenticateHumanControl === 'function' ? authenticateHumanControl(req, url) : { ok: true };
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      if (typeof isTrustedLocalRequest === 'function' && !isTrustedLocalRequest(req)) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'LOCAL_LOOPBACK_REQUIRED',
          error: '系统文件夹选择器仅在本机浏览器可用，请使用内置目录浏览器',
        });
        return true;
      }
      if (process.platform !== 'win32') {
        sendJson(res, 501, { ok: false, errorCode: 'UNSUPPORTED_PLATFORM', error: '当前系统不支持原生弹窗，请使用内置目录浏览器' });
        return true;
      }
      if (isPickingFolder) {
        sendJson(res, 409, { ok: false, errorCode: 'PICKER_BUSY', error: '系统文件夹选择窗口已打开，请先完成当前选择' });
        return true;
      }
      const body = await readJsonBody(req);
      const fallback = typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : configCenter.loadWorkspaceConfig().workspaceRoot;
      const initialPath = String(body.initialPath || fallback || '').trim();
      isPickingFolder = true;
      try {
        const selected = await pickFolderOnWindows(initialPath);
        sendJson(res, 200, { ok: true, cancelled: !selected, path: selected || '' });
      } catch (err) {
        sendJson(res, 500, { ok: false, errorCode: 'PICKER_FAILED', error: err?.message || String(err) });
      } finally {
        isPickingFolder = false;
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/workspace/browse') {
      const humanAuth = typeof authenticateHumanControl === 'function' ? authenticateHumanControl(req, url) : { ok: true };
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const activeWs = typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : configCenter.loadWorkspaceConfig().workspaceRoot;
      const warroomRoot = configCenter.getPublicSettings().warroomRoot || activeWs;
      const requested = String(url.searchParams.get('path') || '').trim();
      const targetRaw = requested || activeWs || os.homedir();
      if (!fs.existsSync(targetRaw) || !fs.statSync(targetRaw).isDirectory()) {
        sendJson(res, 400, { ok: false, errorCode: 'INVALID_DIR', error: `目录不存在或不可访问: ${targetRaw}` });
        return true;
      }
      const currentPath = fs.realpathSync(targetRaw);
      const parentCandidate = path.dirname(currentPath);
      const parentPath = parentCandidate && parentCandidate !== currentPath ? parentCandidate : null;

      let dirs = [];
      try {
        dirs = fs
          .readdirSync(currentPath, { withFileTypes: true })
          .filter((d) => {
            if (!d.isDirectory() || d.isSymbolicLink()) return false;
            if (d.name.startsWith('$') || d.name === 'System Volume Information') return false;
            return true;
          })
          .map((d) => ({
            name: d.name,
            path: path.join(currentPath, d.name),
          }))
          .sort((a, b) => a.name.localeCompare(b.name))
          .slice(0, 200);
      } catch {
        dirs = [];
      }

      sendJson(res, 200, {
        ok: true,
        currentPath,
        parentPath,
        drives: listWindowsDrives(),
        shortcuts: [
          { label: '当前工作区', path: activeWs },
          { label: '作战室目录', path: warroomRoot },
          { label: '用户主目录', path: os.homedir() },
        ].filter((s, i, arr) => Boolean(s.path) && arr.findIndex((x) => x.path === s.path) === i),
        dirs,
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/remote-info') {
      const remoteAuth = getRemoteAuth();
      const activePort = typeof getPort === 'function' ? getPort() : port;
      const bindHost = typeof getBindHost === 'function' ? getBindHost() : '127.0.0.1';
      const lanUrls = [];
      let networkInterfaces = {};
      try {
        networkInterfaces = os.networkInterfaces() || {};
      } catch {
        networkInterfaces = {};
      }
      for (const [name, entries] of Object.entries(networkInterfaces)) {
        for (const entry of entries || []) {
          if (!entry || entry.family !== 'IPv4' || entry.internal) continue;
          const base = `http://${entry.address}:${activePort}`;
          const info = classifyLanInterface(name, entry.address);
          lanUrls.push({
            name,
            address: entry.address,
            url: base,
            urlWithToken: `${base}/?token=${remoteAuth.token}`,
            ...info,
          });
        }
      }
      lanUrls.sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        const aScore = /wlan|wi-fi|wifi|ethernet|以太网/i.test(a.name) ? 0 : 1;
        const bScore = /wlan|wi-fi|wifi|ethernet|以太网/i.test(b.name) ? 0 : 1;
        if (aScore !== bScore) return aScore - bScore;
        return a.name.localeCompare(b.name);
      });
      const buildTunnelSnapshot = () => {
        if (!tunnelManager) return null;
        const t = tunnelManager.getStatus();
        return {
          ...t,
          publicUrlWithToken: t.publicUrl ? `${t.publicUrl}/?token=${remoteAuth.token}` : '',
        };
      };
      sendJson(res, 200, {
        ok: true,
        enabled: remoteAuth.enabled !== false,
        bindHost,
        port: activePort,
        isLocalClient: typeof isTrustedLocalRequest === 'function' ? isTrustedLocalRequest(req) : true,
        onlineRemoteCount: typeof getOnlineRemoteCount === 'function' ? getOnlineRemoteCount() : 0,
        token: remoteAuth.token,
        lanUrls,
        tunnel: buildTunnelSnapshot(),
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/remote/tunnel/status') {
      const remoteAuth = getRemoteAuth();
      const t = tunnelManager ? tunnelManager.getStatus() : null;
      sendJson(res, 200, {
        ok: true,
        tunnel: t
          ? {
              ...t,
              publicUrlWithToken: t.publicUrl ? `${t.publicUrl}/?token=${remoteAuth.token}` : '',
            }
          : null,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/remote/tunnel/config') {
      if (typeof isTrustedLocalRequest === 'function' && !isTrustedLocalRequest(req)) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'LOCAL_ONLY_OPERATION',
          error: '仅允许在电脑本机配置公网隧道',
        });
        return true;
      }
      if (!tunnelManager) {
        sendJson(res, 503, { ok: false, error: 'TunnelManager 未初始化' });
        return true;
      }
      const body = await readJsonBody(req);
      const t = tunnelManager.saveConfig(body || {});
      const remoteAuth = getRemoteAuth();
      sendJson(res, 200, {
        ok: true,
        tunnel: {
          ...t,
          publicUrlWithToken: t.publicUrl ? `${t.publicUrl}/?token=${remoteAuth.token}` : '',
        },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/remote/tunnel/start') {
      if (typeof isTrustedLocalRequest === 'function' && !isTrustedLocalRequest(req)) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'LOCAL_ONLY_OPERATION',
          error: '仅允许在电脑本机开启公网隧道',
        });
        return true;
      }
      if (!tunnelManager) {
        sendJson(res, 503, { ok: false, error: 'TunnelManager 未初始化' });
        return true;
      }
      const remoteAuth = getRemoteAuth();
      if (remoteAuth.enabled === false) {
        sendJson(res, 400, {
          ok: false,
          errorCode: 'REMOTE_DISABLED',
          error: '请先开启「手机与远端访问」总开关，再启动公网隧道',
        });
        return true;
      }
      const body = await readJsonBody(req);
      const activePort = typeof getPort === 'function' ? getPort() : port;
      const pubSettings = configCenter.getPublicSettings();
      const t = await tunnelManager.start({
        ...(body || {}),
        port: activePort,
        proxyUrl: pubSettings.proxyUrl || '',
      });
      sendJson(res, 200, {
        ok: true,
        tunnel: {
          ...t,
          publicUrlWithToken: t.publicUrl ? `${t.publicUrl}/?token=${remoteAuth.token}` : '',
        },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/remote/tunnel/stop') {
      if (typeof isTrustedLocalRequest === 'function' && !isTrustedLocalRequest(req)) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'LOCAL_ONLY_OPERATION',
          error: '仅允许在电脑本机停止公网隧道',
        });
        return true;
      }
      if (!tunnelManager) {
        sendJson(res, 503, { ok: false, error: 'TunnelManager 未初始化' });
        return true;
      }
      const remoteAuth = getRemoteAuth();
      const t = await tunnelManager.stop('manual_stop');
      sendJson(res, 200, {
        ok: true,
        tunnel: {
          ...t,
          publicUrlWithToken: t.publicUrl ? `${t.publicUrl}/?token=${remoteAuth.token}` : '',
        },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/remote-info/toggle') {
      if (typeof isTrustedLocalRequest === 'function' && !isTrustedLocalRequest(req)) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'LOCAL_ONLY_OPERATION',
          error: '仅允许在电脑本机浏览器切换远端访问开关',
        });
        return true;
      }
      const body = await readJsonBody(req);
      const nextEnabled = Boolean(body.enabled);
      const current = getRemoteAuth();
      const nextAuth = {
        ...current,
        enabled: nextEnabled,
        updatedAt: new Date().toISOString(),
      };
      setRemoteAuth(nextAuth);
      let disconnected = 0;
      if (!nextEnabled) {
        if (typeof disconnectRemoteSseClients === 'function') {
          disconnected = disconnectRemoteSseClients();
        }
        if (tunnelManager) {
          await tunnelManager.stop('remote_access_disabled');
        }
      }
      auditLogger?.record?.({
        eventType: 'remote_access_toggle',
        actorType: 'human',
        actorId: 'boss',
        action: nextEnabled ? 'enable' : 'disable',
        details: { disconnected },
      });
      broadcastState?.();
      sendJson(res, 200, {
        ok: true,
        enabled: nextEnabled,
        disconnected,
        onlineRemoteCount: typeof getOnlineRemoteCount === 'function' ? getOnlineRemoteCount() : 0,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/remote-info/rotate') {
      if (typeof isTrustedLocalRequest === 'function' && !isTrustedLocalRequest(req)) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'LOCAL_ONLY_OPERATION',
          error: '仅允许在电脑本机浏览器轮换远端口令',
        });
        return true;
      }
      const current = getRemoteAuth();
      const nextAuth = {
        token: crypto.randomBytes(16).toString('hex'),
        enabled: current.enabled !== false,
        updatedAt: new Date().toISOString(),
      };
      setRemoteAuth(nextAuth);
      const disconnected = typeof disconnectRemoteSseClients === 'function' ? disconnectRemoteSseClients() : 0;
      auditLogger?.record?.({
        eventType: 'remote_token_rotate',
        actorType: 'human',
        actorId: 'boss',
        action: 'rotate',
        details: { disconnected },
      });
      broadcastState?.();
      sendJson(res, 200, {
        ok: true,
        token: nextAuth.token,
        enabled: nextAuth.enabled,
        disconnected,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/restart') {
      const humanAuth = authenticateHumanControl(req, url);
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      if (typeof restartServer !== 'function') {
        sendJson(res, 503, { ok: false, error: '当前运行模式不支持自动重启' });
        return true;
      }
      const resRestart = await restartServer();
      const activePort = typeof getPort === 'function' ? getPort() : port;
      sendJson(res, 200, {
        ok: true,
        restarting: true,
        mode: resRestart?.mode || 'web',
        bootId: resRestart?.bootId || null,
        alreadyRestarting: Boolean(resRestart?.alreadyRestarting),
        message: `正在重启后端服务（端口 ${activePort}），请稍候...`,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/models/fetch') {
      const humanAuth = typeof authenticateHumanControl === 'function' ? authenticateHumanControl(req, url) : { ok: true };
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      const body = (await readJsonBody(req)) || {};
      const provider = String(body.provider || '').trim().toLowerCase();
      const rawKey = String(body.apiKey || '').trim();
      const agentId = String(body.agentId || '').trim().toLowerCase();
      const requireApiKey = body.requireApiKey !== false;
      const secrets = configCenter.loadSecrets();
      const proxyConfig = configCenter.getProxyConfig();

      const isLoopbackUrl = (urlStr) => {
        try {
          const u = new URL(urlStr);
          return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname.toLowerCase());
        } catch {
          return false;
        }
      };

      let resolvedKey = rawKey;
      if (!resolvedKey) {
        if (provider === 'deepseek') resolvedKey = String(secrets.deepseekApiKey || '').trim();
        else if (provider === 'gemini') resolvedKey = String(secrets.geminiApiKey || '').trim();
        else if (provider === 'openai') resolvedKey = String(secrets.openaiApiKey || '').trim();
        else if (provider === 'openai-compat' && agentId) {
          resolvedKey = String(configCenter.getCustomAgentApiKey(agentId) || '').trim();
        }
      }

      try {
        if (provider === 'deepseek') {
          if (!resolvedKey) {
            sendJson(res, 400, { ok: false, error: '请先填写并授权 DeepSeek API Key 后再拉取模型列表' });
            return true;
          }
          const r = await getJsonHttps(
            'https://api.deepseek.com/models',
            { Authorization: `Bearer ${resolvedKey}` },
            { proxyConfig, timeoutMs: 12000 }
          );
          if (r.statusCode === 401 || r.statusCode === 403) {
            sendJson(res, 400, { ok: false, error: 'DeepSeek API Key 无效或未授权，无法拉取模型' });
            return true;
          }
          if (r.statusCode < 200 || r.statusCode >= 300) {
            sendJson(res, 502, { ok: false, error: `拉取失败 (HTTP ${r.statusCode})` });
            return true;
          }
          const list = Array.isArray(r.json?.data) ? r.json.data.map((m) => String(m?.id || '').trim()).filter(Boolean) : [];
          sendJson(res, 200, { ok: true, models: Array.from(new Set(list)).sort() });
          return true;
        }

        if (provider === 'gemini') {
          if (!resolvedKey) {
            sendJson(res, 400, { ok: false, error: '请先填写并授权 Gemini API Key 后再拉取模型列表' });
            return true;
          }
          const r = await getJsonHttps(
            `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(resolvedKey)}`,
            {},
            { proxyConfig, timeoutMs: 12000 }
          );
          if (r.statusCode === 401 || r.statusCode === 403) {
            sendJson(res, 400, { ok: false, error: 'Gemini API Key 无效或未授权，无法拉取模型' });
            return true;
          }
          if (r.statusCode < 200 || r.statusCode >= 300) {
            sendJson(res, 502, { ok: false, error: `拉取失败 (HTTP ${r.statusCode})` });
            return true;
          }
          const rawModels = Array.isArray(r.json?.models) ? r.json.models : [];
          const list = rawModels
            .filter((m) => !Array.isArray(m?.supportedGenerationMethods) || m.supportedGenerationMethods.includes('generateContent'))
            .map((m) => String(m?.name || '').replace(/^models\//, '').trim())
            .filter(Boolean);
          sendJson(res, 200, { ok: true, models: Array.from(new Set(list)).sort() });
          return true;
        }

        if (provider === 'openai' || provider === 'openai-compat') {
          const rawBase = String(body.baseUrl || (provider === 'openai' ? secrets.openaiBaseUrl || 'https://api.openai.com/v1' : '')).trim();
          if (!rawBase) {
            sendJson(res, 400, { ok: false, error: '请先填写接口地址（Base URL）' });
            return true;
          }
          let parsedBase;
          try {
            parsedBase = new URL(rawBase);
          } catch {
            sendJson(res, 400, { ok: false, error: 'Base URL 格式不正确' });
            return true;
          }
          if (!['http:', 'https:'].includes(parsedBase.protocol)) {
            sendJson(res, 400, { ok: false, error: 'Base URL 仅支持 http/https 协议' });
            return true;
          }
          const localLoopback = isLoopbackUrl(rawBase);
          if (!resolvedKey && (requireApiKey || !localLoopback)) {
            sendJson(res, 400, { ok: false, error: '未配置 API Key，拒绝拉取未授权接口（仅本机服务可免 Key）' });
            return true;
          }
          const cleanBase = rawBase.replace(/\/+$/, '');
          const modelsUrl = cleanBase.endsWith('/models') ? cleanBase : `${cleanBase}/models`;
          const headers = resolvedKey ? { Authorization: `Bearer ${resolvedKey}` } : {};
          const r = await getJsonHttps(modelsUrl, headers, { proxyConfig, timeoutMs: 12000 });
          if (r.statusCode === 401 || r.statusCode === 403) {
            sendJson(res, 400, { ok: false, error: 'API Key 无效或无权访问该接口' });
            return true;
          }
          if (r.statusCode < 200 || r.statusCode >= 300) {
            sendJson(res, 502, { ok: false, error: `拉取失败 (HTTP ${r.statusCode})` });
            return true;
          }
          const rawArr = Array.isArray(r.json?.data)
            ? r.json.data
            : Array.isArray(r.json?.models)
              ? r.json.models
              : Array.isArray(r.json)
                ? r.json
                : [];
          const list = rawArr
            .map((m) => (typeof m === 'string' ? m : String(m?.id || m?.name || '')).trim())
            .filter(Boolean);
          sendJson(res, 200, { ok: true, models: Array.from(new Set(list)).sort() });
          return true;
        }

        sendJson(res, 400, { ok: false, error: '该接入方式不支持在线拉取模型列表，请手动填写' });
        return true;
      } catch (err) {
        sendJson(res, 502, { ok: false, error: `拉取模型列表失败：${err?.message || String(err)}` });
        return true;
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/shutdown') {
      const humanAuth = typeof authenticateHumanControl === 'function' ? authenticateHumanControl(req, url) : { ok: true };
      if (!humanAuth.ok) {
        sendJson(res, 403, { ok: false, errorCode: humanAuth.errorCode, error: humanAuth.error });
        return true;
      }
      if (typeof isTrustedLocalRequest === 'function' && !isTrustedLocalRequest(req)) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'LOCAL_ONLY_OPERATION',
          error: '仅允许在电脑本机关闭后端服务',
        });
        return true;
      }
      if (isShuttingDown) {
        sendJson(res, 200, { ok: true, alreadyShuttingDown: true, message: 'Shutdown already in progress...' });
        return true;
      }
      isShuttingDown = true;
      sendJson(res, 200, { ok: true, message: 'Shutting down Warroom bridge...' });
      setTimeout(() => {
        void close().then(() => {
          if (exitOnShutdown) process.exit(0);
        });
      }, 120);
      return true;
    }

    return false;
  };
}
