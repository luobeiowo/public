import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const LOCK_FILENAME = 'instance-lock.sqlite';

function isBusyError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  const code = String(err?.errcode || err?.code || '').toLowerCase();
  return (
    msg.includes('database is locked') ||
    msg.includes('database is busy') ||
    msg.includes('sqlite_busy') ||
    code.includes('busy') ||
    code.includes('locked')
  );
}

function tryReadHolderDiagnostic(lockPath) {
  let probeDb = null;
  try {
    probeDb = new DatabaseSync(lockPath, { readOnly: true });
    probeDb.exec('PRAGMA busy_timeout = 0;');
    const row = probeDb
      .prepare('SELECT pid, mode, port, boot_id, started_at FROM lock_holder WHERE id = 1')
      .get();
    return row || null;
  } catch {
    return null;
  } finally {
    try {
      probeDb?.close();
    } catch {}
  }
}

/**
 * Acquire an exclusive OS-backed data-directory lock via a dedicated node:sqlite connection.
 * Holds an active BEGIN IMMEDIATE transaction for the lifetime of the server process.
 * Never deletes lock files based on PID or stale metadata; OS releases locks automatically on crash.
 */
export function acquireDataDirLock({ dataDir, mode = 'web', port = 0, bootId = '' } = {}) {
  if (!dataDir || typeof dataDir !== 'string') {
    const err = new Error('dataDir is required to acquire data directory lock');
    err.errorCode = 'DATA_DIR_LOCK_IO_ERROR';
    throw err;
  }

  const resolvedDir = path.resolve(dataDir);
  try {
    fs.mkdirSync(resolvedDir, { recursive: true });
  } catch (err) {
    const wrapped = new Error(`无法创建数据目录 (${resolvedDir}): ${err?.message || err}`);
    wrapped.errorCode = 'DATA_DIR_LOCK_IO_ERROR';
    wrapped.cause = err;
    throw wrapped;
  }

  const lockPath = path.join(resolvedDir, LOCK_FILENAME);
  let db = null;
  let inTx = false;
  let released = false;

  try {
    db = new DatabaseSync(lockPath);
    db.exec('PRAGMA busy_timeout = 0;');
    try {
      db.exec('PRAGMA journal_mode = DELETE;');
    } catch (err) {
      if (isBusyError(err)) throw err;
    }
    db.exec('BEGIN IMMEDIATE;');
    inTx = true;

    db.exec(`
      CREATE TABLE IF NOT EXISTS lock_holder (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        pid INTEGER NOT NULL,
        mode TEXT NOT NULL,
        port INTEGER NOT NULL,
        boot_id TEXT NOT NULL,
        started_at TEXT NOT NULL
      );
    `);

    const startedAt = new Date().toISOString();
    db.prepare(
      `INSERT INTO lock_holder (id, pid, mode, port, boot_id, started_at)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         pid = excluded.pid,
         mode = excluded.mode,
         port = excluded.port,
         boot_id = excluded.boot_id,
         started_at = excluded.started_at`
    ).run(process.pid, String(mode || 'web'), Number(port) || 0, String(bootId || ''), startedAt);
  } catch (err) {
    if (inTx && db) {
      try {
        db.exec('ROLLBACK;');
      } catch {}
    }
    if (db) {
      try {
        db.close();
      } catch {}
    }

    if (isBusyError(err)) {
      const holder = tryReadHolderDiagnostic(lockPath);
      const holderHint = holder
        ? `（当前持有者 PID=${holder.pid}, mode=${holder.mode}, port=${holder.port}, startedAt=${holder.started_at}）`
        : '';
      const busyErr = new Error(
        `数据目录已被另一个 Human-AI Studio 实例占用: ${resolvedDir}${holderHint}。请关闭已有实例或指定不同的 --data-dir。`
      );
      busyErr.errorCode = 'DATA_DIR_LOCKED';
      busyErr.lockPath = lockPath;
      busyErr.holder = holder;
      throw busyErr;
    }

    const ioErr = new Error(`获取数据目录独占锁失败 (${lockPath}): ${err?.message || err}`);
    ioErr.errorCode = 'DATA_DIR_LOCK_IO_ERROR';
    ioErr.lockPath = lockPath;
    ioErr.cause = err;
    throw ioErr;
  }

  const updatePort = (actualPort) => {
    if (released || !db || !inTx) return;
    try {
      db.prepare('UPDATE lock_holder SET port = ? WHERE id = 1').run(Number(actualPort) || 0);
    } catch {}
  };

  const release = () => {
    if (released) return;
    released = true;
    if (inTx && db) {
      try {
        db.exec('COMMIT;');
      } catch {
        try {
          db.exec('ROLLBACK;');
        } catch {}
      }
      inTx = false;
    }
    if (db) {
      try {
        db.close();
      } catch {}
      db = null;
    }
  };

  return {
    dataDir: resolvedDir,
    lockPath,
    updatePort,
    release,
    isReleased: () => released,
  };
}
