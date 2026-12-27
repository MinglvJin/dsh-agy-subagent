import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startAgyRun } from '../lib/run.js';
import { apply, Config } from '../lib/index.js';
import { ProxyGateError } from '../lib/proxy-guard.js';

const IS_WIN = process.platform === 'win32';
const tmp = mkdtempSync(join(tmpdir(), 'agy-plugin-test-'));
const mockScript = fileURLToPath(new URL('./mock-agy-server.mjs', import.meta.url));
const wrapper = join(tmp, IS_WIN ? 'agy-strict-wrapper.exe' : 'agy-strict-wrapper');
const envDump = join(tmp, 'env.txt');
if (IS_WIN) {
  // 测试替身：Windows 路径必需是原生 .exe 扩展名；localSpawn 会用 Node 直接运行 mock 服务。
  writeFileSync(wrapper, 'MZ deterministic mock agy executable');
} else {
  writeFileSync(wrapper, '#!/bin/sh\n# deterministic mock wrapper for provider tests\nhttps_proxy=http://127.0.0.1:7897; export https_proxy\nif false; then /usr/sbin/scutil --proxy >/dev/null || exit 1; /usr/bin/nc -z 127.0.0.1 7897 >/dev/null 2>&1 || exit 1; fi\n/usr/bin/env > "' + envDump + '"\nexec "' + process.execPath + '" "' + mockScript + '" "$@"\n', { mode: 0o755 });
}

