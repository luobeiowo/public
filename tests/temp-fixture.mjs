import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const fixtures = new Set();

export function createFixtureDir(prefix) {
  if (path.basename(prefix) !== prefix) throw new Error('测试目录前缀无效');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fixtures.add(root);
  return root;
}

// Windows 下模拟 MCP 凭据和真实凭据使用同样的读写保护。仅在测试结束后
// 给当前用户补齐删除模拟文件的权限，保留继承设置，跳过链接和其他文件。
function allowFixtureCleanup(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      allowFixtureCleanup(file);
    } else if (entry.isFile() && /^mcp-[\w.-]+\.key$/.test(entry.name) &&
               fs.lstatSync(file).nlink === 1) {
      execFileSync(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'),
        [file, '/grant', os.userInfo().username + ':D', '/L'],
        { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    }
  }
}

export function removeFixtureDir(root) {
  if (!fixtures.has(root)) throw new Error('拒绝清理非本测试创建的目录');
  const remove = () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 2 });
  try {
    remove();
  } catch (err) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(err.code) ||
        fs.lstatSync(root).isSymbolicLink()) throw err;
    allowFixtureCleanup(root);
    remove();
  }
  fixtures.delete(root);
}
