import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export const SERVICE_NAME = 'human-ai-studio';
export const RUNTIME_FILENAME = 'runtime.json';

export function resolveDataDir({ dataDir, workspaceRoot, projectRoot } = {}) {
  const raw =
    (typeof dataDir === 'string' && dataDir.trim()) ||
    (typeof process.env.WARROOM_DATA_DIR === 'string' && process.env.WARROOM_DATA_DIR.trim()) ||
    '';
  if (raw) {
    return path.resolve(raw);
  }
  const base = workspaceRoot ? path.resolve(workspaceRoot) : path.resolve(projectRoot || process.cwd());
  return path.join(base, 'data');
}

export function getRuntimeFilePath(dataDir) {
  return path.join(path.resolve(dataDir), RUNTIME_FILENAME);
}

/**
 * Atomically publish non-sensitive runtime discovery metadata to <dataDir>/runtime.json.
 * Strictly excludes tokens, keys, or secrets.
 */
export function publishRuntimeInfo(dataDir, { version, mode, pid, port, bootId }) {
  const dir = path.resolve(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const target = getRuntimeFilePath(dir);
  const payload = {
    service: SERVICE_NAME,
    version: String(version || ''),
    mode: mode === 'desktop' ? 'desktop' : 'web',
    pid: Number(pid) || process.pid,
    port: Number(port) || 0,
    bootId: String(bootId || ''),
  };
  const tmp = path.join(dir, `.runtime.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
  return { filePath: target, payload };
}

/**
 * Remove <dataDir>/runtime.json only if it still belongs to the same bootId.
 */
export function cleanupRuntimeInfo(dataDir, expectedBootId) {
  if (!dataDir || !expectedBootId) return false;
  const target = getRuntimeFilePath(dataDir);
  try {
    if (!fs.existsSync(target)) return false;
    const raw = fs.readFileSync(target, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.bootId !== expectedBootId) return false;
    fs.unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}

export function readRuntimeInfo(dataDir) {
  const target = getRuntimeFilePath(dataDir);
  try {
    if (!fs.existsSync(target)) return null;
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.service !== SERVICE_NAME) return null;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    if (!parsed.bootId || typeof parsed.bootId !== 'string') return null;
    return {
      service: parsed.service,
      version: String(parsed.version || ''),
      mode: parsed.mode === 'desktop' ? 'desktop' : 'web',
      pid: Number(parsed.pid) || 0,
      port,
      bootId: parsed.bootId,
    };
  } catch {
    return null;
  }
}

export function fetchLoopbackHealth(baseUrl, { timeoutMs = 2500 } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL('/api/health', baseUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const hostname = url.hostname.toLowerCase();
    if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '::1' && hostname !== '[::1]') {
      reject(new Error(`仅允许验证本机回环健康端点，拒绝: ${baseUrl}`));
      return;
    }
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port || 80),
        path: url.pathname,
        method: 'GET',
        timeout: timeoutMs,
        headers: { Accept: 'application/json' },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            const json = raw ? JSON.parse(raw) : {};
            resolve({ statusCode: res.statusCode || 0, data: json });
          } catch {
            resolve({ statusCode: res.statusCode || 0, data: null });
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Health check timed out')));
    req.end();
  });
}

/**
 * Discover and verify the active loopback Warroom bridge URL.
 * Priority: explicit WARROOM_BRIDGE_URL > verified <dataDir>/runtime.json > fallbackUrl (18960).
 */
export async function discoverBridgeEndpoint({
  explicitUrl = '',
  dataDir = '',
  fallbackUrl = 'http://127.0.0.1:18960',
  timeoutMs = 2500,
} = {}) {
  const cleanExplicit = String(explicitUrl || '').trim().replace(/\/+$/, '');
  if (cleanExplicit) {
    return {
      baseUrl: cleanExplicit,
      source: 'explicit',
      bootId: null,
      port: Number(new URL(cleanExplicit).port || 80),
    };
  }

  if (dataDir) {
    const info = readRuntimeInfo(dataDir);
    if (info) {
      const candidateUrl = `http://127.0.0.1:${info.port}`;
      try {
        const health = await fetchLoopbackHealth(candidateUrl, { timeoutMs });
        if (
          health.statusCode === 200 &&
          health.data?.ok === true &&
          health.data?.service === SERVICE_NAME &&
          Number(health.data?.port) === info.port &&
          health.data?.bootId === info.bootId
        ) {
          return {
            baseUrl: candidateUrl,
            source: 'runtime.json',
            bootId: info.bootId,
            port: info.port,
            mode: info.mode,
            version: health.data.version || info.version,
          };
        }
      } catch {
        // Stale runtime.json or backend restarting; fall through safely
      }
    }
  }

  const cleanFallback = String(fallbackUrl || 'http://127.0.0.1:18960').trim().replace(/\/+$/, '');
  return {
    baseUrl: cleanFallback,
    source: 'fallback',
    bootId: null,
    port: Number(new URL(cleanFallback).port || 18960),
  };
}
