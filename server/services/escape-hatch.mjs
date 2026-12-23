import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

export const DEFAULT_ESCAPE_HATCH_PATH = path.join(PROJECT_ROOT, 'data', 'escape-hatch.json');
export const VALID_ESCAPE_MODES = Object.freeze(['auto', 'force-fallback', 'pinned']);
export const DEFAULT_FALLBACK_ORDER = Object.freeze(['codex', 'deepseek', 'openai-compat']);

const VALID_PROVIDER_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const FORBIDDEN_SECRET_KEY_RE = /^(api_?key|.*_?apikey|secret|token|password|passwd|authorization|cookie|credential|private_?key)$/i;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function nowIso() {
  return new Date().toISOString();
}

function sleepSyncMs(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {}
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt === 5) throw err;
        sleepSyncMs(12 * (attempt + 1));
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

function buildDefaultConfig() {
  return {
    mode: 'auto',
    pinnedProvider: '',
    fallbackOrder: [...DEFAULT_FALLBACK_ORDER],
    cooldownMs: 60000,
    updatedAt: nowIso(),
  };
}

function assertNoSecretKeys(obj) {
  if (!obj || typeof obj !== 'object') return;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SECRET_KEY_RE.test(key)) {
      const err = new Error(`安全拦截：escape-hatch.json 禁止写入密钥字段 (${key})，请统一存放在 data/secrets.local.json`);
      err.errorCode = 'SECRETS_FORBIDDEN_IN_ESCAPE_HATCH';
      err.statusCode = 400;
      throw err;
    }
  }
}

function validateAndNormalizeConfig(raw, fallbackCfg = buildDefaultConfig()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    const err = new Error('escape-hatch 配置必须是 JSON 对象');
    err.errorCode = 'INVALID_ESCAPE_HATCH_CONFIG';
    err.statusCode = 400;
    throw err;
  }
  assertNoSecretKeys(raw);

  const rawMode = raw.mode !== undefined ? String(raw.mode || '').trim().toLowerCase() : fallbackCfg.mode;
  let mode = rawMode;
  let pinnedProvider =
    raw.pinnedProvider !== undefined ? String(raw.pinnedProvider || '').trim().toLowerCase() : fallbackCfg.pinnedProvider;

  if (rawMode.startsWith('pinned:')) {
    mode = 'pinned';
    pinnedProvider = rawMode.slice('pinned:'.length).trim().toLowerCase();
  }
  if (!VALID_ESCAPE_MODES.includes(mode)) {
    const err = new Error(`无效的 escape-hatch 模式: ${rawMode}（仅支持 auto | force-fallback | pinned | pinned:<provider>）`);
    err.errorCode = 'INVALID_ESCAPE_HATCH_MODE';
    err.statusCode = 400;
    throw err;
  }
  if (mode === 'pinned') {
    if (!pinnedProvider || !VALID_PROVIDER_RE.test(pinnedProvider)) {
      const err = new Error('pinned 模式必须指定合法的 pinnedProvider（如 codex / deepseek / openai-compat / antigravity）');
      err.errorCode = 'INVALID_PINNED_PROVIDER';
      err.statusCode = 400;
      throw err;
    }
  } else if (pinnedProvider && !VALID_PROVIDER_RE.test(pinnedProvider)) {
    const err = new Error(`非法的 pinnedProvider: ${pinnedProvider}`);
    err.errorCode = 'INVALID_PINNED_PROVIDER';
    err.statusCode = 400;
    throw err;
  }

  let fallbackOrder = fallbackCfg.fallbackOrder;
  if (raw.fallbackOrder !== undefined) {
    if (!Array.isArray(raw.fallbackOrder) || raw.fallbackOrder.length === 0) {
      const err = new Error('fallbackOrder 必须为非空数组');
      err.errorCode = 'INVALID_FALLBACK_ORDER';
      err.statusCode = 400;
      throw err;
    }
    const cleaned = [];
    for (const item of raw.fallbackOrder) {
      const p = String(item || '').trim().toLowerCase();
      if (!VALID_PROVIDER_RE.test(p)) {
        const err = new Error(`fallbackOrder 包含非法 provider ID: ${item}`);
        err.errorCode = 'INVALID_FALLBACK_ORDER';
        err.statusCode = 400;
        throw err;
      }
      if (!cleaned.includes(p)) cleaned.push(p);
    }
    fallbackOrder = cleaned;
  }

  let cooldownMs = fallbackCfg.cooldownMs;
  if (raw.cooldownMs !== undefined) {
    const num = Number(raw.cooldownMs);
    if (!Number.isFinite(num) || num < 0 || num > 3600000) {
      const err = new Error('cooldownMs 必须是 0~3600000 之间的有限数字');
      err.errorCode = 'INVALID_COOLDOWN_MS';
      err.statusCode = 400;
      throw err;
    }
    cooldownMs = Math.floor(num);
  }

  return {
    mode,
    pinnedProvider: mode === 'pinned' ? pinnedProvider : '',
    fallbackOrder: [...fallbackOrder],
    cooldownMs,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : nowIso(),
  };
}

