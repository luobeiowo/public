import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function readCargoPackageVersion(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const pkgMatch = raw.match(/\[package\]([\s\S]*?)(\r?\n\[|$)/);
  const block = pkgMatch ? pkgMatch[1] : raw;
  const verMatch = block.match(/^\s*version\s*=\s*"([^"]+)"/m);
  return verMatch ? verMatch[1].trim() : null;
}

export function checkVersionSync({ rootDir = DEFAULT_ROOT, tag = '' } = {}) {
  const errors = [];
  const entries = [];

  const rootPkgPath = path.join(rootDir, 'package.json');
  const webPkgPath = path.join(rootDir, 'web', 'package.json');
  const webLockPath = path.join(rootDir, 'web', 'package-lock.json');
  const cargoPath = path.join(rootDir, 'src-tauri', 'Cargo.toml');
  const tauriConfPath = path.join(rootDir, 'src-tauri', 'tauri.conf.json');

  const rootVer = readJson(rootPkgPath)?.version;
  entries.push({ label: 'package.json', version: rootVer });

  const webVer = readJson(webPkgPath)?.version;
  entries.push({ label: 'web/package.json', version: webVer });

  if (fs.existsSync(webLockPath)) {
    const lockJson = readJson(webLockPath);
    entries.push({ label: 'web/package-lock.json (top)', version: lockJson?.version });
    entries.push({ label: 'web/package-lock.json (packages[""])', version: lockJson?.packages?.['']?.version });
  }

  const cargoVer = readCargoPackageVersion(cargoPath);
  entries.push({ label: 'src-tauri/Cargo.toml', version: cargoVer });

  const tauriVer = readJson(tauriConfPath)?.version;
  entries.push({ label: 'src-tauri/tauri.conf.json', version: tauriVer });

  const semverRe = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  if (!rootVer || !semverRe.test(String(rootVer))) {
    errors.push(`根 package.json 版本号不合法: ${String(rootVer)}`);
  }

  for (const item of entries) {
    if (!item.version || item.version !== rootVer) {
      errors.push(`${item.label} 版本 (${String(item.version)}) 与 package.json (${String(rootVer)}) 不一致`);
    }
  }

  const normalizedTag = String(tag || '').trim();
  if (normalizedTag) {
    const expectedTag = `v${rootVer}`;
    if (normalizedTag !== expectedTag) {
      errors.push(`发布标签 (${normalizedTag}) 与项目版本 (${expectedTag}) 不一致`);
    }
  }

  return {
    ok: errors.length === 0,
    version: rootVer,
    entries,
    errors,
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const argv = process.argv.slice(2);
  let tag = '';
  let rootDir = DEFAULT_ROOT;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tag' && i + 1 < argv.length) tag = argv[++i];
    else if (argv[i] === '--root' && i + 1 < argv.length) rootDir = path.resolve(argv[++i]);
  }
  if (!tag) {
    const envTag = String(process.env.TAG_NAME || process.env.GITHUB_REF_NAME || '').trim();
    if (/^v\d+\.\d+\.\d+/.test(envTag)) tag = envTag;
  }

  const result = checkVersionSync({ rootDir, tag });
  if (!result.ok) {
    console.error('[version-sync] 版本一致性校验失败：');
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `[version-sync] OK: version=${result.version}${tag ? `, tag=${tag}` : ''} (${result.entries.length} 处一致)`
  );
}
