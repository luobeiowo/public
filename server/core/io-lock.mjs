import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {}
}

/**
 * Atomically write UTF-8 text via a unique temp file and bounded Windows rename retries.
 */
export function writeTextAtomicSync(filePath, content, { maxAttempts = 6, baseDelayMs = 12 } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, String(content ?? ''), 'utf8');
    let lastErr = null;
    const attempts = Math.max(1, Number(maxAttempts) || 6);
    const delay = Math.max(2, Number(baseDelayMs) || 12);
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt === attempts - 1) throw err;
        sleepSyncMs(delay * (attempt + 1));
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

/**
 * Atomically serialize and write JSON data with bounded Windows rename retries.
 */
export function writeJsonAtomicSync(filePath, data, options = {}) {
  return writeTextAtomicSync(filePath, `${JSON.stringify(data, null, 2)}\n`, options);
}

/**
 * Lightweight in-process per-file FIFO promise queue to prevent lost updates on async read-modify-write.
 */
export function createKeyedWriteQueue() {
  const tails = new Map();
  const counts = new Map();

  const normalizeKey = (key) => {
    const raw = String(key || 'default');
    return process.platform === 'win32' ? path.resolve(raw).toLowerCase() : path.resolve(raw);
  };

  const enqueue = (key, fn) => {
    const k = normalizeKey(key);
    const prev = tails.get(k) || Promise.resolve();
    counts.set(k, (counts.get(k) || 0) + 1);
    const next = prev.catch(() => {}).then(async () => {
      try {
        return await fn();
      } finally {
        const left = (counts.get(k) || 1) - 1;
        if (left <= 0) {
          counts.delete(k);
          if (tails.get(k) === next) tails.delete(k);
        } else {
          counts.set(k, left);
        }
      }
    });
    tails.set(k, next);
    return next;
  };

  const pendingCount = (key) => counts.get(normalizeKey(key)) || 0;

  return { enqueue, pendingCount };
}

export const sharedWriteQueue = createKeyedWriteQueue();
