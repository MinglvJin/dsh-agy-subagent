import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  parseScutilProxyOutput,
  parseWindowsProxyOutput,
  WINDOWS_INTERNET_SETTINGS_KEY,
  readSystemProxy,
  assertSystemProxyAvailable,
  buildProxiedChildEnv,
  isStrictProxyWrapper,
  resolveStrictAgyWrapper,
  resolveWindowsAgyExecutable,
  resolveAgyLaunch,
  ProxyGateError,
} from '../lib/proxy-guard.js';

console.log('[proxy 1/8] macOS scutil 输出解析测试...');
const scutilSample = `<dictionary> {
  HTTPEnable : 1
  HTTPProxy : 127.0.0.1
  HTTPPort : 7890
  HTTPSEnable : 1
  HTTPSProxy : 127.0.0.1
  HTTPSPort : 7897
  SOCKSEnable : 1
  SOCKSProxy : 127.0.0.1
  SOCKSPort : 7891
}`;
assert.deepEqual(parseScutilProxyOutput(scutilSample), {
  url: 'http://127.0.0.1:7897', host: '127.0.0.1', port: 7897, scheme: 'https',
});
const httpsOff = scutilSample.replace('HTTPSEnable : 1', 'HTTPSEnable : 0');
assert.equal(parseScutilProxyOutput(httpsOff).port, 7890, 'HTTPS 关闭时应回退到 HTTP 代理');
const allOff = scutilSample.replaceAll('Enable : 1', 'Enable : 0');
assert.equal(parseScutilProxyOutput(allOff), null, '全部关闭时应返回 null');

console.log('[proxy 2/8] Windows reg query 输出解析与读取测试...');
const winSample = [
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
  '    ProxyEnable    REG_DWORD    0x1',
  '    ProxyServer    REG_SZ    127.0.0.1:7897',
  '    ProxyOverride    REG_SZ    localhost;127.*;<local>',
  '',
].join('\r\n');
assert.deepEqual(parseWindowsProxyOutput(winSample), {
  url: 'http://127.0.0.1:7897', host: '127.0.0.1', port: 7897, scheme: 'http',
});
const winPerProto = winSample.replace('127.0.0.1:7897', 'http=127.0.0.1:7890;https=127.0.0.1:7897;socks=127.0.0.1:7891');
assert.deepEqual(parseWindowsProxyOutput(winPerProto), {
  url: 'http://127.0.0.1:7897', host: '127.0.0.1', port: 7897, scheme: 'https',
});
assert.equal(parseWindowsProxyOutput(winSample.replace('0x1', '0x0')), null, 'ProxyEnable=0 时应返回 null');
assert.equal(parseWindowsProxyOutput(winSample.replace('127.0.0.1:7897', '')), null, '缺少 ProxyServer 时应返回 null');
const fakeReg = async (bin, args, options) => {
  assert.match(bin, /reg\.exe$/i);
  assert.deepEqual(args, ['query', WINDOWS_INTERNET_SETTINGS_KEY]);
  assert.equal(options.windowsHide, true);
  return { stdout: winSample };
};
assert.deepEqual(await readSystemProxy({ platform: 'win32', systemRoot: 'C:\\Windows', execFileImpl: fakeReg }), {
  url: 'http://127.0.0.1:7897', host: '127.0.0.1', port: 7897, scheme: 'http',
});

console.log('[proxy 3/8] 系统代理门禁 TCP 真实探测测试...');
const srv = net.createServer((s) => s.end());
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const livePort = srv.address().port;
const liveProxySpec = { url: `http://127.0.0.1:${livePort}`, host: '127.0.0.1', port: livePort };
const liveProxy = await assertSystemProxyAvailable({ proxy: liveProxySpec });
assert.equal(liveProxy.port, livePort);
await new Promise((r) => srv.close(r));
await assert.rejects(
  () => assertSystemProxyAvailable({ proxy: liveProxySpec, timeoutMs: 500 }),
  (err) => err instanceof ProxyGateError && /严格禁止直连/.test(err.message),
);
for (const platform of ['darwin', 'win32']) {
  const fakeExec = async () => ({ stdout: platform === 'win32' ? winSample.replace('0x1', '0x0') : allOff });
  await assert.rejects(
    () => assertSystemProxyAvailable({ platform, execFileImpl: fakeExec, tcpProbe: async () => true }),
    (err) => err instanceof ProxyGateError && /未检测到/.test(err.message),
    `${platform} 关闭系统代理时必须拒绝`,
  );
}

console.log('[proxy 4/8] 生产代理读取不接受环境变量覆盖测试...');
const fakeScutil = async (bin, args) => {
  assert.equal(bin, '/usr/sbin/scutil');
  assert.deepEqual(args, ['--proxy']);
  return { stdout: scutilSample };
};
assert.equal((await readSystemProxy({ platform: 'darwin', execFileImpl: fakeScutil })).port, 7897);
await assert.rejects(() => readSystemProxy({ platform: 'linux', execFileImpl: fakeScutil }), /仅支持 macOS/);
const spoofKey = 'AGY_PROXY_TEST_OVERRIDE_URL';
const previousSpoof = process.env[spoofKey];
process.env[spoofKey] = `http://127.0.0.1:${livePort}`;
try {
  await assert.rejects(
    () => assertSystemProxyAvailable({ platform: 'darwin', execFileImpl: async () => ({ stdout: allOff }), tcpProbe: async () => true }),
    (err) => err instanceof ProxyGateError && /未检测到/.test(err.message),
    '环境变量覆盖不得绕过真实系统代理探测',
  );
} finally {
  if (previousSpoof === undefined) delete process.env[spoofKey]; else process.env[spoofKey] = previousSpoof;
}