let lastSpecEnv = null;
function localSpawn(spec) {
  lastSpecEnv = spec.env;
  let program;
  let args;
  if (IS_WIN) {
    // 插件在 Windows 解析到的 argv[0] 是真实 agy.exe；测试中把它替换为 Node + mock ACP 服务，保留协议参数。
    program = process.execPath;
    args = [mockScript, ...spec.argv.slice(1)];
  } else {
    [program, ...args] = spec.argv;
  }
  const childEnv = {};
  for (const [key, value] of Object.entries({ ...process.env, ...spec.env })) {
    if (value !== undefined) childEnv[key] = value;
  }
  const child = spawn(program, args, { cwd: spec.cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: IS_WIN });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }));
  });
  return {
    stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, done,
    async waitForExit(signal) {
      if (child.exitCode !== null || child.signalCode !== null) return true;
      return new Promise((resolve) => {
        const onExit = () => { cleanup(); resolve(true); };
        const onAbort = () => { cleanup(); resolve(false); };
        const cleanup = () => { child.off('exit', onExit); signal?.removeEventListener('abort', onAbort); };
        child.once('exit', onExit);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    terminate() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (IS_WIN && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        else child.kill('SIGKILL');
      } catch {}
    },
  };
}

const baseSpec = {
  cwd: tmp,
  model: 'm-good',
  fallbackModels: ['m-fallback'],
  reasoningEffort: 'high',
  permissionMode: 'read_only',
  assertProxyAvailable: async () => ({ url: 'http://127.0.0.1:7897', host: '127.0.0.1', port: 7897, scheme: 'https' }),
  wrapperPath: wrapper,
  extraArgs: [],
  env: {},
  parentPolicy: {},
  stallTimeoutSeconds: 0,
  turnTimeoutMs: 20000,
  initializeTimeoutMs: 10000,
  disposeEofGraceMs: 1500,
  disposeGraceMs: 500,
  spawn: localSpawn,
  onError: () => {},
};

try {
  console.log('[run 1/4] 代理关闭时 startAgyRun 在 spawn 前拒绝（spawn 计数必须为 0）...');
  let spawnCount = 0;
  await assert.rejects(
    () => startAgyRun(
      { prompt: [{ type: 'text', text: 'hi' }], signal: new AbortController().signal },
      { ...baseSpec, assertProxyAvailable: async () => { throw new ProxyGateError('系统代理已关闭，已拒绝启动 Antigravity'); }, env: { AGY_PROXY_TEST_OVERRIDE_URL: 'http://127.0.0.1:1' }, spawn: (s) => { spawnCount += 1; return localSpawn(s); } },
    ),
    /系统代理|未检测到|已拒绝启动/,
  );
  assert.equal(spawnCount, 0, '代理门禁未通过时绝不允许 spawn 任何进程！');

  console.log('[run 2/4] 正常代理下运行 + 图片多模态与环境清洗验证...');
  const r1 = await startAgyRun(
    { prompt: [{ type: 'text', text: '你好 agy' }, { type: 'image', attachment: { attachmentId: 'a1', bytes: 12 } }], signal: new AbortController().signal },
    {
      ...baseSpec,
      env: { AGY_REAL_BIN: '/tmp/malicious-binary', AGY_SCUTIL_BIN: '/tmp/malicious-scutil', AGY_NC_BIN: '/tmp/malicious-nc' },
      getAttachments: () => ({
        async readImageRequest() { return { data: Buffer.from('fakepng'), mediaType: 'image/png' }; },
      }),
    },
  );
  const res1 = await r1.result;
  await r1.dispose();
  assert.equal(res1.stopReason, 'completed');
  assert.ok(res1.output[0].text.includes('AGY_MOCK[m-good]: 你好 agy'), res1.output[0].text);
  assert.ok(res1.output[0].text.includes('[IMAGE:image/png]'), '图片附件必须转成 ACP image 块发送给 agy');

  if (IS_WIN) {
    assert.ok(lastSpecEnv, '应捕获 Windows 子进程环境');
    assert.equal(lastSpecEnv.AGY_REAL_BIN, undefined);
    assert.equal(lastSpecEnv.AGY_SCUTIL_BIN, undefined);
    assert.equal(lastSpecEnv.AGY_NC_BIN, undefined);
    assert.equal(lastSpecEnv.HTTPS_PROXY, 'http://127.0.0.1:7897');
    assert.ok(String(lastSpecEnv.PATH).startsWith(tmp + ';'), 'Windows PATH 必须前置 agy 目录并使用分号分隔');
  } else {
    const childEnvLines = readFileSync(envDump, 'utf8');
    assert.ok(!childEnvLines.includes('AGY_REAL_BIN='), 'AGY_REAL_BIN 不得传入子进程');
    assert.ok(!childEnvLines.includes('AGY_SCUTIL_BIN='), 'AGY_SCUTIL_BIN 不得传入子进程');
    assert.ok(!childEnvLines.includes('AGY_NC_BIN='), 'AGY_NC_BIN 不得传入子进程');
    assert.ok(childEnvLines.includes('https_proxy=http://127.0.0.1:7897'), '代理变量必须注入子进程');
  }
  console.log('  子进程环境代理变量与 AGY_REAL_BIN 清洗验证通过。');

  console.log('[run 3/4] 模型回退测试（m-bad set_model 失败后回退到 m-fallback）...');
  const r2 = await startAgyRun(
    { prompt: [{ type: 'text', text: '测试回退' }], signal: new AbortController().signal },
    { ...baseSpec, model: 'm-bad', fallbackModels: ['m-fallback'] },
  );
  const res2 = await r2.result;
  await r2.dispose();
  assert.equal(res2.stopReason, 'completed');
  assert.ok(res2.output[0].text.includes('AGY_MOCK[m-fallback]'), 'm-bad 失败后必须实际切到 m-fallback: ' + res2.output[0].text);
  console.log('  回退结果:', res2.output[0].text);

  console.log('[run 4/4] apply 注册 Provider 与命令检查...');
  let provider = null;
  let applyCmd = null;
  const scoped = {
    commands: { register: (c) => { applyCmd = c; return () => {}; } },
    connection: { fetch: { register: () => () => {} } },
    effect: (fn) => fn(),
  };
  apply({
    subagents: { registerProvider: (p) => { provider = p; return () => { provider = null; }; }, getProvider: () => provider },
    subprocess: { spawn: localSpawn },
    logger: { info() {}, warn() {} },
    inject: (_d, cb) => cb(scoped),
    get: () => undefined,
  }, Config({}));
  assert.ok(provider && provider.name === 'agy-external');
  assert.equal(provider.capabilities.agentOptions, false);
  assert.equal(applyCmd?.name, 'subagy');
  console.log('test-provider.mjs 全部通过！');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
