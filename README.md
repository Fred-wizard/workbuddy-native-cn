# WorkBuddy Native CN

基于 Magpie 社区 WorkBuddy 插件的独立预览版，提供国内 WorkBuddy 的原生 CLI 生成链路。

生成使用官方 WorkBuddy Code CLI 的 Headless 流。工具由请求方执行，结果按调用 ID 返回到同一个原生会话。
登录、模型目录、额度和现有非生成能力仍由所依赖的社区插件提供。

## 使用与验收

依赖 Node.js 22、Magpie 和国内 WorkBuddy 凭证。已用 Magpie 保存的 OAuth 凭证验收。
运行 `npm install` 后，用 `magpie plugin add <仓库绝对路径>` 加载本地插件。每个 Magpie 环境只启用一个提供 `workbuddy` 的插件。
支持 Chat Completions 和 Messages 的文本、流式思考、常规工具调用和工具续轮。传入的系统提示词由官方 CLI 的 `--system-prompt-file` 读取。
强制工具选择和结构化输出会返回明确错误。桌面登录代理、API Key 登录和部分高级模型参数还待逐项验收。

## 本地验证

运行 `npm test`。官方 CLI 默认从固定的 npm 依赖加载。
开发时可以用 MAGPIE_WORKBUDDY_CLI_JS 指定已安装的官方 CLI JavaScript 入口，用 MAGPIE_WORKBUDDY_NODE 指定 Node.js 可执行文件。

## 上游更新

运行 `npm run upstream` 检查社区插件源码、发布版本和官方 CLI 版本。
设置 `WORKBUDDY_DSH_EXECUTABLE` 为可信 DSH 启动器的绝对路径后，运行 `npm run upstream -- --dsh`。检测到更新时，脚本在隔离 Git worktree 里启动 DSH Headless，生成待审改动和事件日志。

## 来源

模型外层适配来自 [Magpie 社区 WorkBuddy 插件](https://github.com/magpie-community/plugins/tree/main/packages/workbuddy)。官方 CLI 行为参见 [WorkBuddy Headless 文档](https://www.workbuddy.ai/docs/cli/headless)。

请遵循 WorkBuddy 对账号、地区和套餐权益的说明。
