import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKeyedWriteQueue, sharedWriteQueue, writeJsonAtomicSync } from '../io-lock.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_HISTORY_PATH = path.resolve(__dirname, '..', '..', '..', 'memory', 'shared', 'chat-history.json');

function nowIso() {
  return new Date().toISOString();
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

function createInitialHistory() {
  return {
    next_message_id: 1,
    messages: [],
    pass_events: [],
    unverified_outputs: [],
    channel_faults: [],
    summaries: [],
  };
}

/**
 * Rolling shared chat history with PASS fold events, invalid_output quarantine, and safe summarization.
 */
export function createChatHistoryService({
  filePath = DEFAULT_HISTORY_PATH,
  maxRollingMessages = 40,
  faultTtlMs = 10 * 60 * 1000,
  inMemory = false,
} = {}) {
  const writeQueue = inMemory ? createKeyedWriteQueue() : sharedWriteQueue;
  const lockKey = inMemory ? `mem:chat_history:${crypto.randomBytes(6).toString('hex')}` : filePath;
  let state;
  let hadStaleFaults = false;
  if (inMemory) {
    state = createInitialHistory();
  } else if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      state = parsed && typeof parsed === 'object' ? parsed : createInitialHistory();
      if (Array.isArray(state.channel_faults) && state.channel_faults.length > 0) {
        state.channel_faults = [];
        hadStaleFaults = true;
      }
    } catch {
      backupCorruptFile(filePath);
      state = createInitialHistory();
      writeJsonAtomic(filePath, state);
    }
  } else {
    state = createInitialHistory();
  }
  if (!Array.isArray(state.channel_faults)) state.channel_faults = [];

  const persist = () => {
    if (!inMemory) {
      writeJsonAtomic(filePath, state);
    }
  };
  if (!inMemory && (!fs.existsSync(filePath) || hadStaleFaults)) persist();

  const appendMessage = ({ sender, content, intent = null, mode = 'autonomous', topic = 'general', replyTo = null }) => {
    const clean = String(content || '').trim();
    if (!clean) throw new Error('消息正文不能为空');
    const msg = {
      message_id: state.next_message_id++,
      sender: String(sender || 'unknown').toLowerCase(),
      topic,
      mode,
      intent,
      reply_to: replyTo ?? null,
      content: clean,
      created_at: nowIso(),
    };
    state.messages.push(msg);
    if (state.messages.length > maxRollingMessages * 3) {
      state.messages = state.messages.slice(-maxRollingMessages * 2);
    }
    persist();
    return structuredClone(msg);
  };

  const appendPassEvent = ({ agentId, reason = '已阅无异议', round = 1, replyTo = null }) => {
    const evt = {
      id: `pass_${crypto.randomBytes(5).toString('hex')}`,
      agent_id: String(agentId || '').toLowerCase(),
      reason: String(reason || '已阅无异议').slice(0, 400),
      round,
      reply_to: replyTo ?? null,
      created_at: nowIso(),
    };
    state.pass_events.push(evt);
    if (state.pass_events.length > 100) {
      state.pass_events = state.pass_events.slice(-100);
    }
    persist();
    return structuredClone(evt);
  };

  const recordUnverifiedOutput = ({ agentId, rawCleaned, errorCode, errors = [] }) => {
    const item = {
      id: `unv_${crypto.randomBytes(5).toString('hex')}`,
      agent_id: String(agentId || '').toLowerCase(),
      status: 'invalid_output',
      error_code: errorCode,
      errors,
      raw_preview: String(rawCleaned || '').slice(0, 4000),
      created_at: nowIso(),
    };
    state.unverified_outputs.push(item);
    if (state.unverified_outputs.length > 50) {
      state.unverified_outputs = state.unverified_outputs.slice(-50);
    }
    persist();
    return structuredClone(item);
  };

  const recordChannelFault = ({
    agentId,
    errorCode = 'ADAPTER_FAILED',
    error = '通道运行异常',
    state: faultState = 'failed',
    taskId = 'default',
    mode = 'autonomous',
    topic = 'general',
    retryPrompt = '',
  }) => {
    const item = {
      id: `flt_${crypto.randomBytes(5).toString('hex')}`,
      agent_id: String(agentId || '').toLowerCase(),
      error_code: String(errorCode || 'ADAPTER_FAILED'),
      error: String(error || '通道运行异常').slice(0, 600),
      state: String(faultState || 'failed'),
      task_id: String(taskId),
      mode: String(mode || 'autonomous'),
      topic: String(topic || 'general'),
      retry_prompt: String(retryPrompt || '').slice(0, 600),
      created_at: nowIso(),
    };
    state.channel_faults.push(item);
    if (state.channel_faults.length > 20) {
      state.channel_faults = state.channel_faults.slice(-20);
    }
    persist();
    return structuredClone(item);
  };

  const dismissChannelFault = (id) => {
    if (id === 'all') {
      const hadAny = state.channel_faults.length > 0;
      state.channel_faults = [];
      if (hadAny) persist();
      return hadAny;
    }
    const before = state.channel_faults.length;
    state.channel_faults = state.channel_faults.filter((f) => f.id !== id);
    if (state.channel_faults.length !== before) {
      persist();
      return true;
    }
    return false;
  };

  const clearAgentFaults = (agentId) => {
    const clean = String(agentId || '').trim().toLowerCase();
    if (!clean) return false;
    const before = state.channel_faults.length;
    state.channel_faults = state.channel_faults.filter((f) => f.agent_id !== clean);
    if (state.channel_faults.length !== before) {
      persist();
      return true;
    }
    return false;
  };

  const pruneExpiredFaults = () => {
    if (!faultTtlMs || faultTtlMs <= 0 || state.channel_faults.length === 0) return;
    const cutoff = Date.now() - faultTtlMs;
    const before = state.channel_faults.length;
    state.channel_faults = state.channel_faults.filter((f) => {
      const ts = Date.parse(f.created_at || '');
      return Number.isNaN(ts) || ts >= cutoff;
    });
    if (state.channel_faults.length !== before) persist();
  };

  const getRollingWindow = ({
    limit = maxRollingMessages,
    topic = null,
    allowedTopics = null,
    includePrivateTopics = false,
  } = {}) => {
    pruneExpiredFaults();
    const n = Math.max(1, Math.min(200, Number(limit) || maxRollingMessages));
    let sourceMessages;
    if (topic) {
      sourceMessages = state.messages.filter((m) => (m.topic || 'general') === topic);
    } else if (allowedTopics) {
      const allowed = allowedTopics instanceof Set ? allowedTopics : new Set(allowedTopics);
      sourceMessages = state.messages.filter((m) => allowed.has(m.topic || 'general'));
    } else if (includePrivateTopics === true) {
      sourceMessages = state.messages;
    } else {
      sourceMessages = state.messages.filter((m) => {
        const t = m.topic || 'general';
        return !t.startsWith('dm:') && t !== 'note:self';
      });
    }
    return {
      messages: structuredClone(sourceMessages.slice(-n)),
      pass_events: structuredClone(state.pass_events.slice(-20)),
      unverified_outputs: structuredClone(state.unverified_outputs.slice(-10)),
      channel_faults: structuredClone((state.channel_faults || []).slice(-10)),
      summaries: structuredClone(state.summaries.slice(-5)),
    };
  };
  /**
   * Fold older messages into a stage summary while preserving source IDs, confirmed constraints, and open risks.
   */
  const foldOlderMessages = ({
    keepRecent = 12,
    summarizer = null,
    confirmedConstraints = [],
    openRisks = [],
  } = {}) => {
    if (state.messages.length <= keepRecent) {
      return { folded: false, reason: '消息数未达到折叠阈值' };
    }
    const splitIdx = state.messages.length - keepRecent;
    const toFold = state.messages.slice(0, splitIdx);
    state.messages = state.messages.slice(splitIdx);

    const sourceIds = toFold.map((m) => m.message_id);
    const defaultText = toFold
      .map((m) => `[#${m.message_id} ${m.sender}] ${m.content.replace(/\s+/g, ' ').slice(0, 120)}`)
      .join('\n');
    const summaryText = typeof summarizer === 'function' ? String(summarizer(toFold) || defaultText) : defaultText;

    const unresolvedRisks = openRisks
      .filter((r) => typeof r === 'string' || r?.status === 'open')
      .map((r) => (typeof r === 'string' ? r : r.text));

    const summaryRecord = {
      id: `sum_${crypto.randomBytes(5).toString('hex')}`,
      created_at: nowIso(),
      source_message_ids: sourceIds,
      summary: summaryText,
      preserved_constraints: confirmedConstraints.map((c) => (typeof c === 'string' ? c : c.text)),
      preserved_open_risks: unresolvedRisks,
    };
    state.summaries.push(summaryRecord);
    persist();
    return { folded: true, summary: structuredClone(summaryRecord) };
  };

  const removeUnverifiedOutput = (id) => {
    const before = state.unverified_outputs.length;
    state.unverified_outputs = state.unverified_outputs.filter((u) => u.id !== id);
    if (state.unverified_outputs.length !== before) {
      persist();
      return true;
    }
    return false;
  };

  const dispose = () => {
    if (inMemory) {
      state = createInitialHistory();
    }
  };

  return {
    filePath: inMemory ? ':memory:' : filePath,
    inMemory: Boolean(inMemory),
    appendMessage,
    appendPassEvent,
    recordUnverifiedOutput,
    removeUnverifiedOutput,
    recordChannelFault,
    dismissChannelFault,
    clearAgentFaults,
    getRollingWindow,
    foldOlderMessages,
    dispose,
    withWriteLock: (fn) => writeQueue.enqueue(lockKey, fn),
  };
}
