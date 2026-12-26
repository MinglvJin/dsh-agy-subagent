# @ander_kim/dsh-agy-subagent

通过 Antigravity ACP 协议（`agy acp --stdio`）把本机 Antigravity CLI 集成为 DeepSeek Harness（DSH）的原生外部子代理，提供 `subagent_agy` 工具与 `/subagy` 指令。

> 独立第三方插件，与 DeepSeek、Google/Antigravity 无隶属或背书关系。当前仅支持 macOS。

## 功能

- 基于 DSH 外部子代理契约，每次委派运行独立的 Antigravity 进程与会话。
- 委派工具 `subagent_agy` 与斜杠指令 `/subagy`，支持取消、超时、分层回收。
- 支持默认模型、备用回退模型链与思考强度配置。
- 子进程由 `ctx.subprocess.spawn` 托管，继承宿主清洗后的环境；可选模型回退。
- 不保留子进程 stderr 原文，避免任务内容或显式凭据进入日志。

## 环境要求

- macOS（`package.json` 已声明 `os: ["darwin"]`）。
- DeepSeek Harness `>=0.3.0-rc.5 <0.4.0`。
- 已安装并登录 Antigravity CLI（`agy` 支持 `agy acp --stdio`）。
- 已开启 macOS 系统代理且代理端口可连接；本插件不直连，也不支持通过环境变量模拟或关闭门禁。
- 一个位于 `/opt/homebrew/bin/agy`、`/usr/local/bin/agy`、PATH 或 `~/.local/bin/agy-strict` 的代理包装脚本，或通过 `wrapperPath` 指定。

## 安装

```sh
dsh plugin --profile desktop add @ander_kim/dsh-agy-subagent
```

也可在 DSH 的 Plugins / 插件管理页面安装。源码开发时可在仓库根目录执行 `dsh plugin --profile desktop add ./`。

## 权限策略：无人值守，没有人工审批

本插件**不会弹出 DSH 或 Antigravity 的人工审批窗口**。收到 `session/request_permission` 时，由插件按有效权限模式自动允许或拒绝：

| `permissionMode` | 自动允许 | 自动拒绝 | 说明 |
|---|---|---|---|
| `read_only`（默认） | 只读类工具 | 编辑、执行及其他 | 要求 Antigravity 支持并成功切换到 `plan` 模式，否则拒绝运行 |
| `plan` | 只读类工具 | 编辑、执行及其他 | 要求 `plan` 模式 |
| `accept_edits` | 只读、编辑 | 执行及其他 | 要求 `accept-edits` 模式 |
| `bypass_permissions` | 所有请求 | 无 | 必须显式配置；会追加 `--dangerously-skip-permissions` |

父会话处于 Plan 模式或只读沙箱时会自动收紧子代理权限，但不会把非法配置或不受支持的模式放宽。非法模式、必需模式缺失、模式切换失败都会**失败关闭**。

这些是 ACP 协议层的无人值守约束，**不是操作系统沙箱**；子进程仍以当前系统用户权限运行。需要逐次人工确认时，请使用 DSH 自带子代理或支持交互审批的方案。

## 系统代理门禁

1. **启动前探测**：只调用固定的 `/usr/sbin/scutil --proxy` 读取 macOS 系统代理，并通过 TCP 探测代理端口。读取失败、代理关闭或端口不可用都直接拒绝启动，不创建子进程。
2. **包装器静态检查**：只接受以 shell shebang 开头、非注释代码包含 `scutil --proxy`、失败非零退出、设置代理环境变量以及 `nc`/`curl` 连通性检查的脚本；拒绝裸二进制和仅含关键字的伪装脚本。
   - 这是启发式静态检查，**不是对恶意本地脚本的强隔离或安全沙箱**；只应使用你信任的本机包装器。
   - 默认按 `/opt/homebrew/bin/agy`、`/usr/local/bin/agy`、PATH、`~/.local/bin/agy-strict` 的顺序查找。
3. **环境与二次检查**：通过 DSH 的 `undefined` tombstone 显式删除宿主或配置中的 `AGY_REAL_BIN`、`AGY_SCUTIL_BIN`、`AGY_NC_BIN`、`AGY_AWK_BIN` 等覆盖变量，强制注入代理变量；包装器内部还会再次检查代理并探测端口。

## 配置项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `providerName` | `agy-external` | 在 `ctx.subagents` 上的注册名称 |
| `model` | `""` | 默认模型 ID；留空使用 Antigravity 默认模型 |
| `fallbackModels` | `["gemini-4-hydrogen-high"]` | 有序备用回退模型链 |
| `reasoningEffort` | `auto` | `auto` / `low` / `medium` / `high` / `xhigh` |
| `permissionMode` | `read_only` | 见上方无人值守权限表 |
| `wrapperPath` | `""` | 代理包装脚本路径；必须通过包装器静态检查 |
| `extraArgs` | `[]` | 追加给 `agy acp` 的参数 |
| `env` | `{}` | 追加环境变量；代理变量和 `AGY_*` 覆盖变量不能被注入绕过 |
| `stallTimeoutSeconds` | `90` | 首轮等待超时（秒），0 关闭 |
| `turnTimeoutMs` | `0` | 单轮超时（毫秒），0 表示不限 |
| `initializeTimeoutMs` | `30000` | 初始化握手超时（毫秒） |
| `disposeEofGraceMs` | `6000` | stdin EOF 后协作退出宽限（毫秒） |
| `disposeGraceMs` | `3000` | 进程终止宽限（毫秒） |

## 使用

- 自然语言：“调用 `subagent_agy` 完成任务……”。
- 输入框输入 `/subagy <任务描述>`。当前指令只传递文本任务，不转发图片附件。

## 开发与测试

要求 Node.js `^22.19.0 || >=24.0.0`。

```sh
npm test          # 离线测试：代理门禁、tombstone 清洗、无人值守策略失败关闭、模型回退与生命周期
npm run test:live # 真机测试：需要可用的系统代理与已登录的 agy
npm pack --dry-run
```

## License

[MIT](./LICENSE)
