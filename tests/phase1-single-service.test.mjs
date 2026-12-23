import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { BaseAgentAdapter, ADAPTER_MODES } from '../server/adapters/base-adapter.mjs';
import { createWarroomServer } from '../server/web-bridge.mjs';

function rawHttpRequest({ host = '127.0.0.1', port, reqPath, method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: host,
        port: Number(port),
        path: reqPath,
        method,
        headers: {
          ...headers,
          ...(payload !== null
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = JSON.parse(raw);
          } catch {}
          resolve({ statusCode: res.statusCode, headers: res.headers, raw, data });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

class StubPushAdapter extends BaseAgentAdapter {
  constructor(agentId, handler) {
    super({ agentId, mode: ADAPTER_MODES.PUSH, displayName: agentId });
    this.handler = handler;
  }
  async healthCheck() {
    return { ok: true, agentId: this.agentId, mode: this.mode };
  }
  async abort(invocationId) {
    return { ok: true, invocationId, status: 'not_running', verifiedTerminated: true, survivingPids: [] };
  }
  async invoke(context, grant) {
    return this.handler(context, grant);
  }
}

function makeTempRoot(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const memoryDir = path.join(root, 'memory');
  const outputDir = path.join(root, 'output');
  const runtimeDir = path.join(root, 'runtime');
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  return { root, memoryDir, outputDir, runtimeDir };
}

test('Phase 1: single-service hosts web-next/dist on /, /legacy fallback, MIME/cache headers, and blocks path traversal', async () => {
  const { root, memoryDir, outputDir, runtimeDir } = makeTempRoot('warroom-p1-static-');
  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    memoryDir,
    outputDir,
    runtimeDir,
    adapters: [
      new StubPushAdapter('codex', async () => ({ ok: true, state: 'completed', parsed: { decision: 'PASS', reason: 'ok', message: '' } })),
    ],
  });

  try {
    const info = await srv.start();
    const { port } = info;

    // 1. GET / serves built web-next/dist/index.html with no-store
    const rootRes = await rawHttpRequest({ port, reqPath: '/' });
    assert.equal(rootRes.statusCode, 200);
    assert.match(String(rootRes.headers['content-type'] || ''), /text\/html/);
    assert.equal(rootRes.headers['cache-control'], 'no-store');
    assert.match(rootRes.raw, /<div id="root"><\/div>/);

    // 2. Referenced /assets/*.js and /assets/*.css serve 200 with immutable cache & correct MIME
    const jsMatch = /src="(\/assets\/[^"]+\.js)"/.exec(rootRes.raw);
    const cssMatch = /href="(\/assets\/[^"]+\.css)"/.exec(rootRes.raw);
    assert.ok(jsMatch, 'dist/index.html should reference /assets/*.js');
    assert.ok(cssMatch, 'dist/index.html should reference /assets/*.css');

    const jsRes = await rawHttpRequest({ port, reqPath: jsMatch[1] });
    assert.equal(jsRes.statusCode, 200);
    assert.match(String(jsRes.headers['content-type'] || ''), /text\/javascript/);
    assert.match(String(jsRes.headers['cache-control'] || ''), /immutable/);

    const cssRes = await rawHttpRequest({ port, reqPath: cssMatch[1] });
    assert.equal(cssRes.statusCode, 200);
    assert.match(String(cssRes.headers['content-type'] || ''), /text\/css/);
    assert.match(String(cssRes.headers['cache-control'] || ''), /immutable/);

    // 3. GET /legacy serves legacy web/dashboard.html
    const legacyRes = await rawHttpRequest({ port, reqPath: '/legacy' });
    assert.equal(legacyRes.statusCode, 200);
    assert.equal(legacyRes.headers['cache-control'], 'no-store');
    assert.match(legacyRes.raw, /approvalGateBar/);

    // 4. Path traversal attempts are blocked with 403 PATH_TRAVERSAL_BLOCKED
    for (const badPath of ['/../package.json', '/..%2fpackage.json', '/assets/..%2f..%2fpackage.json']) {
      const badRes = await rawHttpRequest({ port, reqPath: badPath });
      assert.equal(badRes.statusCode, 403, `Expected 403 for ${badPath}, got ${badRes.statusCode}`);
      assert.equal(badRes.data?.errorCode, 'PATH_TRAVERSAL_BLOCKED');
    }
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 1: missing web-next/dist falls back cleanly to legacy dashboard on /', async () => {
  const { root, memoryDir, outputDir, runtimeDir } = makeTempRoot('warroom-p1-fallback-');
  const emptyDistDir = path.join(root, 'missing-dist');
  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    memoryDir,
    outputDir,
    runtimeDir,
    webNextDistDir: emptyDistDir,
    adapters: [
      new StubPushAdapter('codex', async () => ({ ok: true, state: 'completed', parsed: { decision: 'PASS', reason: 'ok', message: '' } })),
    ],
  });

  try {
    const info = await srv.start();
    const res = await rawHttpRequest({ port: info.port, reqPath: '/' });
    assert.equal(res.statusCode, 200);
    assert.match(res.raw, /approvalGateBar/);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 1: attachment upload -> preview/download -> revoke -> restore lifecycle & cross-review mode', async () => {
  const { root, memoryDir, outputDir, runtimeDir } = makeTempRoot('warroom-p1-flow-');
  const calls = [];
  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    memoryDir,
    outputDir,
    runtimeDir,
    adapters: [
      new StubPushAdapter('codex', async () => {
        calls.push('codex');
        return {
          ok: true,
          state: 'completed',
          parsed: { ok: true, decision: 'SPEAK', intent: 'proposal', publicMessage: '主笔方案已提交。' },
        };
      }),
      new StubPushAdapter('hakimi', async () => {
        calls.push('hakimi');
        return {
          ok: true,
          state: 'completed',
          parsed: { ok: true, decision: 'SPEAK', intent: 'review_approved', publicMessage: '互审通过。' },
        };
      }),
    ],
  });

  try {
    const info = await srv.start();
    const { port } = info;
    const humanToken = srv.controlAuth.getHumanToken();
    const humanHeaders = { 'X-Human-Token': humanToken };

    // 1. Upload -> Download -> Revoke -> Blocked -> Restore -> Download
    const sampleText = 'Phase 1 attachment lifecycle check';
    const upRes = await rawHttpRequest({
      port,
      reqPath: '/api/upload',
      method: 'POST',
      headers: humanHeaders,
      body: {
        filename: 'phase1-note.txt',
        mimeType: 'text/plain',
        dataBase64: `data:text/plain;base64,${Buffer.from(sampleText, 'utf8').toString('base64')}`,
      },
    });
    assert.equal(upRes.statusCode, 200);
    assert.equal(upRes.data?.ok, true);
    const uploadId = upRes.data.id;

    const dl1 = await rawHttpRequest({ port, reqPath: `/api/upload/file?id=${uploadId}` });
    assert.equal(dl1.statusCode, 200);
    assert.equal(dl1.raw, sampleText);

    const revRes = await rawHttpRequest({
      port,
      reqPath: '/api/upload/revoke',
      method: 'POST',
      headers: humanHeaders,
      body: { id: uploadId, mode: 'revoke' },
    });
    assert.equal(revRes.statusCode, 200);
    assert.equal(revRes.data?.ok, true);

    const dlBlocked = await rawHttpRequest({ port, reqPath: `/api/upload/file?id=${uploadId}` });
    assert.equal(dlBlocked.statusCode, 403);
    assert.equal(dlBlocked.data?.errorCode, 'UPLOAD_REVOKED');

    const restoreRes = await rawHttpRequest({
      port,
      reqPath: '/api/upload/restore',
      method: 'POST',
      headers: humanHeaders,
      body: { id: uploadId },
    });
    assert.equal(restoreRes.statusCode, 200);
    assert.equal(restoreRes.data?.ok, true);

    const dl2 = await rawHttpRequest({ port, reqPath: `/api/upload/file?id=${uploadId}` });
    assert.equal(dl2.statusCode, 200);
    assert.equal(dl2.raw, sampleText);

    // 2. Cross-review mode via POST /api/post
    const postRes = await rawHttpRequest({
      port,
      reqPath: '/api/post',
      method: 'POST',
      headers: humanHeaders,
      body: {
        sender: 'boss',
        topic: 'general',
        chatMode: 'cross-review',
        authorAgent: 'codex',
        reviewerAgent: 'hakimi',
        content: '请对阶段一单服务改造做交叉互审',
        wait: true,
      },
    });
    assert.equal(postRes.statusCode, 200);
    assert.equal(postRes.data?.ok, true);
    assert.deepEqual(calls, ['codex', 'hakimi']);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
