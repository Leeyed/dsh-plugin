# Windows 试装 Direct Chat

本次只测 **Direct Chat `0.2.0-pre.2` + DSH `0.2.2-rc.5`** 的 Web 配置。见[逐版兼容表](compatibility.zh-CN.md)。不要用 WSL 代替 Windows 原生测试，也不要把 Web 试装当成桌面版安装。

## 先隔离数据

建议用单独的 Windows 测试用户或沙盒、测试账号和无敏感数据的仓库。**`DSH_HOME` 只隔离 DSH 和插件数据，不隔离原生 CLI 的配置、历史、凭据管理器或实际工作区。** 同一原生会话不要让插件和外部 CLI 同时写入。

首次启动可能把旧插件会话迁至 `direct-chat/sessions.sqlite`，重开逐条校验后移除对应旧 JSON。不要拿日常目录试装，不要让新旧版共用目录或用旧版打开新库。确需做迁移演练时先结束所有任务，关闭相关进程，离线备份完整数据并保留权限，只在副本上演练。旧隔离账号历史的自动合并仅限 Linux。

## 安装与重启

在 `.tgz` 所在目录打开**新的 PowerShell 窗口**，先核对哈希与分发方提供的 SHA-256。需要可执行的 `dsh`、`pnpm` 和至少一个引擎。找不到命令时先用 `Get-Command dsh,pnpm,codex,claude,agy -All` 检查实际路径，只需安装要测的引擎。

```powershell
$pkg = (Resolve-Path -LiteralPath '.\dsh-direct-chat-0.2.0-pre.2.tgz' -ErrorAction Stop).Path
Get-FileHash -Algorithm SHA256 -LiteralPath $pkg
```

```powershell
$env:DSH_HOME = Join-Path $env:LOCALAPPDATA ('DSH-DirectChat-Preview-' + [guid]::NewGuid().ToString('N'))
Write-Host $env:DSH_HOME
if ((dsh --version) -ne '0.2.2-rc.5') { throw 'Expected DSH 0.2.2-rc.5' }
pnpm --version
if ($LASTEXITCODE -ne 0) { throw 'Check pnpm' }
dsh plugin --profile web add $pkg
if ($LASTEXITCODE -ne 0) { throw 'Plugin installation failed' }
$file = Join-Path $env:DSH_HOME 'profiles\web\node_modules\dsh-direct-chat\package.json'
$plugin = Get-Content -Raw -LiteralPath $file -ErrorAction Stop | ConvertFrom-Json
if ($plugin.version -ne '0.2.0-pre.2' -or $plugin.engines.dsh -ne '0.2.2-rc.5') { throw 'Unexpected package' }
dsh web --host 127.0.0.1 --port 0
```

无需解压或克隆仓库。安装会注册 Web 插件包，默认包含 Direct Chat 和任务小助手。在新开的页面检查设置与侧栏。保留 `.tgz` 的原路径与测试目录。重启测试时用 `Ctrl+C` 停服，在**同一窗口只重跑最后一行**，不要重新生成 `DSH_HOME`。重新加载页面，避免旧网页与新服务混用。

## 实机检查

1. **命令和路径**：先用普通权限、同一 NTFS 卷的本地路径。测试中文、空格、盘符大小写，检查 `.exe` 和 `.cmd`/`.bat` 包装器能否正确启动，工作区不重复。桌面进程与终端的 PATH 可能不同。
2. **会话**：每个已装引擎各发一轮，检查首条响应、图片与文件、排队、停止、切换、重启后继续。核对工作目录、账号和历史不串用，记录发送到输入框恢复的耗时。
3. **账号与链接**：Windows 目录使用 junction；文件符号链接失败时可能回退到硬链接，硬链接不能跨卷。先避开网络盘和同步盘。遇到权限或跨卷错误时记录路径类型和错误码，别删除共享目标或强制改权限。AGY 要区分系统凭据与隔离文件，不能仅凭目录判断隔离成功。
4. **能力边界**：先测原生默认配置。Claude 命名配置仅测支持的 API Key 来源；Linux AGY 的命名配置与隔离账号默认 MCP 补充不作为 Windows 验收项。不支持的组合应明确不可用，不能悄悄换账号。
5. **终端**：检查侧栏 shell、中文输入、窗口缩放、`Ctrl+C`、关闭后子进程退出。仅对允许原生恢复的会话，待网页释放写入后再从原生终端继续，确认仍是同一会话。
6. **插话**：在长回复期间排队一条消息，选择发给当前轮后立即停止。确认下一轮可用，已确认的消息只有一条；若提示未确认，确认队列已暂停，先核对历史再手动恢复。另测等待确认期间的工具审批、提问和计划确认，检查可以提交且不重复发送。
7. **子代理**：让支持子代理的引擎启动一个耗时任务，检查无需重开会话就能看到子代理；有本轮开始时间才显示计时，主轮先结束时子代理应继续更新，结束后不再计时。

## 退出与反馈

结束任务并关闭测试终端，`Ctrl+C` 停掉测试服务，关闭该 PowerShell 窗口。另开窗口正常启动即可回到日常环境，无需降级或删除任何目录。不要递归清理未经检查的链接目录。

反馈时请给出 Windows、DSH、插件、pnpm 和相关 CLI 版本，启动方式、路径类型、最短复现步骤、预期和实际结果。只附脱敏错误信息，不上传凭据、完整日志、会话库或登录终端内容。
