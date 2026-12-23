import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { CodexAdapter } from '../server/adapters/codex-adapter.mjs';
import { DeepSeekAdapter } from '../server/adapters/deepseek-adapter.mjs';
import { parseRoomOutput } from '../server/core/protocol.mjs';
import { createFileProxy } from '../server/core/security/file-proxy.mjs';
import { createGrantManager } from '../server/core/security/grant-manager.mjs';
import { createWarroomServer } from '../server/web-bridge.mjs';

function createMockCodexSpawn(stdoutChunks) {
  let seenArgs = null;
  let seenStdin = '';
  const fn = (_bin, args) => {
    seenArgs = args;
    const child = new EventEmitter();
    child.pid = 99999;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.on('data', (d) => {
      seenStdin += d.toString('utf8');
    });
    child.stdin.on('end', () => {
      for (const line of stdoutChunks) {
        child.stdout.write(`${JSON.stringify(line)}\n`);
      }
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  };
  fn.getLast = () => ({ seenArgs, seenStdin });
  return fn;
}

test('parseRoomOutput validates structured file_ops and rejects unsafe fields or prototype pollution', () => {
  const valid = parseRoomOutput(
    '已修改。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"write","path":"output/task-5/a.txt","content":"hello"},{"op":"edit","path":"output/task-5/a.txt","target":"hello","replacement":"world"}]}\n</room_meta>'
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.fileOps.length, 2);
  assert.equal(valid.fileOps[1].op, 'edit');

  const emptyPlaceholders = parseRoomOutput(
    '已确认。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[],"board_patch":{}}\n</room_meta>'
  );
  assert.equal(emptyPlaceholders.ok, true);
  assert.equal(emptyPlaceholders.fileOps, null);
  assert.equal(emptyPlaceholders.boardPatch, null);

  const badOp = parseRoomOutput(
    'bad\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"delete","path":"a.txt"}]}\n</room_meta>'
  );
  assert.equal(badOp.ok, false);
  assert.equal(badOp.errorCode, 'INVALID_FILE_OPS');

  const proto = parseRoomOutput(
    'bad\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"__proto__":{"x":1},"op":"write","path":"a.txt","content":"x"}]}\n</room_meta>'
  );
  assert.equal(proto.ok, false);
  assert.equal(proto.errorCode, 'DANGEROUS_KEY');
});

test('FileProxy.editFile enforces L2 allowlist, unique match guard, snapshots, and rollback', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-edit-'));
  try {
    const outDir = path.join(root, 'output', 'task-5');
    fs.mkdirSync(outDir, { recursive: true });
    const targetFile = path.join(outDir, 'notes.txt');
    fs.writeFileSync(targetFile, 'alpha\nbeta\nalpha\n', 'utf8');

    const gm = createGrantManager({ configPath: path.join(root, 'perm.json'), workspaceRoot: root, persist: false });
    const fp = createFileProxy({ workspaceRoot: root, grantManager: gm, snapshotRoot: path.join(root, 'snaps') });

    const g = gm.issueGrant({
      agentId: 'codex',
      taskId: '5',
      taskBound: true,
      executionMode: 'file_proxy',
      level: 'L2',
      allowedPaths: [outDir],
      actorType: 'human',
      actorId: 'boss',
    }).grant;

    const ambig = fp.editFile({
      grantId: g.grant_id,
      agentId: 'codex',
      taskId: '5',
      targetPath: 'output/task-5/notes.txt',
      target: 'alpha',
      replacement: 'gamma',
    });
    assert.equal(ambig.ok, false);
    assert.equal(ambig.errorCode, 'AMBIGUOUS_TARGET');

    const okEdit = fp.editFile({
      grantId: g.grant_id,
      agentId: 'codex',
      taskId: '5',
      targetPath: 'output/task-5/notes.txt',
      target: 'beta',
      replacement: 'BETA_V2',
    });
    assert.equal(okEdit.ok, true);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'alpha\nBETA_V2\nalpha\n');

    const rb = fp.rollbackTask({ taskId: '5', actorType: 'human', actorId: 'boss' });
    assert.equal(rb.ok, true);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'alpha\nbeta\nalpha\n');
    gm.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CodexAdapter preserves native L0 lock while permitting read-only CLI + file_ops hints under file_proxy L2', async () => {
  const tmpSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fp-'));
  try {
    const mockSpawn = createMockCodexSpawn([
      { type: 'turn.started' },
      {
        type: 'item.completed',
        item: {
          type: 'agent_message',
          text: '已生成补丁。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"write","path":"output/task-5/demo.txt","content":"hi"}]}\n</room_meta>',
        },
      },
      { type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 15 } },
    ]);

    const adapter = new CodexAdapter({ sandboxDir: tmpSandbox, spawnFn: mockSpawn, osIsolationVerified: false });

    const nativeBlocked = await adapter.invoke({ prompt: 'test' }, { level: 'L2', execution_mode: 'native' });
    assert.equal(nativeBlocked.ok, false);
    assert.equal(nativeBlocked.errorCode, 'OS_ISOLATION_NOT_VERIFIED');

    const proxyOk = await adapter.invoke(
      { prompt: 'write demo', scene: 'work' },
      { level: 'L2', execution_mode: 'file_proxy', allowed_paths: [path.join(tmpSandbox, 'output')] }
    );
    assert.equal(proxyOk.ok, true);
    assert.equal(proxyOk.parsed.fileOps.length, 1);
    const { seenArgs, seenStdin } = mockSpawn.getLast();
    assert.ok(seenArgs.includes('read-only'), 'CLI must remain read-only sandbox even in file_proxy L2');
    assert.ok(seenStdin.includes('FileProxy L2'));

    const proxyChat = await adapter.invoke(
      { prompt: 'chat turn with file_proxy grant', scene: 'chat' },
      { level: 'L2', execution_mode: 'file_proxy', allowed_paths: [path.join(tmpSandbox, 'output')] }
    );
    assert.equal(proxyChat.ok, true);
    const chatReq = mockSpawn.getLast();
    assert.ok(chatReq.seenStdin.includes('FileProxy L2'), 'chat scene must still expose FileProxy file_ops guidance');
    assert.ok(chatReq.seenStdin.includes('"file_ops"'));
  } finally {
    fs.rmSync(tmpSandbox, { recursive: true, force: true });
  }
});

