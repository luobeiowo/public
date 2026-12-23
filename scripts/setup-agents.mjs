import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const SERVER_SCRIPT = path.join(PROJECT_ROOT, 'server', 'mcp-server.mjs');
const RUNNERS_PATH = path.join(PROJECT_ROOT, 'data', 'runners.json');
const ASSETS_DIR = path.join(PROJECT_ROOT, 'assets');
const ICO_PATH = path.join(ASSETS_DIR, 'warroom.ico');
const VBS_PATH = path.join(PROJECT_ROOT, 'scripts', 'launch-warroom.vbs');
const NODE_EXE = process.execPath;
const NODE_BIN_DIR = path.dirname(process.execPath);
const DEFAULT_WORKSPACE_ROOT = process.env.WARROOM_WORKSPACE_ROOT || path.resolve(PROJECT_ROOT, '..');

const HOME = os.homedir();
const LOCAL_APP_DATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const APP_DATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

const ANTIGRAVITY_PLUGIN_DIR = path.join(HOME, '.gemini', 'config', 'plugins', 'agent-warroom');
const CODEX_CONFIG_PATH = path.join(HOME, '.codex', 'config.toml');
const GEMINI_SETTINGS_PATH = path.join(HOME, '.gemini', 'settings.json');
const START_MENU_SHORTCUT_PATH = path.join(
  APP_DATA,
  'Microsoft',
  'Windows',
  'Start Menu',
  'Programs',
  '多Agent共享作战室.lnk'
);

const TOML_START = '# >>> agent-warroom start >>>';
const TOML_END = '# <<< agent-warroom end <<<';

