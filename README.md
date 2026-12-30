# OpenCode 配置

个人使用的 OpenCode 配置仓库，提供一套运行配置、全局规则、技能和插件。适用于本人信任的开发环境。

## 安装

需要 Bash、Git 和常用文件工具。没有 OpenCode 2 CLI 时，安装脚本会用 `curl` 下载安装，需要网络访问。Linux `x86_64` 且具备 `AVX2` 指令集的环境还会额外使用 `curl`、`jq`、`tar`、`sha1sum`、`sha256sum`、`getconf` 从 npm registry（可用 `ZVEC_GREP_NPM_REGISTRY` 覆盖）安装并更新 [`zvec-grep`](https://github.com/zvec-ai/zvec-grep)（`zg`）。安装前检查[配置模板](templates/opencode.json)中的服务地址与凭据。

运行[安装脚本](install.sh)会统一向 OpenCode 配置目录安装配置、全局规则、技能、插件和模型专用约束；其中用户级 `AGENTS.md` 由通用规则与容器/宿主机环境片段自动拼接而成（可用 `--env container|host` 或 `OPENCODE_INSTALL_ENV` 显式覆盖）：

- `zvec-grep`：仅在检测到 Linux `x86_64` 且 `/proc/cpuinfo` 含 `avx2` 标志时，拉取最新版 `@zvec/zvec-grep-linux-x64-gnu` 安装至 `~/.zvec-grep/dist/<version>/`（链接到 `~/.local/bin/zg`），并在生成的 `opencode.json` 中注册本地 MCP 服务 `zvec_grep`（默认 `agent` 工具集、`codemode: true`）。重跑 `./install.sh` 会自动检查并升级至 `latest`（升级前停止旧 daemon 并清理旧版本目录；若 OpenCode 正在运行，需执行 `/mcps` 或 `/reload` 重连）；已有可用版本时若无法访问 registry，则输出警告并保留已安装版本继续同步其余配置。无 `AVX2` 或非 `x86_64` 环境跳过 `zvec-grep` 安装且不在 `opencode.json` 中写入该 MCP 服务。

安装会覆盖同名文件，用[配置模板](templates/opencode.json)覆盖 `opencode.json`（满足 `AVX2` 条件时合并 `mcp.servers.zvec_grep`），将全局 Git 身份设为脚本中的个人配置，并向 `~/.gitignore_global` 和 `~/.gitignore_template` 追加 `.opencode`、`.codex` 和 `.zvec-grep`。不读取 `core.excludesFile`；已有条目不会重复添加。执行前请核对设置并备份需要保留的内容。

```bash
./install.sh
# 或显式指定规则环境片段：
./install.sh --env host
```

默认安装到 `~/.config/opencode/`；若设置了 `XDG_CONFIG_HOME`，则安装到 `$XDG_CONFIG_HOME/opencode/`。

## 内容

- [配置模板](templates/opencode.json)：模型服务、同步会话压缩、工具输出上限（32 KiB）与子代理默认模型配置。
- [全局规则](AGENTS.global.md) + [容器环境片段](AGENTS.container.md) / [宿主机环境片段](AGENTS.host.md)：安装时按当前环境（或 `--env` / `OPENCODE_INSTALL_ENV`）拼接为用户级 `AGENTS.md`，约定通用协作、工程行为与运行环境权限边界。
- [技能](skills/)：按任务选用的能力包，用法见各目录的 `SKILL.md`；例如 [Git 操作](skills/git/SKILL.md)、[技术写作](skills/write-docs/SKILL.md)和[独立事故审查](skills/review-incident/SKILL.md)。
- [模型专用约束](models-md/)：由 [`config.yaml`](models-md/config.yaml) 显式映射模型模式与提示词文件；安装器原样复制目录到配置目录，不作为技能注册。
- [cap-context 插件](plugins/cap-context.ts)：限制部分模型的上下文与输入上限。
- [orchestrator 插件](plugins/orchestrator/)：按会话手动开启或关闭指挥者模式；所有模型的新会话默认关闭，在 TUI 中通过 `/orchestrator`（支持 `on`、`off`、`status`）或命令面板「切换指挥者模式」控制。开启后仅向当前主会话注入指挥者提示词、为 `subagent` 增加 `timeoutSec` 软超时参数（仅作用于 `general` 子代理，默认且最低 300 秒、上限 3600 秒，到点向指挥者推送含最近工具入参摘要与思考/输出摘录的进度快照，供审查思路与方向而不向子代理发消息或自动中止；`explore` 不设超时），并暴露受父子会话归属校验保护的 `orchestrator_interrupt` 工具用于中止卡死或跑偏的子会话；不向未开启会话或 `subagent` 子会话暴露这些扩展。
- [deepseek-fallback 插件](plugins/deepseek-fallback/)：当会话请求 `opencode/deepseek-v4.1-flash-free` 返回免费额度不足或限流（如 `provider.free-limit`、`QuotaExceeded`、`RateLimit`、HTTP `402`/`429`）时，在当前请求的重试阶段原位切换到 `openrouter/deepseek/deepseek-v4.1-flash-1214`，并在 TUI 弹出携带上游错误信息与重置时间提示的 Toast；不影响其他模型、辅助摘要请求或普通 5xx 重试。
- [compaction-prompt 插件](plugins/compaction-prompt/)：通过 `http.request` 钩子仅在 `kind === "compaction"` 请求中按首次压缩与更新压缩分别替换 OpenCode 内置压缩提示词，保留已核实证据、修改与验证记录及已排除路径，同时兼容 OpenCode 的二级标题校验并跳过模板重试 `NUDGE`；提示词正文拆分为 [`first.md`](plugins/compaction-prompt/first.md)、[`update.md`](plugins/compaction-prompt/update.md) 与 [`shared.md`](plugins/compaction-prompt/shared.md)，每次压缩按需读取，方便直接调整。
- [models-md 插件](plugins/models-md.ts)：零外部依赖的本地 V2 服务端插件，仅在主循环模型请求前按 `models-md/config.yaml` 中的 `*` 模式映射并注入 Markdown 正文；默认映射 `gpt-6`、`claude-fable-5-2`、`claude-opus-5-5` 及其连字符后缀变体，`gpt-6.1-sol` 不匹配。插件每次请求重新读取映射和命中文件，修改后无需重启 OpenCode；这些约束不能通过技能工具显式调用。
- [credentials 插件](plugins/credentials.ts)：读取 `$XDG_CONFIG_HOME/opencode/credentials.yaml`（默认 `~/.config/opencode/credentials.yaml`）中的 `- { value, placeholder }` YAML 列表作为统一凭据源（可用 `#` 注释标注条目用途，无需维护唯一键名）；在用户输入入库前（`prompt` 钩子）及工具输出/错误（`execute.after`）中将 `value → placeholder` 脱敏，在工具入参（`execute.before`）及会话 HTTP 请求头/URL 查询参数、WebSocket 握手中将 `placeholder → value` 还原（不改写请求体）；不存在 `credentials.yaml` 时保持占位符透传（兼容沙箱代理）。
- [user-sanity 插件](plugins/user-sanity/)：通过 OpenRouter Decisions API（`typesafe/jev-1.14`）在主会话每条新用户消息上结合最近 3 轮对话窗口与用户画像（[`profile.md`](plugins/user-sanity/profile.md)，安装至 `$XDG_CONFIG_HOME/opencode/user-sanity/profile.md` 并热加载）评估连续理智分（0–4）、主情绪与 `correcting`/`doubtful`/`sarcastic` 概率；静态 `<user-sanity-info>`（仅说明字段与量表含义，不含阈值或行为建议）与 `<user-profile>` 放于 `event.system`，动态 `<user-sanity>` 按用户消息键持久化并在对应 `user` 消息上原样重放注入（使 `system` 与历史 `user` 消息前缀跨轮逐字节一致，避免每轮改写 system prefix 破坏前缀缓存），同时通过 RPC 同步到 TUI 右侧 `sidebar.content` 实时显示；支持从 `OPENROUTER_API_KEY` 或 `credentials.yaml`（匹配 `placeholder: "sbx-cs-openrouter"`）读取密钥，均缺失或接口异常时静默跳过，不作用于子代理会话。
- [备份脚本](backup.sh)：备份和恢复 OpenCode 用户数据与状态，用于容器间迁移。

## 备份与迁移

在容器之间迁移 OpenCode 会话数据时，直接打包 `XDG_DATA_HOME/opencode`（默认 `~/.local/share/opencode`）和 `XDG_STATE_HOME/opencode`（默认 `~/.local/state/opencode`）：

```bash
# 源容器
./backup.sh backup /path/to/opencode-backup.tar.gz

# 复制到目标容器
./backup.sh restore /path/to/opencode-backup.tar.gz
```

脚本会在备份和恢复前自动停止 OpenCode 服务。归档包含数据目录中的会话数据库、凭据、shell 快照和工具输出，以及状态目录中的模型选择、提示历史和终端状态等；配置和技能由 `install.sh` 单独安装。归档含敏感数据，请妥善保管。

## 维护

维护约定见仓库级 [AGENTS.md](AGENTS.md)，全局规则的设计依据见[规则设计依据](docs/agent-rule-rationale.md)，配置模板、插件、MCP 与安装的设计依据见[配置与插件设计依据](docs/opencode-config-rationale.md)。

验证入口：安装行为用 `./scripts/verify-opencode-install.sh`（需要 Linux、bubblewrap、免密码 `sudo`、`jq`、`python3`、`curl`、`tar`、`sha1sum`、`sha256sum`，使用隔离 HOME、不可写目录权限校验、模拟 `/proc/cpuinfo` 与本地 mock npm registry 覆盖无 AVX2 跳过及 AVX2 安装/升级/告警保留/校验失败路径），事故取证脚本用 `./scripts/verify-incident-export.sh`。这些检查不验证实际模型、真实 `zg` 二进制在 AVX2 硬件上的运行或 API 服务的可用性。

模型规则注入用 `bun test scripts/verify-model-instructions.test.ts`（需要 Bun 和 OpenCode V2）。它离线验证配置解析、通配符、顺序、路径安全与 fail-close，并使用隔离 HOME、安装器和本地 provider 替身捕获真实 OpenCode 请求；不访问 npm registry，也不调用真实模型。运行条件、差异快照、原始请求与测试结果保存在 `.opencode/runs/models-md.*/`。

指挥者模式插件用 `bun test scripts/verify-orchestrator-plugin.test.ts`（需要 Bun 和 OpenCode V2）。它启动隔离的 OpenCode 服务端与本地模型替身，检验新会话默认关闭、按会话手动开关、跨会话隔离、`subagent` 子会话不继承、TUI 命令交互，以及 `general` 软超时唤醒、`explore` 不触发超时与 `orchestrator_interrupt` 归属隔离和中止行为；输出保存在 `.opencode/runs/orchestrator.*/`，不调用真实模型或外部包源。

DeepSeek 免费额度回退插件用 `bun test scripts/verify-deepseek-fallback.test.ts`（需要 Bun 和 OpenCode V2）。它在隔离服务端与本地模型替身下验证主会话与后台 `subagent` 的额度/限流原位切换、其他模型与非额度错误的隔离边界及 TUI Toast 通知；输出保存在 `.opencode/runs/deepseek-fallback.*/`，不调用真实模型或外部包源。

压缩提示词插件用 `bun test scripts/verify-compaction-prompt.test.ts`（需要 Bun 和 OpenCode V2）。它包含多协议载荷纯函数单测，并在隔离服务端与本地模型替身下验证 `compaction.background` / `tool_output.max_bytes` 配置、首次压缩与二次更新压缩提示词替换、`NUDGE` 重试保护及非压缩请求隔离；输出保存在 `.opencode/runs/compaction-prompt.*/`，不调用真实模型或外部包源。

用户理智度仪表插件用 `bun test scripts/verify-user-sanity.test.ts`（需要 Bun 和 OpenCode V2）。它包含滑动窗口提取、用户画像 mtime 热加载、Jev 响应解析、纯遥测 XML 与侧边栏格式化单测，并在隔离服务端与本地模型/Jev 替身下验证 OpenRouter Jev 评估、同回合工具循环与 `<background-result>` 去重、多轮轨迹累积、子代理隔离、Jev 故障静默降级及 TUI `sidebar.content` RPC 事件接入；输出保存在 `.opencode/runs/user-sanity.*/`，不调用真实模型或外部包源。

凭据代换插件用 `bun test scripts/verify-credentials.test.ts`（需要 Bun 和 OpenCode V2）。它验证 YAML 列表解析、用户输入 `prompt` 脱敏及 mention 偏移调整、HTTP 请求头/URL 查询参数与 WebSocket 握手代换（不改写请求体），并在无 `OPENROUTER_API_KEY` 环境变量的隔离 `opencode serve` 下验证由单一 `credentials.yaml` 同时完成用户消息入库前脱敏、VTI/OpenRouter 请求鉴权、工具输出脱敏、`sbx-cs-*` 占位符隔离及 `user-sanity` Jev 鉴权；输出保存在 `.opencode/runs/credentials.*/`，不调用真实模型或外部包源。
