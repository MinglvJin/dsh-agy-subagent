import { execFile } from 'node:child_process';
import { openSync, readSync, closeSync, existsSync, realpathSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { join, win32 as windowsPath } from 'node:path';
import { promisify } from 'node:util';
import { isExecutable } from './paths.js';

const execFileAsync = promisify(execFile);

const LOCAL_NO_PROXY = 'localhost,127.0.0.1,::1,*.local,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12';
export const WINDOWS_INTERNET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

/** 解析 macOS scutil --proxy 输出中的系统代理（HTTPS → HTTP → SOCKS 优先级，与 agy-strict 完全一致）。 */
export function parseScutilProxyOutput(raw) {
  const text = String(raw ?? '');
  const readField = (key) => {
    const match = text.match(new RegExp('^\\s*' + key + '\\s*:\\s*(.+?)\\s*$', 'm'));
    return match ? match[1] : undefined;
  };
  for (const scheme of ['HTTPS', 'HTTP', 'SOCKS']) {
    if (String(readField(scheme + 'Enable')) !== '1') continue;
    const host = readField(scheme + 'Proxy');
    const port = Number(readField(scheme + 'Port'));
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) continue;
    const proto = scheme === 'SOCKS' ? 'socks5h' : 'http';
    return { url: `${proto}://${host}:${port}`, host, port, scheme: scheme.toLowerCase() };
  }
  return null;
}

function parseWindowsProxyEntry(value, key) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const scheme = key.toLowerCase();
  const defaultProto = scheme === 'socks' ? 'socks5h' : 'http';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `${defaultProto}://${raw}`;
  try {
    const u = new URL(withScheme);
    const defaultPort = u.protocol.startsWith('socks') ? 1080 : 80;
    const port = u.port ? Number(u.port) : defaultPort;
    if (!u.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    return { url: `${u.protocol}//${u.hostname}:${port}`, host, port, scheme };
  } catch {
    return null;
  }
}

/**
 * 解析 Windows `reg query ... Internet Settings` 的 ProxyEnable / ProxyServer。
 * ProxyServer 支持单地址 host:port 或按协议设置（https=...;http=...;socks=...），按 HTTPS → HTTP → SOCKS 选择。
 */
export function parseWindowsProxyOutput(raw) {
  const values = {};
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const match = line.match(/^\s+(\S+)\s+(REG_[A-Z0-9_]+)\s+(.*?)\s*$/i);
    if (match) values[match[1]] = match[3];
  }
  const enabledRaw = String(values.ProxyEnable ?? '').trim();
  const enabled = Number(enabledRaw) === 1 || /^0x0*1$/i.test(enabledRaw);
  if (!enabled) return null;
  const server = String(values.ProxyServer ?? '').trim();
  if (!server) return null;
  if (server.includes('=')) {
    const entries = {};
    for (const part of server.split(';')) {
      const match = part.trim().match(/^([^=]+)=(.*)$/);
      if (match) entries[match[1].trim().toLowerCase()] = match[2].trim();
    }
    for (const key of ['https', 'http', 'socks']) {
      if (!entries[key]) continue;
      const parsed = parseWindowsProxyEntry(entries[key], key);
      if (parsed) return parsed;
    }
    return null;
  }
  return parseWindowsProxyEntry(server, 'http');
}

