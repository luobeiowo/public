"""Mock regression tests: config half-written corruption & rollback behavior."""

from __future__ import annotations

import unittest

from .node_harness import run_node_scenario


class TestConfigHotReloadCorruption(unittest.TestCase):
    def test_corrupt_secrets_json_load_does_not_throw_process_crash(self) -> None:
        """Truncated secrets.local.json must not crash loadSecrets()."""
        script = r"""
const { createConfigCenter } = await mod('server/config/index.mjs');
const secretsPath = path.join(tmpDir, 'secrets.local.json');
fs.writeFileSync(secretsPath, '{"deepseekApiKey": "sk-mock-valid-1234", "proxyUrl": "http://127.0.0.1:', 'utf8');

const cc = createConfigCenter({
  secretsPath,
  agentProfilesPath: path.join(tmpDir, 'agent-profiles.json'),
  roomProfilesPath: path.join(tmpDir, 'room-profiles.json'),
  workspaceConfigPath: path.join(tmpDir, 'workspace-config.json'),
  profilePath: path.join(tmpDir, 'profile.md'),
  customAgentsPath: path.join(tmpDir, 'custom-agents.json'),
});

const loaded = cc.loadSecrets();
emit({ loaded });
"""
        data = run_node_scenario(script)
        self.assertIsInstance(data["loaded"], dict)

    def test_corrupt_secrets_json_hot_reload_preserves_existing_keys_regression(self) -> None:
        """Defect-reproducing regression for Finding F-07.

        When secrets.local.json becomes half-written/corrupted after an earlier valid load,
        calling updateSettings({ proxyUrl }) must either reject the write or preserve the
        previous in-memory keys rather than silently wiping deepseekApiKey/openaiApiKey.
        Expected to FAIL until F-07 is fixed.
        """
        script = r"""
const { createConfigCenter } = await mod('server/config/index.mjs');
const secretsPath = path.join(tmpDir, 'secrets.local.json');
const cc = createConfigCenter({
  secretsPath,
  agentProfilesPath: path.join(tmpDir, 'agent-profiles.json'),
  roomProfilesPath: path.join(tmpDir, 'room-profiles.json'),
  workspaceConfigPath: path.join(tmpDir, 'workspace-config.json'),
  profilePath: path.join(tmpDir, 'profile.md'),
  customAgentsPath: path.join(tmpDir, 'custom-agents.json'),
});

cc.saveSecrets({ deepseekApiKey: 'sk-mock-keep-me-1234', openaiApiKey: 'sk-mock-openai-5678' });
const before = cc.loadSecrets();

// Simulate mid-write syntax corruption on disk
fs.writeFileSync(secretsPath, '{"deepseekApiKey": "sk-mock-keep-me-1234",', 'utf8');

let threw = false;
let errorMsg = '';
try {
  cc.updateSettings({ proxyUrl: 'http://127.0.0.1:7890' });
} catch (err) {
  threw = true;
  errorMsg = err?.message || String(err);
}
const after = cc.loadSecrets();
emit({
  beforeHasKey: Boolean(before.deepseekApiKey),
  threw,
  errorMsg,
  afterHasDeepseekKey: Boolean(after.deepseekApiKey),
  afterHasOpenaiKey: Boolean(after.openaiApiKey),
  afterKeys: Object.keys(after),
});
"""
        data = run_node_scenario(script)
        self.assertTrue(data["beforeHasKey"])
        self.assertTrue(
            data["threw"] or (data["afterHasDeepseekKey"] and data["afterHasOpenaiKey"]),
            f"F-07 reproduced: updateSettings silently wiped existing keys; afterKeys={data['afterKeys']}",
        )

    def test_remote_auth_corrupt_json_fail_closed_regression(self) -> None:
        """Defect-reproducing regression for Finding F-08.

        When data/remote-auth.json exists but is truncated/corrupt, loadOrCreateRemoteAuth
        must fail closed (enabled: false) instead of regenerating a token with enabled: true.
        All dependencies are explicitly injected into tmpDir so zero live files are touched.
        Expected to FAIL until F-08 is fixed.
        """
        script = r"""
const { createAuditLogger } = await mod('server/core/audit-log.mjs');
const { createGrantManager } = await mod('server/core/security/grant-manager.mjs');
const { createFileProxy } = await mod('server/core/security/file-proxy.mjs');
const { createTaskStateMachine } = await mod('server/core/state-machine.mjs');
const { createApprovalGate } = await mod('server/core/security/approval-gate.mjs');
const { createWarroomServer } = await mod('server/web-bridge.mjs');

const remoteAuthPath = path.join(tmpDir, 'remote-auth.json');
fs.writeFileSync(remoteAuthPath, '{"token":"deadbeef","enabled":fa', 'utf8');

const memoryDir = path.join(tmpDir, 'memory');
const outputDir = path.join(tmpDir, 'output');
const runtimeDir = path.join(tmpDir, 'runtime');
fs.mkdirSync(memoryDir, { recursive: true });
fs.mkdirSync(outputDir, { recursive: true });
fs.mkdirSync(runtimeDir, { recursive: true });

const auditLogger = createAuditLogger({ filePath: path.join(tmpDir, 'audit.jsonl') });
const stateMachine = createTaskStateMachine();
const approvalGate = createApprovalGate({ auditLogger });
const grantManager = createGrantManager({
  configPath: path.join(tmpDir, 'permissions.json'),
  workspaceRoot: tmpDir,
  approvalGate,
  auditLogger,
  stateMachine,
  persist: false,
});
const fileProxy = createFileProxy({
  workspaceRoot: tmpDir,
  warroomRoot: tmpDir,
  grantManager,
  snapshotRoot: path.join(memoryDir, 'snapshots'),
  auditLogger,
  approvalGate,
});

const srv = createWarroomServer({
  host: '127.0.0.1',
  port: 0,
  workspaceRoot: tmpDir,
  dbPath: path.join(tmpDir, 'warroom.db'),
  remoteAuthPath,
  secretsPath: path.join(tmpDir, 'secrets.local.json'),
  agentProfilesPath: path.join(tmpDir, 'agent-profiles.json'),
  roomProfilesPath: path.join(tmpDir, 'room-profiles.json'),
  workspaceConfigPath: path.join(tmpDir, 'workspace-config.json'),
  profilePath: path.join(tmpDir, 'profile.md'),
  customAgentsPath: path.join(tmpDir, 'custom-agents.json'),
  tunnelConfigPath: path.join(tmpDir, 'tunnel-config.json'),
  outputDir,
  runtimeDir,
  memoryDir,
  auditLogger,
  stateMachine,
  approvalGate,
  grantManager,
  fileProxy,
  adapters: [],
});

try {
  const rewritten = JSON.parse(fs.readFileSync(remoteAuthPath, 'utf8'));
  emit({ rewrittenEnabled: rewritten.enabled, hasToken: Boolean(rewritten.token) });
} finally {
  await srv.close();
}
"""
        data = run_node_scenario(script)
        self.assertFalse(
            data["rewrittenEnabled"],
            "F-08 reproduced: corrupt remote-auth.json was silently reset with enabled=true (Fail-Open)",
        )


if __name__ == "__main__":
    unittest.main()
