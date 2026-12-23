import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { killProcessTree } from './process-killer.mjs';

const VALID_MODES = new Set(['quick', 'named', 'external']);
const VALID_PROTOCOLS = new Set(['http2', 'auto', 'quic']);
const TRY_CLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i;
const REGISTERED_CONN_RE = /Registered tunnel connection/i;
const MAX_LOG_LINES = 30;

function sanitizePublicUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function detectCloudflaredBinary(customPath = '', { env = process.env } = {}) {
  const explicit = [
    String(customPath || '').trim(),
    String(env?.CLOUDFLARED_PATH || '').trim(),
  ].filter(Boolean);

  for (const candidate of explicit) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { found: true, binaryPath: candidate };
      }
    } catch {}
  }

  const exeNames = process.platform === 'win32' ? ['cloudflared.exe', 'cloudflared'] : ['cloudflared', 'cloudflared.exe'];
  const pathDirs = String(env?.PATH || env?.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const exe of exeNames) {
      const full = path.join(dir, exe);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return { found: true, binaryPath: full };
        }
      } catch {}
    }
  }

  const stdCandidates =
    process.platform === 'win32'
      ? [
          env?.ProgramFiles ? path.join(env.ProgramFiles, 'cloudflared', 'cloudflared.exe') : '',
          env?.['ProgramFiles(x86)'] ? path.join(env['ProgramFiles(x86)'], 'cloudflared', 'cloudflared.exe') : '',
        ]
      : ['/usr/local/bin/cloudflared', '/opt/homebrew/bin/cloudflared', '/usr/bin/cloudflared'];

  for (const candidate of stdCandidates.filter(Boolean)) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { found: true, binaryPath: candidate };
      }
    } catch {}
  }
  return { found: false, binaryPath: '' };
}

function defaultLoadConfig(configPath) {
  const base = {
    mode: 'quick',
    protocol: 'http2',
    useProxy: false,
    customPublicUrl: '',
    namedToken: '',
    binaryPath: '',
  };
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        mode: VALID_MODES.has(parsed.mode) ? parsed.mode : 'quick',
        protocol: VALID_PROTOCOLS.has(parsed.protocol) ? parsed.protocol : 'http2',
        useProxy: Boolean(parsed.useProxy),
        customPublicUrl: sanitizePublicUrl(parsed.customPublicUrl),
        namedToken: String(parsed.namedToken || '').trim(),
        binaryPath: String(parsed.binaryPath || '').trim(),
      };
    }
  } catch {}
  return base;
}

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {}
}

function defaultSaveConfig(configPath, config) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, configPath);
        return;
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

