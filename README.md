# Aurorix 记忆库 for Codex

在 Codex 对话中明确保存和召回内容，在同一台设备的浏览器中维护记录。记忆库采用 abook 六层格式，支持按 ID 阅读、修订检查、批量预演、转层、附件、独立保险箱和可选会话快照。

## 安装

下载与系统和架构对应的 ZIP，解压后运行下面的安装命令。Android 选 `android-arm64`，Linux、Windows、macOS 和 WSL 2 各有 `x64` 和 `arm64` 安装包。在 WSL 2 内运行 Codex 时选 `wsl2-*`。每个安装包自带匹配的记忆后端，首次使用时自动校验和准备。需要 Codex CLI 和 Node.js 22.19+，下述 Android 客户端已自带 Node.js。[GitHub Releases](https://github.com/Sharl210/codex-aurorix-agentbook/releases/latest)

**原生 Android（Codex for Android）**

```sh
AURORIX_NODE=/data/user/0/com.ce.ide/files/runtime/bin/node
"$AURORIX_NODE" ./plugins/codex-aurorix-agentbook/scripts/agentbook.mjs install
```

安装完成后重新打开 Codex 应用。新版安装器会核对并恢复旧版本修改过的 Android 宿主文件。若只需撤回旧补丁，可运行 `agentbook restore-host`，随后重启应用。

**Linux、Windows、WSL 2、macOS**

```text
node ./plugins/codex-aurorix-agentbook/scripts/agentbook.mjs install
```

Codex 加载本地对话的 Aurorix MCP 时会同时打开面板，MCP 进程结束后释放端口。Android Codex 0.173.0 需要先打开或创建本地对话，应用空首页不会启动 MCP。

如果需要面板从 CLI 启动时就可用，用 `agentbook run` 启动 Codex。已有本地桌面或 IDE 客户端可运行 `agentbook attach <Codex 客户端 PID>`，让面板跟随指定进程。WSL 2 在发行版内安装，Windows 浏览器通过 WSL localhost 转发访问面板。若 Windows 上只有 npm 的 `codex.cmd` 入口，请先将 PowerShell 的 `$env:AURORIX_CODEX_BIN` 设为实际 `codex.exe` 的绝对路径。

### 启用自动快照和聊天卡片

1. **自动快照需要手动信任两个钩子。** 在 Codex CLI 打开 `/hooks`。桌面版可打开输入框里的钩子审查提示，或进入「设置 → Hooks」。找到 Aurorix 的 `SessionStart`（会话开始）和 `UserPromptSubmit`（提交消息），分别审查并信任。更新插件后，若 Codex 提示重新审查，请再次信任更新后的钩子。[Codex 钩子文档](https://learn.chatgpt.com/docs/hooks)
2. **Codex 0.173.0 使用聊天卡片时，开启 MCP Apps。** 编辑 `$CODEX_HOME/config.toml`。若未设置 `CODEX_HOME`，使用用户目录下的 `.codex/config.toml`。上述 Codex Android 的默认路径是 `/data/user/0/com.ce.ide/files/.codex/config.toml`。已存在 `[features]` 段时，只追加或修改该段里的配置项。

   ```toml
   [features]
   enable_mcp_apps = true
   ```

3. 重启 Codex 并开启新的本地对话。发送「打开 Aurorix 记忆卡片」即可测试聊天内的搜索和阅读功能。卡片依赖客户端的 MCP Apps 渲染支持。Windows 桌面版的卡片显示仍待实机验证。

### 打开网页面板

打开 Aurorix 插件详情中的网站链接 [http://127.0.0.1:5210](http://127.0.0.1:5210)。如果客户端把地址显示为普通文字，可直接在浏览器里打开，也可运行 `agentbook open`。本机网页面板无需登录。如果端口已被占用，用 `agentbook doctor` 查看状态。

## 日常使用

- 对话中说「请记住这条：每次交付都附上测试结果」，或「召回报表格式」。工具返回记录 ID、平面和修订号。
- 在支持 MCP Apps 的客户端里，说「打开 Aurorix 记忆卡片」或「用记忆卡片搜索报表格式」。卡片支持关键词、六层筛选和翻页。点记录标题阅读原文，长正文可以继续加载。卡片只读取普通记忆，直接通过本地 MCP 连接工作。只显示文字的客户端仍可通过对话召回，或使用下方的本机网页。
- 网页支持六层浏览、搜索、编辑、附件、保险箱和快照预览。普通记忆删除会永久移除该记录及其库内附件副本。聊天和原始附件仍在原处。
- 网页的 **记忆库路径** 预填当前目录。可以手动输入绝对路径、用「浏览」选择目录，或恢复默认路径。请选择已有 Aurorix 库或空目录。保存后，网页、MCP 和下一轮快照都会使用所选库。原目录里的记忆仍保存在原处。Windows 使用如 `C:\\Users\\me\\AgentsBook` 的路径，WSL 使用如 `/home/me/AgentsBook` 或 `/mnt/c/Users/me/AgentsBook` 的路径。
- 信任两个钩子后，快照默认自动注入。新会话、恢复和收到压缩事件时加载全量快照。下一条用户消息发出时补入库的新增、修改和撤回。库无变化时不追加快照。快照正文来自 `soul`、`profile` 和 `explicit`，其余层默认给出条数与版本。用 `snapshot off` 可暂停注入。
- 在网页面板的 **快照预览** 中设置预算，默认 **24,000 UTF‑8 字节**，可设为 **1,024–96,000** 字节，也可恢复默认值。预览显示这份全量快照实际占用的字节数和因预算省略的项目。太长而放不下的正文可按需召回。保存后，下一轮会使用新预算，升级会保留已保存的自定义值。旧会话已发送的快照仍留在聊天历史中。
- 可选的「句云」把 `long_term` 与 `episodic` 的相关标题折成主题，和原版一样默认关闭。用 `agentbook snapshot index on` 可在之后的对话中自动带上标题与主题索引。只想看一次时，可请 Codex 用 `aurorix_snapshot` 的 `includeIndex: true` 预览。按编号展开主题能看到各条记录的标题和 ID，再按 ID 读取原文。
- 用 `doctor --check-backend` 检查安装和库格式。通过对话添加附件前，用 `settings.json` 的 `attachmentRoots` 指定允许的绝对路径。网页可直接从文件选择器选文件。用 `update`、`rollback`、`uninstall` 管理程序。卸载保留记忆库。

记忆默认保存在本机的 `$CODEX_HOME/aurorix-agentbook/book`，未设置 `CODEX_HOME` 时使用用户目录下的 `.codex`。Windows 和 WSL 2 分别保存各自的数据，可以通过 ZIP 迁移。

用 `agentbook help` 查看完整命令。本文的 `agentbook` 指 `node ./plugins/codex-aurorix-agentbook/scripts/agentbook.mjs`，Android 替换 Node 路径即可。

### 整库备份与恢复

在网页首页展开 **备份与恢复**。点「准备备份」和「下载 ZIP」即可保存当前选定的库。整库 ZIP 包含普通记忆、附件、历史和密封保险箱，请存放在私密位置。

恢复时选择 ZIP，选「合并到当前库」或「替换当前库」，再点「预演导入」。合并会去重，存在冲突时停止。替换会用 ZIP 内容恢复选定的库。核对显示的目标路径和结果后点确认，变更成功时会显示导入前的原库备份路径。导入期间请暂停其他会话和命令向同一个库写入。

命令行使用当前选定的库。第一条导出新 ZIP，第二条预演，第三条使用预演输出的 `receipt` 确认导入。需要替换时，在预演和执行时都把 `merge` 改成 `replace`。

```sh
agentbook export --zip "/路径/Aurorix.zip"
agentbook import --zip "/路径/Aurorix.zip" --mode merge
agentbook import --zip "/路径/Aurorix.zip" --mode merge --apply "预演回执"
```

原有的目录传输命令仍可用。`export <新目录>` 导出普通记忆和附件，`import <导出目录>` 读取含 `aurorix-transfer.json` 的传输目录，目标须尚未创建。缺少新版校验清单的旧 ZIP 使用下方的离线合并工具。

### 离线合并旧版 AgentsBook.zip

源码中的 [合并工具](tools/merge-legacy-backup.py) 适用于已经采用六层布局的旧库 ZIP。在原生 Android 上验证了完整合并和回滚。需要 Python 3.10+，以及有权访问 Aurorix 数据目录的本机终端。目标库需已安装并使用过 Aurorix，脚本使用安装后已缓存的 abook。数据目录是包含 `book`、`program` 和 `runtime-cache` 的那一层。自定义安装请用实际的 `AURORIX_DATA_DIR`。

1. 从项目根目录执行预演，核对现有记录数、新增数和合并后的有效／删除记录总数，再保存输出里的 `receipt`。

   ```sh
   python tools/merge-legacy-backup.py --data-dir "/Aurorix/数据目录" --backup "/备份目录/AgentsBook.zip"
   ```

2. 完全退出使用该库的 Codex、网页面板和后端，从能独立运行的本机终端执行。把 `回执` 换成预演返回的值。

   ```sh
   python tools/merge-legacy-backup.py --data-dir "/Aurorix/数据目录" --backup "/备份目录/AgentsBook.zip" --apply "回执" --confirm-offline
   ```

3. 等输出 `"status": "applied"` 后再重开 Codex。原库保存在输出的 `rollbackDir` 里。遇到相同 ID 内容不同或密封保险箱文件冲突时，合并停止。只有归属和清单都能核实的旧版孤立附件才会移到对应删除记录旁。ZIP 内的辅助文件仍留在原 ZIP 中。

如需撤回合并，退出所有访问该库的进程，用同一回执执行 `--rollback "回执" --confirm-offline`，省略 `--backup`。如果合并后写入了新数据，工具会拒绝回滚。若切换过程中中断且库目录缺失，先保持 Codex 关闭，再用 `--recover "回执" --confirm-offline` 恢复原库，同样省略 `--backup`。

## 与 DSH 版的使用差异

| 功能 | DSH 版 | Codex 版 |
| --- | --- | --- |
| 自动快照 | 在组装模型上下文时可核对实际保留的基线 | 根据两个已信任的钩子和插件记录的上次版本发送全量或差量。若宿主静默移除了基线且没有触发对应事件，插件无法直接感知。已发出的模型请求不会因之后编辑记忆而变更 |
| 标题与句云 | 可选，默认关闭 | 同样可选。使用内置 abook 按标题归组，主题展开后按 ID 核对原文 |
| 聊天内浏览 | 支持的宿主提供记忆库面板 | 支持 MCP Apps 的客户端可在工具结果中打开只读记忆卡片 |
| 网页面板 | 在支持的聊天宿主内打开 | 从插件详情打开 `http://127.0.0.1:5210`。面板可切换记忆库目录，显示当前库的快照预览 |
| 消息操作 | 可从消息菜单保存或按消息来源删除，可在草稿里插入召回的标题 | 保存和召回可从对话、CLI 和网页操作。当前没有与消息绑定的按钮、草稿标题插入或逐轮注入标记 |
| 平台 | 由 DSH 宿主决定界面能力 | 提供原生 Android ARM64，以及 Linux、Windows、macOS 和 WSL 2 的 x64／ARM64 包。其他客户端使用浏览器面板 |

## 源码验证和构建

```text
python tools/package.py fetch --target android-arm64
node --test
python tools/package.py build --target android-arm64 --out dist
```

将 `android-arm64` 替换为需要的目标，使用 `python tools/package.py --help` 列出目标。测试应在该目标的实际环境运行。GitHub Actions 对 Android、Linux、WSL 2 和 macOS 使用校验过 SHA-256 的上游后端。Windows 使用固定版本的 abook 源码，在原生运行器上编译并验证文件同步修复后打包。Android 宿主和 WSL 2 的生命周期验证需要对应环境。

本项目在 MIT 许可下移植自 [dsh-aurorix-agentbook](https://github.com/Sharl210/dsh-aurorix-agentbook/tree/404e4bb8fd7d3a9bb1f10e867ae9e5c342358ca2)，使用 [abook v1.10.0](https://github.com/Sharl210/abook/releases/tag/v1.10.0)。
