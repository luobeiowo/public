import { createFixtureDir, removeFixtureDir } from './temp-fixture.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkVersionSync } from '../scripts/check-version-sync.mjs';
import { acquireDataDirLock } from '../server/core/instance-lock.mjs';
import { discoverBridgeEndpoint, readRuntimeInfo, SERVICE_NAME } from '../server/core/runtime-discovery.mjs';
import { createMcpBridgeClient } from '../server/mcp-server.mjs';
import { createWarroomServer } from '../server/web-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const CURRENT_VERSION = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version;

function makeTempDir(prefix) {
  return createFixtureDir(prefix);
}

function httpReq(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port || 80),
        path: u.pathname + u.search,
        method,
        headers: {
          ...headers,
          ...(payload !== null
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload, 'utf8') }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {}
          resolve({ statusCode: res.statusCode || 0, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function extractCookies(setCookieHeader) {
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  return arr.map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
}

test('version sync script passes for current version and rejects mismatched release tag', () => {
  const okRes = checkVersionSync({ rootDir: PROJECT_ROOT, tag: `v${CURRENT_VERSION}` });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.version, CURRENT_VERSION);

  const badRes = checkVersionSync({ rootDir: PROJECT_ROOT, tag: 'v0.0.0-mismatch' });
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.some((e) => e.includes('发布标签')));
});

test('SQLite data-dir lock prevents concurrent writers on same dir and allows distinct dirs', () => {
  const dirA = makeTempDir('warroom-lock-a-');
  const dirB = makeTempDir('warroom-lock-b-');
  const lockA = acquireDataDirLock({ dataDir: dirA, mode: 'desktop', port: 19001, bootId: 'boot_a' });
  try {
    assert.throws(
      () => acquireDataDirLock({ dataDir: dirA, mode: 'web', port: 18960, bootId: 'boot_dup' }),
      (err) => err?.errorCode === 'DATA_DIR_LOCKED'
    );
    const lockB = acquireDataDirLock({ dataDir: dirB, mode: 'desktop', port: 19002, bootId: 'boot_b' });
    lockB.release();
  } finally {
    lockA.release();
  }

  // Re-acquiring after release must succeed
  const lockA2 = acquireDataDirLock({ dataDir: dirA, mode: 'web', port: 18960, bootId: 'boot_a2' });
  lockA2.release();
  removeFixtureDir(dirA);
  removeFixtureDir(dirB);
});

