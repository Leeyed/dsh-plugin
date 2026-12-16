# 原生终端续聊验收

目标是**同一段可写历史**，不是从网页复制提示词到新会话。必须让前一端先释放 CLI；外部终端使用自己的原生配置、权限与凭据，不继承插件的命名配置。副本或不同工作目录看得到消息，不等于可以续写。

**手动试用：** 在默认原生来源会话完成一轮后，离开聊天并等插件释放空闲 CLI，再在侧栏该会话的菜单中选「复制续聊命令（在工作区终端运行）」。在相同工作目录运行它，发送下一轮并退出终端 CLI。回到网页的原会话，点击同步按钮即可读回终端消息，再继续发送。不需要新建或导入第二个会话。

## 历史同步（2026-12-16）

- 已保存且转录版本有效的网页主会话先通过事件流显示原记录，再推送终端变化；只读一次的 GET、首次导入和写入前检查不走这条捷径。若发送校验期间原生日志变化，本次不提交输入，等终端停写后再试。仍须避免两端同时写入，这不是跨进程锁。
- Codex、AGY、Claude 都会核对当前文件版本。仅有一个缺口、缺口前至少两轮完整匹配、后续问答都匹配、用户时间在两秒内双向唯一且顺序明确时才可补入。普通会话还要核对完整前缀；不能确认时不覆盖网页记录。同步不会写入 CLI 原生日志，不需要手工迁移。
- Claude 按 `parentUuid` 还原活动分支，缺失的用户轮次须来自 `cli` 或 `sdk-cli`。旧版已同步的尾段沿用原起点，下一次写入新尾段时使用通用位置。AGY 同时检查完整与短日志，短日志和 SQLite 兜底结果不用于跳过发送前读取。

### Codex 特有规则

- 优先逐轮核对历史。换 provider 留有旧线程 ID 时，只读取当前绑定的原生线程。旧前缀不一致时，接续点前至少两轮连续问答须相同，用户时间在两秒内双向唯一匹配。网页已继续时，还须核对缺口之后直至末尾的问答。只补一个明确的缺口，不替换已有网页消息；不能确认时保留分叉提示。
- 仅在原生压缩事件及替换历史共同证明时过滤内部摘要，保留工具活动。列表跳过只有初始化记录的无标题小型 JSONL 根线程，不删除原生文件，开始对话后可重新发现。
- 大型未压缩日志在已确认的完整轮次上建立内存检查点。追加时仍流式校验旧字节和网页内容，只解析新增记录；替换、改写或回滚退回完整解析。重启后首次同步需要完整读取。不会后台批量改写旧会话。

## 实测矩阵（2026-12-10）

Linux x86-64、Node v26.13.1。HTTP 验收使用插件实际的会话接口、真实 CLI、临时用户目录和本地模型端点，不修改已安装的 DSH；它不是浏览器点击测试，也不验证线上 OAuth。

| 引擎 | Linux：终端先建，网页接续 | Linux：网页先建，终端续写，网页读回再续写 | macOS | Windows |
| --- | --- | --- | --- | --- |
| Codex 0.175.0 | 通过 | 通过；默认原生配置指向本地 Responses provider | 未实测 | 未实测 |
| Claude Code 2.1.335 | 通过 | 通过；本地 Messages provider，覆盖非交互 `sdk-cli` 转录 | 未实测 | 未实测 |
| AGY 1.5.27 | 通过 | 通过；原生 Gemini API-key 模式，本地 Gemini provider | 未实测 | 未实测 |

每个方向均核对：后续请求在 provider 端带有前文，网页列表仅有同一条会话。网页先建场景另核对：适配器占用时无续聊命令，卸载释放后重新挂载可见；命令指向的原生 ID 能续写；连续两次同步后用户消息和助手回复不重复。这里只验证插件能管到的写入者；已经复制的命令不是进程锁。

Claude 另做了浏览器验收：临时 DSH + Chromium 从输入框发送首轮，释放后在外部 CLI 续写，回到原会话点击同步，再通过输入框发送第三轮。DOM 显示终端消息，转录恰好三轮，provider 收到三轮前文。

