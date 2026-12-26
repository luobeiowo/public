import test from 'node:test';
import { createFixtureDir, removeFixtureDir } from './temp-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { buildCodexEnv, createCodexAdapter } from '../server/adapters/codex-adapter.mjs';
import { createDeepSeekAdapter, getJsonHttps, postJsonHttps } from '../server/adapters/deepseek-adapter.mjs';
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

test('explicit proxy carries GET and POST inside CONNECT, while noProxy keeps direct traffic', async () => {
  const seen = [];
  const proxy = http.createServer((req, res) => {
    res.setHeader('Connection', 'close');
    res.end(JSON.stringify({ direct: true }));
  });
  const tunnels = new Set();
  proxy.on('connect', (req, socket) => {
    tunnels.add(socket);
    socket.on('close', () => tunnels.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.once('data', bytes => {
      if (bytes[0] === 0x16) {
        seen.push('TLS');
        socket.destroy(); // 仅确认握手抵达隧道，不需要外部服务或信任测试证书。
        return;
      }
      seen.push(bytes.toString().split(' ')[0]);
      socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}');
    });
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  try {
    const url = 'http://127.0.0.1:' + proxy.address().port;
    const options = { proxyConfig: buildProxyConfig({ proxyUrl: url }, { noProxy: 'localhost' }), timeoutMs: 2000 };
    const direct = { proxyConfig: buildProxyConfig({ proxyUrl: url }) };
    assert.equal((await getJsonHttps(url, {}, direct)).json.direct, true);
    assert.equal((await postJsonHttps(url, {}, {}, direct)).json.direct, true);
    assert.deepEqual(seen, []);
    assert.deepEqual((await postJsonHttps(url, {}, {}, options)).json, {});
    assert.deepEqual((await getJsonHttps(url, {}, options)).json, {});
    const secure = url.replace('http:', 'https:');
    await assert.rejects(getJsonHttps(secure, {}, options));
    await assert.rejects(postJsonHttps(secure, {}, {}, options));
    assert.deepEqual(seen, ['POST', 'GET', 'TLS', 'TLS']);
  } finally {
    for (const socket of tunnels) socket.destroy();
    await new Promise(resolve => proxy.close(resolve));
  }
});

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

test('settings: no-op saves leave disk alone, updates never seed members, explicit proxy can be cleared', async () => {
  const root = createFixtureDir('warroom-settings-diff-');
  const start = () => createWarroomServer({ host: '127.0.0.1', port: 0, dataDir: root, workspaceRoot: root, isCodexAvailable: false });
  let srv = start();
  try {
    const { url } = await srv.start();
    const post = async (body) => {
      const res = await httpJson(url + '/api/settings', { method: 'POST', body });
      assert.equal(res.statusCode, 200);
      return res.data;
    };
    const { settings: s } = (await httpJson(url + '/api/settings')).data;
    const emptyRoster = fs.readFileSync(path.join(root, 'roster.json'), 'utf8');
    assert.equal((await post({})).changed, false);
    assert.equal((await post({
      agentProfiles: s.agentProfiles, roomProfiles: s.roomProfiles, workspaceRoot: s.workspaceRoot,
      deepseekModel: s.dafeiyu.model, openaiModel: s.codex.model, openaiBaseUrl: s.codex.baseUrl,
      geminiModel: s.gemini.model, geminiSearchGrounding: s.gemini.searchGrounding, proxyUrl: '',
    })).changed, false);
    for (const name of ['agent-profiles.json', 'room-profiles.json', 'workspace-config.json', 'secrets.local.json']) {
      assert.equal(fs.existsSync(path.join(root, name)), false, name);
    }
    const boss = { displayName: '测试用户' };
    assert.equal((await post({ agentProfiles: { boss } })).changed, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'agent-profiles.json'))), { boss });
    assert.equal(fs.existsSync(path.join(root, 'secrets.local.json')), false);
    assert.equal((await post({ agentProfiles: { boss } })).changed, false);
    const proxyUrl = 'http://127.0.0.1:7890';
    const secrets = path.join(root, 'secrets.local.json');
    assert.equal((await post({ proxyUrl })).settings.proxyUrl, proxyUrl);
    const badProxy = await httpJson(url + '/api/settings', { method: 'POST', body: { proxyUrl: 'invalid-url' } });
    assert.equal(badProxy.statusCode, 400);
    assert.equal(JSON.parse(fs.readFileSync(secrets)).proxyUrl, proxyUrl);
    fs.utimesSync(secrets, 1000, 1000);
    const before = fs.statSync(secrets).mtimeMs;
    assert.equal((await post({ proxyUrl })).changed, false);
    assert.equal(fs.statSync(secrets).mtimeMs, before);
    assert.equal((await post({ proxyUrl: '' })).settings.proxyUrl, '');
    assert.equal((await post({ deepseekApiKey: 'test-only-config-key' })).changed, true);
    assert.equal((await post({ deepseekApiKey: '   ' })).changed, false);
    const invalid = await httpJson(url + '/api/settings', {
      method: 'POST', body: { deepseekApiKey: 'YOUR_API_KEY_HERE', proxyUrl },
    });
    assert.equal(invalid.statusCode, 400);
    assert.deepEqual(JSON.parse(fs.readFileSync(secrets)), { deepseekApiKey: 'test-only-config-key' });
    const check = async (base) => {
      const { data } = await httpJson(base + '/api/state');
      assert.equal(data.onboarding.hasAnyApiKey, true);
      assert.equal(data.onboarding.needsSetup, true);
      assert.equal(data.settings.proxyUrl, '');
      assert.deepEqual(data.kernel.adapterRoster, []);
      assert.equal(fs.readFileSync(path.join(root, 'roster.json'), 'utf8'), emptyRoster);
    };
    await check(url);
    await srv.close();
    srv = start();
    await check((await srv.start()).url);
  } finally {
    await srv.close();
    removeFixtureDir(root);
  }
});

