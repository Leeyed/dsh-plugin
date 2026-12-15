# Direct Chat 引擎插件

在现有的 Direct Chat Cordis 条目里添加 `config.engineModules`，然后重新载入该配置。每个条目指向 DSH 服务端可读取的本地 ESM 文件，支持绝对路径和 `file:` URL。引擎列表会使用模块声明的名称。

```yaml
- insert:
    - id: direct-chat
      name: dsh-direct-chat
      config:
        engineModules:
          - /path/to/echo-engine.mjs
```

默认启用 `agy`、`codex` 和 `claude`。可以在同一配置中用 `engines` 指定所需的内置引擎，或传入 `engines: []` 只加载自定义引擎。

只加载可信模块。`engineModules` 在插件进程内执行，并非沙箱。授权只控制插件通过标准接口提供的 DSH 访问，不限制模块本身的进程权限。请保护模块路径及其依赖，避免被其他用户替换。

## 最小模块

可运行的 [TypeScript Echo 示例](../examples/echo-engine.mts) 只通过 `import type` 使用 `dsh-direct-chat/engine-types`。这个入口只提供编译期类型，不需要继承基类，生成的 JS 不依赖插件内部模块。插件目前通过本地安装分发，不要求从 npm 公共仓库安装。

在独立的引擎项目里安装本地 Direct Chat 包，把示例放在项目根目录，编译并将开头的 `engineModules` 路径指向生成的 `dist/echo-engine.mjs`：

```bash
npm install --save-dev /absolute/path/to/direct-chat typescript@6.0.3 @types/node@22.20.0
npx tsc echo-engine.mts --strict --module NodeNext --target ES2022 --types node --outDir dist
```

| 层级 | 必需 | 按能力实现 |
| --- | --- | --- |
| `EngineDefinition` | `id`、`label`、`start(context)` | 原生历史、分支、归档、删除、重命名、额度和终端续聊等 |
| `EngineSession` | `id`、`options`、`prompt`、`configure`、`cancel`、`close` | 媒体、插话、上下文详情；发出权限请求时必须实现 `approve` |

没有设置项时，`options` 和 `configure()` 都返回空数组。`prompt` 在本轮结束时才返回；实际回复文本通过 `emit('update', …)` 发送，不是 `prompt` 的返回值。`signal` 表示插件正在关闭，用户单独停止一轮走 `cancel()`。`resumeId` 存在时应继续同一原生会话，不能悄悄新建。完整的公共事件及参数类型见[声明文件](types.d.mts)，内置引擎的专用连接协议不属于这个契约。

模块可以用具名的 `engine` 导出或默认导出。引擎 ID 在配置内唯一，使用小写字母开头，并由小写字母、数字、连字符和下划线组成。

`native` 是 DSH 宿主会话的保留 ID。第三方引擎不需要实现 DSH 接口或额外的消息投递钩子：Direct Chat 校验用户选中的正文和目标状态，接收端仍通过标准 `prompt(text, attachments)` 处理普通文本。发送不自动回传，不覆盖目标模型或权限。

**连接源与聊天能力是两件事。** 普通模块使用自身的 CLI 凭据。`dsh:` 前缀保留给插件从 DSH 目录发现的来源，不能通过 `configProfiles` 注册。终端续聊是另一项独立能力。

### 可选：使用 DSH 连接源

模块导出的 `EngineDefinition` 声明 `id: 'my-agent'` 和 `dshProtocol: 'anthropic-messages'`。管理员在 `config` 下用对象替换对应的路径条目，不要重复注册：

```yaml
engineModules:
  - path: /path/to/my-agent.mjs
    dsh:
      engineId: my-agent
      protocol: anthropic-messages
```

仅当这个文件导出的 ID 和协议均匹配时才提供 DSH 连接源。字符串路径、动态 `register()`、同名内置 ID、私有钩子均不能代替授权。撤销时改回字符串路径并重载插件；原 DSH 会话仍可查看，不会自动切换到 CLI 凭据。

用户选中 DSH 来源时，`start` 和 `fork` 收到 `context.dsh`。`baseUrl` 是本机回环服务根地址，`token` 仅对本会话及授权协议有效，关闭或启动失败即撤销。不要转发到其他主机、写入日志、会话记录或持久配置。插件不下发上游密钥。

| `protocol` | 相对 `baseUrl` 的请求路径 | 本地鉴权 |
| --- | --- | --- |
| `anthropic-messages` | `/v1/messages` | `x-api-key: <token>` |
| `openai-responses` | `/v1/responses` | `Authorization: Bearer <token>` |
| `google-generative-ai` | `/v1beta/models/<model>:generateContent` 或 `:streamGenerateContent` | `x-goog-api-key: <token>` |

