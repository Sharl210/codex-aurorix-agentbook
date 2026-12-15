# Aurorix 记忆库 for Codex

在 Codex 对话中明确保存和召回内容，在同一台设备的浏览器中维护记录。记忆库采用 abook 六层格式，支持按 ID 阅读、修订检查、批量预演、转层、附件、独立保险箱和可选会话快照。

## 安装

选择系统和架构对应的 ZIP，解压后在包根目录执行。需要 Codex CLI 和 Node.js 22.19+。

**原生 Android（Codex for Android）**

```sh
AURORIX_NODE=/data/user/0/com.ce.ide/files/runtime/bin/node
"$AURORIX_NODE" ./plugins/codex-aurorix-agentbook/scripts/agentbook.mjs install
```

安装完成后重新打开 Codex 应用。面板随已验证的 Android 宿主进程启动和退出。安装器在修改前校验宿主脚本，卸载时可恢复原件。宿主版本变动时，若希望只安装对话工具，可使用 `install --no-host-patch`，需要网页时从终端用 `agentbook run` 启动 Codex。

**Linux、Windows、WSL 2、macOS**

```text
node ./plugins/codex-aurorix-agentbook/scripts/agentbook.mjs install
node ./plugins/codex-aurorix-agentbook/scripts/agentbook.mjs run
```

`run` 启动 Codex CLI，并在 CLI 退出时关闭面板。已有本地桌面或 IDE 客户端的用户可从独立终端运行 `agentbook attach <Codex 客户端 PID>`，让面板跟随指定进程。进程启动时必须能读到安装了插件的 Codex 配置。WSL 2 里使用 WSL 2 安装包，独立安装在发行版的用户目录下。Windows 浏览器通过 WSL localhost 转发访问面板。若 Windows 上只有 npm 的 `codex.cmd` 入口，请先将 PowerShell 的 `$env:AURORIX_CODEX_BIN` 设为实际 `codex.exe` 的绝对路径。

## 日常使用

- 对话中说「请记住这条：每次交付都附上测试结果」，或「召回报表格式」。工具返回记录 ID、平面和修订号。
- 在应用或 `run` 启动后，从另一终端执行 `node ./plugins/codex-aurorix-agentbook/scripts/agentbook.mjs open`。Android 使用上面的 `"$AURORIX_NODE"`。浏览器打开本机 **`http://127.0.0.1:5210/aurorix/`**，并用一次性入口完成登录。端口已被占用时先用 `doctor` 查看状态。对话工具可继续使用。
- 网页支持六层浏览、搜索、编辑、附件、保险箱和快照预览。普通记忆删除会永久移除该记录及其库内附件副本。聊天和原始附件仍在原处。
- 使用 `snapshot on` 启用会话快照，在 Codex 的 `/hooks` 中审查并信任 Aurorix 的两个钩子，再开一个新会话。默认仅按需召回。新会话、恢复和压缩重建时注入当前全量快照，提交后续消息时只补变更。快照正文只来自 `soul`、`profile` 和 `explicit`，其余层给出条数与版本。内置 Codex 记忆的设置由用户管理。
- 用 `doctor --check-backend` 检查安装和库格式。通过对话添加附件前，用 `settings.json` 的 `attachmentRoots` 指定允许的绝对路径。网页可直接从文件选择器选文件。用 `update`、`rollback`、`uninstall` 管理程序。卸载保留记忆库。

记忆默认保存在本机的 `$CODEX_HOME/aurorix-agentbook/book`，未设置 `CODEX_HOME` 时使用用户目录下的 `.codex`。使用 `export <新目录>` 生成普通记忆和附件的传输目录。用 `import <导出目录>` 导入到尚未创建的目标库。Windows 和 WSL 2 分别保存各自的数据，可用导出导入迁移，保险箱不随普通记录传输。

用 `agentbook help` 查看完整命令。本文的 `agentbook` 指 `node ./plugins/codex-aurorix-agentbook/scripts/agentbook.mjs`，Android 替换 Node 路径即可。

## 源码验证和构建

```text
python tools/package.py fetch --target android-arm64
node --test
python tools/package.py build --target android-arm64 --out dist
```

将 `android-arm64` 替换为需要的目标，使用 `python tools/package.py --help` 列出目标。测试应在该目标的实际环境运行。GitHub Actions 对 Android、Linux、WSL 2 和 macOS 使用校验过 SHA-256 的上游后端。Windows 使用固定版本的 abook 源码，在原生运行器上编译并验证文件同步修复后打包。Android 宿主和 WSL 2 的生命周期验证需要对应环境。

本项目在 MIT 许可下移植自 [dsh-aurorix-agentbook](https://github.com/Sharl210/dsh-aurorix-agentbook/tree/404e4bb8fd7d3a9bb1f10e867ae9e5c342358ca2)，使用 [abook v1.9.7](https://github.com/Sharl210/abook/releases/tag/v1.9.7)。
