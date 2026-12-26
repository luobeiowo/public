import { createFixtureDir, removeFixtureDir } from './temp-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createWarroomServer } from '../server/web-bridge.mjs';

function makeTempRoot(prefix) {
  const root = createFixtureDir(prefix);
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

// 1x1 transparent PNG
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('Phase 5: custom agentProfiles & roomProfiles persist across server restarts without reverting to presets', async () => {
  const { root, memoryDir, outputDir, runtimeDir, avatarsDir } = makeTempRoot('warroom-p5-restart-');
  const dbPath = path.join(root, 'warroom.db');
  const remoteAuthPath = path.join(root, 'remote-auth.json');
  const secretsPath = path.join(root, 'secrets.local.json');
  const agentProfilesPath = path.join(root, 'agent-profiles.json');
  const roomProfilesPath = path.join(root, 'room-profiles.json');
  const customAgentsPath = path.join(root, 'custom-agents.json');

  // 人设更新只修改已有的名册成员，不应暗中创建成员。
  const rosterPath = path.join(root, 'roster.json');
  fs.writeFileSync(rosterPath, JSON.stringify({ version: 1, members: [
    { id: 'hakimi', displayName: '主控', driver: 'failover' },
    { id: 'codex', displayName: '开发', driver: 'codex', role: '保留的职责' },
    { id: 'dafeiyu', displayName: '审查', driver: 'deepseek' },
  ] }));
  const createSrv = () =>
    createWarroomServer({
      rosterPath,
      port: 0,
      workspaceRoot: root,
      dbPath,
      remoteAuthPath,
      secretsPath,
      agentProfilesPath,
      roomProfilesPath,
      customAgentsPath,
      memoryDir,
      outputDir,
      runtimeDir,
      avatarsDir,
    });

  let uploadedAvatarUrl = '';
  const srv1 = createSrv();
  try {
    const info1 = await srv1.start();
    const humanHeaders = { 'X-Human-Token': srv1.controlAuth.getHumanToken() };

    const upRes = await httpRequest(`${info1.url}/api/avatar/upload`, {
      method: 'POST',
      headers: humanHeaders,
      body: {
        filename: 'cat.png',
        mimeType: 'image/png',
        dataBase64: `data:image/png;base64,${PNG_1X1_BASE64}`,
        targetId: 'hakimi',
      },
    });
    assert.equal(upRes.statusCode, 200);
    assert.equal(upRes.data?.ok, true);
    assert.match(upRes.data?.avatarUrl, /^\/api\/avatars\/av-hakimi-[a-f0-9]+\.png$/);
    uploadedAvatarUrl = upRes.data.avatarUrl;

    const saveRes = await httpRequest(`${info1.url}/api/settings`, {
      method: 'POST',
      body: {
        agentProfiles: {
          boss: { displayName: '大老板', emoji: '🕶️', avatarUrl: uploadedAvatarUrl, role: '总导演', persona: '喜欢简洁回答' },
          hakimi: { displayName: '小猫娘', emoji: '🐾', avatarUrl: uploadedAvatarUrl },
          codex: { displayName: '银白龙娘', emoji: '🐉' },
          dafeiyu: { displayName: '哦鲸鲸', emoji: '🐋' },
        },
        roomProfiles: {
          general: { displayName: '猫鱼龙作战群', emoji: '🏠', avatarUrl: uploadedAvatarUrl },
          'note:self': { displayName: '老板随手记', emoji: '📝' },
        },
      },
    });
    assert.equal(saveRes.statusCode, 200);
    assert.equal(saveRes.data?.ok, true);
  } finally {
    await srv1.close();
  }

  // Restart server against the exact same database and config files
  const srv2 = createSrv();
  try {
    const info2 = await srv2.start();
    const stateRes = await httpRequest(`${info2.url}/api/state`);
    assert.equal(stateRes.statusCode, 200);

    const agents = stateRes.data?.agents || [];
    const boss = agents.find((a) => a.id === 'boss');
    const hakimi = agents.find((a) => a.id === 'hakimi');
    const codex = agents.find((a) => a.id === 'codex');
    const dafeiyu = agents.find((a) => a.id === 'dafeiyu');

    assert.equal(boss?.display_name, '大老板');
    assert.equal(boss?.emoji, '🕶️');
    assert.equal(boss?.avatar_url, uploadedAvatarUrl);
    assert.equal(boss?.role, '总导演');
    assert.equal(stateRes.data?.settings?.agentProfiles?.boss?.persona, '喜欢简洁回答');
    assert.equal(hakimi?.display_name, '小猫娘');
    assert.equal(hakimi?.emoji, '🐾');
    assert.equal(hakimi?.avatar_url, uploadedAvatarUrl);
    assert.equal(codex?.display_name, '银白龙娘');
    assert.equal(codex?.emoji, '🐉');
    assert.equal(stateRes.data.roster.find(m => m.id === 'codex')?.role, '保留的职责');
    assert.equal(dafeiyu?.display_name, '哦鲸鲸');
    assert.equal(dafeiyu?.emoji, '🐋');

    assert.equal(stateRes.data?.settings?.roomProfiles?.general?.displayName, '猫鱼龙作战群');
    assert.equal(stateRes.data?.settings?.roomProfiles?.general?.avatarUrl, uploadedAvatarUrl);
    assert.equal(stateRes.data?.settings?.roomProfiles?.['note:self']?.displayName, '老板随手记');

    const imgRes = await httpRequest(`${info2.url}${uploadedAvatarUrl}`);
    assert.equal(imgRes.statusCode, 200);
    assert.equal(imgRes.headers['content-type'], 'image/png');
    assert.match(String(imgRes.headers['cache-control']), /immutable/);
  } finally {
    await srv2.close();
    removeFixtureDir(root);
  }
});

test('Phase 5: avatar upload magic-byte guard, traversal protection, and avatarUrl sanitization', async () => {
  const { root, memoryDir, outputDir, runtimeDir, avatarsDir } = makeTempRoot('warroom-p5-sec-');
  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    secretsPath: path.join(root, 'secrets.local.json'),
    agentProfilesPath: path.join(root, 'agent-profiles.json'),
    roomProfilesPath: path.join(root, 'room-profiles.json'),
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

    // Reject SVG / XSS payload masquerading as image
    const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
    const badUpload = await httpRequest(`${info.url}/api/avatar/upload`, {
      method: 'POST',
      headers: humanHeaders,
      body: { filename: 'evil.svg', mimeType: 'image/svg+xml', dataBase64: svgB64, targetId: 'hakimi' },
    });
    assert.equal(badUpload.statusCode, 400);
    assert.equal(badUpload.data?.errorCode, 'UNSUPPORTED_AVATAR_TYPE');

    // Reject traversal on GET /api/avatars/
    const travRes = await httpRequest(`${info.url}/api/avatars/..%2Fsecrets.local.json`);
    assert.equal(travRes.statusCode, 400);
    assert.equal(travRes.data?.errorCode, 'INVALID_AVATAR_NAME');

    // Sanitize malicious avatarUrl injected via /api/settings
    const xssSettings = await httpRequest(`${info.url}/api/settings`, {
      method: 'POST',
      body: {
        agentProfiles: {
          hakimi: { avatarUrl: 'javascript:alert(1)' },
        },
        roomProfiles: {
          general: { avatarUrl: 'https://evil.example/a.png' },
        },
      },
    });
    assert.equal(xssSettings.statusCode, 200);
    assert.equal(xssSettings.data?.agentProfiles?.hakimi?.avatarUrl, '');
    assert.equal(xssSettings.data?.roomProfiles?.general?.avatarUrl, '');
  } finally {
    await srv.close();
    removeFixtureDir(root);
  }
});

