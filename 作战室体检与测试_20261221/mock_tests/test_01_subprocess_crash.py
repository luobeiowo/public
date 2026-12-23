"""Mock regression tests: Codex subprocess mid-stream crash & cleanup."""

from __future__ import annotations

import unittest

from .node_harness import run_node_scenario

CODEX_CRASH_SCRIPT = r"""
const { EventEmitter } = await import('node:events');
const { PassThrough } = await import('node:stream');

const { CodexAdapter } = await mod('server/adapters/codex-adapter.mjs');
const { createTaskStateMachine } = await mod('server/core/state-machine.mjs');
const { createBlackboardService } = await mod('server/core/memory/blackboard.mjs');
const { createChatHistoryService } = await mod('server/core/memory/chat-history.mjs');
const { createRoomOrchestrator } = await mod('server/core/orchestrator.mjs');

const makeCrashingSpawn = () => () => {
  const child = new EventEmitter();
  child.pid = 999901;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  setImmediate(() => {
    child.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr_mock_1' }) + '\n');
    child.stdout.write(JSON.stringify({
      type: 'item.completed',
      item: { type: 'agent_message', text: '正在分析一半 <room_meta>{"decis' },
    }) + '\n');
    child.stderr.write('fatal: simulated mid-stream SIGKILL\n');
    setImmediate(() => {
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 137);
    });
  });

  return child;
};

const sm = createTaskStateMachine();
const adapter = new CodexAdapter({
  agentId: 'codex',
  sandboxDir: path.join(tmpDir, 'sandbox'),
  spawnFn: makeCrashingSpawn(),
  killTreeFn: async () => ({ ok: true, verifiedTerminated: true, survivingPids: [] }),
  idleTimeoutMs: 5000,
  totalTimeoutMs: 8000,
});

const bb = createBlackboardService({ filePath: path.join(tmpDir, 'blackboard.json') });
const chat = createChatHistoryService({ filePath: path.join(tmpDir, 'chat-history.json') });
const orch = createRoomOrchestrator({
  adapters: { codex: adapter },
  blackboard: bb,
  chatHistory: chat,
  stateMachine: sm,
});

const directRes = await adapter.invoke(
  { prompt: '检查日志', taskId: 't_crash', stateMachine: sm },
  { level: 'L0' }
);
const directInv = sm.getInvocation(directRes.invocationId);
const activeAfterDirect = adapter.activeInvocations.size;

const orchRes = await orch.runMentionTurn({
  content: '@codex 排查一下崩溃',
  sender: 'boss',
  topic: 'general',
  taskId: 't_crash_2',
});
const win = chat.getRollingWindow({ limit: 20 });

emit({
  directRes,
  directInvState: directInv?.state || null,
  activeAfterDirect,
  orchTurn: orchRes.results?.[0] || null,
  messages: win.messages,
  channelFaults: win.channel_faults,
  unverified: win.unverified_outputs,
});
"""


class TestSubprocessCrash(unittest.TestCase):
    def test_codex_mid_stream_crash_fails_closed_and_cleans_up(self) -> None:
        """Mid-stream exit 137 must fail closed, clear activeInvocations, and never publish partial text."""
        data = run_node_scenario(CODEX_CRASH_SCRIPT)
        direct = data["directRes"]
        self.assertFalse(direct["ok"])
        self.assertEqual(direct["state"], "failed")
        self.assertEqual(direct["exitCode"], 137)
        self.assertEqual(data["directInvState"], "failed")
        self.assertEqual(data["activeAfterDirect"], 0)

        # Only the boss directive message should be in chat history; no leaked partial Codex text.
        senders = [m["sender"] for m in data["messages"]]
        self.assertEqual(senders, ["boss"])
        self.assertEqual(len(data["unverified"]), 0)
        self.assertEqual(len(data["channelFaults"]), 1)
        self.assertEqual(data["orchTurn"]["failureKind"], "channel_fault")

    def test_codex_mid_stream_crash_preserves_exit_error_code_regression(self) -> None:
        """Defect-reproducing regression for Finding F-14.

        CodexAdapter.finish() omits errorCode from destructuring and return object,
        dropping CODEX_EXIT_ERROR / CODEX_IDLE_TIMEOUT / CODEX_TOTAL_TIMEOUT.
        Expected to FAIL until F-14 is fixed in server/adapters/codex-adapter.mjs.
        """
        data = run_node_scenario(CODEX_CRASH_SCRIPT)
        self.assertEqual(
            data["directRes"].get("errorCode"),
            "CODEX_EXIT_ERROR",
            "F-14 reproduced: CodexAdapter.finish() dropped errorCode='CODEX_EXIT_ERROR' on exit 137",
        )


if __name__ == "__main__":
    unittest.main()
