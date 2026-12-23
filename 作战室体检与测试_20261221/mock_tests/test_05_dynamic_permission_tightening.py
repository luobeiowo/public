"""Mock regression tests: dynamic permission tightening, revocation & expiry."""

from __future__ import annotations

import unittest

from .node_harness import run_node_scenario


class TestDynamicPermissionTightening(unittest.TestCase):
    def test_explicit_revoke_immediately_blocks_file_proxy_and_kills_process(self) -> None:
        """Explicit revoke must kill tracked PID, cancel pending approval cards, and deny FileProxy writes."""
        script = r"""
const { createGrantManager } = await mod('server/core/security/grant-manager.mjs');
const { createApprovalGate } = await mod('server/core/security/approval-gate.mjs');
const { createFileProxy } = await mod('server/core/security/file-proxy.mjs');
const { createTaskStateMachine } = await mod('server/core/state-machine.mjs');

const wsDir = path.join(tmpDir, 'ws');
const outDir = path.join(wsDir, 'output');
fs.mkdirSync(outDir, { recursive: true });

const killedPids = [];
const sm = createTaskStateMachine();
const gate = createApprovalGate();
const gm = createGrantManager({
  configPath: path.join(tmpDir, 'permissions.json'),
  workspaceRoot: wsDir,
  approvalGate: gate,
  stateMachine: sm,
  killTreeFn: async (pid) => {
    killedPids.push(pid);
    return { ok: true, pid, verifiedTerminated: true, survivingPids: [] };
  },
  persist: false,
});
const fp = createFileProxy({
  workspaceRoot: wsDir,
  warroomRoot: wsDir,
  grantManager: gm,
  snapshotRoot: path.join(tmpDir, 'snapshots'),
  approvalGate: gate,
});

const issued = gm.issueGrant({
  agentId: 'dafeiyu',
  taskId: 'default',
  executionMode: 'file_proxy',
  level: 'L2',
  allowedPaths: [outDir],
  ttlMs: 60000,
  actorType: 'human',
  actorId: 'boss',
});
const gid = issued.grant.grant_id;

const writeBefore = fp.writeFile({
  grantId: gid,
  agentId: 'dafeiyu',
  taskId: 'default',
  targetPath: 'output/ok.txt',
  content: 'hello-before-revoke',
});

const apr = gate.requestApproval({
  grantId: gid,
  agentId: 'dafeiyu',
  taskId: 'default',
  actionType: 'command_exec',
  command: 'echo',
  args: ['test'],
});

const inv = sm.createInvocation({ agentId: 'dafeiyu', taskId: 'default', grantId: gid });
sm.transition(inv.invocation_id, 'running', { reason: 'spawned' });
gm.registerActiveProcess({ grantId: gid, invocationId: inv.invocation_id, agentId: 'dafeiyu', pid: 888802 });

const revokeRes = await gm.revokeAgent({ agentId: 'dafeiyu', reason: 'tightened_by_boss', actorType: 'human', actorId: 'boss' });
const aprAfter = gate.getCard(apr.approvalId);
const writeAfter = fp.writeFile({
  grantId: gid,
  agentId: 'dafeiyu',
  taskId: 'default',
  targetPath: 'output/after.txt',
  content: 'should-be-blocked',
});

emit({
  writeBeforeOk: writeBefore.ok,
  killedPids,
  revokeOk: revokeRes.ok,
  aprStatusAfter: aprAfter?.status || null,
  writeAfter,
  invStateAfter: sm.getInvocation(inv.invocation_id)?.state || null,
});
"""
        data = run_node_scenario(script)
        self.assertTrue(data["writeBeforeOk"])
        self.assertTrue(data["revokeOk"])
        self.assertEqual(data["killedPids"], [888802])
        self.assertEqual(data["aprStatusAfter"], "cancelled")
        self.assertEqual(data["invStateAfter"], "cancelled")
        self.assertFalse(data["writeAfter"]["ok"])
        self.assertEqual(data["writeAfter"]["errorCode"], "GRANT_REVOKED")

    def test_tightening_max_grant_level_immediately_invalidates_existing_grant_regression(self) -> None:
        """Defect-reproducing regression for Finding F-20.

        When getAgentMaxGrantLevel tightens an agent from L2 -> L1 (mirroring PATCH /api/agents/custom/:id),
        existing active L2 grants must immediately fail validation/FileProxy write.
        Expected to FAIL until F-20 is fixed.
        """
        script = r"""
const { createGrantManager } = await mod('server/core/security/grant-manager.mjs');
const { createFileProxy } = await mod('server/core/security/file-proxy.mjs');

const wsDir = path.join(tmpDir, 'ws');
const outDir = path.join(wsDir, 'output');
fs.mkdirSync(outDir, { recursive: true });

let currentMax = 'L2';
const gm = createGrantManager({
  configPath: path.join(tmpDir, 'permissions.json'),
  workspaceRoot: wsDir,
  getAgentMaxGrantLevel: () => currentMax,
  persist: false,
});
const fp = createFileProxy({
  workspaceRoot: wsDir,
  warroomRoot: wsDir,
  grantManager: gm,
  snapshotRoot: path.join(tmpDir, 'snapshots'),
});

const issued = gm.issueGrant({
  agentId: 'qwen',
  taskId: 'default',
  executionMode: 'file_proxy',
  level: 'L2',
  allowedPaths: [outDir],
  ttlMs: 60000,
  actorType: 'human',
  actorId: 'boss',
});
const gid = issued.grant.grant_id;

const writeAtL2 = fp.writeFile({
  grantId: gid,
  agentId: 'qwen',
  taskId: 'default',
  targetPath: 'output/before.txt',
  content: 'allowed-at-L2',
});

// Dynamically tighten ceiling from L2 to L1
currentMax = 'L1';

const writeAfterTighten = fp.writeFile({
  grantId: gid,
  agentId: 'qwen',
  taskId: 'default',
  targetPath: 'output/after.txt',
  content: 'should-be-denied-after-tighten',
});

emit({
  writeAtL2Ok: writeAtL2.ok,
  writeAfterTighten,
});
"""
        data = run_node_scenario(script)
        self.assertTrue(data["writeAtL2Ok"])
        self.assertFalse(
            data["writeAfterTighten"]["ok"],
            "F-20 reproduced: tightening maxGrantLevel L2->L1 did NOT invalidate existing L2 grant",
        )

    def test_grant_expiry_kills_active_child_process_regression(self) -> None:
        """Defect-reproducing regression for Finding F-02.

        When a time-limited L3 grant expires automatically via expireGrantInternal,
        active tracked child processes bound to that grant must be force-killed.
        Expected to FAIL until F-02 is fixed.
        """
        script = r"""
const { createGrantManager } = await mod('server/core/security/grant-manager.mjs');

const wsDir = path.join(tmpDir, 'ws');
fs.mkdirSync(wsDir, { recursive: true });

const killedPids = [];
const gm = createGrantManager({
  configPath: path.join(tmpDir, 'permissions.json'),
  workspaceRoot: wsDir,
  killTreeFn: async (pid) => {
    killedPids.push(pid);
    return { ok: true, pid, verifiedTerminated: true, survivingPids: [] };
  },
  persist: false,
});

const issued = gm.issueGrant({
  agentId: 'hakimi',
  taskId: 'default',
  level: 'L3',
  allowedPaths: [wsDir],
  ttlMs: 80,
  actorType: 'human',
  actorId: 'boss',
});
const gid = issued.grant.grant_id;
gm.registerActiveProcess({ grantId: gid, invocationId: 'inv_expire_mock', agentId: 'hakimi', pid: 777703 });

await new Promise((r) => setTimeout(r, 180));
const checkAfter = gm.validateGrant({ grantId: gid, agentId: 'hakimi', taskId: 'default', requiredLevel: 'L3' });
emit({ checkAfter, killedPids });
"""
        data = run_node_scenario(script)
        self.assertFalse(data["checkAfter"]["ok"])
        self.assertEqual(data["checkAfter"]["errorCode"], "GRANT_EXPIRED")
        self.assertEqual(
            data["killedPids"],
            [777703],
            "F-02 reproduced: grant auto-expiry revoked ticket but never killed bound active PID 777703",
        )


if __name__ == "__main__":
    unittest.main()