test('Phase 5: custom agent avatarUrl persists and clears cleanly via /api/agents/custom', async () => {
  const { root, memoryDir, outputDir, runtimeDir, avatarsDir } = makeTempRoot('warroom-p5-custom-');
  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    secretsPath: path.join(root, 'secrets.local.json'),
    agentProfilesPath: path.join(root, 'agent-profiles.json'),
    roomProfilesPath: path.join(root, 'room-profiles.json'),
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

    const upRes = await httpRequest(`${info.url}/api/avatar/upload`, {
      method: 'POST',
      headers: humanHeaders,
      body: { filename: 'qwen.png', mimeType: 'image/png', dataBase64: PNG_1X1_BASE64, targetId: 'qwen' },
    });
    assert.equal(upRes.statusCode, 200);
    const avatarUrl = upRes.data.avatarUrl;

    const createRes = await httpRequest(`${info.url}/api/agents/custom`, {
      method: 'POST',
      headers: humanHeaders,
      body: {
        id: 'qwen',
        type: 'openai-compat',
        displayName: '通义千问',
        emoji: '🦉',
        avatarUrl,
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        model: 'qwen-plus',
        apiKey: 'sk-test-qwen',
      },
    });
    assert.equal(createRes.statusCode, 200);
    assert.equal(createRes.data?.agent?.avatarUrl, avatarUrl);

    const row1 = srv.db.prepare("SELECT display_name, avatar_url FROM agents WHERE id = 'qwen'").get();
    assert.equal(row1?.display_name, '通义千问');
    assert.equal(row1?.avatar_url, avatarUrl);

    const patchRes = await httpRequest(`${info.url}/api/agents/custom/qwen`, {
      method: 'PATCH',
      headers: humanHeaders,
      body: { displayName: '千问同学', avatarUrl: '' },
    });
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.data?.agent?.displayName, '千问同学');
    assert.equal(patchRes.data?.agent?.avatarUrl, '');

    const row2 = srv.db.prepare("SELECT display_name, avatar_url FROM agents WHERE id = 'qwen'").get();
    assert.equal(row2?.display_name, '千问同学');
    assert.equal(row2?.avatar_url, null);
  } finally {
    await srv.close();
    removeFixtureDir(root);
  }
});
