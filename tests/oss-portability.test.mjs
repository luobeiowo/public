import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectCodexBinary } from '../server/adapters/codex-adapter.mjs';
import { detectCloudflaredBinary } from '../server/core/tunnel-manager.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

test('root package.json defines ESM, MIT license, engines.node, and core scripts', () => {
  const pkgPath = path.join(PROJECT_ROOT, 'package.json');
  assert.equal(fs.existsSync(pkgPath), true);
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.engines?.node, '>=22.5.0');
  for (const key of ['start', 'test', 'preflight', 'setup', 'build:web', 'lint:web', 'dev:web']) {
    assert.ok(typeof pkg.scripts?.[key] === 'string' && pkg.scripts[key].length > 0, `Missing script: ${key}`);
  }
});

test('detectCodexBinary supports CODEX_CLI_PATH, PATH lookup, and dynamic homeDir scan', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-codex-detect-'));
  try {
    const customExe = path.join(root, 'custom-codex.exe');
    fs.writeFileSync(customExe, 'stub', 'utf8');
    assert.equal(detectCodexBinary({ env: { CODEX_CLI_PATH: customExe }, homeDir: root }), customExe);

    const pathBin = path.join(root, 'bin');
    fs.mkdirSync(pathBin, { recursive: true });
    const pathExe = path.join(pathBin, 'codex.exe');
    fs.writeFileSync(pathExe, 'stub', 'utf8');
    assert.equal(detectCodexBinary({ env: { PATH: pathBin }, homeDir: root }), pathExe);

    const hashDir = path.join(root, 'AppData', 'Local', 'OpenAI', 'Codex', 'bin', 'deadbeef1234');
    fs.mkdirSync(hashDir, { recursive: true });
    const dynamicExe = path.join(hashDir, 'codex.exe');
    fs.writeFileSync(dynamicExe, 'stub', 'utf8');
    assert.equal(
      detectCodexBinary({ env: { PATH: '', LOCALAPPDATA: path.join(root, 'AppData', 'Local') }, homeDir: root }),
      dynamicExe
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('detectCloudflaredBinary supports CLOUDFLARED_PATH override and PATH lookup', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warroom-cf-detect-'));
  try {
    const customExe = path.join(root, 'cf-custom.exe');
    fs.writeFileSync(customExe, 'stub', 'utf8');
    const envRes = detectCloudflaredBinary('', { env: { CLOUDFLARED_PATH: customExe, PATH: '' } });
    assert.equal(envRes.found, true);
    assert.equal(envRes.binaryPath, customExe);

    const binDir = path.join(root, 'path-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const pathExe = path.join(binDir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
    fs.writeFileSync(pathExe, 'stub', 'utf8');
    const pathRes = detectCloudflaredBinary('', { env: { PATH: binDir } });
    assert.equal(pathRes.found, true);
    assert.equal(pathRes.binaryPath, pathExe);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runtime files contain zero hardcoded personal usernames or local drive paths', () => {
  const targetFiles = [
    'server/adapters/codex-adapter.mjs',
    'server/core/tunnel-manager.mjs',
    'server/db.mjs',
    'server/tools.mjs',
    'scripts/launch-dashboard.mjs',
    'scripts/launch-warroom.vbs',
    'scripts/setup-agents.mjs',
  ];
  const forbiddenRe =
    /(?:C:[\\/]{1,2}Users[\\/]{1,2}33864|D:[\\/]{1,2}Antigravity|D:[\\/]{1,2}nodejs|D:[\\/]{1,2}DSH|D:[\\/]{1,2}cloudflared)/i;

  for (const rel of targetFiles) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.doesNotMatch(content, forbiddenRe, `Found hardcoded personal path in ${rel}`);
  }
});