export function createTunnelManager(options = {}) {
  const configPath = options.configPath || path.join(process.cwd(), 'data', 'tunnel-config.json');
  const auditLogger = options.auditLogger || null;
  const onStatusChange = typeof options.onStatusChange === 'function' ? options.onStatusChange : () => {};
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const detectBinaryFn =
    typeof options.detectBinaryFn === 'function' ? options.detectBinaryFn : detectCloudflaredBinary;
  const killTreeFn = typeof options.killTreeFn === 'function' ? options.killTreeFn : killProcessTree;

  let config = defaultLoadConfig(configPath);
  let status = 'stopped'; // 'stopped' | 'starting' | 'running' | 'error'
  let publicUrl = '';
  let startedAt = null;
  let lastError = '';
  let logs = [];
  let childProc = null;
  let stoppingExplicitly = false;
  let lifecycleChain = Promise.resolve();
  const runSerialized = (fn) => {
    const next = lifecycleChain.then(fn, fn);
    lifecycleChain = next.catch(() => {});
    return next;
  };

  const redactLine = (line) => {
    let out = String(line || '').replace(/\r/g, '').trim();
    if (config.namedToken) {
      out = out.split(config.namedToken).join('***TOKEN***');
    }
    return out.replace(/eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '***JWT***');
  };

  const pushLog = (line) => {
    const clean = redactLine(line);
    if (!clean) return;
    logs.push(clean);
    if (logs.length > MAX_LOG_LINES) {
      logs = logs.slice(-MAX_LOG_LINES);
    }
  };

  const getStatus = () => {
    const bin = detectBinaryFn(config.binaryPath);
    return {
      status,
      mode: config.mode,
      protocol: config.protocol,
      useProxy: config.useProxy,
      publicUrl,
      customPublicUrl: config.customPublicUrl,
      hasNamedToken: Boolean(config.namedToken),
      binaryFound: bin.found,
      binaryPath: bin.binaryPath,
      pid: childProc?.pid ?? null,
      startedAt,
      lastError,
      logs: [...logs],
    };
  };

  const saveConfig = (patch = {}) => {
    const next = { ...config };
    if (patch.mode !== undefined) {
      if (!VALID_MODES.has(patch.mode)) {
        const err = new Error(`不支持的隧道模式: ${patch.mode}`);
        err.statusCode = 400;
        err.errorCode = 'INVALID_TUNNEL_MODE';
        throw err;
      }
      next.mode = patch.mode;
    }
    if (patch.protocol !== undefined) {
      if (!VALID_PROTOCOLS.has(patch.protocol)) {
        const err = new Error(`不支持的传输协议: ${patch.protocol}`);
        err.statusCode = 400;
        err.errorCode = 'INVALID_TUNNEL_PROTOCOL';
        throw err;
      }
      next.protocol = patch.protocol;
    }
    if (patch.useProxy !== undefined) {
      next.useProxy = Boolean(patch.useProxy);
    }
    if (patch.customPublicUrl !== undefined) {
      const rawUrl = String(patch.customPublicUrl || '').trim();
      if (rawUrl) {
        const cleanUrl = sanitizePublicUrl(rawUrl);
        if (!cleanUrl) {
          const err = new Error('公网 URL 格式无效，请以 https:// 或 http:// 开头');
          err.statusCode = 400;
          err.errorCode = 'INVALID_PUBLIC_URL';
          throw err;
        }
        next.customPublicUrl = cleanUrl;
      } else {
        next.customPublicUrl = '';
      }
    }
    if (patch.clearNamedToken) {
      next.namedToken = '';
    } else if (typeof patch.namedToken === 'string' && patch.namedToken.trim()) {
      next.namedToken = patch.namedToken.trim();
    }
    if (patch.binaryPath !== undefined) {
      next.binaryPath = String(patch.binaryPath || '').trim();
    }

    config = next;
    defaultSaveConfig(configPath, config);
    if (status === 'running' && config.mode === 'external') {
      publicUrl = config.customPublicUrl;
    }
    onStatusChange(getStatus());
    return getStatus();
  };

  const stopInternal = async (reason = 'manual_stop') => {
    const targetProc = childProc;
    childProc = null;
    stoppingExplicitly = true;

    if (targetProc?.pid) {
      try {
        targetProc.kill?.('SIGTERM');
      } catch {}
      await killTreeFn(targetProc.pid);
    }

    status = 'stopped';
    publicUrl = '';
    startedAt = null;
    if (reason === 'manual_stop' || reason === 'remote_access_disabled' || reason === 'server_close') {
      lastError = '';
    }
    auditLogger?.record?.({
      eventType: 'remote_tunnel_stop',
      actorType: 'human',
      actorId: 'boss',
      action: reason,
    });
    onStatusChange(getStatus());
    return getStatus();
  };

  const stop = (reason = 'manual_stop') => runSerialized(() => stopInternal(reason));

  const startInternal = async (opts = {}) => {
    if (
      opts.mode !== undefined ||
      opts.protocol !== undefined ||
      opts.useProxy !== undefined ||
      opts.customPublicUrl !== undefined ||
      opts.namedToken !== undefined ||
      opts.clearNamedToken !== undefined ||
      opts.binaryPath !== undefined
    ) {
      saveConfig(opts);
    }

    if (childProc) {
      await stopInternal('restart');
    }

    lastError = '';
    logs = [];

    if (config.mode === 'external') {
      if (!config.customPublicUrl) {
        const err = new Error('外部隧道模式需要先填写公网地址（如 https://xxx.ts.net）');
        err.statusCode = 400;
        err.errorCode = 'MISSING_PUBLIC_URL';
        throw err;
      }
      status = 'running';
      publicUrl = config.customPublicUrl;
      startedAt = new Date().toISOString();
      pushLog(`External tunnel active: ${publicUrl}`);
      auditLogger?.record?.({
        eventType: 'remote_tunnel_start',
        actorType: 'human',
        actorId: 'boss',
        action: `external:${publicUrl}`,
      });
      onStatusChange(getStatus());
      return getStatus();
    }

    const bin = detectBinaryFn(config.binaryPath);
    if (!bin.found) {
      status = 'error';
      lastError = '未检测到 cloudflared.exe，请先安装或填写二进制路径';
      onStatusChange(getStatus());
      const err = new Error(lastError);
      err.statusCode = 400;
      err.errorCode = 'CLOUDFLARED_NOT_FOUND';
      throw err;
    }

    if (config.mode === 'named' && !config.namedToken) {
      status = 'error';
      lastError = '固定域名模式需要提供 Cloudflare Tunnel Token';
      onStatusChange(getStatus());
      const err = new Error(lastError);
      err.statusCode = 400;
      err.errorCode = 'MISSING_TUNNEL_TOKEN';
      throw err;
    }

    const port = Number(opts.port) || 18960;
    const args = ['tunnel', '--no-autoupdate'];
    if (config.protocol !== 'auto') {
      args.push('--protocol', config.protocol);
    }

    const env = { ...process.env };
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.ALL_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
    delete env.all_proxy;
    delete env.TUNNEL_TOKEN;

    const proxyUrl = String(opts.proxyUrl || '').trim();
    if (config.useProxy && proxyUrl) {
      env.HTTP_PROXY = proxyUrl;
      env.HTTPS_PROXY = proxyUrl;
      env.ALL_PROXY = proxyUrl;
      env.NO_PROXY = '127.0.0.1,localhost,::1';
      env.no_proxy = '127.0.0.1,localhost,::1';
    }

    if (config.mode === 'named') {
      env.TUNNEL_TOKEN = config.namedToken;
      args.push('run');
    } else {
      args.push('--url', `http://127.0.0.1:${port}`);
    }

    stoppingExplicitly = false;
    status = 'starting';
    publicUrl = config.mode === 'named' ? config.customPublicUrl : '';
    startedAt = new Date().toISOString();

    const proc = spawnImpl(bin.binaryPath, args, {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    childProc = proc;

    const makeStreamHandler = () => {
      let lineBuf = '';
      return (chunk) => {
        lineBuf += String(chunk || '');
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          pushLog(trimmed);
          if (config.mode === 'quick') {
            const match = TRY_CLOUDFLARE_RE.exec(trimmed);
            if (match && publicUrl !== match[0]) {
              publicUrl = match[0];
              status = 'running';
              lastError = '';
              onStatusChange(getStatus());
            }
          } else if (config.mode === 'named' && REGISTERED_CONN_RE.test(trimmed)) {
            if (status !== 'running') {
              status = 'running';
              lastError = '';
              onStatusChange(getStatus());
            }
          }
        }
      };
    };

    proc.stdout?.on('data', makeStreamHandler());
    proc.stderr?.on('data', makeStreamHandler());
    proc.on('error', (err) => {
      if (childProc !== proc) return;
      childProc = null;
      status = 'error';
      lastError = err?.message || String(err);
      pushLog(`Process error: ${lastError}`);
      onStatusChange(getStatus());
    });
    proc.on('exit', (code, signal) => {
      if (childProc !== proc) return;
      childProc = null;
      if (!stoppingExplicitly) {
        status = 'error';
        lastError = `cloudflared 意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
        publicUrl = '';
        startedAt = null;
        onStatusChange(getStatus());
      }
    });

    auditLogger?.record?.({
      eventType: 'remote_tunnel_start',
      actorType: 'human',
      actorId: 'boss',
      action: `${config.mode}:${config.protocol}`,
      details: { useProxy: config.useProxy },
    });
    onStatusChange(getStatus());
    return getStatus();
  };

  const start = (opts = {}) => runSerialized(() => startInternal(opts));

  const dispose = async () => {
    await stop('server_close');
  };

  return {
    getStatus,
    saveConfig,
    start,
    stop,
    dispose,
  };
}
