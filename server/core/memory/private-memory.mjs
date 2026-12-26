import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKeyedWriteQueue, sharedWriteQueue, writeJsonAtomicSync } from '../io-lock.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PRIVATE_ROOT = path.resolve(__dirname, '..', '..', '..', 'memory', 'private');
const VALID_AGENT_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_NOTES = 200;
const MAX_NOTE_CHARS = 4000;

function nowIso() {
  return new Date().toISOString();
}

export function validateAgentId(agentId) {
  return typeof agentId === 'string' && VALID_AGENT_ID_RE.test(agentId);
}

function writeJsonAtomic(filePath, data) {
  return writeJsonAtomicSync(filePath, data);
}

function backupCorruptFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      fs.renameSync(filePath, `${filePath}.corrupt.${Date.now()}`);
    }
  } catch {}
}

/**
 * Strictly isolated per-agent private memory service.
 */
export function createPrivateMemoryService({ rootDir = DEFAULT_PRIVATE_ROOT, inMemory = false } = {}) {
  const writeQueue = inMemory ? createKeyedWriteQueue() : sharedWriteQueue;
  const memLockPrefix = inMemory ? `mem:private:${crypto.randomBytes(6).toString('hex')}` : '';
  const memStore = inMemory ? new Map() : null;
  let realRoot = ':memory:';
  let rootPrefix = '';
  if (!inMemory) {
    fs.mkdirSync(rootDir, { recursive: true });
    realRoot = fs.realpathSync(rootDir);
    rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  }

  const resolveAgentFile = (agentId) => {
    if (!validateAgentId(agentId)) {
      return { ok: false, errorCode: 'INVALID_AGENT_ID', error: `非法的 agent_id: ${agentId}` };
    }
    if (inMemory) {
      return { ok: true, memFile: null };
    }
    const agentDir = path.join(realRoot, agentId);
    if (fs.existsSync(agentDir)) {
      const stat = fs.lstatSync(agentDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { ok: false, errorCode: 'SYMLINK_REJECTED', error: '禁止通过符号链接访问私有记忆目录' };
      }
    } else {
      fs.mkdirSync(agentDir, { recursive: true });
    }
    const realAgentDir = fs.realpathSync(agentDir);
    const isWin = process.platform === 'win32';
    const insideRoot = isWin
      ? realAgentDir.toLowerCase().startsWith(rootPrefix.toLowerCase())
      : realAgentDir.startsWith(rootPrefix);
    if (!insideRoot) {
      return { ok: false, errorCode: 'PATH_TRAVERSAL_DENIED', error: '私有记忆路径越界' };
    }
    const memFile = path.join(realAgentDir, 'memory.json');
    if (fs.existsSync(memFile) && fs.lstatSync(memFile).isSymbolicLink()) {
      return { ok: false, errorCode: 'SYMLINK_REJECTED', error: '禁止通过符号链接读写私有记忆文件' };
    }
    return { ok: true, memFile };
  };

  const loadAgentMemory = (agentId) => {
    const resolved = resolveAgentFile(agentId);
    if (!resolved.ok) return resolved;
    if (inMemory) {
      let existing = memStore.get(agentId);
      if (!existing) {
        existing = {
          agent_id: agentId,
          persona: '',
          notes: [],
          permission_snapshot: { level: 'L0', updated_at: nowIso() },
          updated_at: nowIso(),
        };
        memStore.set(agentId, existing);
      }
      return { ok: true, memFile: null, data: existing };
    }
    if (!fs.existsSync(resolved.memFile)) {
      const init = {
        agent_id: agentId,
        persona: '',
        notes: [],
        permission_snapshot: { level: 'L0', updated_at: nowIso() },
        updated_at: nowIso(),
      };
      writeJsonAtomic(resolved.memFile, init);
      return { ok: true, memFile: resolved.memFile, data: init };
    }
    try {
      const data = JSON.parse(fs.readFileSync(resolved.memFile, 'utf8'));
      if (data && typeof data === 'object' && Array.isArray(data.notes)) {
        return { ok: true, memFile: resolved.memFile, data };
      }
    } catch {}
    backupCorruptFile(resolved.memFile);
    const recovered = {
      agent_id: agentId,
      persona: '',
      notes: [],
      permission_snapshot: { level: 'L0', updated_at: nowIso() },
      updated_at: nowIso(),
    };
    writeJsonAtomic(resolved.memFile, recovered);
    return { ok: true, memFile: resolved.memFile, data: recovered };
  };

  const checkAccess = (callerAgentId, targetAgentId) => {
    if (!validateAgentId(callerAgentId) || !validateAgentId(targetAgentId)) {
      return { ok: false, errorCode: 'INVALID_AGENT_ID', error: '非法的调用者或目标 agent_id' };
    }
    if (callerAgentId !== targetAgentId) {
      return {
        ok: false,
        errorCode: 'CROSS_AGENT_MEMORY_DENIED',
        error: `跨模型越权拒绝：${callerAgentId} 无权访问 ${targetAgentId} 的私有记忆`,
      };
    }
    return { ok: true };
  };

  const readPrivateMemory = (callerAgentId, targetAgentId = callerAgentId) => {
    const auth = checkAccess(callerAgentId, targetAgentId);
    if (!auth.ok) return auth;
    const loaded = loadAgentMemory(targetAgentId);
    if (!loaded.ok) return loaded;
    return { ok: true, memory: structuredClone(loaded.data) };
  };

  const appendPrivateNote = (callerAgentId, targetAgentId, note) => {
    const auth = checkAccess(callerAgentId, targetAgentId);
    if (!auth.ok) return auth;
    const cleanNote = String(note || '').trim();
    if (!cleanNote) return { ok: false, errorCode: 'EMPTY_NOTE', error: '私有备忘内容不能为空' };
    if (cleanNote.length > MAX_NOTE_CHARS) {
      return { ok: false, errorCode: 'NOTE_TOO_LONG', error: `私有备忘超过上限 ${MAX_NOTE_CHARS} 字符` };
    }
    const loaded = loadAgentMemory(targetAgentId);
    if (!loaded.ok) return loaded;

    const entry = {
      id: `note_${crypto.randomBytes(5).toString('hex')}`,
      text: cleanNote,
      created_at: nowIso(),
    };
    loaded.data.notes.push(entry);
    if (loaded.data.notes.length > MAX_NOTES) {
      loaded.data.notes = loaded.data.notes.slice(-MAX_NOTES);
    }
    loaded.data.updated_at = nowIso();
    if (!inMemory) writeJsonAtomic(loaded.memFile, loaded.data);
    return { ok: true, note: entry, totalNotes: loaded.data.notes.length };
  };

  const setPersona = (callerAgentId, targetAgentId, persona) => {
    const auth = checkAccess(callerAgentId, targetAgentId);
    if (!auth.ok) return auth;
    const loaded = loadAgentMemory(targetAgentId);
    if (!loaded.ok) return loaded;
    loaded.data.persona = String(persona || '').trim().slice(0, 4000);
    loaded.data.updated_at = nowIso();
    if (!inMemory) writeJsonAtomic(loaded.memFile, loaded.data);
    return { ok: true, persona: loaded.data.persona };
  };

  const updatePermissionSnapshot = (targetAgentId, snapshot, { callerType = 'agent' } = {}) => {
    if (callerType !== 'system') {
      return { ok: false, errorCode: 'SYSTEM_AUTH_REQUIRED', error: '仅中枢系统可更新权限快照' };
    }
    const loaded = loadAgentMemory(targetAgentId);
    if (!loaded.ok) return loaded;
    loaded.data.permission_snapshot = {
      ...structuredClone(snapshot || { level: 'L0' }),
      updated_at: nowIso(),
    };
    loaded.data.updated_at = nowIso();
    if (!inMemory) writeJsonAtomic(loaded.memFile, loaded.data);
    return { ok: true, permission_snapshot: loaded.data.permission_snapshot };
  };

  const dispose = () => {
    if (inMemory) {
      memStore.clear();
    }
  };

  return {
    rootDir: realRoot,
    inMemory: Boolean(inMemory),
    readPrivateMemory,
    appendPrivateNote,
    setPersona,
    updatePermissionSnapshot,
    dispose,
    withWriteLock: (agentId, fn) =>
      writeQueue.enqueue(
        inMemory ? `${memLockPrefix}:${String(agentId || '')}` : path.join(realRoot, String(agentId || ''), 'memory.json'),
        fn
      ),
  };
}
