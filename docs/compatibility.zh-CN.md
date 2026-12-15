# Direct Chat 与 DSH 版本对应表

先用 `dsh --version` 核对**实际启动插件的宿主**。不同 RC 不互相推定兼容，桌面版内置的 DSH 也不一定等于命令行版本。

| Direct Chat | 适配 DSH（精确版本） | 发布状态 | 验证范围 |
| --- | --- | --- | --- |
| `0.2.0-pre.2` | `0.2.2-rc.5` | 本地预览包 | Linux Web 试装；[Windows 待验](windows-preview.zh-CN.md)，macOS 待验 |
| `0.2.0-pre.1` | `0.2.2-rc.5` | 本地预览包 | Linux Web 试装；[Windows 待验](windows-preview.zh-CN.md)，macOS 待验 |
| `0.1.0` | 未记录 | 历史开发版本 | 不追认兼容范围 |

`pre.2` 参考 lizi002 的 [PR #5](https://github.com/lizi002/dsh-direct-chat/pull/5)，适配当前 TypeScript 实现：修复 AGY 插话等待、停止和队列重复发送，按引擎事件刷新子代理并显示本次运行时长。各引擎在等待插话确认时仍可审批、答题或停止；结果不明时暂停相关队列。修复 Codex 已完成但仍等待启动回执的问题。

## 版本规则

- `package.json` 的 `name` 保持 `dsh-direct-chat`，`version` 是插件自己的版本。每次分发新包递增版本，例如 `0.2.0-pre.1` → `0.2.0-pre.2` → `0.2.0-rc.1` → `0.2.0`。不复用同名同版本的压缩包。
- `engines.dsh` 声明目标宿主。DSH `0.2.2-rc.5` 的插件管理器会检查该字段；旧宿主未必识别。不要跳过版本检查或授权豁免。升级 DSH 前先查对应行，没有匹配版本就先保留原组合。
- 每个分发版本新增一行，保留历史记录。同步更新两个 README、锁文件和 DSH 构建依赖。适配新宿主时重新验证插件加载、前端补丁、原生会话和直连会话，再声明支持。

## 本地打包

在已安装开发依赖的插件仓库中执行：

```sh
npm run build:server
npm run build:ui
npm test
mkdir -p dist
npm pack --ignore-scripts --pack-destination dist
```

`private: true` 保留。`npm pack` 只生成本地 `.tgz`，不会发布、打 Git 标签或更新正在运行的实例。用空白测试环境安装实际压缩包，检查不匹配的测试包会被拒绝。正式发布前还要在干净检出中按 AGENTS.md 做 `--release --require-clean` 浏览器及升级验证；工作区试装不能代替这一步。
