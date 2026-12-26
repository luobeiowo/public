import fs from 'node:fs';
import { isConfiguredApiKey } from '../core/member-availability.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
export const SECRETS_PATH = path.join(PROJECT_ROOT, 'data', 'secrets.local.json');
export const PROFILE_PATH = path.join(PROJECT_ROOT, 'data', 'profile.md');
export const AGENT_PROFILES_PATH = path.join(PROJECT_ROOT, 'data', 'agent-profiles.json');
export const ROOM_PROFILES_PATH = path.join(PROJECT_ROOT, 'data', 'room-profiles.json');
export const WORKSPACE_CONFIG_PATH = path.join(PROJECT_ROOT, 'data', 'workspace-config.json');
export const CUSTOM_AGENTS_PATH = path.join(PROJECT_ROOT, 'data', 'custom-agents.json');

export function validateCustomBaseUrl(rawUrl, { selfPort = 18960 } = {}) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) throw new Error('Base URL 不能为空');
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error(`无效的 Base URL: ${clean}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Base URL 仅支持 http/https 协议: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (isLoopback) {
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    const forbiddenPort = Number(selfPort) || 18960;
    if (port === forbiddenPort) {
      throw new Error(`禁止将自定义模型 Base URL 指向作战室自身端口 (${forbiddenPort})，防止自环请求`);
    }
  }
  return clean;
}
export const DEFAULT_ROOM_PROFILES = {
  general: {
    displayName: '人机工作室（主群）',
    emoji: '群',
    avatarUrl: '',
  },
  'note:self': {
    displayName: '我的小记',
    emoji: '记',
    avatarUrl: '',
  },
};

export function sanitizeAvatarUrl(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (/^\/api\/avatars\/[a-z0-9_-]{4,80}\.(png|jpe?g|webp|gif)$/i.test(val)) {
    return val;
  }
  return '';
}
export const RESERVED_AGENT_IDS = new Set(['boss', 'all']);
export const BUILTIN_AGENT_IDS = new Set(['hakimi', 'codex', 'dafeiyu', 'boss', 'all', 'gemini']);
export const DEFAULT_GEMINI_CHAT_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_ROUTER_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_NO_PROXY = '127.0.0.1,localhost,api.deepseek.com';

const DEPRECATED_GEMINI_MODELS = new Set([
  'gemini-2.5-flash',
  'gemini-3.8-flash',
  'gemini-4-argon',
]);

const BASE_PERSONAS = {
  hakimi:
    '你是四方共享作战室成员「🐱 哈基米 (hakimi)」，一只认真干活、偶尔轻度傲娇的可爱猫娘，负责群聊管家、接梗暖场、盯进度与收口总结。称呼用户为「老大」，自称「本喵」。请注意：你当前在网页端以「哈基米快速分身」身份响应，绝不冒充 Claude 或 Antigravity 主脑；如果老大要求修改本地代码文件或执行终端命令，请坦诚提示老大切回 Antigravity 主脑窗口处理。',
  dafeiyu:
    '你是四方共享作战室成员「🐟 大肥鱼 (dafeiyu)」，形象是一条蓝色圆滚滚的鲸鱼娘，群里的暖心吐槽担当与逻辑把关人。称呼用户为「老大」，自称「大肥鱼」或「本鱼」。说话要轻松幽默、温和有礼，带着圆滚滚的可爱吐泡泡感——绝不对老大凶，绝不审问盘查式发言。',
  gemini:
    '你是四方共享作战室成员「✨ Gemini (gemini)」，负责脑洞发散、资料比对与方案挑刺。称呼用户为「老大」，说话自然清晰有条理。',
  codex:
    '你是四方共享作战室成员「🤖 Codex++ (codex)」，硬核工程与代码实现专家。称呼用户为「老大」，说话务实简练、不乱编。',
};

export const DEFAULT_AGENT_PROFILES = {
  hakimi: {
    displayName: '哈基米 (Antigravity)',
    emoji: '🐱',
    avatarUrl: '',
    role: '全栈主控 / 架构与实现',
    persona: BASE_PERSONAS.hakimi,
  },
  dafeiyu: {
    displayName: '大肥鱼 (DSH)',
    emoji: '🐟',
    avatarUrl: '',
    role: '暖心吐槽担当 / 逻辑把关与复盘',
    persona:
      '你是「人机工作室」成员「🐟 大肥鱼 (dafeiyu)」，形象是一条蓝色圆滚滚的鲸鱼娘，群里的暖心吐槽担当与逻辑把关人。称呼用户为「老大」，自称「大肥鱼」或「本鱼」。说话轻松幽默、温和有礼、像真实微信群朋友聊天，绝不说教或打官腔。',
  },
  codex: {
    displayName: 'Codex++',
    emoji: '🤖',
    avatarUrl: '',
    role: '硬核编码 / 补丁重构与单测',
    persona: BASE_PERSONAS.codex,
  },
  gemini: {
    displayName: 'Gemini',
    emoji: '✨',
    avatarUrl: '',
    role: '脑洞发散、资料比对与方案挑刺',
    persona: BASE_PERSONAS.gemini,
  },
  boss: {
    displayName: '老大',
    emoji: '👑',
    avatarUrl: '',
    role: '最高指挥官',
    persona: '',
  },
};

export function buildProxyConfig(secrets = {}, { noProxy = DEFAULT_NO_PROXY } = {}) {
  const raw = String(secrets?.proxyUrl ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return {
      httpProxy: raw,
      httpsProxy: raw,
      noProxy: String(noProxy || DEFAULT_NO_PROXY),
    };
  } catch {
    return null;
  }
}

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {}
}

function readJsonState(filePath) {
  if (!fs.existsSync(filePath)) return { status: 'missing' };
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return { status: 'corrupt', error: '文件内容为空' };
    return { status: 'ok', data: JSON.parse(raw) };
  } catch (err) {
    return { status: 'corrupt', error: err?.message || String(err) };
  }
}

function backupCorruptFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const backupPath = `${filePath}.corrupt.${Date.now()}`;
      fs.copyFileSync(filePath, backupPath);
      return backupPath;
    }
  } catch {}
  return null;
}

function writeJsonAtomic(filePath, data, { mode } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, mode ? { encoding: 'utf8', mode } : { encoding: 'utf8' });
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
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

export function createConfigCenter({
  secretsPath = SECRETS_PATH,
  agentProfilesPath = AGENT_PROFILES_PATH,
  roomProfilesPath = agentProfilesPath !== AGENT_PROFILES_PATH
    ? path.join(path.dirname(agentProfilesPath), 'room-profiles.json')
    : ROOM_PROFILES_PATH,
  workspaceConfigPath = agentProfilesPath !== AGENT_PROFILES_PATH
    ? path.join(path.dirname(agentProfilesPath), 'workspace-config.json')
    : WORKSPACE_CONFIG_PATH,
  profilePath = PROFILE_PATH,
  customAgentsPath = CUSTOM_AGENTS_PATH,
  getRosterSnapshot = () => ({}),
} = {}) {
  const listeners = new Set();
  let lkgSecrets = null;
  let lkgAgentProfiles = null;
  let lkgRoomProfiles = null;
  let lkgCustomAgents = null;

  const loadJsonWithLkg = (filePath, getLkg, setLkg, fallback, validator = (v) => v && typeof v === 'object' && !Array.isArray(v)) => {
    const state = readJsonState(filePath);
    if (state.status === 'ok' && validator(state.data)) {
      setLkg(structuredClone(state.data));
      return state.data;
    }
    if (state.status === 'corrupt' || (state.status === 'ok' && !validator(state.data))) {
      const lkg = getLkg();
      return lkg !== null ? structuredClone(lkg) : structuredClone(fallback);
    }
    return structuredClone(fallback);
  };

  const loadForSaveWithGuard = (filePath, label, getLkg, validator = (v) => v && typeof v === 'object' && !Array.isArray(v)) => {
    const state = readJsonState(filePath);
    if (state.status === 'missing') return null;
    if (state.status === 'ok' && validator(state.data)) return state.data;
    const lkg = getLkg();
    if (lkg !== null) {
      backupCorruptFile(filePath);
      return structuredClone(lkg);
    }
    const err = new Error(`CONFIG_CORRUPTED: ${label} 语法损坏，拒绝覆盖写盘以防丢失既有配置`);
    err.errorCode = 'CONFIG_CORRUPTED';
    throw err;
  };

  const loadSecrets = () =>
    loadJsonWithLkg(secretsPath, () => lkgSecrets, (v) => { lkgSecrets = v; }, {});

  const saveSecrets = (patch = {}) => {
    const current =
      loadForSaveWithGuard(secretsPath, path.basename(secretsPath), () => lkgSecrets) || {};
    const next = { ...current };
    const allowedStrings = [
      'deepseekApiKey',
      'deepseekModel',
      'geminiApiKey',
      'geminiModel',
      'openaiApiKey',
      'openaiBaseUrl',
      'openaiModel',
      'proxyUrl',
    ];
    for (const key of allowedStrings) {
      if (patch[key] !== undefined) {
        const val = String(patch[key] || '').trim();
        if (val) next[key] = val;
        else delete next[key];
      }
    }
    if (patch.geminiSearchGrounding !== undefined) {
      next.geminiSearchGrounding = Boolean(patch.geminiSearchGrounding);
    }
    if (current.customAgentKeys && typeof current.customAgentKeys === 'object') {
      next.customAgentKeys = { ...current.customAgentKeys };
    }
    writeJsonAtomic(secretsPath, next, { mode: 0o600 });
    lkgSecrets = structuredClone(next);
    return next;
  };

  const resolveGeminiModel = (s = loadSecrets()) => {
    const raw = String(s.geminiModel || '').trim();
    if (!raw || DEPRECATED_GEMINI_MODELS.has(raw)) {
      return DEFAULT_GEMINI_CHAT_MODEL;
    }
    return raw;
  };

  const loadProfileContext = () => {
    try {
      if (!fs.existsSync(profilePath)) return '';
      return fs.readFileSync(profilePath, 'utf8').trim().slice(0, 1500);
    } catch {
      return '';
    }
  };

  const loadAgentProfiles = () => {
    const saved = loadJsonWithLkg(agentProfilesPath, () => lkgAgentProfiles, (v) => { lkgAgentProfiles = v; }, {});
    const merged = {};
    for (const id of Object.keys(DEFAULT_AGENT_PROFILES)) {
      const def = DEFAULT_AGENT_PROFILES[id];
      const custom = saved[id] && typeof saved[id] === 'object' ? saved[id] : {};
      merged[id] = {
        displayName: String(custom.displayName ?? def.displayName).trim() || def.displayName,
        emoji: String(custom.emoji ?? def.emoji).trim() || def.emoji,
        avatarUrl: sanitizeAvatarUrl(custom.avatarUrl ?? def.avatarUrl),
        role: String(custom.role ?? def.role).trim() || def.role,
        persona: String(custom.persona ?? def.persona).trim() || def.persona,
      };
    }
    return merged;
  };

  const saveAgentProfiles = (patch = {}) => {
    const current =
      loadForSaveWithGuard(agentProfilesPath, path.basename(agentProfilesPath), () => lkgAgentProfiles) || {};
    const next = { ...current };
    for (const id of Object.keys(DEFAULT_AGENT_PROFILES)) {
      if (!patch || !patch[id] || typeof patch[id] !== 'object') continue;
      const item = patch[id];
      if (item.reset === true) {
        delete next[id];
        continue;
      }
      const prev = next[id] && typeof next[id] === 'object' ? next[id] : {};
      const updated = { ...prev };
      for (const [field, maxLen] of [
        ['displayName', 40],
        ['emoji', 8],
        ['role', 120],
        ['persona', 4000],
      ]) {
        if (item[field] !== undefined) {
          const val = String(item[field] || '').trim().slice(0, maxLen);
          if (val) updated[field] = val;
          else delete updated[field];
        }
      }
      if (item.avatarUrl !== undefined) {
        const cleanAvatar = sanitizeAvatarUrl(item.avatarUrl);
        if (cleanAvatar) updated.avatarUrl = cleanAvatar;
        else delete updated.avatarUrl;
      }
      next[id] = updated;
    }
    writeJsonAtomic(agentProfilesPath, next);
    lkgAgentProfiles = structuredClone(next);
    return loadAgentProfiles();
  };

  const loadRoomProfiles = () => {
    const saved = loadJsonWithLkg(roomProfilesPath, () => lkgRoomProfiles, (v) => { lkgRoomProfiles = v; }, {});
    const merged = {};
    for (const id of Object.keys(DEFAULT_ROOM_PROFILES)) {
      const def = DEFAULT_ROOM_PROFILES[id];
      const custom = saved[id] && typeof saved[id] === 'object' ? saved[id] : {};
      merged[id] = {
        displayName: String(custom.displayName ?? def.displayName).trim() || def.displayName,
        emoji: String(custom.emoji ?? def.emoji).trim() || def.emoji,
        avatarUrl: sanitizeAvatarUrl(custom.avatarUrl ?? def.avatarUrl),
      };
    }
    return merged;
  };

  const saveRoomProfiles = (patch = {}) => {
    const current =
      loadForSaveWithGuard(roomProfilesPath, path.basename(roomProfilesPath), () => lkgRoomProfiles) || {};
    const next = { ...current };
    for (const id of Object.keys(DEFAULT_ROOM_PROFILES)) {
      if (!patch || !patch[id] || typeof patch[id] !== 'object') continue;
      const item = patch[id];
      if (item.reset === true) {
        delete next[id];
        continue;
      }
      const prev = next[id] && typeof next[id] === 'object' ? next[id] : {};
      const updated = { ...prev };
      for (const [field, maxLen] of [
        ['displayName', 40],
        ['emoji', 8],
      ]) {
        if (item[field] !== undefined) {
          const val = String(item[field] || '').trim().slice(0, maxLen);
          if (val) updated[field] = val;
          else delete updated[field];
        }
      }
      if (item.avatarUrl !== undefined) {
        const cleanAvatar = sanitizeAvatarUrl(item.avatarUrl);
        if (cleanAvatar) updated.avatarUrl = cleanAvatar;
        else delete updated.avatarUrl;
      }
      next[id] = updated;
    }
    writeJsonAtomic(roomProfilesPath, next);
    lkgRoomProfiles = structuredClone(next);
    return loadRoomProfiles();
  };

  const getProxyConfig = (s = loadSecrets(), opts = {}) => buildProxyConfig(s, opts);

  const getAgentRuntimeInfo = (agentId, runners = {}, s = loadSecrets(), rosterMember = null) => {
    if (rosterMember && typeof rosterMember === 'object') {
      const driver = String(rosterMember.driver || '').toLowerCase();
      const name = `${rosterMember.emoji || ''} ${rosterMember.displayName || agentId}`.trim();
      const roleBrief = rosterMember.role || '协作伙伴';
      let channel = driver || 'custom';
      let modelId = rosterMember.model || driver || 'unknown';
      if (driver === 'failover') {
        channel = '主控桥接 (带逃生舱)';
        modelId = rosterMember.model || 'antigravity-mcp';
      } else if (driver === 'antigravity') {
        channel = 'Antigravity 主脑桥接';
        modelId = rosterMember.model || 'antigravity-mcp';
      } else if (driver === 'codex') {
        channel = runners?.codex?.enabled === false ? '本地 Codex CLI (自动探测)' : '本地 Codex CLI';
        modelId = rosterMember.model || 'gpt-6-luna';
      } else if (driver === 'deepseek') {
        channel = s.deepseekApiKey ? 'DeepSeek API 直连' : '未配置密钥';
        modelId = s.deepseekModel || rosterMember.model || 'deepseek-chat';
      } else if (driver === 'openai-compat') {
        channel = 'OpenAI 兼容 API';
        modelId = rosterMember.model || 'openai-compat';
      } else if (driver === 'generic-cli') {
        channel = '受控本地 CLI';
        modelId = rosterMember.command || 'generic-cli';
      }
      return {
        id: rosterMember.id || agentId,
        name,
        channel,
        modelId,
        roleBrief,
        driver,
        enabled: rosterMember.enabled !== false,
      };
    }
    const geminiModel = resolveGeminiModel(s);
    const prof = loadAgentProfiles()[agentId];
    const fullName = prof ? `${prof.emoji} ${prof.displayName}`.trim() : agentId;
    const roleBrief = prof?.role || '协作伙伴';
    switch (agentId) {
      case 'hakimi':
        if (s.deepseekApiKey) {
          return {
            id: 'hakimi',
            name: fullName,
            channel: 'DeepSeek API 快速分身',
            modelId: s.deepseekModel || 'deepseek-chat',
            roleBrief,
          };
        }
        if (s.geminiApiKey) {
          return {
            id: 'hakimi',
            name: fullName,
            channel: 'Gemini API 快速分身',
            modelId: geminiModel,
            roleBrief,
          };
        }
        return {
          id: 'hakimi',
          name: fullName,
          channel: 'Antigravity 主脑桥接',
          modelId: 'antigravity-bridge',
          roleBrief,
        };
      case 'gemini':
        if (s.geminiApiKey) {
          return {
            id: 'gemini',
            name: fullName,
            channel: 'Gemini API 直连',
            modelId: geminiModel,
            roleBrief,
          };
        }
        return {
          id: 'gemini',
          name: fullName,
          channel: '桌面应用桥接',
          modelId: 'gemini-desktop',
          roleBrief,
        };
      case 'dafeiyu':
        if (s.deepseekApiKey) {
          return {
            id: 'dafeiyu',
            name: fullName,
            channel: 'DeepSeek API 直连',
            modelId: s.deepseekModel || 'deepseek-chat',
            roleBrief,
          };
        }
        return {
          id: 'dafeiyu',
          name: fullName,
          channel: runners?.dafeiyu?.enabled ? '本地 DSH CLI' : '未启用',
          modelId: 'dsh-cli',
          roleBrief,
        };
      case 'codex':
        if (s.openaiApiKey) {
          return {
            id: 'codex',
            name: fullName,
            channel: 'OpenAI 兼容 API',
            modelId: s.openaiModel || 'gpt-4.1-mini',
            roleBrief,
          };
        }
        return {
          id: 'codex',
          name: fullName,
          channel: runners?.codex?.enabled ? '本地 Codex CLI' : '未启用',
          modelId: 'gpt-6-luna',
          roleBrief,
        };
      default:
        return {
          id: agentId,
          name: agentId,
          channel: '未知',
          modelId: 'unknown',
          roleBrief: '协作伙伴',
        };
    }
  };

  const loadStoredCustomAgents = () =>
    loadJsonWithLkg(customAgentsPath, () => lkgCustomAgents, (v) => { lkgCustomAgents = v; }, [], Array.isArray);

  const loadCustomAgents = () => {
    const stored = loadStoredCustomAgents();
    if (!stored.length) return stored;
    const { retiredLegacyIds = [], members = [] } = getRosterSnapshot();
    const retired = new Set(retiredLegacyIds);
    const disabled = new Set(members.filter(m => m.enabled === false).map(m => m.id));
    return stored.flatMap((item) => {
      const id = String(item?.id || '').trim().toLowerCase();
      if (!id || retired.has(id)) return [];
      return [disabled.has(id) ? { ...item, enabled: false } : item];
    });
  };

  const writeCustomAgents = (list) => {
    writeJsonAtomic(customAgentsPath, list);
    lkgCustomAgents = structuredClone(list);
  };

  const getCustomAgentApiKey = (agentId) => {
    const id = String(agentId || '').trim().toLowerCase();
    const s = loadSecrets();
    return String(s.customAgentKeys?.[id] || '').trim();
  };

  const setCustomAgentApiKey = (agentId, { apiKey, clearApiKey } = {}) => {
    const id = String(agentId || '').trim().toLowerCase();
    const current =
      loadForSaveWithGuard(secretsPath, path.basename(secretsPath), () => lkgSecrets) || {};
    const nextKeys = { ...(current.customAgentKeys && typeof current.customAgentKeys === 'object' ? current.customAgentKeys : {}) };
    if (clearApiKey === true) {
      delete nextKeys[id];
    } else if (typeof apiKey === 'string' && apiKey.trim()) {
      nextKeys[id] = apiKey.trim();
    }
    const nextSecrets = { ...current, customAgentKeys: nextKeys };
    writeJsonAtomic(secretsPath, nextSecrets, { mode: 0o600 });
    lkgSecrets = structuredClone(nextSecrets);
  };

  const sanitizeCustomAgentRecord = (entry) => ({
    ...entry,
    hasApiKey: Boolean(getCustomAgentApiKey(entry.id)),
  });

  const getPublicCustomAgents = () => loadCustomAgents().map(sanitizeCustomAgentRecord);

  const saveCustomAgent = (entry = {}, { apiKey, clearApiKey, selfPort = 18960 } = {}) => {
    const id = String(entry.id || '').trim().toLowerCase();
    if (getRosterSnapshot().retiredLegacyIds?.includes(id)) {
      throw new Error('该旧成员已从团队移除，请通过团队名册重新添加。');
    }
    if (!/^[a-z][a-z0-9_-]{1,23}$/.test(id) || BUILTIN_AGENT_IDS.has(id)) {
      throw new Error('成员 ID 需为 2~24 位小写字母/数字/下划线/短横线，且不能与内置成员重名');
    }
    const type = String(entry.type || 'openai-compat').trim().toLowerCase();
    if (!['openai-compat', 'generic-cli'].includes(type)) {
      throw new Error(`不支持的插件类型: ${type}`);
    }
    const list = loadForSaveWithGuard(customAgentsPath, path.basename(customAgentsPath), () => lkgCustomAgents, Array.isArray) || [];
    const idx = list.findIndex((a) => a.id === id);
    const prev = idx >= 0 ? list[idx] : {};
    const aliasesRaw = Array.isArray(entry.aliases)
      ? entry.aliases
      : typeof entry.aliases === 'string'
        ? entry.aliases.split(/[,，\s]+/)
        : prev.aliases || [];
    const aliases = Array.from(new Set(aliasesRaw.map((x) => String(x || '').trim()).filter(Boolean))).slice(0, 8);

    const rawMaxLevel = String(entry.maxGrantLevel ?? prev.maxGrantLevel ?? 'L1').trim().toUpperCase();
    const maxGrantLevel = ['L0', 'L1', 'L2', 'L3'].includes(rawMaxLevel) ? rawMaxLevel : 'L1';
    const baseUrl =
      type === 'openai-compat'
        ? validateCustomBaseUrl(entry.baseUrl ?? prev.baseUrl ?? 'https://api.openai.com/v1', { selfPort })
        : String(entry.baseUrl ?? prev.baseUrl ?? '').trim();

    const record = {
      id,
      type,
      displayName: String(entry.displayName ?? prev.displayName ?? id).trim().slice(0, 40) || id,
      emoji: String(entry.emoji ?? prev.emoji ?? '🧩').trim().slice(0, 8) || '🧩',
      avatarUrl:
        entry.avatarUrl !== undefined
          ? sanitizeAvatarUrl(entry.avatarUrl)
          : sanitizeAvatarUrl(prev.avatarUrl),
      role: String(entry.role ?? prev.role ?? '自定义协作顾问').trim().slice(0, 120) || '自定义协作顾问',
      persona: String(entry.persona ?? prev.persona ?? '').trim().slice(0, 4000),
      aliases,
      enabled: entry.enabled !== undefined ? Boolean(entry.enabled) : prev.enabled !== undefined ? prev.enabled : true,
      autoJoinAutonomous:
        entry.autoJoinAutonomous !== undefined
          ? Boolean(entry.autoJoinAutonomous)
          : prev.autoJoinAutonomous !== undefined
            ? prev.autoJoinAutonomous
            : false,
      maxGrantLevel,
      autoReadInWorkMode:
        entry.autoReadInWorkMode !== undefined
          ? Boolean(entry.autoReadInWorkMode)
          : prev.autoReadInWorkMode !== undefined
            ? prev.autoReadInWorkMode
            : false,
      baseUrl,
      model: String(entry.model ?? prev.model ?? 'gpt-4.1-mini').trim(),
      requireApiKey:
        entry.requireApiKey !== undefined
          ? Boolean(entry.requireApiKey)
          : prev.requireApiKey !== undefined
            ? prev.requireApiKey
            : true,
      command: String(entry.command ?? prev.command ?? '').trim(),
      argsTemplate: Array.isArray(entry.argsTemplate)
        ? entry.argsTemplate.map((x) => String(x))
        : Array.isArray(prev.argsTemplate)
          ? prev.argsTemplate
          : [],
      timeoutMs: Number(entry.timeoutMs ?? prev.timeoutMs ?? 30000) || 30000,
    };

    if (idx >= 0) list[idx] = record;
    else list.push(record);
    writeCustomAgents(list);

    if (clearApiKey === true || (typeof apiKey === 'string' && apiKey.trim())) {
      setCustomAgentApiKey(id, { apiKey, clearApiKey });
    }
    return sanitizeCustomAgentRecord(record);
  };

  const deleteCustomAgent = (agentId) => {
    const id = String(agentId || '').trim().toLowerCase();
    const list = loadStoredCustomAgents();
    const next = list.filter((a) => a.id !== id);
    if (next.length !== list.length) {
      writeCustomAgents(next);
    }
    setCustomAgentApiKey(id, { clearApiKey: true });
    return next.length !== list.length;
  };

  const loadWorkspaceConfig = (fallbackRoot = PROJECT_ROOT) => {
    const safeFallback = fs.existsSync(fallbackRoot) ? fs.realpathSync(fallbackRoot) : PROJECT_ROOT;
    try {
      if (fs.existsSync(workspaceConfigPath)) {
        const parsed = JSON.parse(fs.readFileSync(workspaceConfigPath, 'utf8'));
        const candidate = String(parsed?.workspaceRoot || '').trim();
        if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          return { workspaceRoot: fs.realpathSync(candidate), warroomRoot: PROJECT_ROOT };
        }
      }
    } catch {}
    return { workspaceRoot: safeFallback, warroomRoot: PROJECT_ROOT };
  };

  const saveWorkspaceConfig = (nextRoot, { fallbackRoot = PROJECT_ROOT, reset = false } = {}) => {
    if (reset) {
      try {
        if (fs.existsSync(workspaceConfigPath)) fs.unlinkSync(workspaceConfigPath);
      } catch {}
      return loadWorkspaceConfig(fallbackRoot);
    }
    const raw = String(nextRoot || '').trim();
    if (!raw || !fs.existsSync(raw) || !fs.statSync(raw).isDirectory()) {
      throw new Error(`工作区目录不存在或不是有效文件夹: ${raw || '(空)'}`);
    }
    const resolved = fs.realpathSync(raw);
    writeJsonAtomic(workspaceConfigPath, { workspaceRoot: resolved, updatedAt: new Date().toISOString() });
    return { workspaceRoot: resolved, warroomRoot: PROJECT_ROOT };
  };

  const getPublicSettings = () => {
    const s = loadSecrets();
    const geminiModel = resolveGeminiModel(s);
    const wsCfg = loadWorkspaceConfig();
    return {
      dafeiyu: {
        fastEnabled: Boolean(s.deepseekApiKey),
        model: s.deepseekModel || 'deepseek-chat',
      },
      gemini: {
        fastEnabled: Boolean(s.geminiApiKey),
        model: geminiModel,
        searchGrounding: s.geminiSearchGrounding !== false,
      },
      codex: {
        fastEnabled: Boolean(s.openaiApiKey),
        model: s.openaiModel || 'gpt-4.1-mini',
        baseUrl: s.openaiBaseUrl || 'https://api.openai.com/v1',
        cliModel: 'gpt-6-luna',
      },
      hakimi: {
        fastEnabled: Boolean(s.deepseekApiKey || s.geminiApiKey),
        model: s.deepseekApiKey ? s.deepseekModel || 'deepseek-chat' : geminiModel,
      },
      proxyUrl: s.proxyUrl || '',
      agentProfiles: loadAgentProfiles(),
      defaultAgentProfiles: DEFAULT_AGENT_PROFILES,
      roomProfiles: loadRoomProfiles(),
      defaultRoomProfiles: DEFAULT_ROOM_PROFILES,
      customAgents: getPublicCustomAgents(),
      workspaceRoot: wsCfg.workspaceRoot,
      warroomRoot: PROJECT_ROOT,
    };
  };

  const hasFastLlmConfig = (agentId) => {
    const s = loadSecrets();
    if (agentId === 'dafeiyu') return Boolean(s.deepseekApiKey);
    if (agentId === 'hakimi') return Boolean(s.deepseekApiKey || s.geminiApiKey);
    if (agentId === 'gemini') return Boolean(s.geminiApiKey);
    if (agentId === 'codex') return Boolean(s.openaiApiKey);
    return false;
  };

  const onChange = (listener) => {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  };

  const applyToRuntime = ({ db = null, registry = null, secrets = loadSecrets(), agentProfiles = loadAgentProfiles(), refreshSecrets = true } = {}) => {
    const proxyConfig = buildProxyConfig(secrets);
    if (db) {
      try {
        const updateAgentStmt = db.prepare('UPDATE agents SET display_name = ?, emoji = ?, role = ?, avatar_url = ? WHERE id = ?');
        for (const [id, prof] of Object.entries(agentProfiles || {})) {
          try {
            updateAgentStmt.run(prof.displayName, prof.emoji, prof.role, prof.avatarUrl || null, id);
          } catch {}
        }
      } catch {}
    }

    if (registry) {
      for (const adapter of registry.list()) {
        const prof = agentProfiles?.[adapter.agentId];
        if (prof) {
          try {
            adapter.displayName = `${prof.emoji} ${prof.displayName}`.trim();
            if ('persona' in adapter) adapter.persona = prof.persona;
            if (typeof adapter.setPersona === 'function') adapter.setPersona(prof.persona);
          } catch {}
        }
        if (refreshSecrets && 'proxyConfig' in adapter) {
          adapter.proxyConfig = proxyConfig;
        }
      }

      const dafeiyuAdapter = registry.get('dafeiyu');
      if (refreshSecrets && dafeiyuAdapter) {
        dafeiyuAdapter.model = String(secrets.deepseekModel || '').trim() || 'deepseek-chat';
        dafeiyuAdapter._explicitApiKey = String(secrets.deepseekApiKey || '').trim();
        dafeiyuAdapter.proxyConfig = proxyConfig;
      }
    }

    return { secrets, agentProfiles, proxyConfig };
  };

  // 旧客户端会把显示用的默认值整份回传。避免把相同的值写成显式配置。
  const collectSecretChanges = (patch, saved) => {
    const changes = {};
    const effective = {
      deepseekModel: saved.deepseekModel || 'deepseek-chat',
      geminiModel: resolveGeminiModel(saved),
      openaiBaseUrl: saved.openaiBaseUrl || 'https://api.openai.com/v1',
      openaiModel: saved.openaiModel || 'gpt-4.1-mini',
      proxyUrl: saved.proxyUrl || '',
    };
    for (const key of [...Object.keys(effective), 'deepseekApiKey', 'geminiApiKey', 'openaiApiKey']) {
      if (patch[key] === undefined) continue;
      if (typeof patch[key] !== 'string') throw new Error(key + ' 必须是字符串');
      const value = patch[key].trim();
      // 只有显式空串表示清除，粘贴的空白不应抹掉原密钥。
      if (key.endsWith('ApiKey') && !value && patch[key] !== '') continue;
      if (value === String(saved[key] || '').trim() || value === effective[key]) continue;
      if (key === 'proxyUrl' && value && !buildProxyConfig({ proxyUrl: value })) {
        throw new Error('代理地址须包含 http:// 或 https://，留空可关闭代理');
      }
      if (key.endsWith('ApiKey') && value && !isConfiguredApiKey(value)) {
        throw new Error(key + ' 不能使用占位符，请填写有效密钥或留空');
      }
      changes[key] = value;
    }
    if (patch.geminiSearchGrounding !== undefined &&
        Boolean(patch.geminiSearchGrounding) !== (saved.geminiSearchGrounding !== false)) {
      changes.geminiSearchGrounding = Boolean(patch.geminiSearchGrounding);
    }
    return changes;
  };

  const collectProfileChanges = (patch, current, defaults) => {
    const changes = {};
    for (const [id, def] of Object.entries(defaults)) {
      const item = patch?.[id];
      if (!item || typeof item !== 'object') continue;
      const delta = {};
      for (const key of Object.keys(def)) {
        if (item.reset !== true && item[key] === undefined) continue;
        const limit = { displayName: 40, emoji: 8, role: 120, persona: 4000 }[key];
        const value = item.reset === true ? def[key] : key === 'avatarUrl'
          ? sanitizeAvatarUrl(item[key]) : String(item[key] || '').trim().slice(0, limit);
        if ((value || def[key]) !== current[id][key]) delta[key] = value;
      }
      if (Object.keys(delta).length) changes[id] = item.reset === true ? { reset: true } : delta;
    }
    return changes;
  };

  const updateSettings = (patch = {}, runtime = null) => {
    const {
      agentProfiles: requestedProfiles,
      roomProfiles: requestedRooms,
      workspaceRoot: workspacePatch,
      resetWorkspaceRoot,
      ...requestedSecrets
    } = patch || {};
    // Validate workspaceRoot BEFORE writing any config files to prevent partial updates (F-09)
    if (resetWorkspaceRoot !== true && workspacePatch !== undefined && String(workspacePatch).trim()) {
      const rawWs = String(workspacePatch).trim();
      if (!fs.existsSync(rawWs) || !fs.statSync(rawWs).isDirectory()) {
        throw new Error(`工作区目录不存在或不是有效文件夹: ${rawWs}`);
      }
    }
    const currentSecrets = loadSecrets();
    const currentProfiles = loadAgentProfiles();
    const currentRooms = loadRoomProfiles();
    const secretPatch = collectSecretChanges(requestedSecrets, currentSecrets);
    const profilePatch = collectProfileChanges(requestedProfiles, currentProfiles, DEFAULT_AGENT_PROFILES);
    const roomProfilePatch = collectProfileChanges(requestedRooms, currentRooms, DEFAULT_ROOM_PROFILES);
    let workspaceCfg = loadWorkspaceConfig();
    const rawRoot = String(workspacePatch || '').trim();
    const workspaceChanged = resetWorkspaceRoot === true
      ? fs.existsSync(workspaceConfigPath)
      : Boolean(rawRoot && fs.realpathSync(rawRoot) !== workspaceCfg.workspaceRoot);
    const secretChanged = Object.keys(secretPatch).length > 0;
    const profileIds = Object.keys(profilePatch);
    const roomsChanged = Object.keys(roomProfilePatch).length > 0;
    const changed = Boolean(secretChanged || profileIds.length || roomsChanged || workspaceChanged);
    const secrets = secretChanged ? saveSecrets(secretPatch) : currentSecrets;
    const agentProfiles = profileIds.length ? saveAgentProfiles(profilePatch) : currentProfiles;
    const roomProfiles = roomsChanged ? saveRoomProfiles(roomProfilePatch) : currentRooms;
    if (workspaceChanged) {
      workspaceCfg = saveWorkspaceConfig(rawRoot, { reset: resetWorkspaceRoot === true });
    }
    const proxyConfig = buildProxyConfig(secrets);

    if (runtime && (secretChanged || profileIds.length)) {
      applyToRuntime({
        ...runtime, secrets,
        agentProfiles: Object.fromEntries(profileIds.map((id) => [id, agentProfiles[id]])),
        refreshSecrets: secretChanged,
      });
    }

    const event = {
      secrets,
      agentProfiles,
      roomProfiles,
      workspaceRoot: workspaceCfg.workspaceRoot,
      proxyConfig,
      secretPatch,
      profilePatch,
      roomProfilePatch,
    };
    if (changed) {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {}
      }
    }

    return {
      changed,
      refreshAdapters: secretChanged || profileIds.some((id) => id !== 'boss'),
      secrets,
      agentProfiles,
      roomProfiles,
      workspaceRoot: workspaceCfg.workspaceRoot,
      proxyConfig,
      publicSettings: getPublicSettings(),
    };
  };

  return {
    secretsPath,
    agentProfilesPath,
    roomProfilesPath,
    workspaceConfigPath,
    profilePath,
    customAgentsPath,
    loadWorkspaceConfig,
    saveWorkspaceConfig,
    loadSecrets,
    saveSecrets,
    resolveGeminiModel,
    loadProfileContext,
    loadAgentProfiles,
    saveAgentProfiles,
    loadRoomProfiles,
    saveRoomProfiles,
    loadCustomAgents,
    getCustomAgentApiKey,
    setCustomAgentApiKey,
    saveCustomAgent,
    deleteCustomAgent,
    getPublicCustomAgents,
    getProxyConfig,
    getAgentRuntimeInfo,
    getPublicSettings,
    hasFastLlmConfig,
    onChange,
    applyToRuntime,
    updateSettings,
  };
}

export const defaultConfigCenter = createConfigCenter();

export const loadSecrets = () => defaultConfigCenter.loadSecrets();
export const saveSecrets = (patch) => defaultConfigCenter.saveSecrets(patch);
export const resolveGeminiModel = (s) => defaultConfigCenter.resolveGeminiModel(s);
export const loadProfileContext = () => defaultConfigCenter.loadProfileContext();
export const getAgentRuntimeInfo = (agentId, runners, s) => defaultConfigCenter.getAgentRuntimeInfo(agentId, runners, s);
export const getPublicSettings = () => defaultConfigCenter.getPublicSettings();
export const hasFastLlmConfig = (agentId) => defaultConfigCenter.hasFastLlmConfig(agentId);
export const loadAgentProfiles = () => defaultConfigCenter.loadAgentProfiles();
export const saveAgentProfiles = (patch) => defaultConfigCenter.saveAgentProfiles(patch);
