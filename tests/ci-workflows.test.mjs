import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

test('ci.yml defines dual-OS Node 22 matrix, minimal permissions, concurrency, and 3 quality gates', () => {
  const ciPath = path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml');
  assert.equal(fs.existsSync(ciPath), true, '.github/workflows/ci.yml must exist');

  const raw = fs.readFileSync(ciPath, 'utf8');
  assert.equal(raw.includes('\r'), false, 'ci.yml must strictly use LF line endings');
  assert.match(raw, /push:\s*\n\s*branches:\s*\n\s*-\s*main/);
  assert.match(raw, /pull_request:\s*\n\s*branches:\s*\n\s*-\s*main/);
  assert.match(raw, /workflow_dispatch:/);
  assert.match(raw, /permissions:\s*\n\s*contents:\s*read/);
  assert.doesNotMatch(raw, /contents:\s*write/);
  assert.match(raw, /concurrency:/);
  assert.match(raw, /cancel-in-progress:\s*true/);
  assert.match(raw, /windows-latest/);
  assert.match(raw, /ubuntu-latest/);
  assert.match(raw, /node-version:\s*\[\s*'22'\s*\]/);
  assert.match(raw, /npm run preflight/);
  assert.match(raw, /npm test/);
  assert.match(raw, /npm --prefix web-next ci/);
  assert.match(raw, /npm run lint:web/);
  assert.match(raw, /npm run build:web/);
});

test('release.yml defines SemVer tag trigger, gates, clean archive exclusions, SHA256SUMS, and release notes', () => {
  const relPath = path.join(PROJECT_ROOT, '.github', 'workflows', 'release.yml');
  assert.equal(fs.existsSync(relPath), true, '.github/workflows/release.yml must exist');

  const raw = fs.readFileSync(relPath, 'utf8');
  assert.equal(raw.includes('\r'), false, 'release.yml must strictly use LF line endings');
  assert.match(raw, /tags:\s*\n\s*-\s*'v\*\.\*\.\*'/);
  assert.match(raw, /permissions:\s*\n\s*contents:\s*write/);
  assert.match(raw, /node-version:\s*'22'/);
  assert.match(raw, /npm run preflight/);
  assert.match(raw, /npm test/);
  assert.match(raw, /npm --prefix web-next ci/);
  assert.match(raw, /npm run lint:web/);
  assert.match(raw, /npm run build:web/);
  assert.match(raw, /TAG_NAME:\s*\$\{\{\s*github\.ref_name\s*\}\}/);
  assert.match(raw, /web-next\/dist/);
  assert.match(raw, /docs\/portable-skills/);
  for (const excluded of ['data', 'memory', 'logs', 'output', 'node_modules', '.git', '*.lnk', 'config/permissions.json']) {
    assert.ok(raw.includes(excluded), `release.yml should explicitly exclude ${excluded}`);
  }
  assert.match(raw, /SHA256SUMS\.txt/);
  assert.match(raw, /sha256sum/);
  assert.match(raw, /generate_release_notes:\s*true/);
});