/**
 * Persistent escape-hatch routing policy manager with atomic writes and mtime hot-reload.
 * Never stores API keys or secrets.
 */
export function createEscapeHatchService({ filePath = DEFAULT_ESCAPE_HATCH_PATH } = {}) {
  let lkgConfig = buildDefaultConfig();
  let lastMtimeMs = -1;

  const ensureLoaded = () => {
    if (!fs.existsSync(filePath)) {
      const initial = buildDefaultConfig();
      writeJsonAtomic(filePath, initial);
      lkgConfig = initial;
      try {
        lastMtimeMs = fs.statSync(filePath).mtimeMs;
      } catch {}
      return;
    }
    let mtimeMs = -1;
    try {
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      return;
    }
    if (mtimeMs === lastMtimeMs) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      lkgConfig = validateAndNormalizeConfig(parsed, lkgConfig);
      lastMtimeMs = mtimeMs;
    } catch {
      // Preserve LKG snapshot and back up corrupted file without silently erasing config
      try {
        if (fs.existsSync(filePath)) {
          fs.renameSync(filePath, `${filePath}.corrupt.${Date.now()}`);
        }
        writeJsonAtomic(filePath, lkgConfig);
        lastMtimeMs = fs.statSync(filePath).mtimeMs;
      } catch {}
    }
  };

  ensureLoaded();

  const getConfig = () => {
    ensureLoaded();
    return structuredClone(lkgConfig);
  };

  const updateConfig = (patch = {}) => {
    ensureLoaded();
    assertNoSecretKeys(patch);
    const next = validateAndNormalizeConfig(
      {
        ...lkgConfig,
        ...patch,
        updatedAt: nowIso(),
      },
      lkgConfig
    );
    writeJsonAtomic(filePath, next);
    lkgConfig = next;
    try {
      lastMtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {}
    return structuredClone(lkgConfig);
  };

  const resetToDefault = () => {
    const next = buildDefaultConfig();
    writeJsonAtomic(filePath, next);
    lkgConfig = next;
    try {
      lastMtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {}
    return structuredClone(lkgConfig);
  };

  const getSummary = (adapter = null) => {
    const cfg = getConfig();
    const routing = typeof adapter?.getRoutingStatus === 'function' ? adapter.getRoutingStatus() : null;
    return {
      mode: cfg.mode,
      pinnedProvider: cfg.pinnedProvider || null,
      fallbackOrder: cfg.fallbackOrder,
      cooldownMs: cfg.cooldownMs,
      activeProvider: routing?.activeProvider || null,
      fallbackActive: Boolean(routing?.fallbackActive),
      inCooldown: Boolean(routing?.inCooldown),
      cooldownRemainingMs: routing?.cooldownRemainingMs || 0,
      lastPrimaryError: routing?.lastPrimaryError || null,
      availableProviders: routing?.availableProviders || [],
      updatedAt: cfg.updatedAt,
    };
  };

  return {
    filePath,
    getConfig,
    updateConfig,
    resetToDefault,
    getSummary,
  };
}
