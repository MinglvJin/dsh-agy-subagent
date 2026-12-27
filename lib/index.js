import z from '@deepseek-ai/schemastery';
import { NO_START_CAPABILITIES, assertUsableCwd } from '@deepseek-ai/dsh-subagent';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { startAgyRun } from './run.js';
import { assertSystemProxyAvailable, resolveAgyLaunch } from './proxy-guard.js';

export const name = 'subagent-agy-external';
export const inject = ['subagents', 'subprocess'];

const PERMISSION_MODES = ['bypass_permissions', 'accept_edits', 'plan', 'read_only'];

/** 配置 Schema（model / fallbackModels / reasoningEffort / 超时使用 volatile，支持设置页保存即时生效）。 */
export const Config = z.object({
  /** 在 ctx.subagents 上的注册名称 */
  providerName: z.string().min(1).default('agy-external'),
  /** 默认模型 ID（留空跟随 agy CLI 默认模型；如 gemini-4-neon-high） */
  model: z.string().default('').volatile(),
  /** 有序回退模型链（首轮模型卡死或报错时自动切换） */
  fallbackModels: z.array(z.string()).default(['gemini-4-hydrogen-high']).volatile(),
  /** 思考强度：auto | low | medium | high | xhigh（非 auto 时覆盖模型后缀） */
  reasoningEffort: z.string().default('auto').volatile(),
  /** 无人值守权限模式：read_only（默认）| accept_edits | plan | bypass_permissions；父会话受限时自动收紧 */
  permissionMode: z.union(PERMISSION_MODES).default('read_only'),
  /** 强制代理包装脚本路径（留空自动探测 /opt/homebrew/bin/agy 等；绝不接受裸二进制） */
  wrapperPath: z.string().default(''),
  /** 透传给 agy acp --stdio 的额外参数 */
  extraArgs: z.array(z.string()).default([]),
  /** 子进程环境变量叠加（AGY_REAL_BIN 会被强制剔除，代理变量会被强制注入） */
  env: z.dict(z.string()).default({}),
  /** 首实质输出等待超时秒数，超时切换到下一回退模型；0 表示关闭 */
  stallTimeoutSeconds: z.number().min(0).default(90).volatile(),
  /** 单轮执行超时（毫秒），0 表示不限 */
  turnTimeoutMs: z.number().min(0).default(0).volatile(),
  /** ACP initialize 与 session/new 超时（毫秒） */
  initializeTimeoutMs: z.number().min(1000).default(30000),
  /** stdin EOF 协作退出宽限（毫秒） */
  disposeEofGraceMs: z.number().min(100).default(6000),
  /** DSH 子进程管理层终止层级宽限（毫秒） */
  disposeGraceMs: z.number().min(100).default(3000),
});

function readScalar(value, fallback) {
  const raw = value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
  return raw ?? fallback;
}

function snapshotConfig(config) {
  const fb = readScalar(config?.fallbackModels, []);
  const extra = readScalar(config?.extraArgs, []);
  const env = readScalar(config?.env, {});
  return {
    providerName: String(readScalar(config?.providerName, 'agy-external') || 'agy-external'),
    model: String(readScalar(config?.model, '') || ''),
    fallbackModels: Array.isArray(fb) ? fb.map(String).filter(Boolean) : [],
    reasoningEffort: String(readScalar(config?.reasoningEffort, 'auto') || 'auto'),
    permissionMode: String(readScalar(config?.permissionMode, 'read_only') || 'read_only'),
    wrapperPath: String(readScalar(config?.wrapperPath, '') || ''),
    extraArgs: Array.isArray(extra) ? extra.map(String) : [],
    env: env && typeof env === 'object' ? { ...env } : {},
    stallTimeoutSeconds: Number(readScalar(config?.stallTimeoutSeconds, 90)),
    turnTimeoutMs: Number(readScalar(config?.turnTimeoutMs, 0)) || 0,
    initializeTimeoutMs: Number(readScalar(config?.initializeTimeoutMs, 30000)) || 30000,
    disposeEofGraceMs: Number(readScalar(config?.disposeEofGraceMs, 6000)) || 6000,
    disposeGraceMs: Number(readScalar(config?.disposeGraceMs, 3000)) || 3000,
  };
}

/** 读取父会话当前的 sandboxPolicy 与 planMode，约束子代理权限不高于父会话。 */
function readParentSessionPolicy(ctx, parentAgent) {
  const session = parentAgent?.session;
  if (!session) return { parentSandboxMode: null, parentPlanMode: false };
  let parentSandboxMode = null;
  let parentPlanMode = false;
  try {
    const svc = ctx.get?.('sandboxPolicy') ?? parentAgent?.ctx?.get?.('sandboxPolicy');
    if (svc && typeof svc.resolve === 'function') parentSandboxMode = svc.resolve({ session })?.mode ?? null;
    else if (svc && typeof svc.overrideOf === 'function') parentSandboxMode = svc.overrideOf(session) ?? null;
  } catch {}
  try {
    const svc = ctx.get?.('planMode') ?? parentAgent?.ctx?.get?.('planMode');
    if (svc && typeof svc.get === 'function') {
      const state = svc.get(parentAgent);
      parentPlanMode = Boolean(state?.pending ?? state?.active);
    } else if (svc && typeof svc.selectedActive === 'function') {
      parentPlanMode = Boolean(svc.selectedActive(session));
    }
  } catch {}
  return { parentSandboxMode, parentPlanMode };
}