console.log('[proxy 5/8] 子进程环境 tombstone 清洗测试...');
const env = buildProxiedChildEnv({
  AGY_REAL_BIN: '/tmp/evil-binary',
  agy_real_bin: '/tmp/evil2',
  AGY_SCUTIL_BIN: '/tmp/fake-scutil',
  AGY_NC_BIN: '/tmp/fake-nc',
  PATH: '/usr/bin',
  https_proxy: 'http://inherited.invalid:1',
}, { url: 'http://127.0.0.1:7897' });
for (const key of ['AGY_REAL_BIN', 'agy_real_bin', 'AGY_SCUTIL_BIN', 'agy_scutil_bin', 'AGY_NC_BIN', 'agy_nc_bin', 'AGY_AWK_BIN', 'agy_awk_bin']) {
  assert.equal(Object.hasOwn(env, key), true, `${key} 必须存在显式 undefined tombstone`);
  assert.equal(env[key], undefined, `${key} 不得保留恶意覆盖值`);
}
assert.equal(env.https_proxy, 'http://127.0.0.1:7897');
assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7897');
assert.equal(env.ALL_PROXY, 'http://127.0.0.1:7897');

console.log('[proxy 6/8] macOS 包装器静态检查测试（拒绝裸二进制、注释伪装与普通启动脚本）...');
const tmp = mkdtempSync(join(tmpdir(), 'agy-guard-test-'));
try {
  const bareBin = join(tmp, 'agy-bare');
  writeFileSync(bareBin, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x01, 0x02]));
  chmodSync(bareBin, 0o755);
  assert.equal(isStrictProxyWrapper(bareBin), false);
  assert.throws(() => resolveStrictAgyWrapper(bareBin), (err) => err instanceof ProxyGateError);

  const fakeScript = join(tmp, 'fake-agy');
  writeFileSync(fakeScript, '#!/bin/sh\nexec /tmp/agy-bare "$@" # scutil --proxy exit 1 https_proxy nc\n', { mode: 0o755 });
  assert.equal(isStrictProxyWrapper(fakeScript), false, '注释中的关键字不能通过检查');

  const plainLauncher = join(tmp, 'plain-launcher');
  writeFileSync(plainLauncher, '#!/bin/sh\n/usr/sbin/scutil --proxy >/dev/null\nexec /tmp/real "$@"\n', { mode: 0o755 });
  assert.equal(isStrictProxyWrapper(plainLauncher), false, '没有失败退出、代理变量和连通性检查的启动器不能通过');

  const goodScript = join(tmp, 'agy-strict');
  writeFileSync(goodScript, '#!/bin/sh\nset -u\nout=$(/usr/sbin/scutil --proxy) || exit 1\nhttps_proxy=http://127.0.0.1:7897\nexport https_proxy\nnc -z 127.0.0.1 7897 || exit 1\nexec /tmp/real "$@"\n', { mode: 0o755 });
  assert.equal(isStrictProxyWrapper(goodScript), true);
  assert.equal(resolveStrictAgyWrapper(goodScript), goodScript);
  assert.throws(() => resolveStrictAgyWrapper(bareBin), ProxyGateError);

  console.log('[proxy 7/8] Windows agy.exe 发现与拒绝批处理包装器...');
  const winRoot = join(tmp, 'win-agy');
  const winBin = join(winRoot, 'agy', 'bin');
  mkdirSync(winBin, { recursive: true });
  const fakeExe = join(winBin, 'agy.exe');
  const fakeCmd = join(winBin, 'agy.cmd');
  writeFileSync(fakeExe, 'MZ fake agy executable');
  writeFileSync(fakeCmd, '@echo off\r\n');
  const winEnv = { LOCALAPPDATA: winRoot, PATH: winBin };
  assert.equal(resolveWindowsAgyExecutable(fakeExe, { env: winEnv, home: winRoot }), fakeExe);
  assert.equal(resolveWindowsAgyExecutable('', { env: winEnv, home: winRoot }), fakeExe);
  assert.equal(resolveAgyLaunch('', { platform: 'win32', env: winEnv, home: winRoot }), fakeExe);
  assert.throws(() => resolveWindowsAgyExecutable(fakeCmd, { env: winEnv, home: winRoot }), ProxyGateError, '显式 .cmd 不得冒充原生 agy.exe');
  const cmdOnlyRoot = join(tmp, 'cmd-only');
  const cmdOnlyBin = join(cmdOnlyRoot, 'agy', 'bin');
  mkdirSync(cmdOnlyBin, { recursive: true });
  writeFileSync(join(cmdOnlyBin, 'agy.cmd'), '@echo off\r\n');
  assert.throws(() => resolveWindowsAgyExecutable('', { env: { LOCALAPPDATA: cmdOnlyRoot, PATH: cmdOnlyBin }, home: cmdOnlyRoot }), ProxyGateError, '仅有 cmd 包装器时不得自动直启');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log('[proxy 8/8] 全部代理门禁测试通过！');