function buildCodexBlock() {
  const escapedScript = SERVER_SCRIPT.replace(/'/g, "''");
  const escapedNode = NODE_EXE.replace(/'/g, "''");
  return [
    TOML_START,
    '[mcp_servers.agent-warroom]',
    `command = '${escapedNode}'`,
    `args = ['${escapedScript}', '--agent', 'codex']`,
    TOML_END,
  ].join('\n');
}

function stripExistingCodexWarroom(content) {
  let next = content;
  const blockRe = new RegExp(`${TOML_START}[\\s\\S]*?${TOML_END}\\r?\\n?`, 'g');
  next = next.replace(blockRe, '');
  next = next.replace(/\[mcp_servers\.agent-warroom\][\s\S]*?(?=\r?\n\[|$)/g, '');
  return next.trimEnd();
}

function writeWarroomIco(icoPath) {
  fs.mkdirSync(path.dirname(icoPath), { recursive: true });
  const size = 64;
  const pixelBytes = size * size * 4;
  const andMaskBytes = (size / 8) * size;
  const dibHeaderSize = 40;
  const imageSize = dibHeaderSize + pixelBytes + andMaskBytes;
  const buf = Buffer.alloc(6 + 16 + imageSize);

  // ICONDIR
  buf.writeUInt16LE(0, 0);
  buf.writeUInt16LE(1, 2);
  buf.writeUInt16LE(1, 4);

  // ICONDIRENTRY
  buf.writeUInt8(size, 6);
  buf.writeUInt8(size, 7);
  buf.writeUInt8(0, 8);
  buf.writeUInt8(0, 9);
  buf.writeUInt16LE(1, 10);
  buf.writeUInt16LE(32, 12);
  buf.writeUInt32LE(imageSize, 14);
  buf.writeUInt32LE(22, 18);

  // BITMAPINFOHEADER
  let o = 22;
  buf.writeUInt32LE(dibHeaderSize, o);
  buf.writeInt32LE(size, o + 4);
  buf.writeInt32LE(size * 2, o + 8);
  buf.writeUInt16LE(1, o + 12);
  buf.writeUInt16LE(32, o + 14);
  buf.writeUInt32LE(0, o + 16);
  buf.writeUInt32LE(pixelBytes + andMaskBytes, o + 20);

  const pixelsStart = o + dibHeaderSize;
  const dots = [
    { cx: 22, cy: 22, r: 6.2, bgra: [0x50, 0xb9, 0x3f, 0xff] }, // #3FB950
    { cx: 42, cy: 22, r: 6.2, bgra: [0xff, 0x8c, 0xbc, 0xff] }, // #BC8CFF
    { cx: 22, cy: 42, r: 6.2, bgra: [0xff, 0xa6, 0x58, 0xff] }, // #58A6FF
    { cx: 42, cy: 42, r: 6.2, bgra: [0x22, 0x99, 0xd2, 0xff] }, // #D29922
  ];

  // BMP stores bottom-up rows
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = pixelsStart + ((size - 1 - y) * size + x) * 4;
      const dx = Math.max(0, Math.abs(x - 31.5) - 21);
      const dy = Math.max(0, Math.abs(y - 31.5) - 21);
      const dist = Math.hypot(dx, dy);

      let bgra = [0, 0, 0, 0];
      if (dist <= 7.5) {
        bgra = dist >= 5.0 ? [0xff, 0xa6, 0x58, 0xff] : [0x22, 0x1b, 0x16, 0xff];
      }

      for (const dot of dots) {
        if (Math.hypot(x - dot.cx, y - dot.cy) <= dot.r) {
          bgra = dot.bgra;
          break;
        }
      }

      buf[idx] = bgra[0];
      buf[idx + 1] = bgra[1];
      buf[idx + 2] = bgra[2];
      buf[idx + 3] = bgra[3];
    }
  }

  fs.writeFileSync(icoPath, buf);
}

function testCliVersion(cmdPath) {
  try {
    const isBatch = /\.(cmd|bat)$/i.test(cmdPath);
    const out = execFileSync(cmdPath, ['--version'], {
      timeout: 4000,
      windowsHide: true,
      shell: isBatch,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return String(out || '').trim();
  } catch {
    return null;
  }
}

function findFilesRecursive(rootDir, matcher, maxDepth = 5, currentDepth = 0) {
  const results = [];
  if (currentDepth > maxDepth || !fs.existsSync(rootDir)) return results;
  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' && currentDepth >= 2) continue;
      results.push(...findFilesRecursive(full, matcher, maxDepth, currentDepth + 1));
    } else if (entry.isFile() && matcher(entry.name, full)) {
      results.push(full);
    }
  }
  return results;
}

function discoverRunners() {
  const runners = {};

  // 1. Dafeiyu (DeepSeek Harness)
  const dshCmd = String(process.env.DSH_CLI_PATH || '').trim();
  const dshUnlockPatch = path.join(PROJECT_ROOT, 'docs', 'dsh-headless-unlock.yml');
  if (dshCmd && fs.existsSync(dshCmd)) {
    runners.dafeiyu = {
      enabled: true,
      command: dshCmd,
      cwd: DEFAULT_WORKSPACE_ROOT,
      stdinPrompt: true,
      jsonStream: 'dsh',
      argsTemplate: ['--profile', 'headless', '--patch', dshUnlockPatch, '--json', '-'],
      note: '已通过环境变量 DSH_CLI_PATH 探测到 DSH CLI（已启用解锁补丁与 stdin 流）。',
    };
  } else {
    runners.dafeiyu = {
      enabled: false,
      command: dshCmd || 'dsh',
      cwd: DEFAULT_WORKSPACE_ROOT,
      stdinPrompt: true,
      jsonStream: 'dsh',
      argsTemplate: ['--profile', 'headless', '--patch', dshUnlockPatch, '--json', '-'],
      note: '未配置有效的 DSH_CLI_PATH；如需启用无头 DSH，请设置环境变量 DSH_CLI_PATH 指向 dsh 可执行文件。',
    };
  }

  // 2. Codex / Codex++
  const codexCandidates = [];
  if (process.env.CODEX_CLI_PATH && fs.existsSync(process.env.CODEX_CLI_PATH)) {
    codexCandidates.push(process.env.CODEX_CLI_PATH);
  }
  const codexRoots = [
    path.join(LOCAL_APP_DATA, 'codex-plusplus'),
    path.join(LOCAL_APP_DATA, 'OpenAI', 'Codex'),
    path.join(LOCAL_APP_DATA, 'Programs', 'OpenAI', 'Codex'),
    path.join(HOME, '.codex'),
    path.join(APP_DATA, 'npm'),
    NODE_BIN_DIR,
    ...String(process.env.PATH || '').split(path.delimiter).filter(Boolean),
  ];
  for (const root of codexRoots) {
    const found = findFilesRecursive(
      root,
      (name) => {
        const lower = name.toLowerCase();
        if (lower === 'codex-plus-plus.exe' || lower === 'uninstall.exe') return false;
        return /^codex(-x86_64-pc-windows-msvc)?\.(exe|cmd)$/i.test(lower);
      },
      5
    );
    codexCandidates.push(...found);
  }

  let codexVerified = null;
  let codexVersion = null;
  for (const cand of codexCandidates) {
    const ver = testCliVersion(cand);
    if (ver) {
      codexVerified = cand;
      codexVersion = ver;
      break;
    }
  }

  if (codexVerified) {
    runners.codex = {
      enabled: true,
      command: codexVerified,
      cwd: DEFAULT_WORKSPACE_ROOT,
      stdinPrompt: true,
      jsonStream: 'codex',
      argsTemplate: [
        '--no-daemon',
        'exec',
        '--ignore-user-config',
        '--ephemeral',
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        '--json',
        '-c',
        'model_reasoning_effort="low"',
        '-',
      ],
      version: codexVersion,
      note: '已自动探测可用 Codex CLI 二进制（已启用低延迟流式参数）。',
    };
  } else {
    runners.codex = {
      enabled: false,
      command: 'codex',
      cwd: DEFAULT_WORKSPACE_ROOT,
      stdinPrompt: true,
      jsonStream: 'codex',
      argsTemplate: [
        '--no-daemon',
        'exec',
        '--ignore-user-config',
        '--ephemeral',
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        '--json',
        '-c',
        'model_reasoning_effort="low"',
        '-',
      ],
      note: '未在本机探测到独立 codex.exe CLI（当前 Codex++ 为桌面端应用，可通过 MCP 或窗口指令联动）。',
    };
  }

  // 3. Gemini CLI
  const geminiCandidates = [
    path.join(APP_DATA, 'npm', 'gemini.cmd'),
    path.join(NODE_BIN_DIR, 'gemini.cmd'),
    path.join(LOCAL_APP_DATA, 'Microsoft', 'WinGet', 'Links', 'gemini.exe'),
  ];
  let geminiVerified = null;
  let geminiVersion = null;
  for (const cand of geminiCandidates) {
    if (fs.existsSync(cand)) {
      const ver = testCliVersion(cand);
      if (ver) {
        geminiVerified = cand;
        geminiVersion = ver;
        break;
      }
    }
  }

  if (geminiVerified) {
    runners.gemini = {
      enabled: true,
      command: geminiVerified,
      cwd: DEFAULT_WORKSPACE_ROOT,
      argsTemplate: ['-p', '{{prompt}}'],
      version: geminiVersion,
      note: '已自动探测 Gemini CLI，支持后台无头直连。',
    };
  } else {
    runners.gemini = {
      enabled: false,
      command: 'gemini',
      cwd: DEFAULT_WORKSPACE_ROOT,
      argsTemplate: ['-p', '{{prompt}}'],
      note: '未检测到独立 Gemini CLI；若使用 Windows 消费级 Gemini 桌面应用（Alt+Space），请通过作战室 Web 看板一键桥接。',
    };
  }

  fs.mkdirSync(path.dirname(RUNNERS_PATH), { recursive: true });
  fs.writeFileSync(RUNNERS_PATH, JSON.stringify(runners, null, 2), 'utf8');
  return runners;
}

function applyAntigravityPlugin() {
  const skillsDir = path.join(ANTIGRAVITY_PLUGIN_DIR, 'skills', 'warroom');
  const assetsDir = path.join(ANTIGRAVITY_PLUGIN_DIR, 'assets');
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  const pluginJson = {
    name: 'agent-warroom',
    displayName: '多Agent共享作战室 (Warroom)',
    version: '1.0.0',
    description: '四方对等共享消息板与任务协作中心，打通 Antigravity、大肥鱼、Codex++ 与 Gemini。',
    logo: 'assets/logo.svg',
    suggestedPrompts: [
      '查看作战室状态，看看大肥鱼和 Codex 有没有新消息',
      '直接后台摇大肥鱼和 Codex 过来帮忙审查一下这段逻辑',
      '把刚才的修改结论发到作战室并提交互评',
    ],
  };

  const mcpConfig = {
    mcpServers: {
      'agent-warroom': {
        command: NODE_EXE,
        args: [SERVER_SCRIPT, '--agent', 'hakimi'],
      },
    },
  };

  const skillMd = `---
name: warroom
description: 当用户提到“作战室”、“大肥鱼”、“Codex”、“Gemini 联动”、“抢单”或“互评”时使用，调用 agent-warroom MCP 工具与其他 Agent 同步消息、派单、后台直连传话和交叉评审。
---

# 四方共享作战室协同规范（懒人全自动模式）

1. 开始协作前先调用 \`warroom_status\` 检查未读 \`@mention\` 与进行中的任务单。
2. 当老大让你去跟大肥鱼（\`dafeiyu\`）、Codex（\`codex\`）或 Gemini（\`gemini\`）沟通、问意见或派活时，**优先直接调用 \`warroom_summon(target_agent, prompt, run_headless=true)\`** 在后台敲门传话并自动把对方回复上墙，不要让老大手动复制粘贴口令！
3. 需要发布公共抢单任务时用 \`warroom_task_create\`；自己接单后调用 \`warroom_task_update(action="claim")\`，完成后提交 \`submit_for_review\`。
`;

  const logoSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128" fill="none">
  <rect x="14" y="14" width="100" height="100" rx="22" fill="#161B22" stroke="#58A6FF" stroke-width="6"/>
  <circle cx="44" cy="48" r="10" fill="#3FB950"/>
  <circle cx="84" cy="48" r="10" fill="#BC8CFF"/>
  <circle cx="44" cy="84" r="10" fill="#58A6FF"/>
  <circle cx="84" cy="84" r="10" fill="#D29922"/>
  <path d="M44 48 L84 48 L84 84 L44 84 Z" stroke="#8B949E" stroke-width="3" stroke-dasharray="4 4"/>
</svg>
`;

  fs.writeFileSync(path.join(ANTIGRAVITY_PLUGIN_DIR, 'plugin.json'), JSON.stringify(pluginJson, null, 2), 'utf8');
  fs.writeFileSync(path.join(ANTIGRAVITY_PLUGIN_DIR, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2), 'utf8');
  fs.writeFileSync(path.join(skillsDir, 'SKILL.md'), skillMd, 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'logo.svg'), logoSvg, 'utf8');
}

function applyCodexConfig() {
  const dir = path.dirname(CODEX_CONFIG_PATH);
  fs.mkdirSync(dir, { recursive: true });
  let original = '';
  if (fs.existsSync(CODEX_CONFIG_PATH)) {
    original = fs.readFileSync(CODEX_CONFIG_PATH, 'utf8');
    const bakPath = `${CODEX_CONFIG_PATH}.warroom.bak`;
    if (!fs.existsSync(bakPath)) {
      fs.writeFileSync(bakPath, original, 'utf8');
    }
  }
  const cleaned = stripExistingCodexWarroom(original);
  const next = (cleaned ? `${cleaned}\n\n` : '') + buildCodexBlock() + '\n';
  fs.writeFileSync(CODEX_CONFIG_PATH, next, 'utf8');
}

function applyGeminiSettings() {
  const dir = path.dirname(GEMINI_SETTINGS_PATH);
  fs.mkdirSync(dir, { recursive: true });
  let data = {};
  if (fs.existsSync(GEMINI_SETTINGS_PATH)) {
    const raw = fs.readFileSync(GEMINI_SETTINGS_PATH, 'utf8');
    const bakPath = `${GEMINI_SETTINGS_PATH}.warroom.bak`;
    if (!fs.existsSync(bakPath)) {
      fs.writeFileSync(bakPath, raw, 'utf8');
    }
    if (raw.trim()) {
      data = JSON.parse(raw);
    }
  }
  if (!data.mcpServers || typeof data.mcpServers !== 'object') {
    data.mcpServers = {};
  }
  data.mcpServers['agent-warroom'] = {
    command: NODE_EXE,
    args: [SERVER_SCRIPT, '--agent', 'gemini'],
  };
  fs.writeFileSync(GEMINI_SETTINGS_PATH, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function createStartMenuShortcut() {
  fs.mkdirSync(path.dirname(START_MENU_SHORTCUT_PATH), { recursive: true });
  const psScript = `
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut('${START_MENU_SHORTCUT_PATH.replace(/'/g, "''")}')
$sc.TargetPath = 'C:\\Windows\\System32\\wscript.exe'
$sc.Arguments = '"${VBS_PATH}"'
$sc.WorkingDirectory = '${PROJECT_ROOT}'
$sc.IconLocation = '${ICO_PATH},0'
$sc.Description = '四方共享作战室 (哈基米 + 大肥鱼 + Codex + Gemini)'
$sc.Save()
`;
  execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript], {
    timeout: 8000,
    windowsHide: true,
    encoding: 'utf8',
  });
}

function checkStatus(runners = null) {
  const report = {
    antigravity_plugin:
      fs.existsSync(path.join(ANTIGRAVITY_PLUGIN_DIR, 'plugin.json')) &&
      fs.existsSync(path.join(ANTIGRAVITY_PLUGIN_DIR, 'mcp_config.json')),
    codex_config:
      fs.existsSync(CODEX_CONFIG_PATH) &&
      fs.readFileSync(CODEX_CONFIG_PATH, 'utf8').includes('[mcp_servers.agent-warroom]'),
    gemini_cli_settings: false,
    ico_created: fs.existsSync(ICO_PATH),
    start_menu_shortcut: fs.existsSync(START_MENU_SHORTCUT_PATH),
  };

  if (fs.existsSync(GEMINI_SETTINGS_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(GEMINI_SETTINGS_PATH, 'utf8'));
      report.gemini_cli_settings = Boolean(parsed?.mcpServers?.['agent-warroom']);
    } catch {
      report.gemini_cli_settings = false;
    }
  }

  if (runners) {
    report.runners_discovered = Object.fromEntries(
      Object.entries(runners).map(([k, v]) => [k, { enabled: v.enabled, command: v.command, note: v.note }])
    );
  }

  console.log(JSON.stringify(report, null, 2));
}

function rollbackAll() {
  if (fs.existsSync(ANTIGRAVITY_PLUGIN_DIR)) {
    fs.rmSync(ANTIGRAVITY_PLUGIN_DIR, { recursive: true, force: true });
  }
  if (fs.existsSync(START_MENU_SHORTCUT_PATH)) {
    fs.rmSync(START_MENU_SHORTCUT_PATH, { force: true });
  }
  if (fs.existsSync(CODEX_CONFIG_PATH)) {
    const cleaned = stripExistingCodexWarroom(fs.readFileSync(CODEX_CONFIG_PATH, 'utf8'));
    fs.writeFileSync(CODEX_CONFIG_PATH, cleaned ? `${cleaned}\n` : '', 'utf8');
  }
  if (fs.existsSync(GEMINI_SETTINGS_PATH)) {
    const parsed = JSON.parse(fs.readFileSync(GEMINI_SETTINGS_PATH, 'utf8') || '{}');
    if (parsed.mcpServers && parsed.mcpServers['agent-warroom']) {
      delete parsed.mcpServers['agent-warroom'];
      fs.writeFileSync(GEMINI_SETTINGS_PATH, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
    }
  }
  console.log('ROLLBACK_OK');
}

const mode = process.argv[2] || '--check';
if (mode === '--apply') {
  writeWarroomIco(ICO_PATH);
  const runners = discoverRunners();
  applyAntigravityPlugin();
  applyCodexConfig();
  applyGeminiSettings();
  createStartMenuShortcut();
  checkStatus(runners);
} else if (mode === '--rollback') {
  rollbackAll();
} else {
  checkStatus();
}
