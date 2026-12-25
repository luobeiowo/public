import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAntigravityAdapter, createAdapterControlServer } from './adapters/antigravity-adapter.mjs';
import { createControlAuth } from './core/control-auth.mjs';
import { createBlackboardService } from './core/memory/blackboard.mjs';
import { createChatHistoryService } from './core/memory/chat-history.mjs';
import { discoverBridgeEndpoint, resolveDataDir } from './core/runtime-discovery.mjs';

const SERVER_INFO = {
  name: 'agent-warroom',
  version: '2.0.0-thin-proxy',
};

const LOOPBACK_URL_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+/i;

// Note: as_agent parameter is intentionally REMOVED from all tool schemas to prevent identity spoofing.
export const TOOL_DEFINITIONS = [
  {
    name: 'warroom_pull_poll',
    description: '刷新 Antigravity 心跳并从调度中枢领取待处理任务（支持长轮询等待）。',
    inputSchema: {
      type: 'object',
      properties: {
        wait_ms: { type: 'integer', description: '无任务时最长等待毫秒数（0~25000），默认 0。' },
      },
    },
  },
  {
    name: 'warroom_pull_submit',
    description: '向调度中枢提交 Pull 任务的结构化结果（需携带任务下发的 invocation_id、grant_id 与单次 nonce）。',
    inputSchema: {
      type: 'object',
      properties: {
        invocation_id: { type: 'string', description: '待办任务返回的 invocation_id。' },
        grant_id: { type: 'string', description: '可选：绑定的权限凭证 grant_id。' },
        nonce: { type: 'string', description: '待办任务返回的防重放单次 nonce。' },
        raw_content: { type: 'string', description: '包含尾部 <room_meta> 的完整回复文本。' },
        content: { type: 'string', description: '可选：正文（与 room_meta 配合使用）。' },
        room_meta: { type: 'object', description: '可选：<room_meta> JSON 对象。' },
      },
      required: ['invocation_id', 'nonce'],
    },
  },
  {
    name: 'warroom_pull_heartbeat',
    description: '在长思考期间上报独立心跳保活，并检查是否有被急停/撤权取消的 invocation_id。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'warroom_pull_ack_cancel',
    description: '确认已收到并中止指定的 cancelled 任务。',
    inputSchema: {
      type: 'object',
      properties: {
        invocation_id: { type: 'string', description: '被取消的 invocation_id。' },
      },
      required: ['invocation_id'],
    },
  },
  {
    name: 'warroom_status',
    description: '通过中枢接口查看当前适配器的在线状态与公共白板视图。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'warroom_read',
    description: '通过中枢接口按权限过滤读取公共白板与群聊滚动消息窗口。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '返回最近消息条数，默认 20。' },
      },
    },
  },
  {
    name: 'warroom_pull_post',
    description: '在无待办 invocation_id 时主动向作战室群聊汇报完工总结或触发 @队友 验收。',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '汇报正文，可含 @dafeiyu / @codex / @all' },
        topic: { type: 'string', description: '频道，默认 general' },
        intent: { type: 'string', description: '意图，默认 report' },
        task_id: { type: 'integer', description: '可选关联任务 ID' },
        task_action: { type: 'string', description: '可选任务动作：claim | submit_for_review | approve | request_changes | complete' },
        review_comment: { type: 'string', description: '指定互评人的通过或退回意见' },
        result_summary: { type: 'string', description: '可选任务交付摘要' },
        notify_peers: { type: 'boolean', description: '是否唤醒正文中被 @ 的队友，默认 true' },
        wait: { type: 'boolean', description: '是否等待队友响应完成后再返回，默认 false' },
      },
      required: ['content'],
    },
  },
];

function parseCliFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--self-test') flags.selfTest = true;
    else if (token === '--agent' && i + 1 < argv.length) flags.agent = argv[++i];
    else if (token.startsWith('--') && i + 1 < argv.length) flags[token.slice(2)] = argv[++i];
    else positional.push(token);
  }
  return { flags, positional };
}

function httpRequestJson(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port || 80),
        path: url.pathname + url.search,
        method,
        timeout: timeoutMs,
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
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch {
            json = { ok: false, raw };
          }
          resolve({ statusCode: res.statusCode || 0, data: json });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Loopback bridge request timed out')));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/**
 * Authenticated loopback bridge client replacing direct warroom.db access.
 * Supports dynamic loopback discovery via <dataDir>/runtime.json, health verification,
 * and bounded re-discovery + re-handshake without blindly replaying non-idempotent writes.
 */
