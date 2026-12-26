export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
export const PERMISSION_MODES = ['plan', 'read_only', 'accept_edits', 'bypass_permissions'];
const PERMISSION_MODE_SET = new Set(PERMISSION_MODES);

export class PermissionPolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PermissionPolicyError';
    this.code = 'AGY_PERMISSION_POLICY';
  }
}

export function isValidPermissionMode(policy) {
  return PERMISSION_MODE_SET.has(policy);
}

export function createAbortError(message = '操作已取消') {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

/** 判断工具类别：read / edit / execute / other（与参考插件实测 agy 行为一致）。 */
export function classifyPermissionTool(params) {
  const tc = params?.toolCall ?? {};
  const kind = String(tc.kind ?? params?.kind ?? '').toLowerCase();
  const name = String(tc.name ?? tc.title ?? params?.title ?? '').toLowerCase();
  if (kind === 'read' || kind === 'search' || kind === 'fetch' || /^(read|list|glob|grep|search|view|find)/.test(name)) return 'read';
  if (kind === 'edit' || kind === 'write' || /^(edit|write|patch|replace|create_file|multi_replace)/.test(name)) return 'edit';
  if (kind === 'execute' || kind === 'shell' || /^(run_command|bash|sh|shell|exec|terminal|command)/.test(name)) return 'execute';
  return 'other';
}

/** 按权限策略决定 agy session/request_permission 的回复（优先 allow_once，不无脑 allow_always）。 */
export function decidePermissionOutcome(params, policy = 'read_only') {
  const options = Array.isArray(params?.options) ? params.options : [];
  const findKind = (kinds) => {
    for (const k of kinds) {
      const hit = options.find((opt) => opt && opt.kind === k && typeof opt.optionId === 'string');
      if (hit) return hit.optionId;
    }
    return null;
  };

  const category = classifyPermissionTool(params);
  let allow = false;
  if (policy === 'plan' || policy === 'read_only') allow = category === 'read';
  else if (policy === 'accept_edits') allow = category === 'read' || category === 'edit';
  else if (policy === 'bypass_permissions') allow = true;
  // 其他未知策略保持 allow=false，按失败关闭处理。

  if (allow) {
    const optionId = findKind(['allow_once', 'allow_always'])
      ?? options.find((o) => o && typeof o.optionId === 'string' && String(o.kind ?? '').startsWith('allow'))?.optionId
      ?? 'allow_once';
    return { outcome: { outcome: 'selected', optionId } };
  }
  const rejectId = findKind(['reject_once', 'reject_always', 'deny_once', 'deny'])
    ?? options.find((o) => o && typeof o.optionId === 'string' && /(reject|deny)/i.test(String(o.kind ?? '')))?.optionId;
  if (rejectId) return { outcome: { outcome: 'selected', optionId: rejectId } };
  return { outcome: { outcome: 'cancelled' } };
}

const THOUGHT_LEVEL_ORDER = ['low', 'medium', 'high', 'xhigh'];

export function pickClosestThoughtLevel(target, available) {
  if (!Array.isArray(available) || available.length === 0) return target;
  if (available.includes(target)) return target;
  const targetIdx = THOUGHT_LEVEL_ORDER.indexOf(target);
  if (targetIdx === -1) return available[0];
  let best = available[0];
  let bestDist = Infinity;
  for (const candidate of available) {
    const idx = THOUGHT_LEVEL_ORDER.indexOf(candidate);
    const dist = idx === -1 ? 99 : Math.abs(idx - targetIdx);
    if (dist < bestDist) { bestDist = dist; best = candidate; }
  }
  return best;
}

/** 零依赖 ACP 客户端，通过 DSH ctx.subprocess.spawn 返回的句柄驱动 agy acp --stdio。 */
export class AgyAcpClient {
  #child;
  #maxLineBytes;
  #nextId = 1;
  #pending = new Map();
  #sessionListeners = new Map();
  #permissionPolicies = new Map();
  #stdoutBuffer = '';
  #discardingOversized = false;
  #closed = false;

  agentInfo = null;
  agentCapabilities = null;

  constructor(options) {
    this.#child = options.child;
    this.#maxLineBytes = Math.max(1024, Number(options.maxLineBytes) || DEFAULT_MAX_LINE_BYTES);
    const { stdin, stdout, stderr } = this.#child;
    if (!stdin || !stdout) throw new Error('agy ACP 子进程缺少 stdin/stdout 管道');
    stdin.on('error', () => {});
    stdout.setEncoding('utf8');
    stdout.on('data', (chunk) => this.#onStdoutData(String(chunk)));
    if (stderr) {
      // 不保留 stderr 原文：其中可能包含任务正文、文件内容或显式传入的凭据。
      stderr.resume();
    }
    void this.#child.done.then(
      (outcome) => this.#handleClosed(new Error(`agy ACP 子进程退出 (exitCode=${outcome?.exitCode}, signal=${outcome?.signal})`)),
      (err) => this.#handleClosed(err instanceof Error ? err : new Error(String(err))),
    );
  }

  get closed() { return this.#closed; }

  setSessionPermissionPolicy(sessionId, policy) {
    if (!sessionId) return;
    if (!PERMISSION_MODE_SET.has(policy)) throw new PermissionPolicyError(`无效的 permissionMode: ${String(policy)}`);
    this.#permissionPolicies.set(sessionId, policy);
  }

  async initialize(timeoutMs = 20000) {
    const result = await this.#request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'dsh-agy-subagent', title: 'DSH Antigravity Subagent', version: '0.1.0' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, timeoutMs);
    this.agentInfo = result?.agentInfo ?? null;
    this.agentCapabilities = result?.agentCapabilities ?? null;
    return result;
  }

  async newSession(cwd, timeoutMs = 30000) {
    return this.#request('session/new', { cwd, mcpServers: [] }, timeoutMs);
  }

  async closeSession(sessionId, timeoutMs = 3000) {
    this.#sessionListeners.delete(sessionId);
    this.#permissionPolicies.delete(sessionId);
    if (this.closed) return;
    try { await this.#request('session/close', { sessionId }, timeoutMs); } catch {}
  }

  cancel(sessionId) {
    this.#notify('session/cancel', { sessionId });
  }

  requestRpc(method, params, timeoutMs = 15000) {
    return this.#request(method, params, timeoutMs);
  }

  async prompt(sessionId, promptBlocks, onUpdate, options = {}) {
    const { signal, timeoutMs = 0 } = options;
    if (signal?.aborted) throw createAbortError();
    if (typeof onUpdate === 'function') this.#sessionListeners.set(sessionId, onUpdate);

    let timer = null;
    let abortReject = null;
    const onAbort = () => {
      this.cancel(sessionId);
      abortReject?.(createAbortError());
    };
    const timeoutPromise = new Promise((_, reject) => {
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.cancel(sessionId);
          reject(new Error(`agy ACP 单轮超时 (${timeoutMs}ms)`));
        }, timeoutMs);
      }
    });
    const races = [this.#request('session/prompt', { sessionId, prompt: promptBlocks }, 0)];
    if (timeoutMs > 0) races.push(timeoutPromise);
    if (signal) {
      races.push(new Promise((_, reject) => {
        abortReject = reject;
        if (signal.aborted) reject(createAbortError());
        else signal.addEventListener('abort', onAbort, { once: true });
      }));
    }
    try {
      return await Promise.race(races);
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.#sessionListeners.delete(sessionId);
    }
  }

  #handleClosed(err) {
    if (this.#closed) return;
    this.#closed = true;
    for (const entry of this.#pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.#pending.clear();
  }

  #onStdoutData(text) {
    while (text.length > 0) {
      if (this.#discardingOversized) {
        const nl = text.indexOf('\n');
        if (nl === -1) return;
        this.#discardingOversized = false;
        text = text.slice(nl + 1);
        continue;
      }
      const nl = text.indexOf('\n');
      if (nl === -1) {
        if (Buffer.byteLength(this.#stdoutBuffer) + Buffer.byteLength(text) > this.#maxLineBytes) {
          this.#stdoutBuffer = '';
          this.#discardingOversized = true;
          return;
        }
        this.#stdoutBuffer += text;
        return;
      }
      const head = text.slice(0, nl);
      text = text.slice(nl + 1);
      const line = (this.#stdoutBuffer + head).replace(/\r$/, '').trim();
      this.#stdoutBuffer = '';
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      this.#dispatch(msg);
    }
  }

  #dispatch(msg) {
    if (!msg || typeof msg !== 'object') return;
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    if (hasId && !hasMethod && ('result' in msg || 'error' in msg)) {
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      this.#pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || 'agy ACP JSON-RPC 错误');
        err.code = msg.error.code;
        entry.reject(err);
      } else entry.resolve(msg.result);
      return;
    }

    if (hasId && hasMethod) {
      if (msg.method === 'session/request_permission') {
        const sid = msg.params?.sessionId ?? '';
        const policy = this.#permissionPolicies.get(sid) ?? 'read_only';
        this.#send({ jsonrpc: '2.0', id: msg.id, result: decidePermissionOutcome(msg.params, policy) });
        return;
      }
      this.#send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      return;
    }

    if (!hasId && hasMethod && msg.method === 'session/update') {
      const sid = msg.params?.sessionId ?? msg.params?.update?.sessionId;
      const listener = sid ? this.#sessionListeners.get(sid) : undefined;
      if (listener) {
        try { listener(msg.params?.update ?? msg.params, msg.params); } catch {}
      }
    }
  }

  #request(method, params, timeoutMs) {
    if (this.closed) return Promise.reject(new Error(`agy ACP 连接已关闭，无法调用 ${method}`));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new Error(`agy ACP 请求超时: ${method} (${timeoutMs}ms)`));
        }, timeoutMs);
      }
      this.#pending.set(id, { resolve, reject, timer });
      if (!this.#send({ jsonrpc: '2.0', id, method, params })) {
        this.#pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(new Error(`agy ACP stdin 写入失败: ${method}`));
      }
    });
  }

  #notify(method, params) {
    if (!this.closed) this.#send({ jsonrpc: '2.0', method, params });
  }

  #send(payload) {
    try {
      const stdin = this.#child?.stdin;
      if (!stdin || stdin.destroyed || !stdin.writable) return false;
      stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch { return false; }
  }
}

