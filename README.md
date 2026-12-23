# Antigravity 2.0 中文补丁 · Windows

**设置一次，以后双击桌面的「Antigravity 中文版」就能用。** 无需另装 Node.js，也没有额外的常驻服务。客户端更新后，从这个快捷方式启动会自动检查，必要时重新应用汉化。

[**下载 Windows 压缩包**](https://github.com/moprodna/antigravity-zh-patch/releases/latest/download/antigravity-zh-patch-win.zip) · [版本记录](https://github.com/moprodna/antigravity-zh-patch/releases) · [反馈漏译或问题](https://github.com/moprodna/antigravity-zh-patch/issues)

[![CI](https://github.com/moprodna/antigravity-zh-patch/actions/workflows/ci.yml/badge.svg)](https://github.com/moprodna/antigravity-zh-patch/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

## 第一次使用

1. **完整解压** `antigravity-zh-patch-win.zip` 到准备长期保留的文件夹。不要直接在压缩包里运行。
2. **退出 Antigravity**，包括系统托盘里的图标。双击 `create-shortcut.bat`，在桌面创建「Antigravity 中文版」。这一步只创建快捷方式，不会改动客户端。
3. **双击桌面快捷方式**。首次启动时，脚本会先备份原版、应用汉化，再打开客户端。以后照常双击即可。

不想创建快捷方式？直接双击 **`launch-zh.bat`**，效果相同。旧版压缩包如果没有 `create-shortcut.bat`，可以右键 `launch-zh.bat` →「发送到」→「桌面快捷方式」。

> 桌面快捷方式（`.lnk`）指向解压目录里的启动脚本。移动文件夹后，请先将旧快捷方式改名，再重新创建。脚本不会覆盖同名快捷方式。

## 日常使用

| 想做什么 | 怎么操作 |
| --- | --- |
| 临时对照英文原文 | 在窗口按 `Ctrl+Alt+L`，再按一次切回中文。只切换当前窗口的界面翻译，不卸载补丁。 |
| 客户端更新后又变成英文 | 完全退出后，从「Antigravity 中文版」启动。若仍是英文，双击 `status.bat` 查看状态，再运行 `patch.bat` 查看具体提示。 |
| 升级补丁工具 | 完全退出客户端，用新版压缩包覆盖原文件夹，再从「Antigravity 中文版」启动，会自动升级客户端内的旧补丁。如果客户端没有完全退出，会弹窗提示先从托盘退出。如果解压到新文件夹，请运行新版 `patch.bat` 并重建快捷方式。自动词典更新不会升级脚本。 |
| 查看补丁是否最新 | 双击 `status.bat`，查看“补丁版本”和“官方译文”两行。显示“未升级”时，请从托盘完全退出客户端，再从中文快捷方式启动。自动更新词典时如果发现工具脚本也有新版，会多显示一行“工具更新”和下载地址。 |
| 查看哪些界面文字还没翻译 | 双击 `report.bat`，按提示的路径打开漏译报告。报告只保存在本机。 |
| 还原原版 | 完全退出后双击 `restore.bat`，以后从 **Antigravity 原来的图标** 启动。再次使用中文快捷方式会重新应用汉化。 |
| 清理旧版原包备份 | 每次打补丁默认保留当前原版及最近 4 份历史备份；如需立即清理旧备份可执行 `node cli.mjs prune-backups --keep 4`。 |

**找不到客户端？** 默认安装目录是 `%LOCALAPPDATA%\Programs\antigravity`。安装在其他位置时，将环境变量 `ANTIGRAVITY_INSTALL_DIR` 设为包含 `Antigravity.exe` 的目录。脚本优先用本机 Node.js 18+，没有时使用客户端内置的 Electron 运行时。

## 词典与个人翻译

基础词典来自 [yiheng8023/antigravity-chinese](https://github.com/yiheng8023/antigravity-chinese)（MIT）。本项目筛选静态词条和动态规则，再按界面场景补充译法。例如，`Creating Fork...` 在对话中显示为「正在创建对话分支…」。未收录的文字保留原文。

**优先使用客户端自带的官方译文**：Antigravity 2.41.1 起，安装目录的 `language_server.exe` 内附带官方中文目录，但语言选项尚未向所有账号开放。打补丁时，本工具会只读提取这份目录，在 `%USERPROFILE%\.antigravity-zh\official\` 生成本机词典，客户端更新后重新打补丁时随之更新。它不修改 `language_server.exe`，不改动官方语言开关，也不联网。仓库和压缩包不包含这些译文，请勿自行分发生成的文件。

译法的优先顺序为：个人词典、本项目场景词典、官方译文、社区词库。同一英文有多种官方译法时会跳过，沿用其他词典。仅由官方目录提供的单个英文词，只在按钮、菜单等控件中翻译。旧版客户端没有这份目录时，继续使用原有词典。

**改一个译法**：打开 `%USERPROFILE%\.antigravity-zh\dicts\custom.json`，将需要的英文和译文加入现有 JSON 对象。例如：

```json
{
  "New Conversation": "新对话",
  "Extensions": "扩展程序"
}
```

个人词条最后加载，优先于默认界面词典。保存后按 `Ctrl+R` 或重启窗口。请把个人修改放在 `custom.json` 中，其他随包词典可能在同步时更新。

### 词典如何更新？

- **日常自动更新**：中文启动脚本默认每隔至少 24 小时在后台检查一次本项目的 GitHub Release。需要更新或修复时下载压缩包并核对 SHA-256，只提取词典，不运行包内的脚本。校验值不一致时保留现有词典；暂时取不到校验值时，仍会检查文件格式后再更新。下次刷新或重启窗口后生效。
- **手动更新社区词典**：`update-dicts.bat` 直接读取上游 MIT 词库，更新解压目录和本机词典。只想更新本机可用 `update-dicts.bat --local-only`；`update-dicts.bat --all-sources` 还会合并其他社区来源，仅供本机使用。
- **手动重下 Release 词典**：已安装 Node.js 时，在解压目录执行 `node cli.mjs sync-release-dicts --force`。这会忽略冷却及版本检查，可能替换手动同步的社区词条，但保留 `custom.json`。自动更新关闭时，此命令也会跳过。

设置文件位于 `%USERPROFILE%\.antigravity-zh\config.json`：

| 选项 | 默认值 | 作用 |
| --- | --- | --- |
| `enabled` | `true` | 启用界面汉化 |
| `translateMenus` | `true` | 翻译部分原生菜单和托盘文字，修改后需完全重启客户端 |
| `autoUpdateDicts` | `true` | 允许从 GitHub Release 同步词典；设为 `false` 可关闭 |
| `useOfficialCatalog` | `true` | 使用从本机客户端提取的官方译文；设为 `false` 后按 `Ctrl+R` 恢复为原有词典 |
| `autoUpdateIncludeAllSources` | `false` | 每次同步 Release 后再合并个人扩展来源 |
| `collectUntranslated` | `false` | 将未译文字记录到本机 `untranslated.json`。分享前请检查是否包含私人内容 |

## 补丁会改动什么？

这是面向 Windows 桌面端的非官方补丁。它会修改 `resources\app.asar` 的主进程入口，加载本地脚本翻译窗口界面、部分菜单和托盘文字。翻译在本机完成，不需要在线翻译服务。压缩包不捆绑运行时；首次使用时会另外保存一份原版 `app.asar`。

- 原版备份保存在 `%USERPROFILE%\.antigravity-zh\backups\`，对应关系记录在 `manifest.json`。每次打补丁默认保留当前在用原版及最近 4 份历史备份，也可随时运行 `node cli.mjs prune-backups --keep 4` 手动清理。还原前请保留当前对应的原版与 `manifest.json`。找不到与当前文件哈希唯一匹配的原版，或备份校验失败时，工具会停止还原。
- 客户端仍在运行、检测到不兼容的 Electron ASAR 完整性校验，或文件无法安全替换时，补丁可能无法应用。若从桌面快捷方式启动后仍为英文，可查看 `%USERPROFILE%\.antigravity-zh\launch.log`（仅在自动重打失败时保留）或双击 `patch.bat` 查看具体提示。
- **为什么对话里的任务清单、实时进度或历史时间轴总结仍是英文？** 这些文字由 AI 模型按每段任务实时生成，不属于客户端写死的界面文案，静态词典无法提前穷举。如希望任务进度也默认使用中文，可在个人全局规则（`AGENTS.md`）中明确约束 `update_steps`、`update_focus`、`run_command`（`toolSummary`）等进度展示参数使用简体中文。
- 新版客户端的界面和加载方式可能变化。反馈问题时，请附客户端版本、补丁版本、操作步骤和已遮挡私人信息的截图。

## 开发与许可

仓库不依赖第三方 npm 包。安装 Node.js 后执行 `npm test`，可在临时目录验证打补丁、更新、还原和词典同步；Windows 下还会测试快捷方式。自动化测试不等同于实际界面的翻译覆盖率测试。

代码与默认分发词典采用 [MIT 许可证](./LICENSE)。社区词库的版权、许可原文及可选来源见 [第三方声明](./THIRD_PARTY_NOTICES.md)。