从 `dsh.controls.model` 和 `models` 读取当前模型与可选项。提供模型选择器的适配器在 `configure` 中调用 `await dsh.controls.setModel(value)` 并更新选项。网关按会话实际选择的模型路由，不能用请求体覆盖。未选择 DSH 时 `context.dsh` 不存在。

## 接入 CLI

已有会话默认不允许跨未知引擎的连接源续聊。如果引擎能保证某些环境变量只选择凭据、不改变可访问的原生历史，可声明 `sharedHistoryEnv: ['MY_AGENT_TOKEN']`。这样默认来源和仅覆盖所列变量的 `env` 来源即可复用标准切换流程，无需实现切换方法。不要声明可能改变租户历史可见性、会话目录或后端的变量。插件仍会核对 `resumeId`，遇到未声明的变量、历史目录覆盖或不能确认的旧来源会拒绝切换。

`start` 接收工作目录 `cwd`、原生会话 ID `resumeId`、事件函数 `emit` 和关闭信号 `signal`。返回的适配器通过 `prompt(text, attachments)` 处理一轮请求，`configure(id, value)` 返回更新后的选项，`cancel()` 和 `close()` 分别取消当前轮和释放会话。支持图片或音频时，在 `capabilities` 中声明相应的 `image` 或 `audio` 字段。

引擎可用 `capabilities.imageMimeTypes` 指定当前模型支持的图片格式。通过 `available_commands_update` 发布 `availableCommands: [{ name, description, input?: { hint } }]`，网页在加号和斜杠选择器中显示这些命令。选择原生命令会填入草稿，发送时由适配器映射到该 CLI 的执行方式。

`/btw` 是保留的旁问入口，不通过普通命令列表接入。仅当引擎支持独立旁问时，在引擎定义上声明 `capabilities.sideQuestion: true`，并在 `start()` 返回的会话上实现 `sideQuestion(question, signal): Promise<string>`。允许与主轮并行，只返回答案，不发主轮事件、不改变主历史，不创建持久会话。中止信号只取消这次旁问；无法保证隔离时应拒绝请求。

| 事件 | 数据 |
| --- | --- |
| `update` | `{ update }`，其中 `update.sessionUpdate` 使用 ACP 更新格式 |
| `permission` | `{ toolCall, options }`。需要交互审批的模块使用 `satisfies PermissionEngineDefinition` 代替 `EngineDefinition`，这样编译器会要求适配器实现 `approve(toolCallId, optionId)` |
| `agent` | `{ id, name, status, detail?, startedAt? }`，使用 CLI 提供的代理标识和状态。`startedAt` 是本次运行开始的 Unix 毫秒数，不是会话创建时间 |
| `agentIndexChanged` | `{}`，已知创建了子代理但还拿不到 ID 时通知插件合并刷新本引擎的历史索引。无需在每个进度事件中重复发送 |
| `usage` | `{ inputTokens?, outputTokens?, cacheReadTokens?, cacheWriteTokens?, reasoningTokens?, contextUsed?, contextSize? }`，使用本轮计数 |

可选的 `history.list({ home, directory })` 返回终端会话列表。每项需要 `remoteId` 和绝对路径 `cwd`，可以提供 `title`、以毫秒表示的 `createdAt` 和 `updatedAt`、`status` 以及同引擎父会话的 `nativeParent`。列表项中用于读取本机记录的信息会传给 `history.messages(entry)`。此方法返回按顺序排列的 `{ role, text }` 消息。可选的 `history.metrics(entry)` 在打开对应会话时读取最近已完成轮次的用量，返回 `{ inputTokens?, outputTokens?, cacheReadTokens?, cacheWriteTokens?, reasoningTokens?, contextUsed?, contextSize?, turnMs?, tps? }`。上下文取最近一次窗口快照，和整轮累计 Token 分开。推理 Token 是输出的子集。无法核实的字段省略。

子代理可在索引项或 `history.childActivity(entry)` 中提供 `{ status, startedAt? }`。仅在有当前任务证据时提供开始时间。实时 `agent` 从非运行态进入运行态时，若没有时间戳，插件从收到事件时计时。

可选的 `steer(text, attachments, acknowledge, signal)` 只向当前轮插话。收到明确回显时可调用 `acknowledge()`，返回的 Promise 应在协议确认后结束。`signal` 中止只释放此次确认等待，不中断下一轮。