test('disabling and removing the last imported member survives restarts without changing the legacy archive', async () => {
  const root = createFixtureDir('warroom-custom-retired-');
  const legacy = path.join(root, 'custom-agents.json');
  const original = JSON.stringify([{ id: 'former', displayName: '历史成员', type: 'openai-compat',
    model: 'test', baseUrl: 'http://127.0.0.1:11434/v1', enabled: true }]);
  fs.writeFileSync(legacy, original);
  const make = () => createWarroomServer({ host: '127.0.0.1', port: 0, workspaceRoot: root, dataDir: root });
  let srv = make();
  try {
    const { url } = await srv.start();
    assert.deepEqual(srv.rosterService.getCallableIds(), ['former']);
    const disable = await httpJson(url + '/api/roster/former', { method: 'PATCH', body: { enabled: false } });
    assert.equal(disable.statusCode, 200);
    await srv.close();
    srv = make();
    const second = await srv.start();
    const disabled = srv.getFullState();
    assert.equal(disabled.roster[0].enabled, false);
    assert.deepEqual(disabled.kernel.adapterRoster, []);
    assert.equal(disabled.settings.customAgents[0].enabled, false);
    assert.equal(fs.readFileSync(legacy, 'utf8'), original);
    assert.equal((await httpJson(second.url + '/api/roster/former', { method: 'DELETE' })).statusCode, 200);
    const check = () => {
      const state = srv.getFullState();
      assert.equal(state.onboarding.needsSetup, true);
      assert.deepEqual(state.settings.customAgents, []);
      assert.deepEqual(state.kernel.adapterRoster, []);
      assert.equal(fs.readFileSync(legacy, 'utf8'), original);
    };
    check();
    await srv.close();
    srv = make();
    await srv.start();
    check();
  } finally {
    await srv.close();
    removeFixtureDir(root);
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
