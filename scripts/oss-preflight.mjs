import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const REPORT_ONLY = process.argv.includes('--report-only');

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'data',
  'memory',
  'logs',
  'output',
  '__pycache__',
  '.next',
  '.turbo',
]);

const SKIP_EXTS = new Set([
  '.lnk',
  '.key',
  '.pem',
  '.pfx',
  '.p12',
  '.log',
  '.tmp',
  '.bak',
  '.ico',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.pdf',
  '.woff',
  '.woff2',
  '.ttf',
  '.exe',
  '.db',
  '.db-wal',
  '.db-shm',
]);

const SECRET_PATTERNS = [
  { name: 'API_KEY_SK', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { name: 'GEMINI_KEY', re: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
  { name: 'GITHUB_PAT', re: /\bghp_[A-Za-z0-9]{20,}\b/g },
  { name: 'AWS_ACCESS_KEY', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'PRIVATE_KEY_BLOCK', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { name: 'EMAIL', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { name: 'CN_MOBILE', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
];

const HARDCODED_PATH_RE =
  /(?:[Dd]:[\\/]{1,2}(?:Antigravity|nodejs|python\d*|DSH|cloudflared)|[Cc]:[\\/]{1,2}Users[\\/]{1,2}[^\s"'`\\/:<>|?*]+)/gi;

function loadGitignoreNames() {
  const ignorePath = path.join(PROJECT_ROOT, '.gitignore');
  const names = new Set();
  if (!fs.existsSync(ignorePath)) return names;
  for (const rawLine of fs.readFileSync(ignorePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    names.add(line.replace(/\/+$/, ''));
  }
  return names;
}

function isIgnoredByRule(relPosix, baseName, gitignoreSet) {
  if (gitignoreSet.has(baseName)) return true;
  if (gitignoreSet.has(relPosix)) return true;
  if (/\.tmp(\..+)?$|\.corrupt\.\d+$|\.bak$/i.test(baseName)) return true;
  return false;
}

function walkFiles(dirPath, gitignoreSet, out = []) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    const relPosix = path.relative(PROJECT_ROOT, fullPath).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || isIgnoredByRule(relPosix, entry.name, gitignoreSet)) continue;
      walkFiles(fullPath, gitignoreSet, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (SKIP_EXTS.has(ext) || isIgnoredByRule(relPosix, entry.name, gitignoreSet)) continue;
    out.push({ fullPath, relPosix });
  }
  return out;
}

function maskSecret(str) {
  const s = String(str || '');
  if (s.includes('PRIVATE KEY')) return '-----BEGIN *** PRIVATE KEY-----';
  if (s.length <= 10) return `${s.slice(0, 2)}***${s.slice(-2)}`;
  return `${s.slice(0, 6)}***${s.slice(-4)}`;
}

function isPlaceholderOrFixture(relPosix, patternName, matchText, lineText) {
  const lowRel = relPosix.toLowerCase();
  const lowMatch = matchText.toLowerCase();
  const lowLine = lineText.toLowerCase();

  if (patternName === 'EMAIL') {
    if (/@(example\.(com|org|net)|localhost|test\.local|placeholder|users\.noreply\.github\.com)/i.test(matchText)) {
      return true;
    }
    if (lowMatch.startsWith('user@') || lowMatch.startsWith('name@') || lowMatch.startsWith('noreply@')) {
      return true;
    }
  }
  if (/YOUR_|PLACEHOLDER|DUMMY|REDACTED|EXAMPLE/i.test(matchText) || /YOUR_API_KEY|REDACTED_/i.test(lineText)) {
    return true;
  }
  if (/^sk-(test|fake|mock|demo|sample|placeholder|example|1234|xxxx|0000)/i.test(matchText)) {
    return true;
  }
  if (/^aiza(test|fake|mock|sy-?test|0000|xxxx|sy_?dummy)/i.test(matchText)) {
    return true;
  }
  if (lowRel.endsWith('.example.json') || lowRel === 'scripts/oss-preflight.mjs') {
    return true;
  }
  if (
    lowRel.startsWith('tests/') ||
    lowRel.includes('/mock_tests/') ||
    lowRel === 'server/core/audit-log.mjs' ||
    lowLine.includes('regex') ||
    lowLine.includes('test')
  ) {
    return true;
  }
  return false;
}

function classifyPathCategory(relPosix) {
  if (
    relPosix.startsWith('server/') ||
    relPosix.startsWith('scripts/') ||
    relPosix.startsWith('web-next/src/') ||
    relPosix.startsWith('web/')
  ) {
    return 'runtime';
  }
  return 'docs_tests';
}

const gitignoreSet = loadGitignoreNames();
const files = walkFiles(PROJECT_ROOT, gitignoreSet);

const realSecretAlerts = [];
const fixtureSecretMentions = [];
const runtimePaths = [];
const docsTestPathCounts = new Map();

for (const { fullPath, relPosix } of files) {
  let content;
  try {
    content = fs.readFileSync(fullPath, 'utf8');
  } catch {
    continue;
  }
  if (content.includes('\0')) continue;
  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const lineNo = idx + 1;

    for (const { name, re } of SECRET_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line)) !== null) {
        const hit = m[0];
        if (name === 'EMAIL' && /@\d+x\.(png|jpe?g|webp|svg|ico|icns)$/i.test(hit)) {
          continue;
        }
        const entry = {
          file: relPosix,
          line: lineNo,
          rule: name,
          masked: maskSecret(hit),
        };
        if (isPlaceholderOrFixture(relPosix, name, hit, line)) {
          fixtureSecretMentions.push(entry);
        } else {
          realSecretAlerts.push(entry);
        }
      }
    }

    if (relPosix === 'scripts/oss-preflight.mjs') continue;
    HARDCODED_PATH_RE.lastIndex = 0;
    let pm;
    while ((pm = HARDCODED_PATH_RE.exec(line)) !== null) {
      const cat = classifyPathCategory(relPosix);
      if (cat === 'runtime') {
        runtimePaths.push({ file: relPosix, line: lineNo, value: pm[0] });
      } else {
        docsTestPathCounts.set(relPosix, (docsTestPathCounts.get(relPosix) || 0) + 1);
      }
    }
  }
}

console.log('=== OSS Preflight Security & Path Audit ===');
console.log(`Scanned files: ${files.length}`);
console.log(`High-severity secret alerts: ${realSecretAlerts.length}`);
console.log(`Test/fixture/placeholder mentions: ${fixtureSecretMentions.length}`);
console.log(`Hardcoded personal paths (runtime code): ${runtimePaths.length}`);
console.log(
  `Hardcoded personal paths (docs/tests files): ${Array.from(docsTestPathCounts.values()).reduce((a, b) => a + b, 0)} occurrences across ${docsTestPathCounts.size} files`
);

if (realSecretAlerts.length > 0) {
  console.log('\n[ALERT] Potential real secrets detected (values masked):');
  for (const a of realSecretAlerts) {
    console.log(`  - ${a.file}:${a.line} [${a.rule}] ${a.masked}`);
  }
}

if (fixtureSecretMentions.length > 0) {
  console.log('\n[INFO] Test/fixture/placeholder mentions (non-blocking):');
  for (const f of fixtureSecretMentions.slice(0, 20)) {
    console.log(`  - ${f.file}:${f.line} [${f.rule}] ${f.masked}`);
  }
  if (fixtureSecretMentions.length > 20) {
    console.log(`  ... and ${fixtureSecretMentions.length - 20} more`);
  }
}

if (runtimePaths.length > 0) {
  console.log('\n[REVIEW] Hardcoded personal paths in runtime code:');
  for (const p of runtimePaths) {
    console.log(`  - ${p.file}:${p.line} -> ${p.value}`);
  }
}

if (docsTestPathCounts.size > 0) {
  console.log('\n[INFO] Hardcoded personal paths in docs/tests (file -> count):');
  const sorted = Array.from(docsTestPathCounts.entries()).sort((a, b) => b[1] - a[1]);
  for (const [f, cnt] of sorted.slice(0, 25)) {
    console.log(`  - ${f}: ${cnt}`);
  }
  if (sorted.length > 25) {
    console.log(`  ... and ${sorted.length - 25} more files`);
  }
}

if (realSecretAlerts.length > 0 && !REPORT_ONLY) {
  process.exit(1);
}
