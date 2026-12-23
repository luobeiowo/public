const CSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const OSC_RE = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const ESC2_RE = /\x1B[@-Z\\-_]/g;
const CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_TOP_KEYS = new Set([
  'decision',
  'intent',
  'reason',
  'private_note_append',
  'board_patch',
  'file_ops',
]);
const ALLOWED_FILE_OPS = new Set(['list', 'read', 'write', 'edit']);
const MAX_FILE_OPS_PER_TURN = 8;
const ALLOWED_PATCH_KEYS = new Set([
  'base_version',
  'agent_status_update',
  'proposal',
  'open_risk',
]);
const INTENT_RE = /^[a-z][a-z0-9_-]{1,47}$/;

/**
 * Strip ANSI escape sequences and non-printable control characters while preserving \t and \n.
 */
export function stripAnsi(raw) {
  return String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(OSC_RE, '')
    .replace(CSI_RE, '')
    .replace(ESC2_RE, '')
    .replace(CTRL_RE, '');
}

/**
 * Recursively detect prototype-pollution keys using own-property inspection.
 */
export function hasDangerousKeys(value) {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasDangerousKeys(item));
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) return true;
    if (Object.prototype.hasOwnProperty.call(value, key) && hasDangerousKeys(value[key])) {
      return true;
    }
  }
  return false;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate a model's board_patch payload strictly against allowed keys and types.
 */
export function validateBoardPatch(patch) {
  const errors = [];
  if (!isPlainObject(patch)) {
    return { ok: false, errorCode: 'INVALID_BOARD_PATCH', errors: ['board_patch 必须为普通 JSON 对象'] };
  }
  if (hasDangerousKeys(patch)) {
    return { ok: false, errorCode: 'DANGEROUS_KEY', errors: ['board_patch 包含非法原型链键名'] };
  }

  for (const key of Object.keys(patch)) {
    if (!ALLOWED_PATCH_KEYS.has(key)) {
      if (key === 'confirmed_constraints' || key === 'goal' || key === 'version') {
        errors.push(`禁止模型直接写入受保护字段: ${key}`);
      } else {
        errors.push(`board_patch 包含未允许字段: ${key}`);
      }
    }
  }

  if (!Number.isInteger(patch.base_version) || patch.base_version < 0) {
    errors.push('board_patch.base_version 必须为非负整数');
  }

  const boundedStrings = [
    ['agent_status_update', 500],
    ['proposal', 2000],
    ['open_risk', 500],
  ];
  let hasUpdate = false;
  for (const [field, maxLen] of boundedStrings) {
    if (patch[field] !== undefined && patch[field] !== null) {
      if (typeof patch[field] !== 'string') {
        errors.push(`board_patch.${field} 必须为字符串`);
      } else {
        const trimmed = patch[field].trim();
        if (trimmed.length > maxLen) {
          errors.push(`board_patch.${field} 超过长度上限 ${maxLen}`);
        } else if (trimmed.length > 0) {
          hasUpdate = true;
        }
      }
    }
  }

  if (!hasUpdate) {
    errors.push('board_patch 至少需要包含一个非空更新字段');
  }

  if (errors.length > 0) {
    const code = errors.some((e) => e.includes('受保护字段')) ? 'MODEL_CANNOT_CONFIRM_CONSTRAINTS' : 'INVALID_BOARD_PATCH';
    return { ok: false, errorCode: code, errors };
  }

  const normalized = {
    base_version: patch.base_version,
    ...(typeof patch.agent_status_update === 'string' && patch.agent_status_update.trim()
      ? { agent_status_update: patch.agent_status_update.trim() }
      : {}),
    ...(typeof patch.proposal === 'string' && patch.proposal.trim()
      ? { proposal: patch.proposal.trim() }
      : {}),
    ...(typeof patch.open_risk === 'string' && patch.open_risk.trim()
      ? { open_risk: patch.open_risk.trim() }
      : {}),
  };

  return { ok: true, patch: normalized, errors: [] };
}

/**
 * Validate a model's structured file_ops array strictly against allowed operations and bounds.
 */
