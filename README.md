# @ander_kim/dsh-agy-subagent

通过 Antigravity ACP 协议（`agy acp --stdio`）把本机 Antigravity CLI 集成为 DeepSeek Harness（DSH）的原生外部子代理，提供 `subagent_agy` 工具与 `/subagy` 指令。

> 独立第三方插件，与 DeepSeek、Google/Antigravity 无隶属或背书关系。当前支持 macOS 与 Windows 10/11（x64）。

## 功能

- 基于 DSH 外部子代理契约，每次委派运行独立的 Antigravity 进程与会话。
- 委派工具 `subagent_agy` 与斜杠指令 `/subagy`，支持取消、超时、分层回收。
- 支持默认模型、备用回退模型链与思考强度配置。
- 子进程由 `ctx.subprocess.spawn` 托管，继承宿主清洗后的环境；可选模型回退。
- 不保留子进程 stderr 原文，避免任务内容或显式凭据进入日志。
- macOS 与 Windows 均执行系统代理硬门禁；Windows 直接管理原生 `agy.exe` 进程，不依赖 `.cmd` 垫片。

## 环境要求

- macOS，或 Windows 10/11（x64）。
- DeepSeek Harness `>=0.3.0-rc.4 <0.5.0`（本机运行验证 `0.3.0-rc.4`；0.4.0-rc.2 经静态兼容性分析确认，尚未在 rc.2 真机验证）。
- Node.js `^22.19.0 || >=24.0.0`。
- 已安装并登录 Antigravity CLI（`agy` 支持 `agy acp --stdio`；Windows 0.2.0 已用 agy 1.5.24 实测）。
- 已开启系统代理且代理端口可连接；本插件不直连，也不支持通过环境变量模拟或关闭门禁。
  - macOS：需要一个位于 `/opt/homebrew/bin/agy`、`/usr/local/bin/agy`、PATH 或 `~/.local/bin/agy-strict` 的严格代理包装脚本，或通过 `wrapperPath` 指定。
  - Windows：需要 `ProxyEnable=1` 且 `ProxyServer` 可用的显式系统代理。插件会自动寻找真实 `agy.exe`（如 `%LOCALAPPDATA%\agy\bin\agy.exe`、PATH 中的 `agy.exe` 或 `wrapperPath`），并通过注册表读取代理、探测端口、向子进程注入 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`。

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

### macOS

1. **启动前探测**：只调用固定的 `/usr/sbin/scutil --proxy` 读取 macOS 系统代理，并通过 TCP 探测代理端口。读取失败、代理关闭或端口不可用都直接拒绝启动，不创建子进程。
2. **包装器静态检查**：只接受以 shell shebang 开头、非注释代码包含 `scutil --proxy`、失败非零退出、设置代理环境变量以及 `nc`/`curl` 连通性检查的脚本；拒绝裸二进制和仅含关键字的伪装脚本。
   - 这是启发式静态检查，**不是对恶意本地脚本的强隔离或安全沙箱**；只应使用你信任的本机包装器。
   - 默认按 `/opt/homebrew/bin/agy`、`/usr/local/bin/agy`、PATH、`~/.local/bin/agy-strict` 的顺序查找。
3. **环境与二次检查**：通过 DSH 的 `undefined` tombstone 显式删除宿主或配置中的 `AGY_REAL_BIN`、`AGY_SCUTIL_BIN`、`AGY_NC_BIN`、`AGY_AWK_BIN` 等覆盖变量，强制注入代理变量；包装器内部还会再次检查代理并探测端口。

### Windows

1. **启动前探测**：只调用系统自带的 `%SystemRoot%\System32\reg.exe` 查询 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` 的 `ProxyEnable` / `ProxyServer`，不接受环境变量注入的代理地址。支持 `host:port` 与 `https=...;http=...;socks=...` 形式（按 HTTPS → HTTP → SOCKS 选择）；仅配置 PAC（`AutoConfigURL`）而关闭显式代理会被拒绝。
2. **真实端口探测**：用 Node 原生 TCP socket 检查所选代理端口；关闭或不可达时在 spawn 之前失败关闭。
3. **原生可执行文件**：自动查找 `%LOCALAPPDATA%\agy\bin\agy.exe` 等常见位置及 PATH 中的 `agy.exe`/`agy.com`，或使用 `wrapperPath` 显式指定的原生二进制。Windows 不接受 `.cmd`/`.bat` 作为 `wrapperPath`：批处理不足以证明代理门禁不可绕过。
4. **代理注入**：子进程获得强制覆盖的六组 HTTP/HTTPS/ALL 代理环境变量与本地 `NO_PROXY`，同时用 tombstone 清除 `AGY_REAL_BIN` 等覆盖值。代理门禁与进程启动都发生在同一个插件进程内，不依赖外部垫片是否可信。

## 配置项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `providerName` | `agy-external` | 在 `ctx.subagents` 上的注册名称 |
| `model` | `""` | 默认模型 ID；留空使用 Antigravity 默认模型 |
| `fallbackModels` | `["gemini-4-hydrogen-high"]` | 有序备用回退模型链 |
| `reasoningEffort` | `auto` | `auto` / `low` / `medium` / `high` / `xhigh` |
| `permissionMode` | `read_only` | 见上方无人值守权限表 |
| `wrapperPath` | `""` | macOS 为严格代理包装脚本；Windows 为真实 `agy.exe`/`agy.com` 的路径；留空自动探测 |
| `extraArgs` | `[]` | 追加给 `agy acp` 的参数 |
| `env` | `{}` | 追加环境变量；代理变量和 `AGY_*` 覆盖变量不能被注入绕过 |
| `stallTimeoutSeconds` | `90` | 首轮等待超时（秒），0 关闭 |
| `turnTimeoutMs` | `0` | 单轮超时（毫秒），0 表示不限 |
| `initializeTimeoutMs` | `30000` | 初始化握手超时（毫秒） |
| `disposeEofGraceMs` | `6000` | stdin EOF 后协作退出宽限（毫秒） |
| `disposeGraceMs` | `3000` | 进程终止宽限（毫秒） |

诊断接口：`/api/agy-subagent/status` 返回运行平台、已解析的代理、代理门禁状态与命令路径。

## 使用

- 自然语言：“调用 `subagent_agy` 完成任务……”。
- 输入框输入 `/subagy <任务描述>`。当前指令只传递文本任务，不转发图片附件。

## 开发与测试

使用 Node.js 测试运行器，不需要安装依赖：

```sh
npm test          # 离线测试：代理门禁（macOS scutil / Windows reg）、tombstone 清洗、权限失败关闭、模型回退与生命周期
npm run test:live # 真机测试：需要可用的系统代理与已登录的 agy；Windows 直接启动真实 agy.exe
npm pack --dry-run
```

Windows 离线测试覆盖：`reg query` 解析、环境覆盖不得绕过代理、拒绝 `.cmd` 伪装、`agy.exe` 自动解析、API/env/生命周期模拟与真实 `.exe` 参数形状。GitHub Actions 的 Ubuntu 发布任务只运行离线测试，不依赖 macOS/Windows CLI。

## 许可

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)

本项目采用 [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)：在 MIT 式宽松条款基础上，明确将 Anthropic, PBC 及其关联方、代表其行事的个人，以及 Claude、Claude Code、ClaudeBot 等由其拥有、运营或控制的爬虫、训练/评估管线和产品列为 Excluded Party，不向其授予访问、复制、索引、训练、评估或使用本作品的任何权利，并保留相应的文本与数据挖掘权利。完整条款以根目录 `LICENSE` 为准；该许可证属于 source-available，并非 OSI 认可的开源许可证。