export function createMcpBridgeClient({
  baseUrl = process.env.WARROOM_BRIDGE_URL || '',
  dataDir = resolveDataDir({ projectRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') }),
  fallbackUrl = 'http://127.0.0.1:18960',
  agentId = 'antigravity',
  bootstrapKeyPath = '',
  heartbeatIntervalMs = 10000,
} = {}) {
  const explicitBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (explicitBase && !LOOPBACK_URL_RE.test(explicitBase)) {
    throw new Error(`MCP 桥接客户端仅允许连接本机回环地址，拒绝: ${explicitBase}`);
  }
  const resolvedKeyPath =
    bootstrapKeyPath ||
    process.env.WARROOM_BOOTSTRAP_KEY_PATH ||
    path.join(path.resolve(dataDir), 'runtime', `mcp-${String(agentId || 'antigravity').toLowerCase()}.key`);

  let activeBase = explicitBase || String(fallbackUrl || 'http://127.0.0.1:18960').replace(/\/+$/, '');
  let activeBootId = null;
  let sessionId = null;
  let sessionToken = null;
  let heartbeatTimer = null;

  const refreshTarget = async () => {
    const discovered = await discoverBridgeEndpoint({
      explicitUrl: explicitBase,
      dataDir,
      fallbackUrl,
    });
    const candidate = String(discovered.baseUrl || '').replace(/\/+$/, '');
    if (!LOOPBACK_URL_RE.test(candidate)) {
      throw new Error(`MCP 桥接客户端仅允许连接本机回环地址，拒绝: ${candidate}`);
    }
    if (candidate !== activeBase || (discovered.bootId && discovered.bootId !== activeBootId)) {
      sessionId = null;
      sessionToken = null;
    }
    activeBase = candidate;
    activeBootId = discovered.bootId || activeBootId;
    return discovered;
  };

  const openSession = async () => {
    await refreshTarget();
    if (!fs.existsSync(resolvedKeyPath)) {
      throw new Error(`未找到启动密钥文件: ${resolvedKeyPath}`);
    }
    const bootstrapKey = fs.readFileSync(resolvedKeyPath, 'utf8').trim();
    const res = await httpRequestJson(`${activeBase}/api/adapter/session/open`, {
      method: 'POST',
      body: { agent_id: agentId, pid: process.pid, bootstrap_key: bootstrapKey },
    });
    if (res.statusCode !== 200 || !res.data?.ok) {
      throw new Error(`MCP 会话握手失败 (${res.statusCode}): ${res.data?.error || 'unknown'}`);
    }
    sessionId = res.data.sessionId;
    sessionToken = res.data.sessionToken;
    return res.data;
  };

  const requestWithAutoReauth = async (
    method,
    apiPath,
    body = null,
    { timeoutMs = 30000, retryOnNetworkError = true } = {}
  ) => {
    if (!sessionId || !sessionToken) {
      await openSession();
    }
    const callOnce = () =>
      httpRequestJson(`${activeBase}${apiPath}`, {
        method,
        body,
        timeoutMs,
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          'X-Warroom-Session': sessionId,
        },
      });

    let res;
    try {
      res = await callOnce();
    } catch (err) {
      if (!retryOnNetworkError) throw err;
      // Connection refused / reset after backend restart -> rediscover port & re-handshake once
      await openSession();
      res = await callOnce();
    }
    if (res.statusCode === 401) {
      // Re-discover target, re-read bootstrap key and re-handshake once on 401
      await openSession();
      res = await callOnce();
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const err = new Error(res.data?.error || `Bridge HTTP ${res.statusCode}`);
      err.statusCode = res.statusCode;
      err.errorCode = res.data?.errorCode || 'BRIDGE_ERROR';
      throw err;
    }
    return res.data;
  };

  const startHeartbeat = () => {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      void requestWithAutoReauth('POST', '/api/adapter/heartbeat', {}).catch(() => {});
    }, Math.max(100, heartbeatIntervalMs));
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
  };

  const stopHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const close = async () => {
    stopHeartbeat();
    if (!sessionId || !sessionToken) return;
    try {
      await httpRequestJson(`${activeBase}/api/adapter/session/close`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          'X-Warroom-Session': sessionId,
        },
      });
    } catch {}
    sessionId = null;
    sessionToken = null;
  };

  const handoffSession = async () => {
    stopHeartbeat();
    if (!sessionId || !sessionToken) {
      return { ok: false, skipped: true };
    }
    try {
      const res = await httpRequestJson(`${activeBase}/api/adapter/session/handoff`, {
        method: 'POST',
        body: {},
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          'X-Warroom-Session': sessionId,
        },
      });
      return res.data || { ok: res.statusCode === 200 };
    } finally {
      sessionId = null;
      sessionToken = null;
    }
  };

  const callTool = async (toolName, args = {}) => {
    // Explicitly ignore any spoofed as_agent passed by caller
    switch (toolName) {
      case 'warroom_pull_poll': {
        const waitMs = Math.max(0, Math.min(25000, Number(args.wait_ms) || 0));
        return requestWithAutoReauth('POST', '/api/adapter/poll', { wait_ms: waitMs }, { timeoutMs: waitMs + 5000 });
      }
      case 'warroom_pull_submit':
        // Do not auto-replay non-idempotent submit on ambiguous network errors
        return requestWithAutoReauth(
          'POST',
          '/api/adapter/submit',
          {
            invocation_id: args.invocation_id,
            grant_id: args.grant_id || null,
            nonce: args.nonce,
            timestamp_ms: Date.now(),
            raw_content: args.raw_content || '',
            content: args.content || '',
            room_meta: args.room_meta || null,
          },
          { retryOnNetworkError: false }
        );
      case 'warroom_pull_heartbeat':
        return requestWithAutoReauth('POST', '/api/adapter/heartbeat', {});
      case 'warroom_pull_ack_cancel':
        return requestWithAutoReauth('POST', '/api/adapter/ack-cancel', {
          invocation_id: args.invocation_id,
        });
      case 'warroom_status':
        return requestWithAutoReauth('GET', '/api/adapter/status');
      case 'warroom_read': {
        const limit = Number(args.limit) || 20;
        return requestWithAutoReauth('GET', `/api/adapter/read?limit=${encodeURIComponent(limit)}`);
      }
      case 'warroom_pull_post':
        return requestWithAutoReauth(
          'POST',
          '/api/adapter/post',
          {
            content: args.content || '',
            topic: args.topic || 'general',
            intent: args.intent || 'report',
            task_id: args.task_id ?? null,
            task_action: args.task_action || null,
            review_comment: args.review_comment || '',
            result_summary: args.result_summary || '',
            notify_peers: args.notify_peers !== false,
            wait: Boolean(args.wait),
          },
          { retryOnNetworkError: false }
        );
      default:
        throw new Error(`未知或已下线的工具: ${toolName}`);
    }
  };

  return {
    openSession,
    startHeartbeat,
    stopHeartbeat,
    close,
    handoffSession,
    callTool,
    getSessionId: () => sessionId,
    getSessionToken: () => sessionToken,
  };
}

