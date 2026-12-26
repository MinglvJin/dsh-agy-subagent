import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { register } from 'node:module';

register(new URL('./test-loader.mjs', import.meta.url));
const { startAgyRun } = await import('../lib/run.js');

function localSpawn(spec) {
  const [program, ...args] = spec.argv;
  const child = spawn(program, args, {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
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
      try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    },
  };
}

const makeSpec = (overrides = {}) => ({
  cwd: '/tmp',
  model: '',
  fallbackModels: ['gemini-4-hydrogen-high'],
  reasoningEffort: 'auto',
  permissionMode: 'bypass_permissions',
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
  console.log('[Live 1/2] 代理开启状态：真实调用 Antigravity 子代理...');
  const run = await startAgyRun(
    { prompt: [{ type: 'text', text: '请只回复四个字符：AGY_OK。不要调用任何工具。' }], signal: new AbortController().signal },
    makeSpec(),
  );
  const res = await run.result;
  console.log('  结果 stopReason:', res.stopReason, 'output:', JSON.stringify(res.output));
  assert.equal(res.stopReason, 'completed');
  assert.ok(res.output?.[0]?.text?.includes('AGY_OK'), 'agy 应回复 AGY_OK');
  await run.dispose();
  console.log('[Live 1/2] 通过，agy 子进程已退出。');

  console.log('\n[Live 2/2] 模拟系统代理端口无响应：验证绝不启动 agy...');
  let spawnCalled = 0;
  await assert.rejects(
    () => startAgyRun(
      { prompt: [{ type: 'text', text: '不应执行' }], signal: new AbortController().signal },
      makeSpec({
        env: { AGY_PROXY_TEST_OVERRIDE_URL: 'http://127.0.0.1:1' },
        spawn: (s) => { spawnCalled += 1; return localSpawn(s); },
      }),
    ),
    /严格禁止直连|已拒绝启动|无响应/,
  );
  assert.equal(spawnCalled, 0, '代理不可用时不允许 spawn agy 子进程');
  console.log('[Live 2/2] 通过：代理不可用时启动被硬门禁拦截，spawn 次数 = 0。');
  console.log('\nAntigravity 真机冒烟与代理门禁测试全部通过！');
} catch (err) {
  console.error('测试失败:', err);
  process.exit(1);
}
