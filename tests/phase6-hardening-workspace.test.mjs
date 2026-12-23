import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createWarroomServer } from '../server/web-bridge.mjs';
import { createOpenAiCompatPlugin } from '../server/adapters/plugins/openai-compat.mjs';
import { createAuditLogger } from '../server/core/audit-log.mjs';
import { createApprovalGate } from '../server/core/security/approval-gate.mjs';
import { createFileProxy } from '../server/core/security/file-proxy.mjs';
import { createGrantManager } from '../server/core/security/grant-manager.mjs';
import { createChatHistoryService } from '../server/core/memory/chat-history.mjs';
import { createRoomOrchestrator } from '../server/core/orchestrator.mjs';

function makeTempRoot(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const memoryDir = path.join(root, 'memory');
  const outputDir = path.join(root, 'output');
  const runtimeDir = path.join(root, 'runtime');
  const avatarsDir = path.join(root, 'avatars');
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(avatarsDir, { recursive: true });
  return { root, memoryDir, outputDir, runtimeDir, avatarsDir };
}

function httpRequest(urlStr, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let data = null;
          try {
            data = JSON.parse(text);
          } catch {}
          resolve({ statusCode: res.statusCode, headers: res.headers, buf, text, data });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('Phase 6 (P0): .svg avatar upload/access blocked and valid image sets nosniff', async () => {
  const { root, memoryDir, outputDir, runtimeDir, avatarsDir } = makeTempRoot('warroom-p6-svg-');
  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    secretsPath: path.join(root, 'secrets.local.json'),
    agentProfilesPath: path.join(root, 'agent-profiles.json'),
    roomProfilesPath: path.join(root, 'room-profiles.json'),
    workspaceConfigPath: path.join(root, 'workspace-config.json'),
    customAgentsPath: path.join(root, 'custom-agents.json'),
    memoryDir,
    outputDir,
    runtimeDir,
    avatarsDir,
    adapters: [],
  });

  try {
    const info = await srv.start();
    const humanHeaders = { 'X-Human-Token': srv.controlAuth.getHumanToken() };

    const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
    const upBad = await httpRequest(`${info.url}/api/avatar/upload`, {
      method: 'POST',
      headers: humanHeaders,
      body: { filename: 'evil.svg', mimeType: 'image/svg+xml', dataBase64: svgB64, targetId: 'boss' },
    });
    assert.equal(upBad.statusCode, 400);
    assert.equal(upBad.data?.errorCode, 'UNSUPPORTED_AVATAR_TYPE');

    fs.writeFileSync(path.join(avatarsDir, 'evil.svg'), '<svg></svg>', 'utf8');
    const getBad = await httpRequest(`${info.url}/api/avatars/evil.svg`);
    assert.equal(getBad.statusCode, 400);
    assert.equal(getBad.data?.errorCode, 'INVALID_AVATAR_NAME');

    const upOk = await httpRequest(`${info.url}/api/avatar/upload`, {
      method: 'POST',
      headers: humanHeaders,
      body: { filename: 'ok.png', mimeType: 'image/png', dataBase64: PNG_1X1_BASE64, targetId: 'boss' },
    });
    assert.equal(upOk.statusCode, 200);
    const getOk = await httpRequest(`${info.url}${upOk.data.avatarUrl}`);
    assert.equal(getOk.statusCode, 200);
    assert.equal(getOk.headers['x-content-type-options'], 'nosniff');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 6 (P1): custom agent self-loop guard, maxGrantLevel enforcement, and auto-revoke on delete', async () => {
  const { root, memoryDir, outputDir, runtimeDir, avatarsDir } = makeTempRoot('warroom-p6-custom-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    secretsPath: path.join(root, 'secrets.local.json'),
    agentProfilesPath: path.join(root, 'agent-profiles.json'),
    roomProfilesPath: path.join(root, 'room-profiles.json'),
    workspaceConfigPath: path.join(root, 'workspace-config.json'),
    customAgentsPath: path.join(root, 'custom-agents.json'),
    memoryDir,
    outputDir,
    runtimeDir,
    avatarsDir,
    adapters: [],
  });

  try {
    const info = await srv.start();
    const humanHeaders = { 'X-Human-Token': srv.controlAuth.getHumanToken() };

    // 1. Block self-loop pointing to the warroom server's own port
    const loopRes = await httpRequest(`${info.url}/api/agents/custom`, {
      method: 'POST',
      headers: humanHeaders,
      body: {
        id: 'loopbot',
        type: 'openai-compat',
        baseUrl: `http://127.0.0.1:${info.port}/v1`,
        model: 'test',
        requireApiKey: false,
      },
    });
    assert.equal(loopRes.statusCode, 400);
    assert.match(String(loopRes.data?.error), /自环/);

    // 2. Allow local Ollama port (11434) with maxGrantLevel = L1
    const okCreate = await httpRequest(`${info.url}/api/agents/custom`, {
      method: 'POST',
      headers: humanHeaders,
      body: {
        id: 'reviewer-ollama',
        type: 'openai-compat',
        displayName: '审校模型',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5:14b',
        requireApiKey: false,
        maxGrantLevel: 'L1',
        autoReadInWorkMode: true,
      },
    });
    assert.equal(okCreate.statusCode, 200);
    assert.equal(okCreate.data?.agent?.maxGrantLevel, 'L1');
    assert.equal(okCreate.data?.agent?.autoReadInWorkMode, true);

    // 3. Issuing L2 exceeds maxGrantLevel (L1) -> rejected
    const overGrant = await httpRequest(`${info.url}/api/grant`, {
      method: 'POST',
      headers: humanHeaders,
      body: {
        agentId: 'reviewer-ollama',
        level: 'L2',
        executionMode: 'file_proxy',
        allowedPaths: [path.join(root, 'src')],
      },
    });
    assert.equal(overGrant.statusCode, 400);
    assert.equal(overGrant.data?.errorCode, 'GRANT_EXCEEDS_MAX_LEVEL');

    // 4. Issuing L1 succeeds, then deleting custom agent auto-revokes it
    const okGrant = await httpRequest(`${info.url}/api/grant`, {
      method: 'POST',
      headers: humanHeaders,
      body: {
        agentId: 'reviewer-ollama',
        level: 'L1',
        executionMode: 'file_proxy',
        allowedPaths: [path.join(root, 'src')],
        notifyChat: false,
      },
    });
    assert.equal(okGrant.statusCode, 200);
    assert.equal(srv.grantManager.getAgentEffectiveLevel('reviewer-ollama'), 'L1');

    const delRes = await httpRequest(`${info.url}/api/agents/custom/reviewer-ollama`, {
      method: 'DELETE',
      headers: humanHeaders,
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(srv.grantManager.getAgentEffectiveLevel('reviewer-ollama'), 'L0');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 6 (P1): L1 list+read, extended redline blacklist, protected security core, and dynamic workspace switching', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-p6-ws-'));
  const wsA = path.join(root, 'project-a');
  const wsB = path.join(root, 'project-b');
  const fakeWarroom = path.join(root, 'warroom-home');

  fs.mkdirSync(path.join(wsA, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wsA, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(wsA, '.git'), { recursive: true });
  fs.mkdirSync(path.join(wsB, 'app'), { recursive: true });
  fs.mkdirSync(path.join(fakeWarroom, 'data'), { recursive: true });
  fs.mkdirSync(path.join(fakeWarroom, 'server', 'core', 'security'), { recursive: true });

  fs.writeFileSync(path.join(wsA, 'src', 'index.ts'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(wsA, '.env.local'), 'TOKEN=secret\n', 'utf8');
  fs.writeFileSync(path.join(wsA, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};\n', 'utf8');
  fs.writeFileSync(path.join(wsA, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(wsB, 'app', 'main.py'), 'print("project b")\n', 'utf8');
  fs.writeFileSync(path.join(fakeWarroom, 'data', 'secrets.local.json'), '{"key":"secret"}\n', 'utf8');
  fs.writeFileSync(path.join(fakeWarroom, 'server', 'core', 'security', 'guard.mjs'), 'export const ok = true;\n', 'utf8');

  const audit = createAuditLogger({ filePath: path.join(root, 'audit.jsonl') });
  const gate = createApprovalGate({ auditLogger: audit });
  let activeWs = wsA;
  const gm = createGrantManager({
    workspaceRoot: wsA,
    getWorkspaceRoot: () => activeWs,
    configPath: path.join(root, 'permissions.json'),
    approvalGate: gate,
    auditLogger: audit,
  });
  const fp = createFileProxy({
    workspaceRoot: wsA,
    getWorkspaceRoot: () => activeWs,
    warroomRoot: fakeWarroom,
    grantManager: gm,
    approvalGate: gate,
    snapshotRoot: path.join(root, 'snapshots'),
    auditLogger: audit,
  });

  try {
    // L1 in wsA: list + read work, redline blacklist blocks .env.local / node_modules / .git
    const gA = gm.issueGrant({
      agentId: 'reviewer',
      level: 'L1',
      executionMode: 'file_proxy',
      allowedPaths: [wsA],
      actorType: 'human',
      actorId: 'boss',
    });
    assert.equal(gA.ok, true);
    const listA = fp.listDir({ grantId: gA.grant.grant_id, agentId: 'reviewer', targetPath: '.' });
    assert.equal(listA.ok, true);
    assert.ok(listA.entries.some((e) => e.name === 'src' && e.kind === 'dir'));
    assert.ok(!listA.entries.some((e) => e.name === 'node_modules' || e.name === '.git' || e.name === '.env.local'));

    const readA = fp.readFile({ grantId: gA.grant.grant_id, agentId: 'reviewer', targetPath: 'src/index.ts' });
    assert.equal(readA.ok, true);
    assert.match(readA.content, /export const a = 1/);

    assert.equal(
      fp.readFile({ grantId: gA.grant.grant_id, agentId: 'reviewer', targetPath: '.env.local' }).errorCode,
      'REDLINE_PATH_BLOCKED'
    );
    assert.equal(
      fp.readFile({ grantId: gA.grant.grant_id, agentId: 'reviewer', targetPath: 'node_modules/pkg/index.js' }).errorCode,
      'REDLINE_PATH_BLOCKED'
    );

    // Switch workspace dynamically to wsB
    activeWs = wsB;
    gm.setWorkspaceRoot(wsB);
    fp.setWorkspaceRoot(wsB);

    const gB = gm.issueGrant({
      agentId: 'reviewer',
      level: 'L1',
      executionMode: 'file_proxy',
      allowedPaths: [wsB],
      actorType: 'human',
      actorId: 'boss',
    });
    assert.equal(gB.ok, true);
    const readB = fp.readFile({ grantId: gB.grant.grant_id, agentId: 'reviewer', targetPath: 'app/main.py' });
    assert.equal(readB.ok, true);
    assert.match(readB.content, /project b/);

    // Old workspace wsA path is now rejected as outside workspace
    const crossA = fp.readFile({
      grantId: gB.grant.grant_id,
      agentId: 'reviewer',
      targetPath: path.join(wsA, 'src', 'index.ts'),
    });
    assert.equal(crossA.errorCode, 'PATH_OUTSIDE_WORKSPACE');

    // Warroom security core blocks L2 automatic write without explicit approval
    activeWs = fakeWarroom;
    gm.setWorkspaceRoot(fakeWarroom);
    fp.setWorkspaceRoot(fakeWarroom);
    const gWar = gm.issueGrant({
      agentId: 'codex',
      level: 'L2',
      executionMode: 'file_proxy',
      allowedPaths: [fakeWarroom],
      actorType: 'human',
      actorId: 'boss',
    });
    assert.equal(gWar.ok, true);
    const secWrite = fp.writeFile({
      grantId: gWar.grant.grant_id,
      agentId: 'codex',
      targetPath: 'server/core/security/guard.mjs',
      content: 'export const ok = false;\n',
    });
    assert.equal(secWrite.ok, false);
    assert.equal(secWrite.errorCode, 'PROTECTED_SECURITY_CORE_BLOCKED');

    // Warroom data/secrets.local.json remains blocked even with L2 grant on fakeWarroom
    const dataRead = fp.readFile({
      grantId: gWar.grant.grant_id,
      agentId: 'codex',
      targetPath: 'data/secrets.local.json',
    });
    assert.equal(dataRead.errorCode, 'REDLINE_PATH_BLOCKED');
  } finally {
    gm.dispose();
    gate.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 6 (P1): autoReadInWorkMode grants temporary L1 read-back + tree summary and revokes after turn', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-p6-autoread-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'hello.js'), 'export function hi() { return "ok"; }\n', 'utf8');

  const gm = createGrantManager({ workspaceRoot: root, persist: false });
  const fp = createFileProxy({ workspaceRoot: root, grantManager: gm, snapshotRoot: path.join(root, 'snaps') });

  let step = 0;
  let capturedPrompt = '';
  const apiReviewer = createOpenAiCompatPlugin({
    agentId: 'qwen-rev',
    displayName: '千问审查',
    isCustom: true,
    maxGrantLevel: 'L1',
    autoReadInWorkMode: true,
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:14b',
    requireApiKey: false,
    requestFn: async (_url, _headers, payload) => {
      step += 1;
      const userMsg = payload.messages.find((m) => m.role === 'user')?.content || '';
      if (step === 1) {
        capturedPrompt = userMsg;
        return {
          statusCode: 200,
          json: {
            usage: { prompt_tokens: 20, completion_tokens: 10 },
            choices: [
              {
                message: {
                  content:
                    '我先查看目录。\n<room_meta>{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"list","path":"src"}]}</room_meta>',
                },
              },
            ],
          },
        };
      }
      if (step === 2) {
        assert.match(userMsg, /hello\.js/);
        return {
          statusCode: 200,
          json: {
            usage: { prompt_tokens: 20, completion_tokens: 10 },
            choices: [
              {
                message: {
                  content:
                    '再读 hello.js。\n<room_meta>{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"read","path":"src/hello.js"}]}</room_meta>',
                },
              },
            ],
          },
        };
      }
      assert.match(userMsg, /return "ok"/);
      return {
        statusCode: 200,
        json: {
          usage: { prompt_tokens: 20, completion_tokens: 10 },
          choices: [
            {
              message: {
                content: '审查完成：hello.js 返回 "ok"。<room_meta>{"decision":"SPEAK","intent":"review"}</room_meta>',
              },
            },
          ],
        },
      };
    },
  });

  const chatHistory = createChatHistoryService({ filePath: path.join(root, 'chat.json') });
  const orch = createRoomOrchestrator({
    adapters: { 'qwen-rev': apiReviewer },
    grantManager: gm,
    fileProxy: fp,
    chatHistory,
  });

  try {
    assert.equal(gm.getAgentEffectiveLevel('qwen-rev'), 'L0');
    const res = await orch.runMentionTurn({
      content: '@qwen-rev 请审查一下 src 目录代码',
      sender: 'boss',
      scene: 'work',
    });
    assert.equal(res.ok, true);
    assert.equal(step, 3);
    assert.match(capturedPrompt, /当前工作区目录树概览/);
    assert.match(res.results[0].message.content, /审查完成：hello\.js 返回 "ok"/);
    // Auto L1 grant must be revoked immediately after the turn
    assert.equal(gm.getAgentEffectiveLevel('qwen-rev'), 'L0');
  } finally {
    gm.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 6 (UI helper): GET /api/workspace/browse lists drives, shortcuts, and subdirs safely', async () => {
  const { root, memoryDir, outputDir, runtimeDir, avatarsDir } = makeTempRoot('warroom-p6-browse-');
  const subDir = path.join(root, 'my-sub-project');
  fs.mkdirSync(path.join(subDir, 'src'), { recursive: true });

  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    secretsPath: path.join(root, 'secrets.local.json'),
    agentProfilesPath: path.join(root, 'agent-profiles.json'),
    roomProfilesPath: path.join(root, 'room-profiles.json'),
    workspaceConfigPath: path.join(root, 'workspace-config.json'),
    customAgentsPath: path.join(root, 'custom-agents.json'),
    memoryDir,
    outputDir,
    runtimeDir,
    avatarsDir,
    adapters: [],
  });

  try {
    const info = await srv.start();
    const humanHeaders = { 'X-Human-Token': srv.controlAuth.getHumanToken() };

    const res1 = await httpRequest(`${info.url}/api/workspace/browse`, { headers: humanHeaders });
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.data?.ok, true);
    assert.ok(Array.isArray(res1.data?.drives) && res1.data.drives.length >= 1);
    assert.ok(res1.data.dirs.some((d) => d.name === 'my-sub-project'));

    const res2 = await httpRequest(
      `${info.url}/api/workspace/browse?path=${encodeURIComponent(subDir)}`,
      { headers: humanHeaders }
    );
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.data?.parentPath, fs.realpathSync(root));
    assert.ok(res2.data.dirs.some((d) => d.name === 'src'));

    const resBad = await httpRequest(
      `${info.url}/api/workspace/browse?path=${encodeURIComponent(path.join(root, 'missing-dir-xyz'))}`,
      { headers: humanHeaders }
    );
    assert.equal(resBad.statusCode, 400);
    assert.equal(resBad.data?.errorCode, 'INVALID_DIR');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 6 (Clipboard upload): POST /api/upload infers .png extension for extensionless clipboard image', async () => {
  const { root, memoryDir, outputDir, runtimeDir, avatarsDir } = makeTempRoot('warroom-p6-clip-');
  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    secretsPath: path.join(root, 'secrets.local.json'),
    agentProfilesPath: path.join(root, 'agent-profiles.json'),
    roomProfilesPath: path.join(root, 'room-profiles.json'),
    workspaceConfigPath: path.join(root, 'workspace-config.json'),
    customAgentsPath: path.join(root, 'custom-agents.json'),
    memoryDir,
    outputDir,
    runtimeDir,
    avatarsDir,
    adapters: [],
  });

  const png1x1Base64 = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  ).toString('base64');

  try {
    const info = await srv.start();
    const humanHeaders = {
      'X-Human-Token': srv.controlAuth.getHumanToken(),
      'Content-Type': 'application/json',
    };

    const upRes = await httpRequest(`${info.url}/api/upload`, {
      method: 'POST',
      headers: humanHeaders,
      body: JSON.stringify({
        filename: 'blob',
        mimeType: 'image/png',
        dataBase64: `data:image/png;base64,${png1x1Base64}`,
      }),
    });
    assert.equal(upRes.statusCode, 200);
    assert.equal(upRes.data?.ok, true);
    assert.equal(upRes.data?.originalName, 'blob.png');
    assert.match(String(upRes.data?.storedName || ''), /^upload-[a-f0-9]{16}\.png$/);
    assert.match(String(upRes.data?.relativePath || ''), /^output\/uploads\/upload-[a-f0-9]{16}\.png$/);

    const previewRes = await fetch(`${info.url}/api/upload/file?id=${encodeURIComponent(upRes.data.id)}`);
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get('content-type'), 'image/png');
    assert.match(String(previewRes.headers.get('content-disposition') || ''), /^inline;/);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 6 (PWA manifest): static webNextDistDir serves /manifest.webmanifest with manifest MIME', async () => {
  const { root, memoryDir, outputDir, runtimeDir, avatarsDir } = makeTempRoot('warroom-p6-pwa-');
  const distDir = path.join(root, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8');
  fs.writeFileSync(
    path.join(distDir, 'manifest.webmanifest'),
    JSON.stringify({ name: 'Human-AI Studio', short_name: '人机工作室', display: 'standalone' }),
    'utf8'
  );

  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    webNextDistDir: distDir,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    secretsPath: path.join(root, 'secrets.local.json'),
    agentProfilesPath: path.join(root, 'agent-profiles.json'),
    roomProfilesPath: path.join(root, 'room-profiles.json'),
    workspaceConfigPath: path.join(root, 'workspace-config.json'),
    customAgentsPath: path.join(root, 'custom-agents.json'),
    memoryDir,
    outputDir,
    runtimeDir,
    avatarsDir,
    adapters: [],
  });

  try {
    const info = await srv.start();
    const res = await fetch(`${info.url}/manifest.webmanifest`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
    const body = await res.json();
    assert.equal(body.short_name, '人机工作室');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