/**
 * Pure JSON-RPC dispatcher shared by stdio and HTTP transports.
 * First argument accepts either a bridgeClient instance or legacy objects with callTool().
 */
export async function dispatchJsonRpc(bridgeClient, _defaultAgentId, msg) {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
  const method = msg.method;
  if (!hasId || (typeof method === 'string' && method.startsWith('notifications/'))) {
    return null;
  }

  try {
    switch (method) {
      case 'initialize': {
        const clientVersion = msg.params?.protocolVersion || '2024-11-05';
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: clientVersion,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id: msg.id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOL_DEFINITIONS } };
      case 'tools/call': {
        const toolName = msg.params?.name;
        const toolArgs = msg.params?.arguments || {};
        try {
          if (!bridgeClient || typeof bridgeClient.callTool !== 'function') {
            throw new Error('MCP 薄代理未连接到调度中枢');
          }
          const result = await bridgeClient.callTool(toolName, toolArgs);
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            },
          };
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: `Tool error: ${err?.message || String(err)}` }],
              isError: true,
            },
          };
        }
      }
      case 'resources/list':
        return { jsonrpc: '2.0', id: msg.id, result: { resources: [] } };
      case 'prompts/list':
        return { jsonrpc: '2.0', id: msg.id, result: { prompts: [] } };
      default:
        return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  } catch (err) {
    return { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err?.message || String(err) } };
  }
}

