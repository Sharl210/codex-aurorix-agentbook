# Aurorix 记忆库 for Codex

在 Codex 对话中明确保存和召回内容，在同一台设备的浏览器中维护记录。记忆库采用 abook 六层格式，支持按 ID 阅读、修订检查、批量预演、转层、附件、独立保险箱和可选会话快照。

## 安装

下载与系统和架构对应的 ZIP，解压后运行下面的安装命令。每个安装包自带匹配的记忆后端，首次使用时自动校验和准备。需要 Codex CLI 和 Node.js 22.19+，下文所列的 Android 客户端已自带 Node.js。

**原生 Android（Codex for Android）**

```sh
AURORIX_NODE=/data/user/0/com.ce.ide/files/runtime/bin/node
"$AURORIX_NODE" ./plugins/codex-aurorix-agentbook/scripts/agentbook.mjs install
```

安装完成后重新打开 Codex 应用。在兼容的 Codex for Android 界面，点输入框旁的 **记忆库** 在系统浏览器打开面板。面板随 Android 宿主进程启动和退出。安装器在修改前校验宿主脚本，卸载时可恢复原件。其他宿主可使用 `install --no-host-patch` 安装对话插件，需要网页时从终端用 `agentbook run` 启动 Codex。

**Linux、Windows、WSL 2、macOS**

```text
node ./plugins/codex-aurorix-agentbook/scripts/agentbook.mjs install
```

`run` 启动 Codex CLI，并在 CLI 退出时关闭面板。已有本地桌面或 IDE 客户端的用户可从独立终端运行 `agentbook attach <Codex 客户端 PID>`，让面板跟随指定进程。进程启动时必须能读到安装了插件的 Codex 配置。WSL 2 里使用 WSL 2 安装包，独立安装在发行版的用户目录下。Windows 浏览器通过 WSL localhost 转发访问面板。若 Windows 上只有 npm 的 `codex.cmd` 入口，请先将 PowerShell 的 `$env:AURORIX_CODEX_BIN` 设为实际 `codex.exe` 的绝对路径。

## 日常使用

- 对话中说「请记住这条：每次交付都附上测试结果」，或「召回报表格式」。工具返回记录 ID、平面和修订号。
- 在支持 MCP Apps 的客户端里，说「打开 Aurorix 记忆卡片」或「用记忆卡片搜索报表格式」。卡片支持关键词、六层筛选和翻页。点记录标题阅读原文，长正文可以继续加载。卡片只读取普通记忆，直接通过本地 MCP 连接工作。只显示文字的客户端仍可通过对话召回，或使用下方的本机网页。
- 在应用或 `run` 启动后，从另一终端执行 `node ./plugins/codex-aurorix-agentbook/scripts/agentbook.mjs open`。Android 使用上面的 `"$AURORIX_NODE"`。浏览器打开本机 **`http://127.0.0.1:5210/aurorix/`**，并用一次性入口完成登录。端口已被占用时先用 `doctor` 查看状态。对话工具可继续使用。
- 网页支持六层浏览、搜索、编辑、附件、保险箱和快照预览。普通记忆删除会永久移除该记录及其库内附件副本。聊天和原始附件仍在原处。
- 安装后，在 Codex 的 `/hooks` 中审查并信任 Aurorix 的两个钩子，再开启新会话。快照默认自动注入。新会话、恢复和收到压缩事件时加载全量快照。下一条用户消息发出时补入库的新增、修改和撤回。库无变化时不追加快照。快照正文来自 `soul`、`profile` 和 `explicit`，其余层默认给出条数与版本。用 `snapshot off` 可暂停注入。
- 在网页面板的 **快照预览** 中设置预算，默认 **24,000 UTF‑8 字节**，可设为 **1,024–96,000** 字节，也可恢复默认值。预览显示这份全量快照实际占用的字节数和因预算省略的项目。太长而放不下的正文可按需召回。保存后，下一轮会使用新预算，升级会保留已保存的自定义值。旧会话已发送的快照仍留在聊天历史中。
- 可选的「句云」把 `long_term` 与 `episodic` 的相关标题折成主题，和原版一样默认关闭。用 `agentbook snapshot index on` 可在之后的对话中自动带上标题与主题索引。只想看一次时，可请 Codex 用 `aurorix_snapshot` 的 `includeIndex: true` 预览。按编号展开主题能看到各条记录的标题和 ID，再按 ID 读取原文。
- 用 `doctor --check-backend` 检查安装和库格式。通过对话添加附件前，用 `settings.json` 的 `attachmentRoots` 指定允许的绝对路径。网页可直接从文件选择器选文件。用 `update`、`rollback`、`uninstall` 管理程序。卸载保留记忆库。

