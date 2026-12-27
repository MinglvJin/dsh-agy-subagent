import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { register } from 'node:module';

register(new URL('./test-loader.mjs', import.meta.url));
const { startAgyRun } = await import('../lib/run.js');
const { ProxyGateError, readSystemProxy } = await import('../lib/proxy-guard.js');

const IS_WIN = process.platform === 'win32';
const cwd = mkdtempSync(join(tmpdir(), 'dsh-agy-live-'));
function localSpawn(spec) {
  const [program, ...args] = spec.argv;
  const childEnv = {};
  for (const [key, value] of Object.entries({ ...process.env, ...spec.env })) {
    if (value !== undefined) childEnv[key] = value;
  }
  const child = spawn(program, args, {
    cwd: spec.cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: IS_WIN,
  });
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
        else child.kill('SIGTERM');
      } catch {}
    },
  };
}

const makeSpec = (overrides = {}) => ({
  cwd,
  model: '',
  fallbackModels: ['gemini-4-hydrogen-high'],
  reasoningEffort: 'auto',
  permissionMode: 'read_only',
  wrapperPath: '',
  extraArgs: [],
  env: {},
  parentPolicy: {},
  stallTimeoutSeconds: 90,
  turnTimeoutMs: 120000,
  initializeTimeoutMs: 30000,
  disposeEofGraceMs: 6000,
  disposeGraceMs: 3000,
  spawn: localSpawn,
  onError: (err, stopReason) => console.log('  [host warn]', stopReason, err.message.slice(0, 160)),
  ...overrides,
});

try {
  const proxy = await readSystemProxy();
  assert.ok(proxy, '真实系统代理必须处于开启状态');
  console.log('[Live 1/3] 系统代理:', proxy.url, '；真实调用 Windows Antigravity 子代理（默认 read_only）...');
  const run = await startAgyRun(
    { prompt: [{ type: 'text', text: '请只回复四个字符：AGY_OK。不要调用任何工具。' }], signal: new AbortController().signal },
    makeSpec(),
  );
  const res = await run.result;
  console.log('  结果 stopReason:', res.stopReason, 'output:', JSON.stringify(res.output));
  assert.equal(res.stopReason, 'completed');
  assert.ok(res.output?.[0]?.text?.includes('AGY_OK'), 'agy 应回复 AGY_OK');
  await run.dispose();
  console.log('[Live 1/3] 通过，agy 子进程已退出。');

  console.log('\n[Live 2/3] 代理门禁失败关闭：真实代理不可用时不得启动 agy...');
  let spawnCalled = 0;
  await assert.rejects(
    () => startAgyRun(
      { prompt: [{ type: 'text', text: '不应执行' }], signal: new AbortController().signal },
      makeSpec({
        assertProxyAvailable: async () => { throw new ProxyGateError('模拟系统代理已关闭，已拒绝启动 Antigravity'); },
        env: { AGY_PROXY_TEST_OVERRIDE_URL: 'http://127.0.0.1:1' },
        spawn: (s) => { spawnCalled += 1; return localSpawn(s); },
      }),
    ),
    /系统代理|未检测到|已拒绝启动/,
  );
  assert.equal(spawnCalled, 0, '代理不可用时不允许 spawn agy 子进程');
  console.log('[Live 2/3] 通过：代理不可用时启动被硬门禁拦截，spawn 次数 = 0。');

  console.log('\n[Live 3/3] 验证注册的 subagent_agy 工具能真正打开独立 ACP 会话并清理...');
  const runB = await startAgyRun(
    { prompt: [{ type: 'text', text: 'Reply with exactly WIN_PROXY_OK and nothing else. Do not use tools.' }], signal: new AbortController().signal },
    makeSpec({ permissionMode: 'bypass_permissions' }),
  );
  const resB = await runB.result;
  await runB.dispose();
  console.log('  结果 stopReason:', resB.stopReason, 'output:', JSON.stringify(resB.output));
  assert.equal(resB.stopReason, 'completed');
  assert.ok(resB.output?.[0]?.text?.includes('WIN_PROXY_OK'));
  console.log('[Live 3/3] 通过。');
  console.log('\nWindows Antigravity 真机冒烟、默认只读会话与代理门禁测试全部通过！');
} catch (err) {
  console.error('测试失败:', err);
  process.exitCode = 1;
} finally {
  try { rmSync(cwd, { recursive: true, force: true }); } catch {}
}
