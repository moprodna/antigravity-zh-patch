简体中文 | [English](./README.en.md)

# Antigravity 2.0 中文补丁（Windows）

[![Latest Release](https://img.shields.io/github/v/release/moprodna/antigravity-zh-patch?label=Release&color=blue)](https://github.com/moprodna/antigravity-zh-patch/releases/latest)
[![CI](https://github.com/moprodna/antigravity-zh-patch/actions/workflows/ci.yml/badge.svg)](https://github.com/moprodna/antigravity-zh-patch/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows-0078D6.svg)](#三步上手)

> [!IMPORTANT]
> **本项目已停止更新（2026-12-25）**
>
> Google Antigravity 2.0 客户端现已正式开放原生简体中文支持，可在应用设置中直接切换为官方中文，本补丁已完成过渡使命。
>
> - **新用户**：请直接使用客户端内置的官方简体中文，无需安装本补丁。
> - **已安装本补丁的用户**：先关闭所有 Antigravity 窗口（如果右下角托盘有图标，再右键退出），双击 `restore.bat` 无损还原原版 `app.asar`，删除桌面中文快捷方式后改用官方原图标启动即可。
> - 仓库源码、文档与最终版本 `v1.1.4` 将保留作为存档，不再继续自动同步词库或适配后续版本。

**设置一次，以后双击桌面的「Antigravity 中文版」就能直接用中文界面。** 已实测适配 **Antigravity 2.43.0**。

[**下载 Windows 压缩包**](https://github.com/moprodna/antigravity-zh-patch/releases/latest/download/antigravity-zh-patch-win.zip) · [版本记录](https://github.com/moprodna/antigravity-zh-patch/releases) · [反馈漏译或问题](https://github.com/moprodna/antigravity-zh-patch/issues)

## 核心特点

- **直读本机官方中文**：自动只读读取客户端内置的官方中文文案（`2.43.0` 可检词条匹配率约 89%），客户端更新后重新打补丁即自动同步。不修改 `language_server.exe`，不改动官方语言开关，也不随包分发官方译文。
- **轻量且隐私安全**：纯本地前端翻译，零第三方依赖、零后台常驻服务、无需另装 Node.js，不联网上传任何代码或对话内容。
- **省心自动维护**：从桌面「Antigravity 中文版」启动时，会自动检测客户端更新或补丁过期并补回汉化；后台定期同步 MIT 社区词典并校验 SHA-256。
- **安全可逆**：内置 Electron Fuse 完整性预检防变砖，首次安装自动备份原版并校验文件指纹。随时按 `Ctrl+Alt+L` 切回英文，或运行 `restore.bat` 一键无损还原。

## 三步上手

1. **完整解压** `antigravity-zh-patch-win.zip` 到准备长期保留的文件夹（不要在压缩包内直接运行）。
2. **先关闭所有 Antigravity 窗口**（如果右下角托盘有图标，再右键退出），然后双击 `create-shortcut.bat`，在桌面生成「Antigravity 中文版」快捷方式。这一步不会改动客户端。
3. **双击桌面「Antigravity 中文版」启动**。首次启动会自动备份原版并完成汉化，以后照常双击即可。

不想创建快捷方式？直接双击 **`launch-zh.bat`**，效果相同。

> 移动解压目录后，请先重命名旧快捷方式再重新创建（脚本不会覆盖同名 `.lnk`）。

## 常用操作速查

| 想做什么 | 怎么操作 |
| --- | --- |
| 临时对照英文原文 | 在窗口按 `Ctrl+Alt+L`，再按一次切回中文（不卸载补丁） |
| 客户端更新后恢复汉化 | 先关闭所有 Antigravity 窗口（如果右下角托盘有图标，再右键退出），再双击桌面「Antigravity 中文版」启动 |
| 升级补丁工具 | 先关闭所有 Antigravity 窗口（如果右下角托盘有图标，再右键退出），用新版压缩包覆盖原文件夹，再从中文快捷方式启动 |
| 查看补丁状态与版本 | 双击 `status.bat`，查看补丁版本、官方译文状态及工具更新提示 |
| 查看还有哪些文字漏译 | 双击 `report.bat`，按提示路径打开本机漏译报告 |
| 自定义个别译法 | 编辑 `%USERPROFILE%\.antigravity-zh\dicts\custom.json`，保存后按 `Ctrl+R` 或重启 |
| 一键还原原版英文 | 先关闭所有 Antigravity 窗口（如果右下角托盘有图标，再右键退出），双击 `restore.bat`，以后改用官方原图标启动 |

## 词典机制与个人定制

本工具结合了两类词源：

1. **本机官方中文文案**（Antigravity `2.41.1+`）：打补丁时只读解析安装目录中 `language_server.exe` 内置的官方中文文案，生成在 `%USERPROFILE%\.antigravity-zh\official\`。不联网、不改官方程序，也不随本仓库分发；**请勿自行分发本机生成的官方译文文件**。
2. **开源社区基础词典**：来自 [yiheng8023/antigravity-chinese](https://github.com/yiheng8023/antigravity-chinese)（MIT），并补充了本项目按界面场景精修的词条与动态规则。

译法优先级从高到低为：

`个人词典 (custom.json)` > `本项目场景词典` > `本机官方译文` > `社区词库`

- 同一英文存在多种官方译法时会自动跳过，避免误翻；
- 仅由官方文案提供的单个英文词，只在按钮、菜单等控件中翻译；
- 旧版客户端未内置官方中文时，会自动回退到现有词典。

**修改单个译法**：打开 `%USERPROFILE%\.antigravity-zh\dicts\custom.json`，在 JSON 对象中添加你要覆盖的词条（同步更新时始终保留）：

```json
{
  "New Conversation": "新对话",
  "Extensions": "扩展程序"
}
```

保存后按 `Ctrl+R` 或重启窗口即可生效。

<details>
<summary><b>进阶配置、手动命令与安全原理</b></summary>

### 自定义安装目录与运行时

- 默认检测 `%LOCALAPPDATA%\Programs\antigravity`。如果安装在其他位置，将环境变量 `ANTIGRAVITY_INSTALL_DIR` 设为包含 `Antigravity.exe` 的目录即可。
- 脚本优先使用本机 Node.js 18+；未安装时自动借用客户端内置的 Electron 运行时执行。

### 词典更新与手动命令

- **自动同步（默认开启）**：通过中文启动脚本启动时，默认每隔至少 24 小时在后台检查一次本项目 GitHub Release。发现更新时下载压缩包并核对 SHA-256（优先读取 GitHub API `digest`，其次 `SHA256SUMS.txt`），仅提取词典而不运行包内脚本；校验不一致时保留现有词典。
- **手动同步社区词库**：运行 `update-dicts.bat` 直接拉取上游 MIT 词库并更新解压目录与本机词典。加 `--local-only` 仅更新本机；加 `--all-sources` 会额外合并其他社区来源（仅供本机自用）。
- **强制重下 Release 词典**：已安装 Node.js 时，在解压目录执行 `node cli.mjs sync-release-dicts --force`。该命令会忽略冷却与版本检查，但始终保留 `custom.json`。

### 配置文件（`%USERPROFILE%\.antigravity-zh\config.json`）

| 选项 | 默认值 | 作用 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用界面汉化 |
| `translateMenus` | `true` | 是否翻译部分原生菜单与托盘文字（修改后需完全重启客户端） |
| `autoUpdateDicts` | `true` | 是否允许从 GitHub Release 自动同步词典 |
| `useOfficialCatalog` | `true` | 是否启用从本机客户端读取的官方中文文案（设为 `false` 后按 `Ctrl+R` 生效） |
| `autoUpdateIncludeAllSources` | `false` | 每次同步 Release 后是否再合并个人扩展来源 |
| `collectUntranslated` | `false` | 是否将未译文字记录到本机 `untranslated.json`（分享前请检查是否含私人内容） |

### 补丁改动范围与安全护栏

- 仅修改 `resources\app.asar` 的主进程入口，加载本地脚本翻译渲染层界面、部分原生菜单与托盘文字；不触碰 `language_server.exe`、网络请求或账号凭据。
- 内置 Electron Fuse 预检（如检测到不兼容的 ASAR 完整性校验则自动中止）。
- 原版备份保存在 `%USERPROFILE%\.antigravity-zh\backups\`，对应哈希记录在 `manifest.json`（原子写入，损坏前自动留存备份）。默认保留当前在用原版及最近 4 份历史备份，可随时执行 `node cli.mjs prune-backups --keep 4` 手动清理。
- 还原前会校验备份文件指纹与当前 `app.asar` 的唯一对应关系；校验不通过时会中止还原。
- 若从桌面快捷方式启动后未生效或升级失败，可查看 `%USERPROFILE%\.antigravity-zh\launch.log`（仅在自动重打失败时保留），或双击 `patch.bat` / `status.bat` 查看具体提示。

### 为什么任务清单、实时进度或历史总结仍是英文？

这些内容由 AI 模型按每次任务实时生成，不属于客户端固定的界面文案，静态词典无法穷举。如果希望这些进度文案也默认使用简体中文，可以在全局规则文件 `AGENTS.md` 中约束 `update_steps`、`update_focus`、`run_command`（`toolSummary`）等展示参数使用简体中文。

### 本地开发与测试

仓库无第三方 npm 依赖。安装 Node.js 后执行 `npm test`，可在临时沙盒中验证打补丁、更新、还原、Fuse 预检、词典同步、官方译文解析与漏译报告；Windows 下还会验证快捷方式创建。自动化测试不替代实机界面覆盖验收。

</details>

## 开源许可

代码与默认分发词典采用 [MIT 许可证](./LICENSE)。社区词库的版权、许可原文及可选来源见 [第三方声明](./THIRD_PARTY_NOTICES.md)。
