import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeAvatarUrl, validateCustomBaseUrl } from '../config/index.mjs';
import { writeJsonAtomicSync } from '../core/io-lock.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

export const DEFAULT_ROSTER_PATH = path.join(PROJECT_ROOT, 'data', 'roster.json');
export const RESERVED_AGENT_IDS = Object.freeze(new Set(['all', 'boss']));
export const ROSTER_DRIVERS = Object.freeze([
  'antigravity',
  'codex',
  'deepseek',
  'demo',
  'openai-compat',
  'generic-cli',
  'failover',
]);
export const VALID_GRANT_LEVELS = Object.freeze(['L0', 'L1', 'L2', 'L3']);
export const BROADCAST_ALIASES = Object.freeze({
  all: 'all',
  全体成员: 'all',
  所有人: 'all',
  全体: 'all',
});

const AGENT_ID_RE = /^[a-z][a-z0-9_-]{1,23}$/;
const SECRET_KEY_RE = /^(api_?key|.*_?apikey|secret|token|password|passwd|authorization|cookie|credential|private_?key)$/i;
const SHELL_META_RE = /[;&|`$\r\n]/;
const PLACEHOLDER_KEY_RE = /^(YOUR_|PLACEHOLDER|DUMMY|REDACTED|EXAMPLE)/i;

function isConfiguredApiKey(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  return !PLACEHOLDER_KEY_RE.test(trimmed);
}

const DEFAULT_MAX_LEVEL_BY_DRIVER = Object.freeze({
  antigravity: 'L3',
  failover: 'L3',
  codex: 'L2',
  deepseek: 'L2',
  demo: 'L0',
  'openai-compat': 'L1',
  'generic-cli': 'L1',
});

function nowIso() {
  return new Date().toISOString();
}

function makeError(message, errorCode, statusCode = 400) {
  const err = new Error(message);
  err.errorCode = errorCode;
  err.statusCode = statusCode;
  return err;
}

function assertNoSecretKeys(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return;
  if (Array.isArray(obj)) {
    for (const item of obj) assertNoSecretKeys(item, depth + 1);
    return;
  }
  for (const key of Object.keys(obj)) {
    if (SECRET_KEY_RE.test(key)) {
      throw makeError(
        `安全拦截：roster.json 禁止写入密钥字段 (${key})，请统一存放在 data/secrets.local.json`,
        'SECRETS_FORBIDDEN_IN_ROSTER',
        400
      );
    }
    assertNoSecretKeys(obj[key], depth + 1);
  }
}

/**
 * Validate and normalize a single unified roster member record.
 */
export function validateRosterMember(raw, { selfPort = 18960 } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeError('成员配置必须是 JSON 对象', 'INVALID_ROSTER_MEMBER', 400);
  }
  assertNoSecretKeys(raw);

  const id = String(raw.id || '').trim().toLowerCase();
  if (RESERVED_AGENT_IDS.has(id)) {
    throw makeError(`禁止使用保留字作为成员 ID: ${id}`, 'RESERVED_AGENT_ID', 400);
  }
  if (!AGENT_ID_RE.test(id)) {
    throw makeError('成员 ID 需为 2~24 位小写字母/数字/下划线/短横线，且以字母开头', 'INVALID_AGENT_ID', 400);
  }

  const driver = String(raw.driver || raw.type || '').trim().toLowerCase();
  if (!ROSTER_DRIVERS.includes(driver)) {
    throw makeError(`不支持的驱动类型: ${driver}（可选: ${ROSTER_DRIVERS.join(' / ')}）`, 'INVALID_DRIVER', 400);
  }

  const defaultMax = DEFAULT_MAX_LEVEL_BY_DRIVER[driver] || 'L1';
  const requestedMax = String(raw.maxGrantLevel || defaultMax).trim().toUpperCase();
  if (!VALID_GRANT_LEVELS.includes(requestedMax)) {
    throw makeError(`无效的 maxGrantLevel: ${requestedMax}（可选: L0 | L1 | L2 | L3）`, 'INVALID_MAX_GRANT_LEVEL', 400);
  }
  const rawMax = driver === 'demo' ? 'L0' : requestedMax;

  const displayName = String(raw.displayName || id).trim().slice(0, 48) || id;
  const emoji = String(raw.emoji || '').trim().slice(0, 8);
  const role = String(raw.role || '协作顾问').trim().slice(0, 120);
  const persona = String(raw.persona || '').trim().slice(0, 4000);
  const model = String(raw.model || '').trim().slice(0, 120);
  const avatarUrl = sanitizeAvatarUrl(raw.avatarUrl || '');
  const enabled = raw.enabled !== false;
  const autoJoinAutonomous = raw.autoJoinAutonomous !== false;
  const autoReadInWorkMode = Boolean(raw.autoReadInWorkMode);

  const aliasesRaw = Array.isArray(raw.aliases)
    ? raw.aliases
    : typeof raw.aliases === 'string'
      ? raw.aliases.split(/[,，\s]+/)
      : [];
  const aliases = Array.from(
    new Set(
      aliasesRaw
        .map((x) => String(x || '').trim())
        .filter((x) => x && !RESERVED_AGENT_IDS.has(x.toLowerCase()) && x.toLowerCase() !== id)
    )
  ).slice(0, 12);

  let baseUrl = '';
  if (driver === 'openai-compat') {
    baseUrl = validateCustomBaseUrl(raw.baseUrl || '', { selfPort });
  } else if (raw.baseUrl) {
    baseUrl = String(raw.baseUrl).trim().slice(0, 300);
  }

  let command = '';
  let args = [];
  if (driver === 'generic-cli') {
    command = String(raw.command || '').trim();
    if (!command || SHELL_META_RE.test(command)) {
      throw makeError('generic-cli 驱动必须提供不含 shell 元字符的 command', 'INVALID_CLI_COMMAND', 400);
    }
  } else if (raw.command) {
    command = String(raw.command).trim();
  }
  const rawArgs = Array.isArray(raw.args)
    ? raw.args
    : Array.isArray(raw.argsTemplate)
      ? raw.argsTemplate
      : [];
  args = rawArgs.map((a) => String(a ?? '')).slice(0, 64);

  let failover = null;
  if (driver === 'failover' || (raw.failover && typeof raw.failover === 'object')) {
    const primary = String(raw.failover?.primary || 'antigravity').trim().toLowerCase();
    const orderRaw =
      Array.isArray(raw.failover?.fallbackOrder) && raw.failover.fallbackOrder.length > 0
        ? raw.failover.fallbackOrder
        : ['codex', 'deepseek', 'openai-compat'];
    const fallbackOrder = Array.from(
      new Set(orderRaw.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean))
    );
    failover = { primary, fallbackOrder };
  }

  return {
    id,
    displayName,
    emoji,
    role,
    persona,
    aliases,
    driver,
    model,
    ...(baseUrl ? { baseUrl } : {}),
    ...(driver === 'openai-compat' && raw.requireApiKey !== undefined
      ? { requireApiKey: Boolean(raw.requireApiKey) }
      : {}),
    ...(command ? { command } : {}),
    ...(args.length > 0 ? { args } : {}),
    maxGrantLevel: rawMax,
    enabled,
    autoJoinAutonomous,
    autoReadInWorkMode,
    avatarUrl,
    ...(failover ? { failover } : {}),
  };
}

function buildEmptyRoster() {
  return { version: 1, updatedAt: nowIso(), members: [] };
}

/**
 * Data-driven Unified Roster service backed by data/roster.json (never stores API keys).
 */
export function createRosterService({ filePath = DEFAULT_ROSTER_PATH } = {}) {
  let lkgRoster = { version: 1, updatedAt: null, members: [] };
  let lastMtimeMs = -1;

  const persist = (roster) => {
    const next = {
      version: 1,
      updatedAt: nowIso(),
      members: Array.isArray(roster.members) ? roster.members : [],
    };
    writeJsonAtomicSync(filePath, next);
    lkgRoster = structuredClone(next);
    try {
      lastMtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {}
    return structuredClone(next);
  };

  const loadRoster = () => {
    if (!fs.existsSync(filePath)) {
      return structuredClone(lkgRoster);
    }
    let mtimeMs = -1;
    try {
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      return structuredClone(lkgRoster);
    }
    if (mtimeMs === lastMtimeMs) {
      return structuredClone(lkgRoster);
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const rawMembers = Array.isArray(parsed?.members) ? parsed.members : Array.isArray(parsed) ? parsed : null;
      if (!rawMembers) throw new Error('Invalid roster format');
      const members = [];
      const seen = new Set();
      for (const m of rawMembers) {
        const clean = validateRosterMember(m);
        if (!seen.has(clean.id)) {
          seen.add(clean.id);
          members.push(clean);
        }
      }
      lkgRoster = {
        version: 1,
        updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : nowIso(),
        members,
      };
      lastMtimeMs = mtimeMs;
      return structuredClone(lkgRoster);
    } catch {
      try {
        if (fs.existsSync(filePath)) {
          fs.renameSync(filePath, `${filePath}.corrupt.${Date.now()}`);
        }
        persist(lkgRoster);
      } catch {}
      return structuredClone(lkgRoster);
    }
  };

  const migrateFromLegacyIfNeeded = ({
    profiles = null,
    customAgents = [],
    secrets = {},
    runners = {},
    legacyExists = false,
    selfPort = 18960,
  } = {}) => {
    if (fs.existsSync(filePath)) {
      return { migrated: false, roster: loadRoster() };
    }

    const hasLegacy =
      Boolean(legacyExists) ||
      Boolean(profiles && typeof profiles === 'object' && Object.keys(profiles).some((k) => !RESERVED_AGENT_IDS.has(k))) ||
      (Array.isArray(customAgents) && customAgents.length > 0) ||
      isConfiguredApiKey(secrets?.deepseekApiKey);

    if (!hasLegacy) {
      const empty = persist(buildEmptyRoster());
      return { migrated: true, roster: empty };
    }

    const members = [];
    const seen = new Set();
    const pushIfValid = (raw) => {
      try {
        const clean = validateRosterMember(raw, { selfPort });
        if (!seen.has(clean.id)) {
          seen.add(clean.id);
          members.push(clean);
        }
      } catch {}
    };

    const hakimiProf = profiles?.hakimi || {};
    pushIfValid({
      id: 'hakimi',
      displayName: hakimiProf.displayName || '哈基米 (Antigravity)',
      emoji: hakimiProf.emoji || '🐱',
      role: hakimiProf.role || '全栈主控 / 架构与实现',
      persona: hakimiProf.persona || '',
      aliases: ['哈基米', '猫猫', 'antigravity'],
      driver: 'failover',
      model: 'antigravity-mcp',
      maxGrantLevel: 'L3',
      enabled: true,
      autoJoinAutonomous: true,
      avatarUrl: hakimiProf.avatarUrl || '',
      failover: { primary: 'antigravity', fallbackOrder: ['codex', 'deepseek', 'openai-compat'] },
    });

    const codexProf = profiles?.codex || {};
    pushIfValid({
      id: 'codex',
      displayName: codexProf.displayName || 'Codex++',
      emoji: codexProf.emoji || '🤖',
      role: codexProf.role || '硬核编码 / 补丁重构与单测',
      persona: codexProf.persona || '',
      aliases: [],
      driver: 'codex',
      model: 'gpt-6-luna',
      maxGrantLevel: 'L2',
      enabled: true,
      autoJoinAutonomous: true,
      avatarUrl: codexProf.avatarUrl || '',
    });

    const dafeiyuProf = profiles?.dafeiyu || {};
    pushIfValid({
      id: 'dafeiyu',
      displayName: dafeiyuProf.displayName || '大肥鱼 (DSH)',
      emoji: dafeiyuProf.emoji || '🐟',
      role: dafeiyuProf.role || '深度推理 / 摸底审查与锐评',
      persona: dafeiyuProf.persona || '',
      aliases: ['大肥鱼'],
      driver: 'deepseek',
      model: secrets?.deepseekModel || 'deepseek-chat',
      maxGrantLevel: 'L2',
      enabled: Boolean(secrets?.deepseekApiKey || runners?.dafeiyu?.enabled || profiles?.dafeiyu),
      autoJoinAutonomous: true,
      avatarUrl: dafeiyuProf.avatarUrl || '',
    });

    for (const custom of Array.isArray(customAgents) ? customAgents : []) {
      const stripped = { ...custom };
      delete stripped.apiKey;
      delete stripped.clearApiKey;
      delete stripped.hasApiKey;
      pushIfValid({
        ...stripped,
        driver: stripped.driver || stripped.type || 'openai-compat',
        args: stripped.args || stripped.argsTemplate || [],
      });
    }

    const saved = persist({ version: 1, members });
    return { migrated: true, roster: saved };
  };

  const listMembers = ({ includeDisabled = true } = {}) => {
    const r = loadRoster();
    return includeDisabled ? r.members : r.members.filter((m) => m.enabled !== false);
  };

  const getMember = (id) => {
    const key = String(id || '').trim().toLowerCase();
    return loadRoster().members.find((m) => m.id === key) || null;
  };

  const saveMember = (member, { createOnly = false, selfPort = 18960 } = {}) => {
    const clean = validateRosterMember(member, { selfPort });
    const roster = loadRoster();
    const idx = roster.members.findIndex((m) => m.id === clean.id);
    if (createOnly && idx >= 0) {
      throw makeError(`成员 ${clean.id} 已存在`, 'MEMBER_EXISTS', 409);
    }
    const nextMembers = [...roster.members];
    if (idx >= 0) nextMembers[idx] = clean;
    else nextMembers.push(clean);
    persist({ members: nextMembers });
    return structuredClone(clean);
  };

  const updateMember = (id, patch, { selfPort = 18960 } = {}) => {
    const key = String(id || '').trim().toLowerCase();
    if (RESERVED_AGENT_IDS.has(key)) {
      throw makeError(`禁止修改保留字成员: ${key}`, 'RESERVED_AGENT_ID', 400);
    }
    assertNoSecretKeys(patch);
    const roster = loadRoster();
    const idx = roster.members.findIndex((m) => m.id === key);
    if (idx < 0) {
      throw makeError(`成员 ${key} 不存在`, 'MEMBER_NOT_FOUND', 404);
    }
    const merged = { ...roster.members[idx], ...patch, id: key };
    const clean = validateRosterMember(merged, { selfPort });
    const nextMembers = [...roster.members];
    nextMembers[idx] = clean;
    persist({ members: nextMembers });
    return structuredClone(clean);
  };

  const deleteMember = (id) => {
    const key = String(id || '').trim().toLowerCase();
    const roster = loadRoster();
    const idx = roster.members.findIndex((m) => m.id === key);
    if (idx < 0) {
      throw makeError(`成员 ${key} 不存在`, 'MEMBER_NOT_FOUND', 404);
    }
    const [deleted] = roster.members.splice(idx, 1);
    persist({ members: roster.members });
    return { ok: true, id: key, deleted: structuredClone(deleted) };
  };

  const getCallableIds = () =>
    loadRoster()
      .members.filter((m) => m.enabled !== false)
      .map((m) => m.id);

  const getMentionAliases = () => {
    const out = { ...BROADCAST_ALIASES };
    for (const m of loadRoster().members) {
      if (m.enabled === false) continue;
      for (const alias of m.aliases || []) {
        const clean = String(alias || '').trim();
        if (clean && !RESERVED_AGENT_IDS.has(clean.toLowerCase())) {
          out[clean] = m.id;
          out[clean.toLowerCase()] = m.id;
        }
      }
      const cleanName = String(m.displayName || '')
        .replace(/^[^\p{L}\p{N}_-]+/u, '')
        .trim();
      if (cleanName && !cleanName.includes(' ') && !RESERVED_AGENT_IDS.has(cleanName.toLowerCase())) {
        out[cleanName] = m.id;
        out[cleanName.toLowerCase()] = m.id;
      }
    }
    return out;
  };

  const getPublicRoster = ({ hasKeyFn = null } = {}) =>
    loadRoster().members.map((m) => ({
      id: m.id,
      displayName: m.displayName,
      emoji: m.emoji,
      role: m.role,
      persona: m.persona,
      aliases: m.aliases,
      driver: m.driver,
      model: m.model,
      ...(m.baseUrl ? { baseUrl: m.baseUrl } : {}),
      ...(m.command ? { command: m.command } : {}),
      ...(m.args ? { args: m.args } : {}),
      maxGrantLevel: m.maxGrantLevel,
      enabled: m.enabled,
      autoJoinAutonomous: m.autoJoinAutonomous,
      autoReadInWorkMode: m.autoReadInWorkMode,
      avatarUrl: m.avatarUrl,
      ...(m.failover ? { failover: m.failover } : {}),
      ...(typeof hasKeyFn === 'function' ? { hasApiKey: Boolean(hasKeyFn(m.id)) } : {}),
    }));

  loadRoster();

  return {
    filePath,
    loadRoster,
    migrateFromLegacyIfNeeded,
    listMembers,
    getMember,
    saveMember,
    updateMember,
    deleteMember,
    getCallableIds,
    getMentionAliases,
    getPublicRoster,
  };
}
