import { randomUUID } from 'node:crypto';
import {
  settleRunResult,
  subprocessRunHandle,
} from '@deepseek-ai/dsh-subagent';
import {
  AgyAcpClient,
  PermissionPolicyError,
  applyAgyModelAndEffort,
  createAbortError,
  isValidPermissionMode,
} from './acp-client.js';
import {
  assertSystemProxyAvailable,
  buildProxiedChildEnv,
  resolveAgyLaunch,
} from './proxy-guard.js';
import { buildChildPathEnv } from './paths.js';

export const DEFAULT_DISPOSE_EOF_GRACE_MS = 6000;
export const DEFAULT_DISPOSE_GRACE_MS = 3000;

/** ACP stopReason → DSH SubagentStopReason 标准映射。 */
export function acpStopReasonToDsh(reason) {
  switch (reason) {
    case 'end_turn': return 'completed';
    case 'max_tokens': return 'max-tokens';
    case 'refusal': return 'refusal';
    case 'cancelled': return 'aborted';
    default: return 'error';
  }
}

function defaultOffloadedImageText(ref) {
  const name = ref?.name ? `「${ref.name}」` : '';
  return `[图片${name}因上下文限制已省略，如需查看请重新附带图片。]`;
}

/**
 * 将 DSH prompt ContentBlock[] 转换为 ACP prompt 块，支持多模态图片附件解码为 base64。
 */
export async function buildAgyPromptBlocks(prompt, attachments, signal) {
  const blocks = [];
  for (const block of Array.isArray(prompt) ? prompt : []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && block.text) {
      blocks.push({ type: 'text', text: String(block.text) });
    } else if (block.type === 'image') {
      const ref = block.attachment ?? block;
      if (block.offloaded === true) {
        blocks.push({ type: 'text', text: defaultOffloadedImageText(ref) });
        continue;
      }
      if (!ref?.attachmentId && !ref?.id && !block.data) {
        blocks.push({ type: 'text', text: '[图片附件引用缺失，已跳过]' });
        continue;
      }
      if (block.data && block.mimeType) {
        blocks.push({ type: 'image', data: block.data, mimeType: block.mimeType });
        continue;
      }
      if (!attachments || typeof attachments.readImageRequest !== 'function') {
        blocks.push({ type: 'text', text: '[当前宿主未挂载附件服务，图片已跳过]' });
        continue;
      }
      try {
        const bytes = Number.isFinite(ref.bytes) && ref.bytes > 0 ? ref.bytes : 16 * 1024 * 1024;
        const version = await attachments.readImageRequest(ref, {
          width: ref.width, height: ref.height, maxImageBytes: bytes, imageTargetBytes: bytes,
        }, signal);
        if (version?.data) {
          blocks.push({
            type: 'image',
            data: Buffer.from(version.data).toString('base64'),
            mimeType: version.mediaType || ref.mediaType || 'image/png',
          });
        }
      } catch (err) {
        blocks.push({ type: 'text', text: `[图片附件读取失败: ${String(err?.message ?? err).slice(0, 120)}]` });
      }
    }
  }
  return blocks;
}

/** 无人值守权限策略（无交互审批）。非法值立即拒绝；父会话受限时只收紧不放宽。 */
export function resolveEffectivePermissionMode(configured, parentPolicy = {}) {
  if (!isValidPermissionMode(configured)) {
    throw new PermissionPolicyError(`无效的 permissionMode: ${String(configured)}`);
  }
  const base = configured;
  if (parentPolicy.parentPlanMode === true) return 'plan';
  if (parentPolicy.parentSandboxMode === 'read-only') return base === 'plan' ? 'plan' : 'read_only';
  if (parentPolicy.parentSandboxMode === 'workspace-write' && base === 'bypass_permissions') return 'accept_edits';
  return base;
}

/** 权限策略映射到 agy CLI 参数、mode 与审批回调策略。 */
export function resolveAgyPermissionMapping(policy) {
  switch (policy) {
    case 'plan':
    case 'read_only':
      return { skipPermissionsFlag: false, modeId: 'plan' };
    case 'accept_edits':
      return { skipPermissionsFlag: false, modeId: 'accept-edits' };
    case 'bypass_permissions':
      return { skipPermissionsFlag: true, modeId: undefined };
    default:
      throw new PermissionPolicyError(`无效的 permissionMode: ${String(policy)}`);
  }
}

