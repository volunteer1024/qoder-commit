# Qoder Commit

在 VS Code、VSCodium 或 Cursor 的源代码管理面板中，用已登录的 Qoder CLI 或 Cursor Agent CLI 生成 Git 提交信息，默认使用一行中文。扩展会把结果填入所选仓库的提交输入框，由你确认并提交。

## 安装和使用

1. 从 [GitHub Releases](https://github.com/volunteer1024/qoder-commit/releases) 下载 `qoder-commit-0.7.0.vsix`。在编辑器扩展面板选择 **Install from VSIX…** 安装。
2. 在运行 Git 的机器上安装并登录 Qoder CLI（`qoder` 或 `qodercli`），也可以使用已登录的 `cursor-agent`。在设置中切换 provider 或指定可执行文件的绝对路径。
3. 打开 Git 仓库并点击源代码管理面板标题右侧的 ✨，或者运行命令 **Generate Commit Message (Qoder Commit)**。检查生成的 `feat: 添加搜索筛选` 一类结果，再提交。

已暂存时只采集暂存改动。待提交内容包括文件名和受长度限制的 diff，会作为提示词交给所选 CLI。使用远程工作区时，Git 和 CLI 由远程扩展宿主执行。

## 自定义提交规则

在命令面板运行 **Edit Commit Rules (Qoder Commit)**。编辑框为空时会以占位文本显示默认规则，生成时也会按默认规则处理。填写并保存自定义规则后，同一编辑器的其他仓库也会使用它。清空并保存即可恢复默认。

例如，可以输入：

> 用英文生成提交信息。标题使用 `<type>(<scope>): <subject>`，最多 72 个字符。标题后空一行，用正文概括关键改动。

也可以直接编辑用户设置中的 `aiCommitCli.commitRules`。

## 默认提交类型

扩展会按主要改动选择前缀，生成形如 `type: 中文描述` 的提交信息。

| 类型 | 适用改动 | 示例 |
| --- | --- | --- |
| `feat` | 新增功能 | `feat: 添加多关键词搜索` |
| `fix` | 修复错误 | `fix: 修复提交信息回填失败` |
| `docs` | 修改文档 | `docs: 补充安装说明` |
| `chore` | 日常维护 | `chore: 更新编辑器配置` |
| `refactor` | 调整内部结构，保持现有行为 | `refactor: 拆分 Git 变更采集逻辑` |
| `test` | 新增或修改测试 | `test: 补充暂存区隔离测试` |
| `perf` | 优化性能 | `perf: 缩短提交信息生成耗时` |
| `ci` | 更新持续集成或发布流水线 | `ci: 增加自动化测试步骤` |
| `build` | 修改构建、打包或构建依赖 | `build: 调整 VSIX 打包配置` |
| `revert` | 回退之前的改动 | `revert: 回退搜索缓存改动` |

## 设置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `aiCommitCli.provider` | `qodercli` | 可换成 `cursor-agent` |
| `aiCommitCli.model` | 空 | Qoder 默认用 `efficient`，Cursor 默认用 `gpt-5.4-nano-none`。可以填写当前账号可用的模型 |
| `aiCommitCli.commitRules` | 空 | 自定义提交信息的语言、格式等规则。留空使用默认规则 |
| `aiCommitCli.keepWarm` | `true` | 在同一机器的编辑器窗口间共享一个 Qoder 热备进程。关闭后可按需启动 Qoder |
| `aiCommitCli.qoderCliPath` | 空 | 手动指定 `qoder` 或 `qodercli` 的绝对路径 |
| `aiCommitCli.cursorAgentPath` | 空 | 手动指定 `cursor-agent` 的绝对路径 |
| `aiCommitCli.maxDiffChars` | `3500` | Diff 采集上限，范围 1000–100000。Cursor Agent 提示词另受操作系统命令行长度限制 |
| `aiCommitCli.timeoutSeconds` | `30` | 每次生成的等待上限，含 Qoder 跨窗口排队，范围 10–180 秒 |

找不到 CLI 时，检查对应的绝对路径设置。Windows 请使用原生的 `.exe`。模型不可用时，可运行 `qoder --list-models` 或 `cursor-agent models` 查找当前账号的可用选项。

## 本地构建

使用 Node.js 22 或更新版本构建 VSIX。

```sh
npm ci
npm test
npm run package
```

跨进程测试使用本地协议替身，无需模型账号。实际生成耗时取决于 CLI 版本、账号模型和网络。
