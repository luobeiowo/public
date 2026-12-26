import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTunnelManager } from '../server/core/tunnel-manager.mjs';
import { createWarroomServer } from '../server/web-bridge.mjs';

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

function createTestServer(dirs) {
  return createWarroomServer({
    port: 0,
    workspaceRoot: dirs.root,
    dbPath: path.join(dirs.root, 'warroom.db'),
    remoteAuthPath: path.join(dirs.root, 'remote-auth.json'),
    secretsPath: path.join(dirs.root, 'secrets.local.json'),
    agentProfilesPath: path.join(dirs.root, 'agent-profiles.json'),
    roomProfilesPath: path.join(dirs.root, 'room-profiles.json'),
    workspaceConfigPath: path.join(dirs.root, 'workspace-config.json'),
    customAgentsPath: path.join(dirs.root, 'custom-agents.json'),
    memoryDir: dirs.memoryDir,
    outputDir: dirs.outputDir,
    runtimeDir: dirs.runtimeDir,
    avatarsDir: dirs.avatarsDir,
    adapters: [],
  });
}

test('Phase 7 (Remote): GET /api/remote-info returns sorted interfaces, port, enabled, and client flag', async () => {
  const dirs = makeTempRoot('warroom-p7-info-');
  const srv = createTestServer(dirs);
  try {
    const info = await srv.start();
    const res = await fetch(`${info.url}/api/remote-info`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.enabled, true);
    assert.equal(data.port, info.port);
    assert.equal(data.isLocalClient, true);
    assert.match(String(data.token || ''), /^[a-f0-9]{32}$/);
    assert.ok(Array.isArray(data.lanUrls));
    for (let i = 1; i < data.lanUrls.length; i++) {
      assert.ok((data.lanUrls[i - 1].priority ?? 9) <= (data.lanUrls[i].priority ?? 9));
    }
  } finally {
    await srv.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Phase 7 (Remote): GET /api/remote-info degrades lanUrls to empty when os.networkInterfaces throws while preserving auth', async () => {
  const dirs = makeTempRoot('warroom-p7-nic-err-');
  const srv = createTestServer(dirs);
  const origNetworkInterfaces = os.networkInterfaces;
  try {
    const info = await srv.start();
    os.networkInterfaces = () => {
      const err = new Error('uv_interface_addresses returned Unknown system error 13');
      err.code = 'ERR_SYSTEM_ERROR';
      throw err;
    };

    const unauthRemote = await fetch(`${info.url}/api/remote-info`, {
      headers: { 'X-Forwarded-For': '192.168.1.88' },
    });
    assert.equal(unauthRemote.status, 401);

    const localRes = await fetch(`${info.url}/api/remote-info`);
    assert.equal(localRes.status, 200);
    const data = await localRes.json();
    assert.equal(data.ok, true);
    assert.equal(data.enabled, true);
    assert.equal(data.port, info.port);
    assert.equal(data.isLocalClient, true);
    assert.match(String(data.token || ''), /^[a-f0-9]{32}$/);
    assert.deepEqual(data.lanUrls, []);

    const authedRemote = await fetch(`${info.url}/api/remote-info`, {
      headers: {
        'X-Forwarded-For': '192.168.1.88',
        Cookie: `warroom_token=${data.token}`,
      },
    });
    assert.equal(authedRemote.status, 200);
    const remoteData = await authedRemote.json();
    assert.equal(remoteData.ok, true);
    assert.equal(remoteData.isLocalClient, false);
    assert.deepEqual(remoteData.lanUrls, []);
  } finally {
    os.networkInterfaces = origNetworkInterfaces;
    await srv.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Phase 7 (Remote): login page, POST login, rate limiting, and stale human_token self-healing', async () => {
  const dirs = makeTempRoot('warroom-p7-auth-');
  const srv = createTestServer(dirs);
  try {
    const info = await srv.start();
    const remoteInfo = await (await fetch(`${info.url}/api/remote-info`)).json();
    const remoteToken = remoteInfo.token;
    const remoteHeaders = { 'X-Forwarded-For': '192.168.1.88' };

    const loginPageRes = await fetch(`${info.url}/`, { headers: remoteHeaders });
    assert.equal(loginPageRes.status, 200);
    const loginHtml = await loginPageRes.text();
    assert.match(loginHtml, /\/api\/remote\/login/);

    const unauthApi = await fetch(`${info.url}/api/state`, { headers: remoteHeaders });
    assert.equal(unauthApi.status, 401);

    // Valid login sets warroom_token + warroom_human_token cookies
    const okLogin = await fetch(`${info.url}/api/remote/login`, {
      method: 'POST',
      headers: { ...remoteHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: remoteToken }),
    });
    assert.equal(okLogin.status, 200);
    const setCookies = okLogin.headers.getSetCookie();
    assert.ok(setCookies.some((c) => c.startsWith(`warroom_token=${remoteToken};`)));
    assert.ok(setCookies.some((c) => c.startsWith('warroom_human_token=')));

    const staleCookie = `warroom_token=${remoteToken}; warroom_human_token=stale_old_token_from_prev_boot`;
    const grantRes = await fetch(`${info.url}/api/grant`, {
      method: 'POST',
      headers: {
        ...remoteHeaders,
        Cookie: staleCookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        agentId: 'dafeiyu',
        level: 'L1',
        ttlMs: 60000,
      }),
    });
    assert.equal(grantRes.status, 200);

    const forgedRes = await fetch(`${info.url}/api/grant`, {
      method: 'POST',
      headers: {
        ...remoteHeaders,
        Cookie: `warroom_token=${remoteToken}`,
        'X-Human-Token': 'forged_human_token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        agentId: 'dafeiyu',
        level: 'L1',
        ttlMs: 60000,
      }),
    });
    assert.equal(forgedRes.status, 403);

    // Repeated bad logins trigger 429 RATE_LIMITED (cannot be bypassed via X-Forwarded-For)
    for (let i = 0; i < 10; i++) {
      const badRes = await fetch(`${info.url}/api/remote/login`, {
        method: 'POST',
        headers: { ...remoteHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: '0'.repeat(32) }),
      });
      assert.equal(badRes.status, 401);
    }
    const throttledRes = await fetch(`${info.url}/api/remote/login`, {
      method: 'POST',
      headers: { 'X-Forwarded-For': '192.168.1.99', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: remoteToken }),
    });
    assert.equal(throttledRes.status, 429);
  } finally {
    await srv.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Phase 7 (Remote): toggle, rotate, logout, and remote isolation for local-only endpoints', async () => {
  const dirs = makeTempRoot('warroom-p7-ctl-');
  const srv = createTestServer(dirs);
  try {
    const info = await srv.start();
    const initialToken = (await (await fetch(`${info.url}/api/remote-info`)).json()).token;
    const remoteHeaders = {
      'X-Forwarded-For': '192.168.1.77',
      Cookie: `warroom_token=${initialToken}`,
    };

    const rAdapter = await fetch(`${info.url}/api/adapter/session/open`, {
      method: 'POST',
      headers: { ...remoteHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: 'hakimi' }),
    });
    assert.equal(rAdapter.status, 403);

    const rShutdown = await fetch(`${info.url}/api/shutdown`, {
      method: 'POST',
      headers: remoteHeaders,
    });
    assert.equal(rShutdown.status, 403);

    const rToggle = await fetch(`${info.url}/api/remote-info/toggle`, {
      method: 'POST',
      headers: { ...remoteHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(rToggle.status, 403);

    const rRotate = await fetch(`${info.url}/api/remote-info/rotate`, {
      method: 'POST',
      headers: remoteHeaders,
    });
    assert.equal(rRotate.status, 403);

    const localToggleOff = await fetch(`${info.url}/api/remote-info/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(localToggleOff.status, 200);
    const blockedRemote = await fetch(`${info.url}/api/state`, { headers: remoteHeaders });
    assert.equal(blockedRemote.status, 403);

    const localToggleOn = await fetch(`${info.url}/api/remote-info/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(localToggleOn.status, 200);
    const okRemote = await fetch(`${info.url}/api/state`, { headers: remoteHeaders });
    assert.equal(okRemote.status, 200);

    const localRotate = await fetch(`${info.url}/api/remote-info/rotate`, { method: 'POST' });
    assert.equal(localRotate.status, 200);
    const rotated = await localRotate.json();
    assert.notEqual(rotated.token, initialToken);

    const oldTokenRes = await fetch(`${info.url}/api/state`, { headers: remoteHeaders });
    assert.equal(oldTokenRes.status, 401);

    const logoutRes = await fetch(`${info.url}/api/remote/logout`, {
      method: 'POST',
      headers: { 'X-Forwarded-For': '192.168.1.77', Cookie: `warroom_token=${rotated.token}` },
    });
    assert.equal(logoutRes.status, 200);
    const clearedCookies = logoutRes.headers.getSetCookie();
    assert.ok(clearedCookies.some((c) => c.includes('warroom_token=;') && c.includes('Max-Age=0')));
  } finally {
    await srv.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Phase 7 (Tunnel): TunnelManager quick/named lifecycle, proxy env, token isolation, and cleanup', async () => {
  const dirs = makeTempRoot('warroom-p7-tunnel-');
  const spawns = [];
  const killedPids = [];

  const mockSpawn = (bin, args, opts) => {
    const proc = new EventEmitter();
    proc.pid = 40000 + spawns.length + 1;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    spawns.push({ bin, args, opts, proc });
    return proc;
  };

  const tm = createTunnelManager({
    configPath: path.join(dirs.root, 'tunnel-config.json'),
    detectBinaryFn: () => ({ found: true, binaryPath: 'D:\\cloudflared\\cloudflared.exe' }),
    spawnImpl: mockSpawn,
    killTreeFn: async (pid) => {
      killedPids.push(pid);
      return { ok: true, pid };
    },
  });

  try {
    // 1. Quick mode with proxy enabled
    const st1 = await tm.start({
      mode: 'quick',
      protocol: 'http2',
      useProxy: true,
      port: 18960,
      proxyUrl: 'http://127.0.0.1:7890',
    });
    assert.equal(st1.status, 'starting');
    assert.equal(spawns.length, 1);
    assert.deepEqual(spawns[0].args, ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', 'http://127.0.0.1:18960']);
    assert.equal(spawns[0].opts.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(spawns[0].opts.env.NO_PROXY, '127.0.0.1,localhost,::1');

    // Emit trycloudflare URL on stderr
    spawns[0].proc.stderr.emit('data', '2026-12-15T10:00:00Z INF +--------------------------------------------------------------------------------------------+\n2026-12-15T10:00:00Z INF |  https://studio-test-123.trycloudflare.com                                                 |\n');
    const stRunning = tm.getStatus();
    assert.equal(stRunning.status, 'running');
    assert.equal(stRunning.publicUrl, 'https://studio-test-123.trycloudflare.com');

    // 2. Named mode injects TUNNEL_TOKEN only via env, never CLI args
    const st2 = await tm.start({
      mode: 'named',
      protocol: 'auto',
      useProxy: false,
      customPublicUrl: 'https://studio.example.com',
      namedToken: 'secret_tunnel_token_value',
      port: 18960,
    });
    assert.equal(killedPids[0], 40001);
    assert.equal(st2.hasNamedToken, true);
    assert.equal(spawns[1].args.join(' ').includes('secret_tunnel_token_value'), false);
    assert.equal(spawns[1].opts.env.TUNNEL_TOKEN, 'secret_tunnel_token_value');
    assert.equal(spawns[1].opts.env.HTTPS_PROXY, undefined);

    spawns[1].proc.stderr.emit('data', 'INF Registered tunnel connection connIndex=0\n');
    assert.equal(tm.getStatus().status, 'running');
    assert.equal(tm.getStatus().publicUrl, 'https://studio.example.com');

    await tm.dispose();
    assert.equal(killedPids[1], 40002);
    assert.equal(tm.getStatus().status, 'stopped');
  } finally {
    await tm.dispose();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Phase 7 (Tunnel security): Cloudflare forwarded requests are untrusted, get Secure cookies, and cannot control tunnel', async () => {
  const dirs = makeTempRoot('warroom-p7-cfsec-');
  const srv = createTestServer(dirs);
  try {
    const info = await srv.start();
    const remoteToken = (await (await fetch(`${info.url}/api/remote-info`)).json()).token;

    // Simulate Cloudflare Tunnel forwarded HTTPS request
    const cfHeaders = {
      Host: 'demo-abc.trycloudflare.com',
      'CF-Connecting-IP': '203.0.113.45',
      'CF-Ray': '8f1234567890abcd-LAX',
      'X-Forwarded-Proto': 'https',
    };

    // 1. Unauthenticated request from Cloudflare tunnel is denied (401 on API)
    const unauth = await fetch(`${info.url}/api/state`, { headers: cfHeaders });
    assert.equal(unauth.status, 401);

    // 2. Login over HTTPS tunnel sets Secure cookies
    const loginRes = await fetch(`${info.url}/api/remote/login`, {
      method: 'POST',
      headers: { ...cfHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: remoteToken }),
    });
    assert.equal(loginRes.status, 200);
    const cookies = loginRes.headers.getSetCookie();
    assert.ok(cookies.some((c) => c.startsWith(`warroom_token=${remoteToken};`) && c.includes('; Secure')));
    assert.ok(cookies.some((c) => c.startsWith('warroom_human_token=') && c.includes('; Secure')));

    // 3. Remote client cannot start/stop tunnel or touch adapter endpoints (403)
    const authedCfHeaders = { ...cfHeaders, Cookie: `warroom_token=${remoteToken}` };
    const rStart = await fetch(`${info.url}/api/remote/tunnel/start`, {
      method: 'POST',
      headers: { ...authedCfHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'external', customPublicUrl: 'https://evil.example.com' }),
    });
    assert.equal(rStart.status, 403);

    const rStop = await fetch(`${info.url}/api/remote/tunnel/stop`, {
      method: 'POST',
      headers: authedCfHeaders,
    });
    assert.equal(rStop.status, 403);

    // 4. Local start in external mode + local toggle off automatically stops tunnel
    const localStart = await fetch(`${info.url}/api/remote/tunnel/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'external', customPublicUrl: 'https://my-studio.ts.net' }),
    });
    assert.equal(localStart.status, 200);
    const startData = await localStart.json();
    assert.equal(startData.tunnel.status, 'running');
    assert.equal(startData.tunnel.publicUrlWithToken, `https://my-studio.ts.net/?token=${remoteToken}`);

    const toggleOff = await fetch(`${info.url}/api/remote-info/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(toggleOff.status, 200);
    const tAfter = await (await fetch(`${info.url}/api/remote/tunnel/status`)).json();
    assert.equal(tAfter.tunnel.status, 'stopped');
  } finally {
    await srv.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Phase 7 (Restart): POST /api/restart enforces human auth and invokes restartHandler once', async () => {
  const dirs = makeTempRoot('warroom-p7-restart-');
  const calls = [];
  const srv = createWarroomServer({
    port: 0,
    workspaceRoot: dirs.root,
    dbPath: path.join(dirs.root, 'warroom.db'),
    remoteAuthPath: path.join(dirs.root, 'remote-auth.json'),
    secretsPath: path.join(dirs.root, 'secrets.local.json'),
    agentProfilesPath: path.join(dirs.root, 'agent-profiles.json'),
    roomProfilesPath: path.join(dirs.root, 'room-profiles.json'),
    workspaceConfigPath: path.join(dirs.root, 'workspace-config.json'),
    customAgentsPath: path.join(dirs.root, 'custom-agents.json'),
    memoryDir: dirs.memoryDir,
    outputDir: dirs.outputDir,
    runtimeDir: dirs.runtimeDir,
    avatarsDir: dirs.avatarsDir,
    adapters: [],
    restartHandler: async (payload) => {
      calls.push(payload);
    },
  });
  try {
    const info = await srv.start();
    const unauth = await fetch(`${info.url}/api/restart`, {
      method: 'POST',
      headers: { 'X-Forwarded-For': '192.168.1.55' },
    });
    assert.equal(unauth.status, 401);

    const forged = await fetch(`${info.url}/api/restart`, {
      method: 'POST',
      headers: { 'X-Human-Token': 'bad_token' },
    });
    assert.equal(forged.status, 403);

    const ok1 = await fetch(`${info.url}/api/restart`, { method: 'POST' });
    assert.equal(ok1.status, 200);
    const d1 = await ok1.json();
    assert.equal(d1.ok, true);
    assert.equal(d1.restarting, true);
    assert.equal(calls.length, 1);

    const ok2 = await fetch(`${info.url}/api/restart`, { method: 'POST' });
    assert.equal(ok2.status, 200);
    const d2 = await ok2.json();
    assert.equal(d2.alreadyRestarting, true);
    assert.equal(calls.length, 1);
  } finally {
    await srv.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});