class AgyExternalProvider {
  capabilities = NO_START_CAPABILITIES;
  inheritsParentContext = false;

  constructor(name, ctx, getConfig) {
    this.name = name;
    this.ctx = ctx;
    this.#getConfig = getConfig;
  }

  #getConfig;

  async start(request) {
    if (request.signal.aborted) throw new Error('subagent-agy: 请求在启动前已取消');
    const config = snapshotConfig(this.#getConfig());
    const cwd = assertUsableCwd('subagent-agy', 'child cwd', request.cwd);
    const parent = request.parent;

    return startAgyRun(request, {
      cwd,
      model: config.model,
      fallbackModels: config.fallbackModels,
      reasoningEffort: config.reasoningEffort,
      permissionMode: config.permissionMode,
      wrapperPath: config.wrapperPath,
      extraArgs: config.extraArgs,
      env: config.env,
      parentPolicy: parent ? readParentSessionPolicy(this.ctx, parent) : {},
      stallTimeoutSeconds: config.stallTimeoutSeconds,
      turnTimeoutMs: config.turnTimeoutMs,
      initializeTimeoutMs: config.initializeTimeoutMs,
      disposeEofGraceMs: config.disposeEofGraceMs,
      disposeGraceMs: config.disposeGraceMs,
      getAttachments: () => this.ctx.get?.('attachments'),
      spawn: (spawnSpec) => this.ctx.subprocess.spawn(spawnSpec),
      onError: (error, stopReason) => {
        this.ctx.logger.warn('subagent-agy "%s" run (%s): %s', this.name, stopReason, error.message);
      },
    });
  }
}

function createUserMessage(input) {
  return Object.freeze(structuredClone({ ...input, id: randomUUID(), role: 'user' }));
}

export function apply(ctx, config) {
  const providerName = config.providerName || 'agy-external';
  ctx.subagents.registerProvider(new AgyExternalProvider(providerName, ctx, () => config));
  ctx.logger.info('subagent-agy: 已注册外部子代理 provider "%s"（工具 subagent_agy，严格系统代理门禁已启用）', providerName);

  // 只读诊断接口：检查插件挂载状态、严格代理门禁当前状态、包装器路径与模型默认设置
  ctx.inject(['connection'], (scoped) => {
    scoped.effect(() => {
      const dispose = scoped.connection.fetch.register({
        path: '/api/agy-subagent/status',
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        async fetch() {
          const snap = snapshotConfig(config);
          let proxy = null;
          let proxyOk = false;
          let proxyError = null;
          try {
            proxy = await assertSystemProxyAvailable();
            proxyOk = true;
          } catch (err) {
            proxyError = String(err?.message ?? err);
          }
          let wrapper = null;
          let wrapperError = null;
          try {
            wrapper = resolveAgyLaunch(snap.wrapperPath);
          } catch (err) {
            wrapperError = String(err?.message ?? err);
          }
          return Response.json({
            ok: true,
            plugin: name,
            providerName: snap.providerName,
            providerRegistered: Boolean(ctx.subagents.getProvider(snap.providerName)),
            pid: process.pid,
            platform: process.platform,
            proxyGate: { allowed: proxyOk, proxy: proxy?.url ?? null, error: proxyError },
            wrapperPath: wrapper ? basename(wrapper) : null,
            wrapperError,
            config: {
              model: snap.model,
              fallbackModels: snap.fallbackModels,
              reasoningEffort: snap.reasoningEffort,
              permissionMode: snap.permissionMode,
            },
          });
        },
      });
      return typeof dispose === 'function' ? dispose : () => dispose?.dispose?.();
    }, 'subagent-agy: status rpc');
  });

  // /subagy 斜杠指令
  ctx.inject(['commands'], (scoped) => {
    scoped.effect(() => {
      const dispose = scoped.commands.register({
        name: 'subagy',
        description: '将任务委派给 Antigravity 外部子代理执行（严格系统代理门禁）',
        input: { hint: '任务描述' },
        handler(invocation) {
          const task = String(invocation.rawInput ?? '').trim();
          if (!task) return { kind: 'error', text: '用法: /subagy <任务描述>' };
          try {
            invocation.agent.followup(createUserMessage({
              content: [{
                type: 'text',
                text: `请调用 \`subagent_agy\` 工具将该任务委派给 Antigravity 外部子代理执行（不要自己直接执行，也不要改用原生 subagent），完成后把结果转述给我：\n\n${task}`,
              }],
              source: { kind: 'user' },
            }));
            return { kind: 'success', text: '已交给会话：即将调用 subagent_agy 委派给 Antigravity 执行，完成后自动回传结果。' };
          } catch (error) {
            return { kind: 'error', text: `/subagy 指令失败: ${String(error?.message ?? error).slice(0, 300)}` };
          }
        },
      });
      return typeof dispose === 'function' ? dispose : () => dispose?.dispose?.();
    }, 'subagent-agy: /subagy command');
  });
}