test('desktop mode enforces instance_token, single-use ticket, Origin/Host checks, and dynamic port discovery', async () => {
  const dataDir = makeTempDir('warroom-desktop-auth-');
  const token = 'test_inst_token_0123456789abcdef';
  process.env.WARROOM_INSTANCE_TOKEN = token;

  const srv = createWarroomServer({
    port: 0,
    host: '0.0.0.0', // must be overridden to 127.0.0.1 in desktop mode
    desktopMode: true,
    dataDir,
    adapters: [],
  });
  // Token must be scrubbed from process.env immediately
  assert.equal(process.env.WARROOM_INSTANCE_TOKEN, undefined);

  const info = await srv.start();
  try {
    assert.equal(info.host, '127.0.0.1');
    assert.ok(info.port > 0);
    assert.equal(info.service, SERVICE_NAME);
    assert.equal(info.mode, 'desktop');

    // runtime.json must exist and never contain tokens
    const rt = readRuntimeInfo(dataDir);
    assert.equal(rt?.port, info.port);
    assert.equal(rt?.bootId, info.bootId);
    const rawRt = fs.readFileSync(path.join(dataDir, 'runtime.json'), 'utf8');
    assert.equal(rawRt.includes(token), false);

    // Health with valid instance token returns pid and explicit Content-Length (no chunked)
    const hOk = await httpReq(`${info.url}/api/health`, {
      headers: { 'X-Instance-Token': token },
    });
    assert.equal(hOk.statusCode, 200);
    assert.equal(hOk.headers['content-length'], String(Buffer.byteLength(hOk.text, 'utf8')));
    assert.equal(hOk.headers['transfer-encoding'], undefined);
    assert.equal(hOk.json?.service, SERVICE_NAME);
    assert.equal(hOk.json?.version, CURRENT_VERSION);
    assert.equal(hOk.json?.bootId, info.bootId);
    assert.equal(hOk.json?.pid, process.pid);

    const hBad = await httpReq(`${info.url}/api/health`, {
      headers: { 'X-Instance-Token': 'wrong-token' },
    });
    assert.equal(hBad.statusCode, 401);

    // Unauthenticated loopback request must be rejected in desktop mode
    const unauthState = await httpReq(`${info.url}/api/state`);
    assert.equal(unauthState.statusCode, 401);

    // Issue single-use ticket via management token (explicit Content-Length, no chunked)
    const tkRes = await httpReq(`${info.url}/api/desktop/ticket`, {
      method: 'POST',
      headers: { 'X-Instance-Token': token },
    });
    assert.equal(tkRes.statusCode, 200);
    assert.equal(tkRes.headers['content-length'], String(Buffer.byteLength(tkRes.text, 'utf8')));
    assert.equal(tkRes.headers['transfer-encoding'], undefined);
    const ticket = tkRes.json?.ticket;
    assert.ok(ticket);

    // Redeem ticket -> 302 clean redirect + HttpOnly cookies
    const redeemRes = await httpReq(`${info.url}/?ticket=${encodeURIComponent(ticket)}`);
    assert.equal(redeemRes.statusCode, 302);
    assert.equal(redeemRes.headers.location, '/');
    const cookieHeader = extractCookies(redeemRes.headers['set-cookie']);
    assert.ok(cookieHeader.includes('warroom_desktop_session='));
    assert.ok(cookieHeader.includes('warroom_human_token='));

    // Reusing the same ticket must fail (single-use)
    const replayRes = await httpReq(`${info.url}/?ticket=${encodeURIComponent(ticket)}`);
    assert.equal(replayRes.statusCode, 401);

    // Authenticated session can read /api/state and gets runtime metadata
    const stateRes = await httpReq(`${info.url}/api/state`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(stateRes.statusCode, 200);
    assert.equal(stateRes.json?.runtime?.mode, 'desktop');
    assert.equal(stateRes.json?.runtime?.bootId, info.bootId);
    assert.equal(stateRes.json?.runtime?.port, info.port);

    // Cross-origin request with valid cookie must be rejected
    const badOriginRes = await httpReq(`${info.url}/api/state`, {
      headers: { Cookie: cookieHeader, Origin: 'http://evil.example' },
    });
    assert.equal(badOriginRes.statusCode, 403);

    // Discovery via runtime.json finds verified dynamic port
    const discovered = await discoverBridgeEndpoint({ dataDir });
    assert.equal(discovered.source, 'runtime.json');
    assert.equal(discovered.port, info.port);
    assert.equal(discovered.bootId, info.bootId);

    // Concurrent second server on same dataDir must fail with DATA_DIR_LOCKED without touching keys
    assert.throws(
      () =>
        createWarroomServer({
          port: 0,
          desktopMode: false,
          dataDir,
          adapters: [],
        }),
      (err) => err?.errorCode === 'DATA_DIR_LOCKED'
    );

    // Verify /api/shutdown emits exact Content-Length and avoids chunked encoding
    const shutdownRes = await httpReq(`${info.url}/api/shutdown`, {
      method: 'POST',
      headers: { 'X-Instance-Token': token },
      body: {},
    });
    assert.equal(shutdownRes.statusCode, 200);
    assert.equal(shutdownRes.headers['content-length'], String(Buffer.byteLength(shutdownRes.text, 'utf8')));
    assert.equal(shutdownRes.headers['transfer-encoding'], undefined);
  } finally {
    await srv.close();
  }

  // runtime.json must be cleaned up on graceful close
  assert.equal(fs.existsSync(path.join(dataDir, 'runtime.json')), false);
  removeFixtureDir(dataDir);
});

test('desktop child process emits ready JSON, exits 75 on /api/restart, and exits 0 on stdin EOF', async () => {
  const dataDir = makeTempDir('warroom-desktop-proc-');
  const token = 'proc_test_token_abcdef0123456789';
  const entry = path.join(PROJECT_ROOT, 'server', 'web-bridge.mjs');

  const spawnDesktop = () =>
    spawn(process.execPath, [entry, '--host', '127.0.0.1', '--port', '0', '--desktop-mode', '--data-dir', dataDir], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, WARROOM_INSTANCE_TOKEN: token },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

  const waitForReady = (child) =>
    new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Timed out waiting for ready JSON')), 10000);
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) continue;
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed?.event === 'ready' && parsed?.service === SERVICE_NAME) {
              clearTimeout(timer);
              resolve(parsed);
            }
          } catch {}
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Child exited early with code ${code}`));
      });
    });

  // 1. Test /api/restart -> exit code 75 (no detached respawn)
  const child1 = spawnDesktop();
  try {
    const ready1 = await waitForReady(child1);
    assert.ok(ready1.port > 0);
    assert.equal(ready1.mode, 'desktop');

    const exitPromise1 = new Promise((resolve) => child1.once('exit', (code) => resolve(code)));
    const restartRes = await httpReq(`http://127.0.0.1:${ready1.port}/api/restart`, {
      method: 'POST',
      headers: { 'X-Instance-Token': token },
    });
    assert.equal(restartRes.statusCode, 200);
    assert.equal(restartRes.json?.mode, 'desktop');
    const code1 = await exitPromise1;
    assert.equal(code1, 75);
  } finally {
    if (child1.exitCode === null) child1.kill();
  }

  // 2. Test stdin EOF -> graceful exit code 0
  const child2 = spawnDesktop();
  try {
    const ready2 = await waitForReady(child2);
    assert.ok(ready2.port > 0);
    const exitPromise2 = new Promise((resolve) => child2.once('exit', (code) => resolve(code)));
    child2.stdin.end();
    const code2 = await exitPromise2;
    assert.equal(code2, 0);
  } finally {
    if (child2.exitCode === null) child2.kill();
  }

  removeFixtureDir(dataDir);
});

test('MCP bridge client discovers dynamic port from runtime.json and re-handshakes across port changes', async () => {
  const dataDir = makeTempDir('warroom-mcp-discover-');

  const srv1 = createWarroomServer({ port: 0, host: '127.0.0.1', dataDir });
  const info1 = await srv1.start();
  let srv2 = null;
  try {
    const client = createMcpBridgeClient({
      baseUrl: '',
      dataDir,
      agentId: 'hakimi',
    });
    await client.openSession();
    const st1 = await client.callTool('warroom_status');
    assert.equal(st1.ok, true);

    // Close server 1 and start server 2 on a brand-new random port
    await srv1.close();
    srv2 = createWarroomServer({ port: 0, host: '127.0.0.1', dataDir });
    const info2 = await srv2.start();
    assert.notEqual(info2.bootId, info1.bootId);

    // Next read call must auto-rediscover runtime.json, re-read rotated bootstrap key, and succeed
    const st2 = await client.callTool('warroom_status');
    assert.equal(st2.ok, true);
    await client.close();
  } finally {
    await srv1.close().catch(() => {});
    if (srv2) await srv2.close().catch(() => {});
    removeFixtureDir(dataDir);
  }
});
