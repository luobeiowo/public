import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

/**
 * Cross-platform idempotent configuration initializer.
 * Never overwrites existing files unless force=true, and never reads/prints existing secret values.
 */
export function initConfig({
  projectRoot = PROJECT_ROOT,
  force = false,
  withDemoRoster = false,
  platform = process.platform,
} = {}) {
  const dataDir = path.join(projectRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const tasks = [
    {
      template: path.join('config', 'secrets.example.json'),
      target: path.join('data', 'secrets.local.json'),
      chmodPrivate: true,
    },
    {
      template: path.join('config', 'escape-hatch.example.json'),
      target: path.join('data', 'escape-hatch.json'),
      chmodPrivate: false,
    },
  ];

  if (withDemoRoster) {
    tasks.push({
      template: path.join('config', 'roster.example.json'),
      target: path.join('data', 'roster.json'),
      chmodPrivate: false,
    });
  }

  const results = [];
  for (const task of tasks) {
    const srcPath = path.join(projectRoot, task.template);
    const destPath = path.join(projectRoot, task.target);
    const templatePosix = task.template.replace(/\\/g, '/');
    const targetPosix = task.target.replace(/\\/g, '/');

    if (!fs.existsSync(srcPath)) {
      results.push({ template: templatePosix, target: targetPosix, status: 'missing_template' });
      continue;
    }

    const existed = fs.existsSync(destPath);
    if (existed && !force) {
      results.push({ template: templatePosix, target: targetPosix, status: 'skipped' });
      continue;
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
    if (task.chmodPrivate && platform !== 'win32') {
      try {
        fs.chmodSync(destPath, 0o600);
      } catch {}
    }

    results.push({
      template: templatePosix,
      target: targetPosix,
      status: existed ? 'overwritten' : 'created',
    });
  }

  return { ok: true, results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const force = process.argv.includes('--force');
  const withDemoRoster = process.argv.includes('--with-demo-roster');
  const res = initConfig({ force, withDemoRoster });

  console.log('=== Human-AI Studio Config Initializer ===');
  for (const item of res.results) {
    const badge =
      item.status === 'created'
        ? '[CREATED]'
        : item.status === 'overwritten'
          ? '[OVERWRITTEN]'
          : item.status === 'skipped'
            ? '[SKIPPED - exists]'
            : '[MISSING TEMPLATE]';
    console.log(`  ${badge} ${item.target} (from ${item.template})`);
  }
  console.log('\nNext steps:');
  console.log('  1. Fill your own API keys in data/secrets.local.json (or use offline demo mode).');
  console.log('  2. Start the studio: npm start  (Linux/macOS: bash start.sh)');
  console.log('  3. Zero-key demo mode: WARROOM_DEMO_MODE=1 npm start');
}
