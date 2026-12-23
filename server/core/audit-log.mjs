import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_AUDIT_PATH = path.resolve(__dirname, '..', '..', 'logs', 'audit.jsonl');

const SENSITIVE_KEY_RE = /^(api_?key|.*_?token|secret|password|passwd|authorization|cookie|credential|private_?key)$/i;
const MAX_STRING_LEN = 1000;

function scrubString(str) {
  let out = String(str);
  out = out.replace(/\bsk-[a-zA-Z0-9_-]{8,}\b/g, '[REDACTED_SK]');
  out = out.replace(/\bAIza[a-zA-Z0-9_-]{12,}\b/g, '[REDACTED_GEMINI_KEY]');
  out = out.replace(/\bBearer\s+[a-zA-Z0-9._-]{8,}\b/gi, 'Bearer [REDACTED]');
  out = out.replace(/\bghp_[a-zA-Z0-9]{12,}\b/g, '[REDACTED_GHP]');
  out = out.replace(/\bAKIA[0-9A-Z]{12,}\b/g, '[REDACTED_AKIA]');
  out = out.replace(/\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD))\s*=\s*([^\s'"]+)/gi, '$1=[REDACTED]');
  if (out.length > MAX_STRING_LEN) {
    out = `${out.slice(0, MAX_STRING_LEN)}…[TRUNCATED]`;
  }
  return out;
}

/**
 * Recursively redact sensitive keys, inline credential patterns, and cap overly long text.
 */
export function redactSensitiveData(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 6) return '[MAX_DEPTH]';
  if (typeof value === 'string') return scrubString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactSensitiveData(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveData(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

/**
 * Desensitized JSONL audit logger with write-failure health tracking.
 */
export function createAuditLogger({ filePath = DEFAULT_AUDIT_PATH, onWriteError = null } = {}) {
  let degraded = false;
  let writeErrors = 0;
  let lastWriteError = null;
  let totalWritten = 0;

  const record = ({
    eventType,
    actorType = 'system',
    actorId = 'system',
    agentId = null,
    taskId = null,
    grantId = null,
    action = '',
    outcome = 'ok',
    details = null,
  } = {}) => {
    const entry = {
      ts: new Date().toISOString(),
      eventType: String(eventType || 'unknown'),
      actorType: String(actorType || 'system'),
      actorId: String(actorId || 'system'),
      ...(agentId ? { agentId: String(agentId) } : {}),
      ...(taskId !== null && taskId !== undefined ? { taskId: String(taskId) } : {}),
      ...(grantId ? { grantId: String(grantId) } : {}),
      ...(action ? { action: scrubString(action) } : {}),
      outcome: String(outcome || 'ok'),
      ...(details !== null && details !== undefined ? { details: redactSensitiveData(details) } : {}),
    };

    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
      totalWritten += 1;
      return { ok: true, degraded, entry };
    } catch (err) {
      degraded = true;
      writeErrors += 1;
      lastWriteError = err?.message || String(err);
      if (typeof onWriteError === 'function') {
        try {
          onWriteError({ error: lastWriteError, writeErrors, entry });
        } catch {}
      }
      return { ok: false, degraded: true, error: lastWriteError, entry };
    }
  };

  const readRecent = (limit = 50) => {
    try {
      if (!fs.existsSync(filePath)) return [];
      const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/);
      const slice = lines.slice(-Math.max(1, Math.min(500, Number(limit) || 50)));
      return slice
        .filter((l) => l.trim())
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  };

  const getHealth = () => ({
    filePath,
    degraded,
    writeErrors,
    lastWriteError,
    totalWritten,
  });

  return {
    filePath,
    record,
    readRecent,
    getHealth,
  };
}