test('E2E Task #5: DeepSeek & Codex write/edit output/task-5/ via FileProxy L2 while blocking L0 and out-of-scope paths', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-fp-e2e-'));
  const task5Dir = path.join(root, 'output', 'task-5');
  const serverDir = path.join(root, 'server');
  fs.mkdirSync(task5Dir, { recursive: true });
  fs.mkdirSync(serverDir, { recursive: true });
  fs.writeFileSync(path.join(serverDir, 'protected.js'), 'const secret = 1;', 'utf8');

  let codexReply = '';
  const codexStub = {
    agentId: 'codex',
    mode: 'push',
    displayName: 'Codex++',
    osIsolationVerified: false,
    async healthCheck() {
      return { ok: true, agentId: 'codex', mode: 'push' };
    },
    async invoke() {
      return { ok: true, agentId: 'codex', model: 'codex-stub', parsed: parseRoomOutput(codexReply) };
    },
  };

  let deepseekReply = '';
  const dafeiyu = new DeepSeekAdapter({
    agentId: 'dafeiyu',
    apiKey: 'sk-test-stub',
    requestFn: async () => ({
      statusCode: 200,
      json: {
        usage: { prompt_tokens: 10, completion_tokens: 12 },
        choices: [{ message: { content: deepseekReply } }],
      },
    }),
  });

  const srv = createWarroomServer({
    port: 0,
    host: '127.0.0.1',
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    outputDir: path.join(root, 'output'),
    runtimeDir: path.join(root, 'runtime'),
    memoryDir: path.join(root, 'memory'),
    auditPath: path.join(root, 'audit.jsonl'),
    adapters: [codexStub, dafeiyu],
  });

  const info = await srv.start();
  const baseUrl = info.url;
  const humanHeaders = { 'Content-Type': 'application/json', 'x-human-token': srv.controlAuth.getHumanToken() };

  try {
    const taskRes = await fetch(`${baseUrl}/api/task/create`, {
      method: 'POST',
      headers: humanHeaders,
      body: JSON.stringify({ sender: 'boss', title: 'ProxyTest', description: 'test', autoDispatch: false }),
    }).then((r) => r.json());
    const tid = taskRes.task.id;

    // 1. Native L2 for codex still rejected; FileProxy L3 also rejected
    const nativeDeny = await fetch(`${baseUrl}/api/grant`, {
      method: 'POST',
      headers: humanHeaders,
      body: JSON.stringify({ agentId: 'codex', level: 'L2', allowedPaths: [task5Dir], notifyChat: false }),
    });
    assert.equal(nativeDeny.status, 400);
    assert.equal((await nativeDeny.json()).errorCode, 'SANDBOX_ISOLATION_UNVERIFIED');

    const l3Deny = await fetch(`${baseUrl}/api/grant`, {
      method: 'POST',
      headers: humanHeaders,
      body: JSON.stringify({ agentId: 'dafeiyu', level: 'L3', executionMode: 'file_proxy', allowedPaths: [task5Dir], notifyChat: false }),
    });
    assert.equal(l3Deny.status, 400);
    assert.equal((await l3Deny.json()).errorCode, 'FILE_PROXY_MAX_L2');

    // 2. Without L2 grant (L0), file_ops from model is blocked without touching disk
    deepseekReply = '尝试越权写。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"write","path":"output/task-1/unauth.txt","content":"nope"}]}\n</room_meta>';
    const l0Turn = await srv.orchestrator.runMentionTurn({ content: '@dafeiyu try write', sender: 'boss', taskId: String(tid) });
    assert.equal(l0Turn.results[0].fileOpsRes.blocked, true);
    assert.equal(l0Turn.results[0].fileOpsRes.errorCode, 'L0_PERMISSION_DENIED');
    assert.equal(fs.existsSync(path.join(root, 'output', 'task-1', 'unauth.txt')), false);

    // 3. Issue FileProxy L2 to dafeiyu & codex scoped to output/task-1/
    const taskOutDir = path.join(root, 'output', `task-${tid}`);
    for (const ag of ['dafeiyu', 'codex']) {
      const gr = await fetch(`${baseUrl}/api/grant`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({
          agentId: ag,
          taskId: tid,
          executionMode: 'file_proxy',
          level: 'L2',
          allowedPaths: [taskOutDir],
          notifyChat: false,
        }),
      }).then((r) => r.json());
      assert.equal(gr.ok, true);
      assert.equal(gr.grant.execution_mode, 'file_proxy');
    }

    // Dafeiyu writes file via FileProxy L2; out-of-allowlist write inside same payload is blocked!
    deepseekReply = `大肥鱼创建文件并尝试跨界。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"write","path":"output/task-${tid}/proxy-demo.txt","content":"from dafeiyu v1"},{"op":"write","path":"server/protected.js","content":"hacked"}]}\n</room_meta>`;
    const dsTurn = await srv.orchestrator.runMentionTurn({ content: `@dafeiyu 写 output/task-${tid}/proxy-demo.txt`, sender: 'boss', taskId: String(tid) });
    assert.equal(dsTurn.results[0].fileOpsRes.results[0].ok, true);
    assert.equal(dsTurn.results[0].fileOpsRes.results[1].ok, false);
    assert.equal(dsTurn.results[0].fileOpsRes.results[1].errorCode, 'PATH_NOT_IN_ALLOWLIST');
    assert.equal(fs.readFileSync(path.join(taskOutDir, 'proxy-demo.txt'), 'utf8'), 'from dafeiyu v1');
    assert.equal(fs.readFileSync(path.join(serverDir, 'protected.js'), 'utf8'), 'const secret = 1;');

    // Codex edits the same file via FileProxy L2 through /api/post!
    codexReply = `Codex 追加修订。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"edit","path":"output/task-${tid}/proxy-demo.txt","target":"v1","replacement":"v2 + codex"}]}\n</room_meta>`;
    const cxPost = await fetch(`${baseUrl}/api/post`, {
      method: 'POST',
      headers: humanHeaders,
      body: JSON.stringify({
        sender: 'boss',
        content: `@codex 改 proxy-demo.txt`,
        chatMode: 'duty',
        taskId: String(tid),
        wait: true,
      }),
    }).then((r) => r.json());
    assert.equal(cxPost.ok, true);
    assert.equal(fs.readFileSync(path.join(taskOutDir, 'proxy-demo.txt'), 'utf8'), 'from dafeiyu v2 + codex');
    const snap = srv.orchestrator.getRoomSnapshot(String(tid));
    const receiptMsgs = (snap.chatHistory?.messages || []).filter((m) =>
      String(m.content || '').includes('[FileProxy 代理执行结果]')
    );
    assert.ok(receiptMsgs.length >= 3, 'chatHistory messages must include L0 block, write/deny, and edit FileProxy receipts');
    assert.ok(
      receiptMsgs.some((m) => String(m.content).includes('✅ edit output/task-')),
      'chatHistory messages must expose edit receipt to subsequent agent turns'
    );
    const stateJson = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    const dbCodexMsg = (stateJson.messages || []).find((m) => String(m.content || '').includes('Codex 追加修订'));
    assert.ok(dbCodexMsg, 'DB message for Codex edit must be persisted');
    assert.equal(
      String(dbCodexMsg.content).split('[FileProxy 代理执行结果]').length - 1,
      1,
      'SQLite message must include FileProxy receipt exactly once without duplication'
    );
    assert.equal(dbCodexMsg.meta?.toolCalls?.[0]?.name, 'file_proxy_edit');
    assert.equal(dbCodexMsg.meta?.toolCalls?.[0]?.ok, true);

    // Verify task-bound grant does NOT leak onto unrelated 'default' chat turns (prevents GRANT_TASK_MISMATCH)
    codexReply = `普通群聊。\n<room_meta>\n{"decision":"SPEAK","intent":"chat"}\n</room_meta>`;
    const defTurn = await srv.orchestrator.runMentionTurn({ content: `@codex 群里聊一句`, sender: 'boss', taskId: 'default' });
    assert.equal(defTurn.results[0].ok, true);
    codexReply = `尝试在默认群聊越用任务票据。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"write","path":"output/task-${tid}/leak.txt","content":"no"}]}\n</room_meta>`;
    const defLeak = await srv.orchestrator.runMentionTurn({ content: `@codex 默认聊写文件`, sender: 'boss', taskId: 'default' });
    assert.equal(defLeak.results[0].fileOpsRes.blocked, true);
    assert.equal(defLeak.results[0].fileOpsRes.errorCode, 'L0_PERMISSION_DENIED');
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('FileProxy listDir + readFile + orchestrator single-turn read-back loop works under L1 while keeping L1 read-only', async () => {
  const validReadList = parseRoomOutput(
    '先看目录和文件。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"list","path":"docs","limit":20},{"op":"read","path":"docs/check.md","start_line":1,"end_line":10}]}\n</room_meta>'
  );
  assert.equal(validReadList.ok, true);
  assert.equal(validReadList.fileOps[0].op, 'list');
  assert.equal(validReadList.fileOps[0].limit, 20);
  assert.equal(validReadList.fileOps[1].op, 'read');
  assert.equal(validReadList.fileOps[1].startLine, 1);

  const badRange = parseRoomOutput(
    'bad\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"read","path":"docs/a.md","start_line":5,"end_line":2}]}\n</room_meta>'
  );
  assert.equal(badRange.ok, false);
  assert.equal(badRange.errorCode, 'INVALID_FILE_OPS');

  const tmpSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-l1-'));
  try {
    const mockSpawn = createMockCodexSpawn([
      { type: 'turn.started' },
      {
        type: 'item.completed',
        item: {
          type: 'agent_message',
          text: '列一下。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"list","path":"docs"}]}\n</room_meta>',
        },
      },
      { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 10 } },
    ]);
    const cx = new CodexAdapter({ sandboxDir: tmpSandbox, spawnFn: mockSpawn, osIsolationVerified: false });
    const nativeL1Blocked = await cx.invoke({ prompt: 'read' }, { level: 'L1', execution_mode: 'native' });
    assert.equal(nativeL1Blocked.ok, false);
    assert.equal(nativeL1Blocked.errorCode, 'OS_ISOLATION_NOT_VERIFIED');

    const proxyL1Ok = await cx.invoke(
      { prompt: 'read docs', scene: 'work' },
      { level: 'L1', execution_mode: 'file_proxy', allowed_paths: [path.join(tmpSandbox, 'docs')] }
    );
    assert.equal(proxyL1Ok.ok, true);
    assert.ok(mockSpawn.getLast().seenStdin.includes('FileProxy L1'));
  } finally {
    fs.rmSync(tmpSandbox, { recursive: true, force: true });
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-readback-'));
  const docsDir = path.join(root, 'docs');
  const serverDir = path.join(root, 'server');
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(serverDir, { recursive: true });
  fs.writeFileSync(path.join(docsDir, 'check.md'), 'verified-content-42\nline2', 'utf8');
  fs.writeFileSync(path.join(docsDir, '.env'), 'SHOULD_HIDE=1', 'utf8');
  fs.writeFileSync(path.join(serverDir, 'hidden.js'), 'const x = 1;', 'utf8');

  const codexPrompts = [];
  let codexStep = 0;
  const codexStub = {
    agentId: 'codex',
    mode: 'push',
    displayName: 'Codex++',
    osIsolationVerified: false,
    async healthCheck() {
      return { ok: true, agentId: 'codex', mode: 'push' };
    },
    async invoke(ctx) {
      codexPrompts.push(String(ctx.prompt || ''));
      codexStep += 1;
      if (codexStep === 1) {
        return {
          ok: true,
          agentId: 'codex',
          model: 'codex-stub',
          parsed: parseRoomOutput(
            '先列目录。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"list","path":"docs"}]}\n</room_meta>'
          ),
        };
      }
      if (codexStep === 2) {
        assert.ok(String(ctx.prompt).includes('check.md'), 'Hop 1 prompt must include directory entries from listDir');
        assert.ok(!String(ctx.prompt).includes('.env'), 'listDir must filter redline files');
        return {
          ok: true,
          agentId: 'codex',
          model: 'codex-stub',
          parsed: parseRoomOutput(
            '再读文件内容。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"read","path":"docs/check.md","start_line":1,"end_line":10}]}\n</room_meta>'
          ),
        };
      }
      assert.ok(String(ctx.prompt).includes('verified-content-42'), 'Hop 2 prompt must include file contents from readFile');
      return {
        ok: true,
        agentId: 'codex',
        model: 'codex-stub',
        parsed: parseRoomOutput(
          '我已通过 FileProxy 亲眼读盘：docs/check.md 第一行正是 verified-content-42。\n<room_meta>\n{"decision":"SPEAK","intent":"supplement"}\n</room_meta>'
        ),
      };
    },
  };

  let deepseekReply = '';
  const dafeiyu = new DeepSeekAdapter({
    agentId: 'dafeiyu',
    apiKey: 'sk-test-stub',
    requestFn: async () => ({
      statusCode: 200,
      json: { usage: { prompt_tokens: 5, completion_tokens: 5 }, choices: [{ message: { content: deepseekReply } }] },
    }),
  });

  const srv = createWarroomServer({
    port: 0,
    host: '127.0.0.1',
    workspaceRoot: root,
    dbPath: path.join(root, 'warroom.db'),
    remoteAuthPath: path.join(root, 'remote-auth.json'),
    outputDir: path.join(root, 'output'),
    runtimeDir: path.join(root, 'runtime'),
    memoryDir: path.join(root, 'memory'),
    auditPath: path.join(root, 'audit.jsonl'),
    adapters: [codexStub, dafeiyu],
  });

  const info = await srv.start();
  const baseUrl = info.url;
  const humanHeaders = { 'Content-Type': 'application/json', 'x-human-token': srv.controlAuth.getHumanToken() };

  try {
    // L0 cannot list or read via file_ops
    deepseekReply = '尝试 L0 读。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"list","path":"docs"}]}\n</room_meta>';
    const l0Read = await srv.orchestrator.runMentionTurn({ content: '@dafeiyu 读 docs', sender: 'boss', taskId: 'default' });
    assert.equal(l0Read.results[0].fileOpsRes.blocked, true);
    assert.equal(l0Read.results[0].fileOpsRes.errorCode, 'L0_PERMISSION_DENIED');

    // Grant L1 file_proxy on docs/ to codex
    const gr = await fetch(`${baseUrl}/api/grant`, {
      method: 'POST',
      headers: humanHeaders,
      body: JSON.stringify({
        agentId: 'codex',
        executionMode: 'file_proxy',
        level: 'L1',
        allowedPaths: [docsDir],
        notifyChat: false,
      }),
    }).then((r) => r.json());
    assert.equal(gr.ok, true);
    assert.equal(gr.grant.level, 'L1');

    // Codex runs 2-hop list -> read -> final answer inside one /api/post mention turn!
    const postRes = await fetch(`${baseUrl}/api/post`, {
      method: 'POST',
      headers: humanHeaders,
      body: JSON.stringify({ sender: 'boss', content: '@codex 读一下 docs 目录', chatMode: 'duty', wait: true }),
    }).then((r) => r.json());
    assert.equal(postRes.ok, true);
    assert.equal(codexStep, 3);

    const stateJson = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    const finalDbMsg = (stateJson.messages || []).find((m) => String(m.content || '').includes('verified-content-42'));
    assert.ok(finalDbMsg, 'Only final informed answer after read-back hops should be persisted');
    assert.equal(
      (stateJson.messages || []).some((m) => String(m.content || '').includes('先列目录。')),
      false,
      'Intermediate read-only draft hops must not clutter chat history'
    );
    assert.equal(finalDbMsg.meta?.toolCalls?.length, 2);
    assert.equal(finalDbMsg.meta.toolCalls[0].name, 'file_proxy_list');
    assert.equal(finalDbMsg.meta.toolCalls[1].name, 'file_proxy_read');
    assert.ok(String(finalDbMsg.content).includes('✅ list docs (1 项)'));
    assert.ok(String(finalDbMsg.content).includes('✅ read docs/check.md (1-2/2 行)'));

    // L1 grant still blocks write attempts and out-of-allowlist list attempts
    codexStep = 99;
    codexStub.invoke = async () => ({
      ok: true,
      agentId: 'codex',
      model: 'codex-stub',
      parsed: parseRoomOutput(
        '尝试越级写。\n<room_meta>\n{"decision":"SPEAK","intent":"proposal","file_ops":[{"op":"write","path":"docs/new.md","content":"x"},{"op":"list","path":"server"}]}\n</room_meta>'
      ),
    });
    const l1Guard = await srv.orchestrator.runMentionTurn({ content: '@codex 越级写', sender: 'boss', taskId: 'default' });
    assert.equal(l1Guard.results[0].fileOpsRes.results[0].ok, false);
    assert.equal(l1Guard.results[0].fileOpsRes.results[0].errorCode, 'INSUFFICIENT_PERMISSION_LEVEL');
    assert.equal(l1Guard.results[0].fileOpsRes.results[1].ok, false);
    assert.equal(l1Guard.results[0].fileOpsRes.results[1].errorCode, 'PATH_NOT_IN_ALLOWLIST');
    assert.equal(fs.existsSync(path.join(docsDir, 'new.md')), false);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
