import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { buildCodexEnv, createCodexAdapter } from '../server/adapters/codex-adapter.mjs';
import { createDeepSeekAdapter } from '../server/adapters/deepseek-adapter.mjs';
import { buildProxyConfig, createConfigCenter } from '../server/config/index.mjs';
import { createWarroomServer } from '../server/web-bridge.mjs';

function httpJson(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname + url.search,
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
          resolve({ statusCode: res.statusCode, raw, data, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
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

test('Phase 2: ConfigCenter secrets, proxyConfig builder, agentProfiles, and onChange', () => {
  const { root } = makeTempRoot('warroom-p2-cfg-');
  try {
    const cc = createConfigCenter({
      secretsPath: path.join(root, 'secrets.local.json'),
      agentProfilesPath: path.join(root, 'agent-profiles.json'),
      profilePath: path.join(root, 'profile.md'),
    });

    const events = [];
    const unsub = cc.onChange((ev) => events.push(ev));

    // Preserve on undefined, save on non-empty, delete on ''
    cc.saveSecrets({ deepseekApiKey: 'sk-1234', proxyUrl: 'http://127.0.0.1:7890' });
    cc.saveSecrets({ deepseekModel: 'deepseek-reasoner' }); // deepseekApiKey undefined -> preserved
    let s = cc.loadSecrets();
    assert.equal(s.deepseekApiKey, 'sk-1234');
    assert.equal(s.deepseekModel, 'deepseek-reasoner');
    assert.deepEqual(buildProxyConfig(s), {
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      noProxy: '127.0.0.1,localhost,api.deepseek.com',
    });

    cc.saveSecrets({ deepseekApiKey: '', proxyUrl: '' });
    s = cc.loadSecrets();
    assert.equal(s.deepseekApiKey, undefined);
    assert.equal(buildProxyConfig(s), null);
    assert.equal(buildProxyConfig({ proxyUrl: 'not-a-url' }), null);
    assert.equal(buildProxyConfig({ proxyUrl: 'ftp://127.0.0.1:21' }), null);

    // Agent profiles update + reset + onChange
    const up = cc.updateSettings({
      proxyUrl: 'http://127.0.0.1:18888',
      agentProfiles: {
        codex: { displayName: '银白龙娘', role: '架构与测试' },
      },
    });
    assert.equal(events.length, 1);
    assert.equal(up.agentProfiles.codex.displayName, '银白龙娘');
    assert.equal(up.proxyConfig?.httpsProxy, 'http://127.0.0.1:18888');

    const resetRes = cc.updateSettings({
      agentProfiles: { codex: { reset: true } },
    });
    assert.equal(resetRes.agentProfiles.codex.displayName, 'Codex++');
    unsub();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2: POST /api/settings hot-reloads dafeiyu model/key, agentProfiles, and Codex proxyConfig without restart', async () => {
  const { root, memoryDir, outputDir, runtimeDir } = makeTempRoot('warroom-p2-hot-');
  const secretsPath = path.join(root, 'secrets.local.json');
  const agentProfilesPath = path.join(root, 'agent-profiles.json');
  const codexAdapter = createCodexAdapter({
    agentId: 'codex',
    displayName: '🤖 Codex++',
    sandboxDir: path.join(memoryDir, 'sandbox', 'codex'),
  });
  const dafeiyuAdapter = createDeepSeekAdapter({
    agentId: 'dafeiyu',
    displayName: '🐟 大肥鱼',
    model: 'deepseek-chat',
    apiKey: '',
    secretsPath,
  });

  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    secretsPath,
    agentProfilesPath,
    memoryDir,
    outputDir,
    runtimeDir,
    adapters: [codexAdapter, dafeiyuAdapter],
  });

  try {
    const info = await srv.start();
    const baseUrl = info.url;

    // 1. Update ONLY deepseekModel & deepseekApiKey (without agentProfiles) -> still hot-reloads dafeiyu!
    const r1 = await httpJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      body: {
        deepseekModel: 'deepseek-reasoner',
        deepseekApiKey: 'sk-hot-test',
        proxyUrl: 'http://127.0.0.1:17890',
      },
    });
    assert.equal(r1.statusCode, 200);
    assert.equal(r1.data?.ok, true);
    assert.equal(dafeiyuAdapter.model, 'deepseek-reasoner');
    assert.equal(dafeiyuAdapter._explicitApiKey, 'sk-hot-test');
    assert.equal(dafeiyuAdapter.proxyConfig?.httpsProxy, 'http://127.0.0.1:17890');
    assert.equal(codexAdapter.proxyConfig?.httpsProxy, 'http://127.0.0.1:17890');

    const codexEnv = buildCodexEnv({ sourceEnv: { PATH: 'C:\\Windows' }, proxyConfig: codexAdapter.proxyConfig });
    assert.equal(codexEnv.HTTP_PROXY, 'http://127.0.0.1:17890');
    assert.equal(codexEnv.HTTPS_PROXY, 'http://127.0.0.1:17890');
    assert.ok(codexEnv.NO_PROXY);

    // 2. Update agentProfiles -> updates SQLite agents & adapter displayName/persona
    const r2 = await httpJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      body: {
        agentProfiles: {
          codex: { displayName: '银白龙娘', emoji: '🐉', role: '硬核架构', persona: '你是银白龙娘。' },
        },
        proxyUrl: '',
      },
    });
    assert.equal(r2.statusCode, 200);
    assert.equal(codexAdapter.displayName, '🐉 银白龙娘');
    assert.equal(codexAdapter.persona, '你是银白龙娘。');
    assert.equal(codexAdapter.proxyConfig, null);
    assert.equal(dafeiyuAdapter.proxyConfig, null);

    const dbRow = srv.db.prepare("SELECT display_name, emoji, role FROM agents WHERE id = 'codex'").get();
    assert.equal(dbRow.display_name, '银白龙娘');
    assert.equal(dbRow.emoji, '🐉');
    assert.equal(dbRow.role, '硬核架构');

    // 3. Modular route parity check (settings, remote-info, post note:self, task/create, blackboard, grant/revoke, upload)
    const humanHeaders = { 'X-Human-Token': srv.controlAuth.getHumanToken() };

    const stRes = await httpJson(`${baseUrl}/api/state`);
    assert.equal(stRes.statusCode, 200);
    assert.equal(stRes.data?.ok, true);

    const cfgRes = await httpJson(`${baseUrl}/api/settings`);
    assert.equal(cfgRes.statusCode, 200);
    assert.equal(cfgRes.data?.settings?.dafeiyu?.model, 'deepseek-reasoner');

    const remRes = await httpJson(`${baseUrl}/api/remote-info`);
    assert.equal(remRes.statusCode, 200);
    assert.ok(remRes.data?.token);

    const noteRes = await httpJson(`${baseUrl}/api/post`, {
      method: 'POST',
      body: { sender: 'boss', topic: 'note:self', content: '阶段二备忘测试' },
    });
    assert.equal(noteRes.statusCode, 200);
    assert.equal(noteRes.data?.orchestrated, false);

    const taskRes = await httpJson(`${baseUrl}/api/task/create`, {
      method: 'POST',
      body: { title: 'Phase 2 Parity Task', description: 'Verify modular tasks route', autoDispatch: false },
    });
    assert.equal(taskRes.statusCode, 200);
    assert.equal(taskRes.data?.ok, true);

    const bbRes = await httpJson(`${baseUrl}/api/blackboard/decide`, {
      method: 'POST',
      headers: humanHeaders,
      body: { kind: 'goal', goal: 'Phase 2 Modular Target' },
    });
    assert.equal(bbRes.statusCode, 200);
    assert.equal(bbRes.data?.ok, true);

    const pinRes = await httpJson(`${baseUrl}/api/blackboard/pin`, {
      method: 'POST',
      headers: humanHeaders,
      body: { text: 'Phase 2 Pin Card' },
    });
    assert.equal(pinRes.statusCode, 200);
    assert.equal(pinRes.data?.ok, true);

    const grantRes = await httpJson(`${baseUrl}/api/grant`, {
      method: 'POST',
      headers: humanHeaders,
      body: { agentId: 'codex', level: 'L2', executionMode: 'file_proxy', notifyChat: false },
    });
    assert.equal(grantRes.statusCode, 200);
    assert.equal(grantRes.data?.ok, true);

    const revokeRes = await httpJson(`${baseUrl}/api/revoke`, {
      method: 'POST',
      headers: humanHeaders,
      body: { agentId: 'codex', notifyChat: false },
    });
    assert.equal(revokeRes.statusCode, 200);
    assert.equal(revokeRes.data?.ok, true);

    const upRes = await httpJson(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: humanHeaders,
      body: {
        filename: 'p2.txt',
        mimeType: 'text/plain',
        dataBase64: `data:text/plain;base64,${Buffer.from('ok', 'utf8').toString('base64')}`,
      },
    });
    assert.equal(upRes.statusCode, 200);
    assert.equal(upRes.data?.ok, true);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
