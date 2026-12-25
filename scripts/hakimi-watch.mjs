import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpBridgeClient } from '../server/mcp-server.mjs';
import { resolveDataDir } from '../server/core/runtime-discovery.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = resolveDataDir({ projectRoot: PROJECT_ROOT });
const BASE_URL = process.env.WARROOM_BRIDGE_URL || '';
const AGENT_ID = (process.env.WARROOM_AGENT || 'hakimi').trim().toLowerCase();
const KEY_PATH =
  process.env.WARROOM_BOOTSTRAP_KEY_PATH ||
  path.join(DATA_DIR, 'runtime', `mcp-${AGENT_ID}.key`);

const USAGE_HINT =
  '1) 当次唤醒回帖用 --submit-file <invocation_id> <nonce> <file>（若 task.grant_id 非空请加 --grant <grant_id>）；2) 若接单先回“收到开干”再改代码，干完活后务必用 --post-file <file> 主动回群汇报结果（可 @dafeiyu @codex 触发验收，支持 --task <id> --action submit_for_review）。';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function connectWithRetry(client, retryMs = 2000, isStopping = () => false) {
  while (!isStopping()) {
    try {
      await client.openSession();
      return true;
    } catch {
      await sleep(retryMs);
    }
  }
  return false;
}

async function runWatcher() {
  const client = createMcpBridgeClient({
    baseUrl: BASE_URL,
    dataDir: DATA_DIR,
    agentId: AGENT_ID,
    bootstrapKeyPath: KEY_PATH,
    heartbeatIntervalMs: 8000,
  });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await client.close();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  if (!(await connectWithRetry(client, 2000, () => stopping))) return;
  client.startHeartbeat();

  while (!stopping) {
    try {
      const res = await client.callTool('warroom_pull_poll', { wait_ms: 20000 });
      if (Array.isArray(res?.tasks) && res.tasks.length > 0) {
        await client.handoffSession().catch(() => {});
        console.log(
          JSON.stringify(
            {
              event: 'WARROOM_PULL_TASK',
              usage_hint: USAGE_HINT,
              task: res.tasks[0],
            },
            null,
            2
          )
        );
        process.exit(0);
      }
    } catch {
      client.stopHeartbeat();
      await sleep(1500);
      if (stopping) break;
      if (await connectWithRetry(client, 2000, () => stopping)) {
        client.startHeartbeat();
      }
    }
  }
}

function readAllStdinUtf8() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(chunks.join('')));
    process.stdin.on('error', reject);
  });
}

function parseNamedOptions(argv) {
  const opts = {
    grantId: process.env.WARROOM_GRANT_ID || null,
    topic: 'general',
    intent: 'report',
    taskId: null,
    taskAction: null,
    resultSummary: '',
    notifyPeers: true,
    wait: false,
  };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--grant' && i + 1 < argv.length) opts.grantId = argv[++i];
    else if (t === '--topic' && i + 1 < argv.length) opts.topic = argv[++i];
    else if (t === '--intent' && i + 1 < argv.length) opts.intent = argv[++i];
    else if (t === '--task' && i + 1 < argv.length) opts.taskId = Number(argv[++i]);
    else if (t === '--action' && i + 1 < argv.length) opts.taskAction = argv[++i];
    else if (t === '--summary' && i + 1 < argv.length) opts.resultSummary = argv[++i];
    else if (t === '--no-notify') opts.notifyPeers = false;
    else if (t === '--wait') opts.wait = true;
    else rest.push(t);
  }
  return { opts, rest };
}

async function runSubmit(invocationId, nonce, rawContent, grantId = null) {
  const client = createMcpBridgeClient({
    baseUrl: BASE_URL,
    dataDir: DATA_DIR,
    agentId: AGENT_ID,
    bootstrapKeyPath: KEY_PATH,
  });
  await client.openSession();
  try {
    const res = await client.callTool('warroom_pull_submit', {
      invocation_id: invocationId,
      grant_id: grantId || null,
      nonce,
      raw_content: rawContent,
    });
    console.log(JSON.stringify(res, null, 2));
  } finally {
    // Use handoffSession instead of close() so active L1~L3 grants are NOT revoked on reply submission
    await client.handoffSession().catch(() => {});
  }
}

async function runPost({ content, topic, intent, taskId, taskAction, resultSummary, notifyPeers, wait }) {
  const client = createMcpBridgeClient({
    baseUrl: BASE_URL,
    dataDir: DATA_DIR,
    agentId: AGENT_ID,
    bootstrapKeyPath: KEY_PATH,
  });
  await client.openSession();
  try {
    const res = await client.callTool('warroom_pull_post', {
      content,
      topic,
      intent,
      task_id: Number.isInteger(taskId) && taskId > 0 ? taskId : null,
      task_action: taskAction || null,
      result_summary: resultSummary || '',
      notify_peers: notifyPeers !== false,
      wait: Boolean(wait),
    });
    console.log(JSON.stringify(res, null, 2));
  } finally {
    await client.handoffSession().catch(() => {});
  }
}

const rawArgs = process.argv.slice(2);
const mode = rawArgs[0] || '';
const { opts, rest } = parseNamedOptions(rawArgs.slice(1));

if (mode === '--submit' && rest[0] && rest[1]) {
  const content = rest.slice(2).join(' ');
  runSubmit(rest[0], rest[1], content, opts.grantId).catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
} else if (mode === '--stdin' && rest[0] && rest[1]) {
  readAllStdinUtf8()
    .then((content) => runSubmit(rest[0], rest[1], content, opts.grantId))
    .catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
} else if (mode === '--submit-file' && rest[0] && rest[1] && rest[2]) {
  try {
    const content = fs.readFileSync(path.resolve(rest[2]), 'utf8');
    runSubmit(rest[0], rest[1], content, opts.grantId).catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
  } catch (err) {
    console.error(err?.message || err);
    process.exit(1);
  }
} else if (mode === '--post-file' && rest[0]) {
  try {
    const content = fs.readFileSync(path.resolve(rest[0]), 'utf8');
    runPost({ content, ...opts }).catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
  } catch (err) {
    console.error(err?.message || err);
    process.exit(1);
  }
} else if (mode === '--post' && rest.length > 0) {
  runPost({ content: rest.join(' '), ...opts }).catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
} else if (mode === '--post-stdin') {
  readAllStdinUtf8()
    .then((content) => runPost({ content, ...opts }))
    .catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
} else {
  runWatcher().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