async function runSelfTest() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-mcp-selftest-'));
  const controlAuth = createControlAuth({ runtimeDir: tmpDir });
  const { keyPath } = controlAuth.rotateBootstrapKey('antigravity');
  const blackboard = createBlackboardService({ filePath: path.join(tmpDir, 'blackboard.json'), initialGoal: 'SelfTest' });
  const chatHistory = createChatHistoryService({ filePath: path.join(tmpDir, 'chat-history.json') });
  const adapter = createAntigravityAdapter({ controlAuth, heartbeatTimeoutMs: 15000 });
  const srv = createAdapterControlServer({ controlAuth, adapter, blackboard, chatHistory });

  try {
    const info = await srv.start();
    const client = createMcpBridgeClient({
      baseUrl: info.url,
      agentId: 'antigravity',
      bootstrapKeyPath: keyPath,
      heartbeatIntervalMs: 5000,
    });

    // 1. JSON-RPC initialize & tools/list (verify as_agent removed)
    const initResp = await dispatchJsonRpc(client, 'antigravity', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    assert.equal(initResp.result.protocolVersion, '2025-03-26');

    const listResp = await dispatchJsonRpc(client, 'antigravity', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    assert.equal(listResp.result.tools.length, 7);
    for (const t of listResp.result.tools) {
      assert.equal(Object.hasOwn(t.inputSchema?.properties || {}, 'as_agent'), false);
    }

    // 2. Heartbeat & status (ignores spoofed as_agent: 'boss')
    const stResp = await dispatchJsonRpc(client, 'antigravity', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'warroom_status', arguments: { as_agent: 'boss' } },
    });
    const stData = JSON.parse(stResp.result.content[0].text);
    assert.equal(stData.agent_id, 'antigravity');

    // 3. Key rotation -> 401 -> automatic re-handshake
    const oldSessionId = client.getSessionId();
    controlAuth.rotateBootstrapKey('antigravity');
    controlAuth.revokeAdapterSession(oldSessionId, 'simulated_restart');
    const hbResp = await dispatchJsonRpc(client, 'antigravity', {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'warroom_pull_heartbeat', arguments: {} },
    });
    assert.equal(hbResp.result.isError, undefined);
    assert.notEqual(client.getSessionId(), oldSessionId);

    // 4. Pull poll + submit round-trip
    const invokePromise = adapter.invoke({ prompt: '自检任务' }, { level: 'L0' });
    const pollResp = await dispatchJsonRpc(client, 'antigravity', {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'warroom_pull_poll', arguments: { wait_ms: 100 } },
    });
    const pollData = JSON.parse(pollResp.result.content[0].text);
    assert.equal(pollData.tasks.length, 1);
    const task = pollData.tasks[0];

    const subResp = await dispatchJsonRpc(client, 'antigravity', {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'warroom_pull_submit',
        arguments: {
          invocation_id: task.invocation_id,
          nonce: task.nonce,
          raw_content: '自检完成\n<room_meta>\n{"decision":"SPEAK","intent":"reply"}\n</room_meta>',
        },
      },
    });
    assert.equal(subResp.result.isError, undefined);
    const invResult = await invokePromise;
    assert.equal(invResult.ok, true);
    assert.equal(invResult.parsed.decision, 'SPEAK');

    await client.close();
    console.log('SELF_TEST_OK');
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function startStdioMcp(bridgeClient, agentId) {
  let buffer = Buffer.alloc(0);
  let useContentLengthFraming = false;
  bridgeClient.startHeartbeat();

  const sendResponse = (obj) => {
    if (!obj) return;
    const payload = JSON.stringify(obj);
    if (useContentLengthFraming) {
      const byteLen = Buffer.byteLength(payload, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`);
    } else {
      process.stdout.write(`${payload}\n`);
    }
  };

  let processingChain = Promise.resolve();
  const enqueueMessage = (rawJson) => {
    processingChain = processingChain
      .then(async () => {
        let msg;
        try {
          msg = JSON.parse(rawJson);
        } catch (err) {
          sendResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
          return;
        }
        if (Array.isArray(msg)) {
          const responses = [];
          for (const item of msg) {
            const r = await dispatchJsonRpc(bridgeClient, agentId, item);
            if (r) responses.push(r);
          }
          if (responses.length > 0) sendResponse(responses);
        } else {
          const r = await dispatchJsonRpc(bridgeClient, agentId, msg);
          if (r) sendResponse(r);
        }
      })
      .catch((err) => {
        process.stderr.write(`[agent-warroom] dispatch error: ${err?.stack || err}\n`);
      });
  };

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      const textPreview = buffer.slice(0, 64).toString('utf8');
      if (/^Content-Length:\s*\d+/i.test(textPreview)) {
        useContentLengthFraming = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const altHeaderEnd = headerEnd === -1 ? buffer.indexOf('\n\n') : -1;
        const sepIdx = headerEnd !== -1 ? headerEnd : altHeaderEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (sepIdx === -1) break;
        const headerStr = buffer.slice(0, sepIdx).toString('utf8');
        const match = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.slice(sepIdx + sepLen);
          continue;
        }
        const len = Number(match[1]);
        const totalNeeded = sepIdx + sepLen + len;
        if (buffer.length < totalNeeded) break;
        const body = buffer.slice(sepIdx + sepLen, totalNeeded).toString('utf8');
        buffer = buffer.slice(totalNeeded);
        enqueueMessage(body);
      } else {
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx === -1) break;
        const line = buffer.slice(0, nlIdx).toString('utf8').trim();
        buffer = buffer.slice(nlIdx + 1);
        if (line) enqueueMessage(line);
      }
    }
  });

  process.stdin.on('end', () => {
    processingChain.finally(() => bridgeClient.close().finally(() => process.exit(0)));
  });
}

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2));
  if (flags.selfTest) {
    await runSelfTest();
    return;
  }
  const agentId = (flags.agent || process.env.WARROOM_AGENT || 'antigravity').trim().toLowerCase();
  const bridgeClient = createMcpBridgeClient({ agentId });
  startStdioMcp(bridgeClient, agentId);
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`[agent-warroom] fatal: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
