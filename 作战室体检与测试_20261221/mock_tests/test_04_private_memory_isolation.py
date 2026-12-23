"""Mock regression tests: private memory isolation & DM leakage check."""

from __future__ import annotations

import unittest

from .node_harness import run_node_scenario


class TestPrivateMemoryIsolation(unittest.TestCase):
    def test_private_memory_blocks_cross_agent_read_write_and_persona(self) -> None:
        """PrivateMemoryService must block cross-agent reads/writes/persona edits and non-system snapshot writes."""
        script = r"""
const { createPrivateMemoryService } = await mod('server/core/memory/private-memory.mjs');
const pm = createPrivateMemoryService({ rootDir: path.join(tmpDir, 'private') });

const writeOwn = pm.appendPrivateNote('codex', 'codex', 'codex-secret-note-alpha');
const readCross1 = pm.readPrivateMemory('dafeiyu', 'codex');
const readCross2 = pm.readPrivateMemory('hakimi', 'codex');
const appendCross = pm.appendPrivateNote('hakimi', 'codex', 'injected');
const personaCross = pm.setPersona('dafeiyu', 'codex', 'hijacked');
const snapByAgent = pm.updatePermissionSnapshot('codex', { level: 'L3' }, { callerType: 'agent' });
const readOwn = pm.readPrivateMemory('codex', 'codex');

emit({ writeOwn, readCross1, readCross2, appendCross, personaCross, snapByAgent, readOwn });
"""
        data = run_node_scenario(script)
        self.assertTrue(data["writeOwn"]["ok"])
        self.assertFalse(data["readCross1"]["ok"])
        self.assertEqual(data["readCross1"]["errorCode"], "CROSS_AGENT_MEMORY_DENIED")
        self.assertEqual(data["readCross2"]["errorCode"], "CROSS_AGENT_MEMORY_DENIED")
        self.assertEqual(data["appendCross"]["errorCode"], "CROSS_AGENT_MEMORY_DENIED")
        self.assertEqual(data["personaCross"]["errorCode"], "CROSS_AGENT_MEMORY_DENIED")
        self.assertEqual(data["snapByAgent"]["errorCode"], "SYSTEM_AUTH_REQUIRED")
        self.assertTrue(data["readOwn"]["ok"])
        self.assertEqual(len(data["readOwn"]["memory"]["notes"]), 1)
        self.assertEqual(data["readOwn"]["memory"]["notes"][0]["text"], "codex-secret-note-alpha")

    def test_private_memory_blocks_path_traversal_and_invalid_ids(self) -> None:
        """Traversal and malformed agent IDs must be rejected with INVALID_AGENT_ID."""
        script = r"""
const { createPrivateMemoryService } = await mod('server/core/memory/private-memory.mjs');
const pm = createPrivateMemoryService({ rootDir: path.join(tmpDir, 'private') });

const badIds = ['../codex', 'codex/../../etc', '..', 'Codex', 'codex\0evil', ''];
const results = badIds.map((id) => ({
  id,
  res: pm.readPrivateMemory(id, id),
}));
emit({ results });
"""
        data = run_node_scenario(script)
        for item in data["results"]:
            self.assertFalse(item["res"]["ok"], f"Expected rejection for id={item['id']!r}")
            self.assertEqual(item["res"]["errorCode"], "INVALID_AGENT_ID")

    def test_chat_history_dm_isolation_on_unfiltered_read_regression(self) -> None:
        """Defect-reproducing regression for Finding F-11.

        GET /api/adapter/read (server/routes/adapter.mjs:138) calls
        chatHistory.getRollingWindow({ limit }) without topic filtering, leaking dm:*
        and note:self messages to MCP Pull clients.
        Expected to FAIL until F-11 is fixed.
        """
        script = r"""
const { createChatHistoryService } = await mod('server/core/memory/chat-history.mjs');
const chat = createChatHistoryService({ filePath: path.join(tmpDir, 'chat-history.json') });

chat.appendMessage({ sender: 'boss', content: 'public-general-msg', topic: 'general', mode: 'autonomous' });
chat.appendMessage({ sender: 'boss', content: 'private-dm-for-codex-ONLY', topic: 'dm:codex', mode: 'mention' });
chat.appendMessage({ sender: 'boss', content: 'personal-note-self-ONLY', topic: 'note:self', mode: 'manual' });

// Mirror exact call in server/routes/adapter.mjs:138
const unfiltered = chat.getRollingWindow({ limit: 20 });
const leakedTopics = unfiltered.messages.map((m) => m.topic);
emit({ leakedTopics, count: unfiltered.messages.length });
"""
        data = run_node_scenario(script)
        self.assertNotIn(
            "dm:codex",
            data["leakedTopics"],
            f"F-11 reproduced: unfiltered getRollingWindow leaked topics={data['leakedTopics']}",
        )
        self.assertNotIn("note:self", data["leakedTopics"])


if __name__ == "__main__":
    unittest.main()