## 来源与配置

- **Codex 换 provider：** 额外验证了 provider 锁触发原生 fork 后，用当前 ID 和目标 provider 在外部续写。网页 ID 可不变，但不能继续拿旧原生 ID 作为当前线程。模拟过期 ChatGPT 登录不影响本地 provider key 路径。
- **Codex 交互终端：** 0.175.0 的共享后台进程可能在 `/exit` 后继续占用会话，网页可以读历史但不能立即写。复制命令按本机 `codex resume --help` 探测：支持时使用 `--no-daemon`；旧版本沿用原命令；帮助不可读时暂不提供命令。真实交互终端中，默认来源和备用 provider 均在 `/exit` 后由网页首次重开同一原生 ID，无需重试或停止后台进程。
- **Claude 命名配置：** 裸终端首建 → 命名配置适配器 → 裸终端，以及命名配置首建 → 裸终端，均读写同一个 ID 和 JSONL。独立终端加载自己的原生配置；插件内重开恢复所选配置。这不等于侧栏承诺复制命名配置的完整启动参数。
- **AGY：** `--conversation`、`--continue` 以及交互终端续写均在隔离环境完成；Direct Chat 可从磁盘和 ACP 回放读回相同顺序的用户与助手消息。历史位于其他 HOME 时，原生终端需要能访问该历史。仅有 API key 而未选择 Gemini 后端不等于已登录默认后端。
- **不提供复制命令：** DSH 代理来源、插件命名配置、不能在外部复现的启动覆盖、未入原生索引、只读、归档或仍被插件占用的会话。不发出命令不代表引擎一定无法手动恢复。

## 复现

合成大日志基准在 `direct-chat` 下运行，Linux + Node 26。引擎可换 `agy`、`claude`；模式可换 `stream`（首份快照与后台同步）、`gap`（中间漏轮）、`branch`（历史分叉）。小样本可将 `272` 改为 `1`。脚本使用临时目录，拒绝外网和子进程权限。

```bash
unshare -Urn bash -ec '
  ip link set lo up
  exec node --expose-gc --permission --allow-net --allow-fs-read="*" --allow-fs-write="*" \
    test/smoke/native-continuation-benchmark.mts codex 272 timing
'
```

在插件目录运行。Linux HTTP 探针需要 Node、对应 CLI；以下命令另需 `unshare`、`ip` 和可用的非特权用户命名空间。模型端点在命名空间内，只启用回环网卡。

```bash
unshare -Urn bash -ec 'ip link set lo up; for engine in codex claude agy; do node test/smoke/native-http-roundtrip.mts "$engine"; done'
unshare -Urn bash -ec 'ip link set lo up; exec node test/smoke/codex-roundtrip.mts --expired-login'
node test/smoke/codex-pty-sandbox.mts
node test/smoke/claude-directory-scope.mts
node test/smoke/claude-terminal-resume.mts
node test/smoke/agy-roundtrip.mts
unshare -Urn bash -ec 'ip link set lo up; exec node test/smoke/session-config-browser.mts --terminal-resume'
```

AGY 的独立交互探针还需要 `bwrap` 和 `script`。浏览器验收需要本机 DSH 和 Playwright Chromium；可通过 `PLAYWRIGHT_MODULE`、`CHROMIUM_PATH` 指向已有安装。真实系统凭据不用于这些测试。

**macOS / Windows 发布门槛：** 在独立系统测试用户或一次性 VM 中运行同版本 CLI；不要用生产钥匙串或凭据管理器。分别从原生终端和网页首建，记录工作目录、连接源、原生 ID、CLI/系统版本。先结束占用，再在同一目录粘贴侧栏原命令，发送一个不同标记；回网页同步两次，再发一轮。只有后端收到完整前文、列表仅一条且转录无重复，才能将对应平台标为通过。Linux 结果不能代替 APFS/钥匙串、NTFS/PowerShell 和 Windows 凭据存储验证。
