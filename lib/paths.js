import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

const IS_WIN = process.platform === 'win32';

export function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (!IS_WIN) accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 把代理包装器所在目录与常见 homebrew/local bin 目录加入子进程 PATH，保证 GUI 启动 DSH 时包装器内也能找到 scutil/nc。 */
export function buildChildPathEnv(wrapperPath, extraEnv = {}) {
  const sep = IS_WIN ? ';' : ':';
  const dirs = [
    wrapperPath ? dirname(wrapperPath) : '',
    '/usr/sbin',
    '/usr/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean);
  const current = String(extraEnv.PATH ?? process.env.PATH ?? '');
  const merged = [...dirs, ...current.split(delimiter).filter(Boolean)];
  return [...new Set(merged)].join(sep);
}

export function defaultHomeDir() {
  return homedir();
}