/** 应用无人值守权限模式。任何必需模式缺失或切换失败都必须失败关闭，不能带病继续执行。 */
export async function applyPermissionMode(client, sessionId, sessionMeta, policy) {
  if (!isValidPermissionMode(policy)) throw new PermissionPolicyError(`无效的 permissionMode: ${String(policy)}`);
  client.setSessionPermissionPolicy(sessionId, policy);
  const { modeId } = resolveAgyPermissionMapping(policy);
  if (!modeId) return { modeId: null };
  const available = Array.isArray(sessionMeta?.modes?.availableModes) ? sessionMeta.modes.availableModes.map((m) => m?.id).filter(Boolean) : [];
  if (!available.includes(modeId)) {
    throw new PermissionPolicyError(`当前 Antigravity 会话不支持必需的 ${modeId} 模式，已按无人值守权限策略拒绝运行`);
  }
  try {
    await client.requestRpc('session/set_mode', { sessionId, modeId });
  } catch (err) {
    throw new PermissionPolicyError(`切换 Antigravity ${modeId} 模式失败，已拒绝运行: ${String(err?.message ?? err).slice(0, 200)}`);
  }
  return { modeId };
}

function formatFailureDiagnostic({ stage, category, stopReason, outcome }) {
  const parts = ['product: Antigravity (ACP)', `stage: ${stage}`, `category: ${category}`];
  if (stopReason) parts.push(`stop reason: ${stopReason}`);
  if (outcome?.exitCode !== undefined && outcome?.exitCode !== null) parts.push(`exit code: ${outcome.exitCode}`);
  if (outcome?.signal) parts.push(`signal: ${outcome.signal}`);
  return `Subagent failure (${parts.join('; ')})`;
}

export async function disposeAgyChild(client, child, eofGraceMs) {
  try { child.stdin?.end(); } catch {}
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), eofGraceMs);
  let exited = false;
  try { exited = await child.waitForExit(controller.signal); } catch { exited = false; } finally { clearTimeout(timer); }
  if (exited) return;
  child.terminate();
  await child.waitForExit();
}

/**
 * 启动一次外部 Antigravity 子代理运行。
 * 严格保证：启动前必须过系统代理门禁，且只 spawn 代理包装脚本，进程与单次会话同生共死。
 */