/** 通过 Node 原生 TCP socket 检测代理端口是否真实可连接（跨平台兜底 nc 不可用场景）。 */
export function probeTcpPort(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/**
 * 读取系统代理设置。macOS 只调用固定的 /usr/sbin/scutil；Windows 只调用系统自带的 reg.exe。
 * 不接受环境变量中的代理覆盖值，避免配置注入绕过门禁；测试通过 execFileImpl 注入替身。
 */
export async function readSystemProxy(options = {}) {
  const platform = options.platform ?? process.platform;
  const exec = options.execFileImpl ?? execFileAsync;
  if (platform === 'win32') {
    const systemRoot = String(options.systemRoot ?? process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows');
    const regExe = windowsPath.join(systemRoot, 'System32', 'reg.exe');
    try {
      const { stdout } = await exec(regExe, ['query', WINDOWS_INTERNET_SETTINGS_KEY], { timeout: 5000, encoding: 'utf8', windowsHide: true });
      return parseWindowsProxyOutput(stdout);
    } catch (err) {
      throw new ProxyGateError(`读取 Windows 系统代理设置失败，已拒绝启动 Antigravity：${String(err?.message ?? err).slice(0, 160)}`);
    }
  }
  if (platform !== 'darwin') {
    throw new ProxyGateError('Antigravity 代理门禁仅支持 macOS（darwin）与 Windows（win32）系统代理');
  }
  try {
    const { stdout } = await exec('/usr/sbin/scutil', ['--proxy'], { timeout: 5000, encoding: 'utf8' });
    return parseScutilProxyOutput(stdout);
  } catch (err) {
    throw new ProxyGateError(`读取系统代理设置失败，已拒绝启动 Antigravity：${String(err?.message ?? err).slice(0, 160)}`);
  }
}

function parseProxyUrl(raw) {
  try {
    const u = new URL(raw);
    const port = u.port ? Number(u.port) : (u.protocol.startsWith('socks') ? 1080 : 80);
    if (!u.hostname || !Number.isInteger(port)) return null;
    return { url: raw, host: u.hostname, port, scheme: u.protocol };
  } catch {
    return null;
  }
}

/** 核心硬门禁：检测系统代理是否开启且端口可响应；不通过时抛出 ProxyGateError，绝不返回可直连的结果。 */
export async function assertSystemProxyAvailable(options = {}) {
  const tcpProbe = options.tcpProbe ?? probeTcpPort;
  const platform = options.platform ?? process.platform;
  const proxy = options.proxy !== undefined
    ? options.proxy
    : await readSystemProxy({ platform, execFileImpl: options.execFileImpl });
  if (!proxy) {
    const how = platform === 'win32' ? 'Windows 系统代理（ProxyEnable/ProxyServer）' : '系统代理（scutil --proxy）';
    throw new ProxyGateError(`未检测到已开启的${how}，已拒绝启动 Antigravity（严格禁止直连，请先开启系统代理/Clash）。`);
  }
  const reachable = await tcpProbe(proxy.host, proxy.port, options.timeoutMs ?? 1500);
  if (!reachable) {
    throw new ProxyGateError(`系统代理 ${proxy.url} 端口无响应，已拒绝启动 Antigravity（严格禁止直连，请确认代理客户端正在运行）。`);
  }
  return proxy;
}

export class ProxyGateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProxyGateError';
    this.code = 'AGY_PROXY_GATE_REJECTED';
  }
}

/** 构造传给子进程的环境变量：叠加代理变量，并物理删除 AGY_* 包装器覆盖值。 */
export function buildProxiedChildEnv(baseEnv, proxy) {
  const clean = { ...(baseEnv ?? {}) };
  // DSH subprocess 契约：显式 undefined 是 tombstone，可删除宿主 scrubbed parent env 中的同名变量。
  for (const key of ['AGY_REAL_BIN', 'agy_real_bin', 'AGY_SCUTIL_BIN', 'agy_scutil_bin', 'AGY_NC_BIN', 'agy_nc_bin', 'AGY_AWK_BIN', 'agy_awk_bin']) {
    clean[key] = undefined;
  }
  clean.http_proxy = proxy.url;
  clean.https_proxy = proxy.url;
  clean.all_proxy = proxy.url;
  clean.HTTP_PROXY = proxy.url;
  clean.HTTPS_PROXY = proxy.url;
  clean.ALL_PROXY = proxy.url;
  clean.no_proxy = LOCAL_NO_PROXY;
  clean.NO_PROXY = LOCAL_NO_PROXY;
  return clean;
}