/** 下发模型与思考强度（agy 特有的 availableModels 复合 ID 优先走 session/set_model）。 */
export async function applyAgyModelAndEffort(client, sessionId, sessionMeta, options = {}) {
  const warnings = [];
  let modelApplied;
  let effortApplied;
  const model = typeof options.model === 'string' ? options.model.trim() : '';
  const effort = typeof options.reasoningEffort === 'string' ? options.reasoningEffort.trim() : 'auto';

  let currentConfigOptions = Array.isArray(sessionMeta?.configOptions) ? sessionMeta.configOptions : [];
  const availableModels = Array.isArray(sessionMeta?.models?.availableModels) ? sessionMeta.models.availableModels : [];
  const baseModelOpt = currentConfigOptions.find((opt) => opt?.id === 'model');
  const baseModelValues = Array.isArray(baseModelOpt?.options) ? baseModelOpt.options.map((o) => o?.value).filter(Boolean) : [];

  // 通过公开封装执行（避免在 helper 中访问私有字段）
  if (model) {
    // 显式指定模型但设置失败属于“模型不可用”，必须抛出让上层回退链切换，不能静默拿错误模型跑
    if (availableModels.length > 0 && !availableModels.some((m) => m?.modelId === model) && !baseModelValues.includes(model)) {
      throw new Error(`模型 ${model} 不在当前 agy 可用模型列表中`);
    }
    try {
      if (availableModels.some((m) => m?.modelId === model) || !baseModelValues.includes(model)) {
        await client.requestRpc('session/set_model', { sessionId, modelId: model });
      } else {
        await client.requestRpc('session/set_config_option', { sessionId, configId: 'model', value: model });
      }
      modelApplied = model;
    } catch (err) {
      throw new Error(`切换模型 ${model} 失败: ${err?.message ?? err}`);
    }
  }

  if (effort && effort !== 'auto') {
    const thoughtOpt = currentConfigOptions.find((opt) => opt?.id === 'thought_level');
    const availableEfforts = Array.isArray(thoughtOpt?.options) ? thoughtOpt.options.map((o) => o?.value).filter(Boolean) : [];
    const target = pickClosestThoughtLevel(effort, availableEfforts);
    if (target) {
      try {
        await client.requestRpc('session/set_config_option', { sessionId, configId: 'thought_level', value: target });
        effortApplied = target;
        if (target !== effort) warnings.push(`当前模型不支持思考强度 ${effort}，已自动调整为 ${target}`);
      } catch (err) {
        warnings.push(`设置思考强度 ${target} 失败: ${err?.message ?? err}`);
      }
    }
  }

  return { modelApplied, effortApplied, warnings };
}
