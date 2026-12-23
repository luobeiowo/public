"""Mock regression tests: DeepSeek API timeout & HTTP 429 rate limiting."""

from __future__ import annotations

import unittest

from .node_harness import run_node_scenario


class TestApiTimeoutAnd429(unittest.TestCase):
    def test_deepseek_timeout_transitions_to_timed_out_and_blocks_publish(self) -> None:
        """Timeout must record timed_out + channel_fault, clean activeControllers, and never quarantine as invalid_output."""
        script = r"""
const { DeepSeekAdapter } = await mod('server/adapters/deepseek-adapter.mjs');
const { createTaskStateMachine } = await mod('server/core/state-machine.mjs');
const { createBlackboardService } = await mod('server/core/memory/blackboard.mjs');
const { createChatHistoryService } = await mod('server/core/memory/chat-history.mjs');
const { createRoomOrchestrator } = await mod('server/core/orchestrator.mjs');

const sm = createTaskStateMachine();
const adapter = new DeepSeekAdapter({
  agentId: 'dafeiyu',
  apiKey: 'sk-mock-timeout-key',
  timeoutMs: 100,
  requestFn: async () => {
    throw new Error('HTTPS request timed out (100ms)');
  },
});

const bb = createBlackboardService({ filePath: path.join(tmpDir, 'blackboard.json') });
const chat = createChatHistoryService({ filePath: path.join(tmpDir, 'chat-history.json') });
const orch = createRoomOrchestrator({
  adapters: { dafeiyu: adapter },
  blackboard: bb,
  chatHistory: chat,
  stateMachine: sm,
});

const turnRes = await orch.runMentionTurn({
  content: '@dafeiyu 测一下超时',
  sender: 'boss',
  topic: 'general',
});
const invs = sm.listInvocations();
const win = chat.getRollingWindow({ limit: 20 });

emit({
  turn: turnRes.results?.[0] || null,
  invState: invs[0]?.state || null,
  activeControllers: adapter.activeControllers.size,
  messages: win.messages,
  channelFaults: win.channel_faults,
  unverified: win.unverified_outputs,
});
"""
        data = run_node_scenario(script)
        self.assertFalse(data["turn"]["ok"])
        self.assertEqual(data["turn"]["state"], "timed_out")
        self.assertEqual(data["invState"], "timed_out")
        self.assertEqual(data["activeControllers"], 0)
        self.assertEqual([m["sender"] for m in data["messages"]], ["boss"])
        self.assertEqual(len(data["unverified"]), 0)
        self.assertEqual(len(data["channelFaults"]), 1)
        self.assertEqual(data["turn"]["failureKind"], "channel_fault")

    def test_deepseek_429_fails_closed_without_polluting_chat(self) -> None:
        """HTTP 429 must fail closed with API_HTTP_ERROR and never emit unverified chat output."""
        script = r"""
const { DeepSeekAdapter } = await mod('server/adapters/deepseek-adapter.mjs');
const { createTaskStateMachine } = await mod('server/core/state-machine.mjs');
const { createBlackboardService } = await mod('server/core/memory/blackboard.mjs');
const { createChatHistoryService } = await mod('server/core/memory/chat-history.mjs');
const { createRoomOrchestrator } = await mod('server/core/orchestrator.mjs');

const sm = createTaskStateMachine();
const adapter = new DeepSeekAdapter({
  agentId: 'dafeiyu',
  apiKey: 'sk-mock-429-key',
  requestFn: async () => ({
    statusCode: 429,
    raw: JSON.stringify({ error: { message: 'rate limit exceeded' } }),
    json: { error: { message: 'rate limit exceeded' } },
  }),
});
const bb = createBlackboardService({ filePath: path.join(tmpDir, 'blackboard.json') });
const chat = createChatHistoryService({ filePath: path.join(tmpDir, 'chat-history.json') });
const orch = createRoomOrchestrator({
  adapters: { dafeiyu: adapter },
  blackboard: bb,
  chatHistory: chat,
  stateMachine: sm,
});

const turnRes = await orch.runMentionTurn({
  content: '@dafeiyu 测一下429',
  sender: 'boss',
  topic: 'general',
});
const win = chat.getRollingWindow({ limit: 20 });

emit({
  turn: turnRes.results?.[0] || null,
  messages: win.messages,
  channelFaults: win.channel_faults,
  unverified: win.unverified_outputs,
});
"""
        data = run_node_scenario(script)
        self.assertFalse(data["turn"]["ok"])
        self.assertEqual(data["turn"]["state"], "failed")
        self.assertIn(data["turn"]["errorCode"], ("API_RATE_LIMITED", "API_HTTP_ERROR"))
        self.assertEqual([m["sender"] for m in data["messages"]], ["boss"])
        self.assertEqual(len(data["unverified"]), 0)
        self.assertEqual(len(data["channelFaults"]), 1)

    def test_deepseek_429_retries_or_surfaces_rate_limit_code_regression(self) -> None:
        """Defect-reproducing regression for Finding F-16.

        DeepSeekAdapter neither retries HTTP 429 with backoff nor returns a distinct
        API_RATE_LIMITED error code. Expected to FAIL until F-16 is fixed.
        """
        script = r"""
const { DeepSeekAdapter } = await mod('server/adapters/deepseek-adapter.mjs');

let calls = 0;
const adapter = new DeepSeekAdapter({
  agentId: 'dafeiyu',
  apiKey: 'sk-mock-429-retry',
  requestFn: async () => {
    calls += 1;
    if (calls === 1) {
      return {
        statusCode: 429,
        raw: JSON.stringify({ error: { message: 'too many requests' } }),
        json: { error: { message: 'too many requests' } },
      };
    }
    return {
      statusCode: 200,
      raw: '{}',
      json: {
        choices: [{ message: { content: '重试成功\n<room_meta>{"decision":"SPEAK","intent":"chat"}</room_meta>' } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      },
    };
  },
});

const res = await adapter.invoke({ prompt: 'hi' }, { level: 'L0' });
emit({ calls, res });
"""
        data = run_node_scenario(script)
        res = data["res"]
        retried_ok = data["calls"] >= 2 and bool(res.get("ok"))
        distinct_code = res.get("errorCode") == "API_RATE_LIMITED"
        self.assertTrue(
            retried_ok or distinct_code,
            f"F-16 reproduced: HTTP 429 triggered calls={data['calls']}, errorCode={res.get('errorCode')}",
        )


if __name__ == "__main__":
    unittest.main()
