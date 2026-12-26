import assert from 'node:assert/strict';
import {
  PermissionPolicyError,
  decidePermissionOutcome,
  isValidPermissionMode,
} from '../lib/acp-client.js';
import {
  resolveEffectivePermissionMode,
  resolveAgyPermissionMapping,
  applyPermissionMode,
} from '../lib/run.js';

console.log('[policy 1/3] 无人值守模式与父会话收紧...');
assert.equal(isValidPermissionMode('read_only'), true);
assert.equal(isValidPermissionMode('read-only'), false);
assert.equal(resolveEffectivePermissionMode('read_only'), 'read_only');
assert.equal(resolveEffectivePermissionMode('accept_edits'), 'accept_edits');
assert.equal(resolveEffectivePermissionMode('bypass_permissions'), 'bypass_permissions');
assert.equal(resolveEffectivePermissionMode('bypass_permissions', { parentPlanMode: true }), 'plan');
assert.equal(resolveEffectivePermissionMode('bypass_permissions', { parentSandboxMode: 'read-only' }), 'read_only');
assert.equal(resolveEffectivePermissionMode('plan', { parentSandboxMode: 'read-only' }), 'plan');
assert.equal(resolveEffectivePermissionMode('bypass_permissions', { parentSandboxMode: 'workspace-write' }), 'accept_edits');
for (const bad of ['read-only', 'readonly', 'unknown', '', undefined, null]) {
  assert.throws(() => resolveEffectivePermissionMode(bad), PermissionPolicyError, `非法模式 ${String(bad)} 必须拒绝`);
}
assert.deepEqual(resolveAgyPermissionMapping('read_only'), { skipPermissionsFlag: false, modeId: 'plan' });
assert.deepEqual(resolveAgyPermissionMapping('accept_edits'), { skipPermissionsFlag: false, modeId: 'accept-edits' });
assert.deepEqual(resolveAgyPermissionMapping('bypass_permissions'), { skipPermissionsFlag: true, modeId: undefined });
assert.throws(() => resolveAgyPermissionMapping('bogus'), PermissionPolicyError);

console.log('[policy 2/3] 自动权限回调决策（无人工审批）...');
const stdOptions = [
  { optionId: 'allow-once', kind: 'allow_once' },
  { optionId: 'allow-always', kind: 'allow_always' },
  { optionId: 'deny', kind: 'reject_once' },
];
const opts = (toolCall) => ({ toolCall, options: stdOptions });
assert.equal(decidePermissionOutcome(opts({ kind: 'read', name: 'read' })).outcome.optionId, 'allow-once', '默认只读允许读取');
assert.equal(decidePermissionOutcome(opts({ kind: 'edit', name: 'write' })).outcome.optionId, 'deny', '默认只读拒绝写入');
assert.equal(decidePermissionOutcome(opts({ kind: 'execute', name: 'run_command' }), 'read_only').outcome.optionId, 'deny');
assert.equal(decidePermissionOutcome(opts({ kind: 'edit', name: 'edit' }), 'accept_edits').outcome.optionId, 'allow-once');
assert.equal(decidePermissionOutcome(opts({ kind: 'execute', name: 'run_command' }), 'accept_edits').outcome.optionId, 'deny');
assert.equal(decidePermissionOutcome(opts({ kind: 'execute', name: 'run_command' }), 'plan').outcome.optionId, 'deny');
assert.equal(decidePermissionOutcome(opts({ kind: 'execute', name: 'run_command' }), 'bypass_permissions').outcome.optionId, 'allow-once');
assert.equal(decidePermissionOutcome(opts({ kind: 'read', name: 'read' }), 'unknown-policy').outcome.optionId, 'deny', '未知策略必须失败关闭');

console.log('[policy 3/3] ACP 模式下发失败关闭...');
function clientStub({ rejectMode = false } = {}) {
  const calls = [];
  return { calls, async requestRpc(method, params) { calls.push({ method, params }); if (rejectMode) throw new Error('mode unavailable'); return {}; }, setSessionPermissionPolicy(sid, policy) { calls.push({ session: sid, policy }); } };
}
const good = clientStub();
const meta = { modes: { availableModes: [{ id: 'default' }, { id: 'plan' }, { id: 'accept-edits' }] } };
assert.deepEqual(await applyPermissionMode(good, 's1', meta, 'read_only'), { modeId: 'plan' });
assert.deepEqual(good.calls[0], { session: 's1', policy: 'read_only' });
assert.equal(good.calls[1].method, 'session/set_mode');
assert.deepEqual(good.calls[1].params, { sessionId: 's1', modeId: 'plan' });
await assert.rejects(() => applyPermissionMode(clientStub(), 's1', { modes: { availableModes: [{ id: 'default' }] } }, 'read_only'), (e) => e instanceof PermissionPolicyError && e.code === 'AGY_PERMISSION_POLICY');
await assert.rejects(() => applyPermissionMode(clientStub({ rejectMode: true }), 's1', meta, 'accept_edits'), (e) => e instanceof PermissionPolicyError && /切换 Antigravity/.test(e.message));
await assert.rejects(() => applyPermissionMode(clientStub(), 's1', meta, 'read-only'), PermissionPolicyError);
const bypassClient = clientStub();
assert.deepEqual(await applyPermissionMode(bypassClient, 's2', { modes: { availableModes: [] } }, 'bypass_permissions'), { modeId: null });
assert.equal(bypassClient.calls.length, 1, '显式 bypass 不需要切换受限模式');
assert.equal(bypassClient.calls[0].policy, 'bypass_permissions');

console.log('test-policy.mjs 全部通过！');