export async function startAgyRun(request, spec) {
  const platform = spec.platform ?? process.platform;
  // ── 第一关：插件层独立系统代理门禁（先于任何 spawn；不接受 env 覆盖） ──
  const checkProxy = spec.assertProxyAvailable ?? (() => assertSystemProxyAvailable({ platform }));
  const proxy = await checkProxy();

  if (request.signal.aborted) throw new Error('subagent-agy: 请求在启动前已取消');
  const promptBlocks = await buildAgyPromptBlocks(request.prompt, spec.getAttachments?.(), request.signal);
  if (promptBlocks.length === 0) throw new Error('subagent-agy: 委派任务 prompt 不能为空');

  // 权限模式在启动任何子进程前验证并策略收敛；非法配置直接拒绝。
  const permissionMode = resolveEffectivePermissionMode(spec.permissionMode, spec.parentPolicy);
  const { skipPermissionsFlag } = resolveAgyPermissionMapping(permissionMode);

  // ── 第二关：macOS 只解析通过静态检查的脚本包装器；Windows 解析真实 agy.exe（代理门禁由本插件直接执行） ──
  const agyCommand = resolveAgyLaunch(spec.wrapperPath, { platform });

  // ── 第三关：子进程 env 用 tombstone 清除包装器覆盖变量并注入代理变量 ──
  const baseEnv = { ...(spec.env ?? {}) };
  const pathKey = Object.keys(baseEnv).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  baseEnv[pathKey] = buildChildPathEnv(agyCommand, baseEnv, { platform });
  const childEnv = buildProxiedChildEnv(baseEnv, proxy);
  const argv = [agyCommand, 'acp', '--stdio', ...(skipPermissionsFlag ? ['--dangerously-skip-permissions'] : []), ...(Array.isArray(spec.extraArgs) ? spec.extraArgs : [])];

  let child;
  try {
    child = spec.spawn({
      argv,
      cwd: spec.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: spec.disposeGraceMs,
      env: childEnv,
    });
  } catch (err) {
    spec.onError?.(err instanceof Error ? err : new Error(String(err)), 'error');
    throw new Error(`subagent-agy: 子进程启动失败 (${formatFailureDiagnostic({ stage: 'process', category: 'process-start' })})`, { cause: err });
  }

  let client;
  let processOutcome;
  const processDone = child.done.then(
    (outcome) => { processOutcome = outcome; return outcome; },
    (err) => { throw err; },
  );
  const processRejected = processDone.then(() => new Promise(() => {}), (err) => Promise.reject(err));
  processRejected.catch(() => {});

  let cancelled = false;
  let cancelSettle;
  const cancelSettled = new Promise((resolve) => { cancelSettle = resolve; });

  let sessionId;
  const requestCancel = () => {
    if (cancelled) return;
    cancelled = true;
    cancelSettle();
    if (client && sessionId) { try { client.cancel(sessionId); } catch {} }
  };
  const onAbort = () => requestCancel();
  request.signal.addEventListener('abort', onAbort, { once: true });

  let disposalPromise;
  const disposeProcess = () => (disposalPromise ??= disposeAgyChild(client, child, spec.disposeEofGraceMs));

  let fullText = '';
  let lastFailureDiagnostic;
  let lastAppliedModel = '';
  const collectOutput = () => {
    const text = fullText.trim();
    return text ? [{ type: 'text', text }] : [];
  };
  const collectDiagnostic = () => {
    const lines = [];
    if (lastFailureDiagnostic) lines.push(lastFailureDiagnostic);
    if (permissionMode !== 'bypass_permissions') {
      lines.push(`Antigravity effective permission policy: ${permissionMode}`);
    }
    return lines.length > 0 ? lines.join('\n') : undefined;
  };

  // 候选模型链：[首选模型, ...回退模型]（全空则 [""] 使用 agy 默认）
  const rawCandidates = [spec.model, ...(Array.isArray(spec.fallbackModels) ? spec.fallbackModels : [])]
    .map((m) => String(m ?? '').trim()).filter(Boolean);
  const candidates = rawCandidates.length > 0 ? [...new Set(rawCandidates)] : [''];

  try {
    client = new AgyAcpClient({ child });
    await Promise.race([
      client.initialize(spec.initializeTimeoutMs),
      processRejected,
      cancelSettled.then(() => { throw createAbortError('启动阶段被取消'); }),
    ]);
  } catch (err) {
    request.signal.removeEventListener('abort', onAbort);
    try { await disposeProcess(); } catch {}
    if (cancelled || request.signal.aborted || err?.name === 'AbortError') {
      throw new Error('subagent-agy: 子代理在启动阶段被取消');
    }
    try { spec.onError?.(err instanceof Error ? err : new Error(String(err)), 'error'); } catch {}
    throw new Error(formatFailureDiagnostic({ stage: 'initialize', category: 'process-exit', outcome: processOutcome }), { cause: err });
  }

  const result = settleRunResult({
    attempt: async () => {
      // 外部单次 activation 运行一个轮次：若首模型首输出卡死或报错（且非取消），在剩余候选中按序回退
      for (let i = 0; i < candidates.length; i++) {
        if (cancelled || request.signal.aborted) break;
        const candidateModel = candidates[i];
        const hasNext = i + 1 < candidates.length;
        let attemptSessionId = null;
        let stallTimer = null;
        let stalled = false;
        let textBuffer = '';
        const attemptCtrl = new AbortController();
        const forwardAbort = () => attemptCtrl.abort();
        request.signal.addEventListener('abort', forwardAbort, { once: true });
        cancelSettled.then(() => attemptCtrl.abort()).catch(() => {});

        try {
          sessionId = null;
          const meta = await client.newSession(spec.cwd, spec.initializeTimeoutMs);
          attemptSessionId = meta.sessionId;
          sessionId = attemptSessionId;
          const applied = await applyAgyModelAndEffort(client, attemptSessionId, meta, {
            model: candidateModel, reasoningEffort: spec.reasoningEffort,
          });
          await applyPermissionMode(client, attemptSessionId, meta, permissionMode);
          if (applied.warnings.length > 0) {
            try { spec.onError?.(new Error(applied.warnings.join('; ')), 'completed'); } catch {}
          }
          lastAppliedModel = applied.modelApplied || candidateModel || meta.models?.currentModelId || '';

          const stallSeconds = Number(spec.stallTimeoutSeconds ?? 0);
          const clearStall = () => { if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; } };
          if (stallSeconds > 0) {
            stallTimer = setTimeout(() => {
              stalled = true;
              attemptCtrl.abort();
            }, stallSeconds * 1000);
          }

          const promptRes = await client.prompt(attemptSessionId, promptBlocks, (update) => {
            if (update.sessionUpdate === 'agent_thought_chunk' || update.sessionUpdate === 'tool_call') {
              clearStall();
            } else if (update.sessionUpdate === 'agent_message_chunk') {
              clearStall();
              const t = update.content?.type === 'text' ? update.content.text : '';
              if (t) textBuffer += t;
            }
          }, {
            signal: attemptCtrl.signal,
            timeoutMs: Number(spec.turnTimeoutMs) || 0,
          });
          clearStall();

          if (cancelled || request.signal.aborted) break;
          if (stalled) throw new Error(`模型 ${candidateModel || '默认'} 首实质输出超时 (${stallSeconds}s)`);
          if (promptRes?.stopReason === 'cancelled') break;

          fullText = textBuffer;
          const stopReason = acpStopReasonToDsh(promptRes?.stopReason ?? 'end_turn');
          if (stopReason === 'error') {
            lastFailureDiagnostic = formatFailureDiagnostic({ stage: 'prompt', category: 'unknown', stopReason: promptRes?.stopReason, outcome: processOutcome });
          }
          await client.closeSession(attemptSessionId);
          sessionId = null;
          return { output: collectOutput(), stopReason };
        } catch (err) {
          if (stallTimer) clearTimeout(stallTimer);
          request.signal.removeEventListener('abort', forwardAbort);
          if (cancelled || request.signal.aborted || err?.name === 'AbortError') {
            if (attemptSessionId) await client.closeSession(attemptSessionId).catch(() => {});
            sessionId = null;
            break;
          }
          if (err?.code === 'AGY_PERMISSION_POLICY') {
            if (attemptSessionId) await client.closeSession(attemptSessionId).catch(() => {});
            sessionId = null;
            lastFailureDiagnostic = `Antigravity unattended permission policy rejected: ${String(err.message ?? err).slice(0, 300)}`;
            try { spec.onError?.(new Error(lastFailureDiagnostic), 'error'); } catch {}
            return { output: collectOutput(), diagnostic: collectDiagnostic(), stopReason: 'error' };
          }
          const msg = stalled ? `模型 ${candidateModel || '默认'} 首实质输出超时 (${spec.stallTimeoutSeconds}s)` : String(err?.message ?? err);
          try { spec.onError?.(new Error(`候选 ${candidateModel || '默认'} 失败: ${msg}`), 'error'); } catch {}
          if (attemptSessionId) await client.closeSession(attemptSessionId).catch(() => {});
          sessionId = null;
          if (hasNext && !processOutcome) {
            try { spec.onError?.(new Error(`Antigravity 自动切换备用模型: ${candidates[i + 1]}`), 'completed'); } catch {}
            continue;
          }
          lastFailureDiagnostic = formatFailureDiagnostic({
            stage: processOutcome !== undefined ? 'process' : 'prompt',
            category: processOutcome !== undefined ? 'process-exit' : 'transport',
            outcome: processOutcome,
          });
          return { output: collectOutput(), diagnostic: collectDiagnostic(), stopReason: 'error' };
        } finally {
          request.signal.removeEventListener('abort', forwardAbort);
        }
      }

      if (cancelled || request.signal.aborted) return { output: collectOutput(), stopReason: 'aborted' };
      return { output: collectOutput(), stopReason: 'aborted' };
    },
    collectOutput,
    collectDiagnostic,
    cancelled: () => cancelled || request.signal.aborted,
    onError: spec.onError,
    signal: request.signal,
    onAbort,
  });

  return subprocessRunHandle({
    id: randomUUID(),
    result,
    signal: request.signal,
    onAbort,
    requestCancel,
    teardown: async () => {
      try { await disposeProcess(); } catch (err) {
        try { spec.onError?.(err instanceof Error ? err : new Error(String(err)), 'error'); } catch {}
      }
      request.signal.removeEventListener('abort', onAbort);
      void child.done.catch(() => {});
    },
  });
}
