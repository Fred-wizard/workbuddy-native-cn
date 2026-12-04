# WorkBuddy Native CN

基于 Magpie 社区 WorkBuddy 插件的独立预览版，提供国内 WorkBuddy 的原生 CLI 生成链路。

生成使用官方 WorkBuddy Code CLI 的 Headless 流。工具由请求方执行，结果按调用 ID 返回到同一个原生会话。
登录、模型目录、额度和现有非生成能力仍由所依赖的社区插件提供。

活动工具回传按原账号、显式客户端会话和待处理调用 ID 校验。DSH 裁剪旧消息或压缩历史后，已经发出的工具调用仍能完成。新工具表和新模型从下一轮生效。
原账号已经接收工具结果并明确报告额度耗尽时，Magpie 可选中的同模型备用账号可以使用已完成的结果继续生成。仍在原账号等待的调用保持原账号归属。重复结果会返回 `tool_result_already_consumed`。


关闭或取消在准备阶段发生时，会终止本地准备并结束当前响应。已经返回的工具调用继续按原账号、原会话和调用 ID 核对。访问令牌更新后，下一普通轮通过新的运行进程恢复原生会话。工具结果提交后遇到认证失败的原生恢复仍需核对该轮结果。

## 原生恢复

OAuth 账号的显式客户端会话使用 CLI 原生会话存档，并分别记录最后完成轮、进行中轮和已确认的工具回执。重连时只有历史边界吻合的完成轮可自动恢复。提交或工具执行结果未确认时返回 `native_turn_outcome_unknown`，需要核对该轮状态。
官方 CLI 明确返回终止错误，且该轮从未派发工具或接收工具回执时，桥记录失败终态，下一轮可重新建立原生会话。若完成检查点已经写入且操作 ID、原生会话 ID 与残留标记相同，桥恢复该检查点。网络断开或工具结果未确认的轮次仍保留 `native_turn_outcome_unknown`，不会自动重放工具。

CLI 会话存档包含任务内容，请按账号和区服保留和清理。索引只保存会话标识、历史指纹、用量和调用回执。磁盘状态位于 `XDG_STATE_HOME/magpie/workbuddy-native`，默认使用用户的 `.local/state`。
逐轮用量读取官方 `usage_update` 快照，按轮次处理，并在工具续轮中只报告新产生的用量。

## 使用与验收

依赖 Node.js 22、Magpie 和国内 WorkBuddy 凭证。已用 Magpie 保存的 OAuth 凭证验收。
运行 `npm install` 后，用 `magpie plugin add <仓库绝对路径>` 加载本地插件。每个 Magpie 环境只启用一个提供 `workbuddy` 的插件。
支持 Chat Completions 和 Messages 的文本、流式思考、常规工具调用和工具续轮。传入的系统提示词由官方 CLI 的 `--system-prompt-file` 读取。
强制工具选择和结构化输出会返回明确错误。桌面登录代理、API Key 登录和部分高级模型参数还待逐项验收。

## 渠道拒绝与模型兼容性

0.1.13 将官方 CLI 明确返回的上游 `11128` 请求拒绝保留为 HTTP 400，并返回 `upstream_code: 11128` 和 `retryable: false`。只有明确包含 `Illegal API invocation from an unapproved channel` 的错误使用 `upstream_channel_rejected`；其他原因使用 `upstream_request_rejected` 并保留简短的实际原因，原因缺失时明确说明未知。流式错误保留数字 `status`、`status_code`，并以实际状态（例如 `HTTP 400:`）开头，兼容仅保留消息的消费者。原样重试同一请求不能解决明确拒绝。其他终态错误不会被陈旧 stderr 中的拒绝消息覆盖。

`11128` 表示供应商拒绝当前请求的调用渠道或形式，不能据此判断账号被封禁。官方 CLI 入口也不保证全部模型与任意客户端提示词均兼容。对官方 CLI 2.188.1 的同账号 MiniMax-M4 对照中，默认原生系统提示词生成成功；保留原样 DSH 系统提示词时，替换和官方 append 模式都被拒绝。因此当前修复只纠正错误分类，原样 DSH 提示词下的 MiniMax-M4 生成仍不兼容。

插件保留现有提示词组装和完整调用方文本，不通过提示词过滤、标识隐藏或请求头伪装绕过供应商策略。需要供应商支持该请求形式后，再进行真实生成验收。

## 本地验证

运行 `npm test`。官方 CLI 默认从固定的 npm 依赖加载。
开发时可以用 MAGPIE_WORKBUDDY_CLI_JS 指定已安装的官方 CLI JavaScript 入口，用 MAGPIE_WORKBUDDY_NODE 指定 Node.js 可执行文件。

## 上游更新

运行 `npm run upstream` 检查社区插件源码、发布版本和官方 CLI 版本。
设置 `WORKBUDDY_DSH_EXECUTABLE` 为可信 DSH 启动器的绝对路径后，运行 `npm run upstream -- --dsh`。检测到更新时，脚本在隔离 Git worktree 里启动 DSH Headless，生成待审改动和事件日志。

## 来源

模型外层适配来自 [Magpie 社区 WorkBuddy 插件](https://github.com/magpie-community/plugins/tree/main/packages/workbuddy)。官方 CLI 行为参见 [WorkBuddy Headless 文档](https://www.workbuddy.ai/docs/cli/headless)。

请遵循 WorkBuddy 对账号、地区和套餐权益的说明。

## DSH 会话标识

DSH 通过 [会话请求头插件](integrations/dsh-magpie-session.mjs) 向本机 3425 端口的 Magpie 传递稳定聊天 ID。普通对话与工具回传使用原始 ID，新聊天独立；压缩请求使用独立的 `dsh-compaction:` 前缀，避免占用主会话的活动工具轮。只需在 DSH 安装一次，同样适用于 Qoder。

将实际插件的绝对文件 URL 加到 DSH profile 的 `cordis.patch.yml`：

```yaml
- insert:
    - id: magpie-session-identity
      name: file:///your-checkout/integrations/dsh-magpie-session.mjs
```

该钩子使用 `llm-pi-ai/request-headers`，不改动模型选择、工具权限或默认供应商。只适用于支持该钩子的 DSH 版本。

导入已完成的历史工具结果时，历史上下文回执与本轮实际工具回传分别记录。官方明确失败且本轮没有新工具动作时，不会把历史回执锁成活动工具。导入历史中的图片保留为独立原生图片块，文字记录附件对应的消息位置，避免把 base64 当作正文消耗上下文。

会话状态、独立回执、恢复接口及迁移边界见 [会话生命周期](docs/session-lifecycle.md)。`npm run recovery -- --help` 查看只读核对和条件恢复命令，`npm run verify:scenarios -- --output <私有目录>` 运行可重放组合故障验收。