export function validateFileOps(fileOps) {
  if (!Array.isArray(fileOps) || fileOps.length === 0 || fileOps.length > MAX_FILE_OPS_PER_TURN) {
    return {
      ok: false,
      errorCode: 'INVALID_FILE_OPS',
      errors: [`file_ops 必须为包含 1~${MAX_FILE_OPS_PER_TURN} 条操作的数组`],
    };
  }
  if (hasDangerousKeys(fileOps)) {
    return { ok: false, errorCode: 'DANGEROUS_KEY', errors: ['file_ops 包含非法原型链键名'] };
  }

  const errors = [];
  const normalized = [];
  for (let i = 0; i < fileOps.length; i++) {
    const item = fileOps[i];
    if (!isPlainObject(item)) {
      errors.push(`file_ops[${i}] 必须为对象`);
      continue;
    }
    const op = String(item.op || '').trim().toLowerCase();
    if (!ALLOWED_FILE_OPS.has(op)) {
      errors.push(`file_ops[${i}].op 仅允许 list、read、write 或 edit`);
      continue;
    }
    const targetPath = typeof item.path === 'string' ? item.path.trim() : '';
    if (!targetPath || targetPath.length > 260) {
      errors.push(`file_ops[${i}].path 必须为 1~260 字符的非空路径`);
      continue;
    }
    if (op === 'list') {
      let limit = undefined;
      if (item.limit !== undefined && item.limit !== null) {
        if (!Number.isInteger(item.limit) || item.limit < 1 || item.limit > 200) {
          errors.push(`file_ops[${i}].limit 必须为 1~200 的整数`);
          continue;
        }
        limit = item.limit;
      }
      normalized.push({ op: 'list', path: targetPath, ...(limit !== undefined ? { limit } : {}) });
    } else if (op === 'read') {
      let startLine = undefined;
      let endLine = undefined;
      if (item.start_line !== undefined && item.start_line !== null) {
        if (!Number.isInteger(item.start_line) || item.start_line < 1) {
          errors.push(`file_ops[${i}].start_line 必须为 >= 1 的整数`);
          continue;
        }
        startLine = item.start_line;
      }
      if (item.end_line !== undefined && item.end_line !== null) {
        if (!Number.isInteger(item.end_line) || item.end_line < (startLine || 1)) {
          errors.push(`file_ops[${i}].end_line 必须为 >= start_line 的整数`);
          continue;
        }
        endLine = item.end_line;
      }
      normalized.push({
        op: 'read',
        path: targetPath,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      });
    } else if (op === 'write') {
      if (typeof item.content !== 'string' || item.content.length > 100000) {
        errors.push(`file_ops[${i}].content 必须为不超过 100000 字符的字符串`);
        continue;
      }
      normalized.push({ op: 'write', path: targetPath, content: item.content });
    } else {
      if (typeof item.target !== 'string' || !item.target || item.target.length > 20000) {
        errors.push(`file_ops[${i}].target 必须为 1~20000 字符的非空字符串`);
        continue;
      }
      if (typeof item.replacement !== 'string' || item.replacement.length > 100000) {
        errors.push(`file_ops[${i}].replacement 必须为不超过 100000 字符的字符串`);
        continue;
      }
      normalized.push({
        op: 'edit',
        path: targetPath,
        target: item.target,
        replacement: item.replacement,
        replaceAll: Boolean(item.replace_all),
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errorCode: 'INVALID_FILE_OPS', errors };
  }
  return { ok: true, fileOps: normalized, errors: [] };
}

function failClosed(rawCleaned, errorCode, errors) {
  return {
    ok: false,
    status: 'invalid_output',
    decision: null,
    intent: null,
    canPublish: false,
    canApplySideEffects: false,
    publicMessage: null,
    unverifiedPreview: rawCleaned,
    privateNoteAppend: null,
    boardPatch: null,
    fileOps: null,
    meta: null,
    rawCleaned,
    errorCode,
    errors,
  };
}

/**
 * Parse and strictly validate trailing <room_meta> output using Fail-Closed rules.
 */
export function parseRoomOutput(rawText) {
  const rawCleaned = stripAnsi(rawText);

  const openMatches = [...rawCleaned.matchAll(/<room_meta>/g)];
  const closeMatches = [...rawCleaned.matchAll(/<\/room_meta>/g)];

  if (openMatches.length === 0 && closeMatches.length === 0) {
    return failClosed(rawCleaned, 'MISSING_ROOM_META', ['缺少尾部 <room_meta>...</room_meta> 协议块']);
  }
  if (openMatches.length > 1 || closeMatches.length > 1) {
    return failClosed(rawCleaned, 'DUPLICATE_ROOM_META', ['检测到重复的 <room_meta> 标签']);
  }
  if (openMatches.length !== 1 || closeMatches.length !== 1) {
    return failClosed(rawCleaned, 'MALFORMED_ROOM_META', ['<room_meta> 开闭标签不成对']);
  }

  const openIdx = openMatches[0].index;
  const closeIdx = closeMatches[0].index;
  if (closeIdx < openIdx) {
    return failClosed(rawCleaned, 'MALFORMED_ROOM_META', ['</room_meta> 出现在 <room_meta> 之前']);
  }

  const trailing = rawCleaned.slice(closeIdx + '</room_meta>'.length);
  if (trailing.trim().length > 0) {
    return failClosed(rawCleaned, 'TRAILING_CONTENT_AFTER_META', ['</room_meta> 之后不允许存在非空白内容']);
  }

  const body = rawCleaned.slice(0, openIdx).trim();
  const metaJsonStr = rawCleaned.slice(openIdx + '<room_meta>'.length, closeIdx).trim();

  let parsed;
  try {
    parsed = JSON.parse(metaJsonStr);
  } catch (err) {
    return failClosed(rawCleaned, 'INVALID_META_JSON', [`<room_meta> JSON 解析失败: ${err.message}`]);
  }

  if (!isPlainObject(parsed)) {
    return failClosed(rawCleaned, 'INVALID_META_JSON', ['<room_meta> 根节点必须为 JSON 对象']);
  }
  if (hasDangerousKeys(parsed)) {
    return failClosed(rawCleaned, 'DANGEROUS_KEY', ['<room_meta> 包含非法原型链键名']);
  }

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      return failClosed(rawCleaned, 'UNKNOWN_META_FIELD', [`<room_meta> 包含未允许字段: ${key}`]);
    }
  }

  const errors = [];
  const decision = parsed.decision;
  if (decision !== 'SPEAK' && decision !== 'PASS') {
    errors.push('decision 必须为 "SPEAK" 或 "PASS"');
  }

  let intent = null;
  if (parsed.intent !== undefined && parsed.intent !== null) {
    if (typeof parsed.intent !== 'string' || !INTENT_RE.test(parsed.intent)) {
      errors.push('intent 必须匹配 /^[a-z][a-z0-9_-]{1,47}$/');
    } else {
      intent = parsed.intent;
    }
  } else if (decision === 'SPEAK') {
    errors.push('decision 为 SPEAK 时必须提供 intent');
  }

  let reason = null;
  if (parsed.reason !== undefined && parsed.reason !== null) {
    if (typeof parsed.reason !== 'string' || parsed.reason.trim().length > 400) {
      errors.push('reason 必须为不超过 400 字符的字符串');
    } else if (parsed.reason.trim()) {
      reason = parsed.reason.trim();
    }
  }

  let privateNoteAppend = null;
  if (parsed.private_note_append !== undefined && parsed.private_note_append !== null) {
    if (typeof parsed.private_note_append !== 'string' || parsed.private_note_append.length > 4000) {
      errors.push('private_note_append 必须为不超过 4000 字符的字符串');
    } else if (parsed.private_note_append.trim()) {
      privateNoteAppend = parsed.private_note_append.trim();
    }
  }

  let boardPatch = null;
  if (parsed.board_patch !== undefined && parsed.board_patch !== null) {
    if (
      isPlainObject(parsed.board_patch) &&
      !hasDangerousKeys(parsed.board_patch) &&
      Object.keys(parsed.board_patch).length === 0
    ) {
      boardPatch = null;
    } else {
      const patchCheck = validateBoardPatch(parsed.board_patch);
      if (!patchCheck.ok) {
        return failClosed(rawCleaned, patchCheck.errorCode, patchCheck.errors);
      }
      boardPatch = patchCheck.patch;
    }
  }

  let fileOps = null;
  if (parsed.file_ops !== undefined && parsed.file_ops !== null) {
    if (Array.isArray(parsed.file_ops) && parsed.file_ops.length === 0 && !hasDangerousKeys(parsed.file_ops)) {
      fileOps = null;
    } else {
      const opsCheck = validateFileOps(parsed.file_ops);
      if (!opsCheck.ok) {
        return failClosed(rawCleaned, opsCheck.errorCode, opsCheck.errors);
      }
      fileOps = opsCheck.fileOps;
    }
  }

  if (errors.length > 0) {
    return failClosed(rawCleaned, 'SCHEMA_VALIDATION_FAILED', errors);
  }

  if (decision === 'SPEAK' && !body) {
    return failClosed(rawCleaned, 'EMPTY_SPEAK_BODY', ['decision 为 SPEAK 时正文不能为空']);
  }

  const normalizedMeta = {
    decision,
    ...(intent ? { intent } : {}),
    ...(reason ? { reason } : {}),
    ...(privateNoteAppend ? { private_note_append: privateNoteAppend } : {}),
    ...(boardPatch ? { board_patch: boardPatch } : {}),
    ...(fileOps ? { file_ops: fileOps } : {}),
  };

  return {
    ok: true,
    status: 'valid',
    decision,
    intent,
    canPublish: decision === 'SPEAK',
    canApplySideEffects: true,
    publicMessage: decision === 'SPEAK' ? body : null,
    passReason: decision === 'PASS' ? reason || '已阅无异议' : null,
    privateNoteAppend,
    boardPatch,
    fileOps,
    meta: normalizedMeta,
    rawCleaned,
    errors: [],
  };
}
