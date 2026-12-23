import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const WEB_BRIDGE_PATH = path.join(PROJECT_ROOT, 'server', 'web-bridge.mjs');
const LOG_DIR = path.join(PROJECT_ROOT, 'logs');
const LOG_PATH = path.join(LOG_DIR, 'web-bridge.log');
const APP_PROFILE_DIR = path.join(PROJECT_ROOT, 'data', 'app-profile');
const PORT = Number(process.env.WARROOM_PORT || 18960);
const URL = `http://127.0.0.1:${PORT}`;
const IS_DRY_RUN = process.argv.includes('--dry-run');

function checkRunning() {
  return new Promise((resolve) => {
    const req = http.get(`${URL}/api/state`, { timeout: 700 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

export function findAppBrowser({
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
} = {}) {
  const envPref = String(env?.WARROOM_APP_BROWSER || '').trim();
  let edgeCandidates = [];
  let chromeCandidates = [];

  if (platform === 'win32') {
    edgeCandidates = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ];
    chromeCandidates = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      env?.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    ].filter(Boolean);
  } else if (platform === 'darwin') {
    edgeCandidates = ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'];
    chromeCandidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  } else {
    edgeCandidates = ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'];
    chromeCandidates = [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ];
  }

  let ordered = [...edgeCandidates, ...chromeCandidates];
  if (envPref) {
    const low = envPref.toLowerCase();
    if (low === 'chrome') {
      ordered = [...chromeCandidates, ...edgeCandidates];
    } else if (low === 'edge') {
      ordered = [...edgeCandidates, ...chromeCandidates];
    } else {
      ordered = [envPref, ...ordered];
    }
  }

  for (const candidate of ordered) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolveOpenBrowserCommand(targetUrl = URL, platform = process.platform) {
  if (platform === 'win32') {
    return { command: 'cmd.exe', args: ['/c', 'start', '', targetUrl] };
  }
  if (platform === 'darwin') {
    return { command: 'open', args: [targetUrl] };
  }
  return { command: 'xdg-open', args: [targetUrl] };
}

export function openBrowser(targetUrl = URL, { platform = process.platform, execRunner = null } = {}) {
  const { command, args } = resolveOpenBrowserCommand(targetUrl, platform);
  if (typeof execRunner === 'function') {
    return Promise.resolve(execRunner(command, args, { windowsHide: true })).then(() => ({
      mode: 'fallback',
      browserPath: null,
      command,
      args,
    }));
  }
  return new Promise((resolve) => {
    execFile(command, args, { windowsHide: true }, () => {
      resolve({ mode: 'fallback', browserPath: null, command, args });
    });
  });
}

function buildAppLaunchArgs(browserPath) {
  const args = [
    `--app=${URL}`,
    `--user-data-dir=${APP_PROFILE_DIR}`,
    '--window-size=1360,860',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (/msedge\.exe$/i.test(String(browserPath || ''))) {
    args.push('--disable-features=msEdgeSidebarV2');
  }
  return args;
}

function openAppWindow() {
  const browserPath = findAppBrowser();
  if (browserPath) {
    fs.mkdirSync(APP_PROFILE_DIR, { recursive: true });
    const args = buildAppLaunchArgs(browserPath);
    const child = spawn(browserPath, args, {
      cwd: PROJECT_ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return Promise.resolve({ mode: 'app', browserPath, args });
  }

  return openBrowser(URL);
}

async function main() {
  const running = await checkRunning();
  if (IS_DRY_RUN) {
    const browserPath = findAppBrowser();
    const args = browserPath ? buildAppLaunchArgs(browserPath) : [URL];
    console.log(
      JSON.stringify({
        ok: true,
        url: URL,
        running,
        browserPath,
        args,
        profileDir: APP_PROFILE_DIR,
      })
    );
    return;
  }

  if (!running) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const logFd = fs.openSync(LOG_PATH, 'a');

    const child = spawn(process.execPath, [WEB_BRIDGE_PATH, '--port', String(PORT)], {
      cwd: PROJECT_ROOT,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
    child.unref();
    fs.closeSync(logFd);

    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (await checkRunning()) break;
    }
  }

  await openAppWindow();
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main();
}