- 会话的 `steeringConfirmation` 默认为 `'immediate'`，HTTP 请求等待确认。若协议可能到主轮结束才确认，声明 `'deferred'`，插件在派发后先返回，等待期间显示待确认状态并允许继续排队。两种模式都不允许同时插话两次。
- 仅在明确未接收时抛出 `status: 409`，单条消息仍按原队列顺序投递。结果不明时抛出 `code: 'steering_unconfirmed'`。超时、网关故障及其他非明确拒绝也按结果不明处理：保留并暂停相关队列，等用户核对后再恢复。主轮结束后最多再等 12 秒，适配器可提前结束等待。

无法经 CLI 继续的历史条目可以返回 `resumable: false`。需要 CLI 回放历史的引擎可声明 `replayHistory: true`，并在支持回放的 `start` 中处理宿主传入的同名选项。回放成功后发送 `emit('history', { messages })`。当引擎能恢复已保存的空会话时，可以声明 `resumeEmpty: true`。

支持原生归档的引擎可导出 `async setArchived({ remoteId, cwd, archived, signal })`。传入 `true` 归档、`false` 恢复；只有原生操作完成或会话已经处于目标状态时才返回。引擎应在 `history.list` 的会话记录中返回布尔值 `archived`，包含已归档的会话，供网页读取 CLI 的最新状态。对于本身无原生归档机制的 CLI，引擎可声明 `localArchive: true` 启用仅限 DSH 本地隐藏的插件侧归档（界面会明确提示不影响本机 CLI 历史）；两者均未声明的引擎在网页中禁用归档。

支持原生单条永久删除的引擎可导出 `async deleteSession({ remoteId, cwd, signal, env })`。CLI 能力随版本变化时可同时导出 `async supportsDelete()`。探测不接收账号环境，返回 `false` 或抛错只禁用该引擎的删除操作。实际删除时须按传入的环境验证目标和能力。网页只对主会话提供确认按钮，宿主要求请求带上用户确认的会话 ID。

删除失败时请给错误附上 `status`。仅原生会话明确不存在时用 `404`，不能确认索引可读或有活跃写入者时用 `409`。其他 HTTP 错误和带 `code` 的系统错误保留网页记录。对 `404` 或无状态、无错误码的旧适配器错误，插件仍需重新查询原生历史，确认记录缺失后才清理本地副本；索引不可用时 `history.list` 应抛错，不要返回空列表。

引擎可实现 `rename({ remoteId, cwd, title, signal })` 写入自身会话标题。成功后网页清除该会话以前的显示名覆盖。账户额度通过 `accountUsage({ cwd, signal })` 提供，返回 `{ status, limits: [{ label, poolId?, poolLabel?, windowLabel?, usedPercent?, resetsAt? }] }`。同一额度池的窗口使用相同的 `poolId` 和 `poolLabel`，各自通过 `windowLabel` 标明周期。重置时间使用 Unix 毫秒。适配器可实现只读 `context()` 返回当前窗口的 `{ used?, size?, categories: [{ name, tokens }] }`，用于上下文详情。

## 一次性登录终端（可选）

引擎可声明 `loginSpec: { mode: 'terminal', bin: 'example', args: ['auth', 'login'] }`，并实现 `authStatus({ signal, env })` 验证登录。命令和参数来自引擎，网页不能指定程序。登录终端不走浏览器授权链接或 `needsCode` 表单，不支持重连。默认登录方式仍为 `browser`。支持登录不自动授予隔离账号能力，后者还需要引擎的凭据目录支持。

## 在终端继续同一会话（可选）

打开工作区终端不需要引擎支持。要让已纳入原生历史索引的会话提供「复制续聊命令」，在 `engine` 上实现同步、无副作用的 `terminalResumeArgs`，返回可执行文件名及参数，不要返回 shell 脚本。下面示例只支持默认账号和原生历史，使用本引擎自己的 ID 格式：

```ts
import type { TerminalResumeArgs } from 'dsh-direct-chat/engine-types'

const terminalResumeArgs: TerminalResumeArgs = ({ remoteId, profileId, historyProfileId }) => {
  if (profileId !== 'default' || historyProfileId !== 'default' || !/^thread-[a-z0-9]+$/.test(remoteId)) return
  return ['my-agent', 'resume', remoteId]
}
```

终端沿用用户自己的凭据。不能在该工作区复现原连接或历史时返回 `undefined`。上下文只提供 ID、`modelProvider` 和 `hasLaunchOverrides(profileId)` 判断函数，不提供凭据。核心负责过滤占用、归档和依赖插件配置的会话，并将参数格式化为可复制文本；不支持安全表示的参数不会显示命令。未实现此接口不影响聊天或打开终端。