/** 校验给定路径是不是 macOS 的“严格代理脚本包装器”（而非裸 ELF/Mach-O 二进制）。 */
export function isStrictProxyWrapper(filePath) {
  if (!filePath || !existsSync(filePath)) return false;
  let fd;
  try {
    const buf = Buffer.alloc(8192);
    fd = openSync(filePath, 'r');
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    const lines = buf.subarray(0, bytes).toString('utf8').split(/\r?\n/);
    if (!/^#!\s*(?:\/usr\/bin\/env\s+(?:sh|bash|zsh)|\/(?:usr\/)?bin\/(?:sh|bash|zsh))(?:\s|$)/.test(lines[0] || '')) return false;
    // 只检查实际代码行，注释不能作为满足条件的依据。
    const code = lines.slice(1).map((line) => line.replace(/(^|\s)#.*$/, '$1')).join('\n');
    // 启发式安全检查：读取 scutil --proxy、存在失败非零退出、设置代理变量并进行连通性探测。
    return /\bscutil\b/.test(code)
      && /--proxy\b/.test(code)
      && /\b(?:exit|return)\s+[1-9]\d*\b/.test(code)
      && /(?:https_proxy|HTTPS_PROXY)/.test(code)
      && /\b(?:nc|NC|curl|CURL)\b/.test(code);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

/** macOS / POSIX：解析严格代理包装器路径（绝不返回裸二进制）。 */
export function resolveStrictAgyWrapper(explicit, pathEnv = process.env.PATH ?? '', fsExists = existsSync) {
  const verify = (candidate) => {
    if (!candidate || !fsExists(candidate)) return undefined;
    const real = realpathSync(candidate);
    if (!isStrictProxyWrapper(real)) return undefined;
    return candidate;
  };

  const trimmed = typeof explicit === 'string' ? explicit.trim() : '';
  if (trimmed) {
    const found = verify(trimmed);
    if (!found) {
      throw new ProxyGateError(`指定的 wrapperPath 未通过代理包装脚本静态检查（需要 shell 脚本且包含代理检测/失败退出/代理变量/连通性探测，拒绝裸二进制直连）: ${trimmed}`);
    }
    return found;
  }

  const candidates = ['/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
  for (const dir of String(pathEnv).split(process.platform === 'win32' ? ';' : ':').filter(Boolean)) {
    candidates.push(`${dir}/agy`);
  }
  candidates.push(`${process.env.HOME ?? ''}/.local/bin/agy-strict`);

  for (const candidate of candidates) {
    const found = verify(candidate);
    if (found) return found;
  }
  throw new ProxyGateError('未找到严格的 agy 系统代理包装器（如 /opt/homebrew/bin/agy）。为保护流量不走直连，本插件拒绝直接运行裸二进制 ~/.local/bin/agy。');
}

/**
 * Windows：直接定位真实 agy.exe/agy.com，由插件自身完成系统代理读取、端口探测与代理环境变量注入。
 * 不接受 .cmd/.bat 作为 wrapperPath，避免未经检查的批处理脚本把代理环境改回直连。
 */
export function resolveWindowsAgyExecutable(explicit, options = {}) {
  const env = options.env ?? process.env;
  const home = String(options.home ?? env.USERPROFILE ?? homedir());
  const fsExists = options.fsExists ?? existsSync;
  const realpath = options.realpathSync ?? realpathSync;
  const verify = (candidate) => {
    if (!candidate || !fsExists(candidate)) return undefined;
    try {
      if (!isExecutable(candidate, { platform: 'win32' })) return undefined;
      const real = realpath(candidate);
      if (!isExecutable(real, { platform: 'win32' })) return undefined;
      return candidate;
    } catch {
      return undefined;
    }
  };
  const trimmed = typeof explicit === 'string' ? explicit.trim() : '';
  if (trimmed) {
    const found = /[\\/]/.test(trimmed) ? verify(trimmed) : undefined;
    if (!found) {
      throw new ProxyGateError(`指定的 wrapperPath 不是可用的 Windows agy.exe（仅支持 .exe/.com，系统代理由插件内置门禁检测）: ${trimmed}`);
    }
    return found;
  }
  const localAppData = String(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'));
  const candidates = [
    join(localAppData, 'agy', 'bin', 'agy.exe'),
    join(localAppData, 'agy', 'bin', 'agy.com'),
    join(localAppData, 'Programs', 'agy', 'agy.exe'),
    join(home, '.local', 'bin', 'agy.exe'),
  ];
  for (const dir of String(env.PATH ?? env.Path ?? '').split(';').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    candidates.push(join(dir, 'agy.exe'), join(dir, 'agy.com'));
  }
  for (const candidate of candidates) {
    const found = verify(candidate);
    if (found) return found;
  }
  throw new ProxyGateError('未找到 Windows 版 agy.exe。请在配置中指定真实 agy.exe 的 wrapperPath，或将其目录加入 PATH；本插件不会直接启动未经检查的 agy.cmd。');
}

/** 按平台解析 agy 的最终可执行文件（POSIX 返回严格代理包装器，Windows 返回真实 agy.exe）。 */
export function resolveAgyLaunch(explicit, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return resolveWindowsAgyExecutable(explicit, options);
  return resolveStrictAgyWrapper(explicit, options.pathEnv ?? process.env.PATH ?? '', options.fsExists ?? existsSync);
}