MCP 记忆卡片在本地会话中随工具结果显示，无需启动 5210 网页面板。Codex 0.173.0 的 App Server 通过实验开关 `enable_mcp_apps` 提供卡片接口。使用这个版本测试时，可以在已有的 `[features]` 配置段中加入 `enable_mcp_apps = true`，然后重启并开启本地会话。卡片是否显示还取决于客户端的渲染支持。

记忆默认保存在本机的 `$CODEX_HOME/aurorix-agentbook/book`，未设置 `CODEX_HOME` 时使用用户目录下的 `.codex`。使用 `export <新目录>` 生成普通记忆和附件的传输目录。用 `import <导出目录>` 导入到尚未创建的目标库。Windows 和 WSL 2 分别保存各自的数据，可用导出导入迁移，保险箱不随普通记录传输。

用 `agentbook help` 查看完整命令。本文的 `agentbook` 指 `node ./plugins/codex-aurorix-agentbook/scripts/agentbook.mjs`，Android 替换 Node 路径即可。

## 与 DSH 版的使用差异

| 功能 | DSH 版 | Codex 版 |
| --- | --- | --- |
| 自动快照 | 在组装模型上下文时可核对实际保留的基线 | 根据两个已信任的钩子和插件记录的上次版本发送全量或差量。若宿主静默移除了基线且没有触发对应事件，插件无法直接感知。已发出的模型请求不会因之后编辑记忆而变更 |
| 标题与句云 | 可选，默认关闭 | 同样可选。使用内置 abook 按标题归组，主题展开后按 ID 核对原文 |
| 聊天内浏览 | 支持的宿主提供记忆库面板 | 支持 MCP Apps 的客户端可在工具结果中打开只读记忆卡片 |
| 网页面板 | 在支持的聊天宿主内打开 | 兼容的 Android 客户端在输入框旁提供入口，点按后在系统浏览器打开 `127.0.0.1:5210`。面板显示当前库的快照预览，无法查看某一轮实际送入模型的内容 |
| 消息操作 | 可从消息菜单保存或按消息来源删除，可在草稿里插入召回的标题 | 保存和召回可从对话、CLI 和网页操作。当前没有与消息绑定的按钮、草稿标题插入或逐轮注入标记 |
| 平台 | 由 DSH 宿主决定界面能力 | 提供原生 Android ARM64，以及 Linux、Windows、macOS 和 WSL 2 的 x64／ARM64 包。其他客户端使用浏览器面板 |

## 源码验证和构建

```text
python tools/package.py fetch --target android-arm64
node --test
python tools/package.py build --target android-arm64 --out dist
```

将 `android-arm64` 替换为需要的目标，使用 `python tools/package.py --help` 列出目标。测试应在该目标的实际环境运行。GitHub Actions 对 Android、Linux、WSL 2 和 macOS 使用校验过 SHA-256 的上游后端。Windows 使用固定版本的 abook 源码，在原生运行器上编译并验证文件同步修复后打包。Android 宿主和 WSL 2 的生命周期验证需要对应环境。

本项目在 MIT 许可下移植自 [dsh-aurorix-agentbook](https://github.com/Sharl210/dsh-aurorix-agentbook/tree/404e4bb8fd7d3a9bb1f10e867ae9e5c342358ca2)，使用 [abook v1.9.7](https://github.com/Sharl210/abook/releases/tag/v1.9.7)。
