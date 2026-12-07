# dsh-direct-chat

[English](./README.md) | 简体中文

一个面向 DeepSeek Harness (`dsh`) 的插件，用于在 DSH Web 端与桌面端中直接连接 **Claude Code**、**Codex** 和 **Antigravity CLI (`agy`)**，提供统一的会话管理、多账号隔离、工作区工具链以及移动端适配界面。

## 核心特性

- **多引擎直连**：在同一个输入框和侧边栏中统一运行与管理 `claude`、`codex`、`agy` 会话，并自动记住上次使用的引擎。
- **跨 Agent 无缝交接**：支持在 **Claude Code**、**Codex**、**Antigravity (`agy`)** 与 **DSH 原生会话**之间任意交接，入口统一位于输入框工具栏（模型选择器旁）与侧边栏会话菜单。交接会在同工作区新建目标会话而不改动原会话，可选用当前源会话自带模型隔离生成交接摘要，并在空白输入框上方提供预览/移除提示条，发送下一条消息时自动附带上下文（原生 DSH 通过 `agent/pre-step` 自动持久注入）。
- **多账号与配置隔离**：支持为每个 CLI 配置多个独立的 OAuth 或环境变量账号，支持会话级账号绑定、默认账号切换及会话内快捷账号管理。
- **Git Worktree 隔离开发**：新建会话时可开启 Worktree 模式并选择基础分支，自动在 `.agents/worktrees/` 下创建独立 Git 工作树。
- **原生历史互通与归档**：支持导入本机终端原生 CLI 历史会话、侧边栏合并多来源工作区，并支持会话归档与恢复。其中 **Codex** 与 **Antigravity (`agy`)** 会同步写入各自的 CLI 原生归档；**Claude Code** 本身无原生归档机制，归档仅在 DSH 本地隐藏（可随时在「设置 → CLI 会话归档」中恢复），不会修改本机 `claude` CLI 历史。
- **状态与用量监控**：实时展示上下文窗口占用、输出吞吐（`tok/s`）、账号配额窗口，并提供跨会话任务小助手（`SessionPet`）。
- **任务小助手（`SessionPet`）**：支持鹈鹕动态状态（休息 / 骑行 / 举旗 / 完成）、PC 端非当前会话悬浮审批气泡、展开即阅的未读完成角标、可选提示音（默认关闭）、原生 `uiSession` 待审批桥接（支持 EVA 等皮肤/音效插件直接感知审批）、PC 端 `小/中/大` 尺寸切换与视口边界裁剪，以及移动端全屏卡片视图。
- **完整工作区右侧栏**：支持可拖拽调宽的右侧分栏，内置文件树浏览、代码/Markdown/PDF/表格/音视频与共享目录别名产物预览、Git Diff 审查批注以及嵌入式终端。
- **增强型输入框**：支持 `/` 斜杠指令、`@` 工作区文件与目录引用（支持逐层进入与面包屑导航）、附件上传及排队/插话发送模式。
- **跨平台与响应式适配**：兼容 Linux、macOS 与 Windows（CLI 包装器解析、PATH 回退、目录 junction 与凭据管理器 OAuth 检测），并针对桌面端与手机浏览器优化交互布局。

## 在直连 CLI 中使用 DSH 模型

新建 **Claude Code、Codex 或 Antigravity CLI (AGY)** 会话时，打开输入框的连接源菜单，选择 **dsh · 提供商**，再用右侧模型菜单选择该提供商下的模型。支持推理等级的模型会在同一菜单中列出可选等级。两轮对话之间可以切换模型，选择随会话保存，工具执行和审批仍由所选 CLI 处理。提供商声明支持图片输入的模型可以接收粘贴或上传的图片，也可以查看 CLI 工具返回的图片。如果会话历史含有图片，请选择支持视觉输入的模型继续。

在「管理连接源」中可按引擎设置默认 DSH 提供商、停用连接源，或按提供商配置路由策略：**自动**（优先走 CLI 原生协议，失败时回退到 DSH 转换）、**直连**（强制原生协议，支持填写自定义 `baseUrl`）或**转换**（强制走 DSH 兼容适配器）；Claude Code 在非转换模式下还支持切换默认 / Bearer 鉴权方式。新会话沿用该提供商保存的模型、推理等级和适用的标题模型。经 DSH 适配器转换的请求会标记「兼容模式」，展开用户消息的「请求路由」可查看实际使用的提供商、模型和错误状态。DeepSeek 官方 API Key 账户可以在用量面板查看余额。

pi-ai 账户优先使用配置或已安装模型目录声明的协议。选择可识别的 API Key 账户和模型后，Direct Chat 自动检查同源的其他协议端点，验证成功后使用直连；未能确认时使用 DSH 转换。对于 `opencode`、`opencode-go` 等多协议网关，会自动从已安装目录按引擎推导原生协议端点并附带 `x-opencode-session` 请求头，若上游模型拒绝原生路由（如返回 403/404）则自动回退到 DSH 兼容转换。

如果服务商使用特殊路径，可在 Direct Chat 的 `nativeEndpoints` 中指定 SDK 基址。不同 HTTPS 域名共用同一凭据时，在该条目中将 `credentialOrigin` 设为原账户的精确源，例如 `https://gateway.example`。自动发现不会向其他域名转发凭据。Messages 基址后会追加 `/v1/messages`，Responses 基址后会追加 `/responses`。AGY 的 `google-generative-ai` 使用 Gemini SDK 基址（包含 API 版本，例如 `https://generativelanguage.googleapis.com/v1beta`）。省略 `models` 表示该协议适用于此路由的所有兼容模型。多条配置匹配同一个模型和协议时，最后一条生效。修改后重载插件。

```yaml
- id: direct-chat
  name: dsh-direct-chat
  config:
    nativeEndpoints:
      - provider: my-gateway
        protocol: anthropic-messages
        baseURL: https://gateway.example/anthropic
        models: [my-model]
      - provider: my-gateway
        protocol: openai-responses
        baseURL: https://gateway.example/openai/v1
        models: [my-model]
```

AGY 的模型菜单可以单独选择同一提供商的标题模型，默认跟随会话模型。只有识别为受支持版本的标题请求才使用该选项。如果标题含有候选模型不支持的图片，会继续使用会话模型。

## 前置条件

- 已安装 [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness)。
- 推荐 DSH 版本为 `0.2.2-rc.5`，与插件的前端构建依赖一致。插件已适配 `0.2.2-rc.1` 的任务列表图标，该版本的完整兼容性仍待验证。可用 `dsh --version` 查看本机版本。
- 本机至少已安装一个支持的 CLI（`claude`、`codex` 或 `agy`）。

## 安装使用（开箱即用）

仓库中已包含预编译的前端产物 `ui/client.js`，克隆后无需重新构建即可直接使用：

1. 将本仓库克隆到你的 DSH 插件目录（或任意本地目录）：
   ```bash
   git clone https://github.com/lizi002/dsh-direct-chat.git direct-chat
   ```
2. 在 DSH 插件配置中引入或链接 `direct-chat` 目录并重启 `dsh`。

## 本地开发

如果修改了 `ui/` 下的前端源码，可重新构建前端产物（需确保 `PATH` 中有 `dsh` 或已安装开发依赖）：

```bash
npm run build:ui
```

运行测试：

```bash
node --test test/*.test.mjs ui/*.test.mjs
```
