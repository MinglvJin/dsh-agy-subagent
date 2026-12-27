import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname } from 'node:path';

const WINDOWS_NATIVE_EXTS = ['.exe', '.com'];

export function isExecutable(filePath, options = {}) {
  if (!filePath) return false;
  const platform = options.platform ?? process.platform;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') return WINDOWS_NATIVE_EXTS.includes(extname(filePath).toLowerCase());
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 把可执行文件目录与（非 Windows 的）Unix 常见路径加入子进程 PATH，兼容从 GUI 启动时 PATH 精简的情况。 */
export function buildChildPathEnv(executablePath, extraEnv = {}, options = {}) {
  const platform = options.platform ?? process.platform;
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = [executablePath ? dirname(executablePath) : ''];
  if (platform !== 'win32') dirs.push('/usr/sbin', '/usr/bin', '/opt/homebrew/bin', '/usr/local/bin');
  const findPath = (env) => {
    for (const [key, value] of Object.entries(env ?? {})) {
      if (key.toUpperCase() === 'PATH' && typeof value === 'string') return value;
    }
    return '';
  };
  const current = findPath(extraEnv) || findPath(process.env) || '';
  const merged = [...dirs.filter(Boolean), ...current.split(sep).map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean)];
  return [...new Set(merged)].join(sep);
}

export function defaultHomeDir() {
  return homedir();
}
