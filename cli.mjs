#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
// 当通过 Antigravity.exe (ELECTRON_RUN_AS_NODE=1) 运行时，关闭 Electron 对 .asar 文件的虚拟文件系统拦截
process.noAsar = true;
import { updateCommunityDicts } from './lib/community_dicts.mjs';
import { writeCoverageReport } from './lib/coverage_report.mjs';
import { DEFAULT_MAX_BACKUPS, getStatus, patchAntigravity, pruneOldBackups, restoreAntigravity, syncRuntimeAndDicts } from './lib/patcher.mjs';
import { DEFAULT_RELEASE_REPO, rememberCommunityUpdate, shouldCheckReleaseSync, syncDictsFromRelease } from './lib/release_dicts.mjs';
import { checkElectronFuses, isAntigravityRunning, resolveDataDir } from './lib/safety.mjs';

function parseArgs(argv) {
  const args = argv.slice(2);
  let command = 'status';
  let installDir;
  let dataDir;
  let allSources = false;
  let localOnly = false;
  let orUnpatched = false;
  let force = false;
  let quiet = false;
  let background = false;
  let notify = false;
  let cooldownHours;
  let keep;
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') {
      help = true;
    } else if (a === '--install-dir') {
      const val = args[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error('选项 --install-dir 缺少有效的目录参数');
      }
      installDir = val;
      i++;
    } else if (a === '--data-dir') {
      const val = args[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error('选项 --data-dir 缺少有效的目录参数');
      }
      dataDir = val;
      i++;
    } else if (a === '--cooldown-hours') {
      const val = args[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error('选项 --cooldown-hours 缺少数值参数');
      }
      const parsed = Number(val);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`选项 --cooldown-hours 参数无效：${val}`);
      }
      cooldownHours = parsed;
      i++;
    } else if (a === '--keep') {
      const val = args[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error('选项 --keep 缺少正整数参数');
      }
      const parsed = Number(val);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`选项 --keep 参数无效（必须为大于等于 1 的整数）：${val}`);
      }
      keep = parsed;
      i++;
    } else if (a === '--all-sources') {
      allSources = true;
      localOnly = true;
    } else if (a === '--local-only') {
      localOnly = true;
    } else if (a === '--or-unpatched') {
      orUnpatched = true;
    } else if (a === '--force') {
      force = true;
    } else if (a === '--quiet') {
      quiet = true;
    } else if (a === '--notify') {
      notify = true;
    } else if (a === '--background') {
      background = true;
    } else if (a.startsWith('-')) {
      throw new Error(`未知选项：${a}（请使用 --help 查看支持的选项）`);
    } else {
      command = a;
    }
  }

  return { command, installDir, dataDir, allSources, localOnly, orUnpatched, force, quiet, background, notify, cooldownHours, keep, help };
}

function printHelp() {
  console.log(`
Antigravity 2.0 Windows 轻量中文补丁

用法：
  node cli.mjs <command> [选项]

命令：
  status              查看安装版本、补丁状态、Fuse 校验与备份情况（默认，只读）
  patch               备份原版 app.asar 并应用界面与菜单汉化补丁（支持更新后重打）
  restore             无损还原为官方原版 app.asar
  sync-dicts          仅同步外置词典与运行时脚本到用户目录（无需重打 app.asar）
  update-dicts        从 MIT 开源社区纯 JSON 词库同步翻译并同步到用户目录
  sync-release-dicts  从 GitHub Releases 自动检查并同步最新随包词典到用户目录
  sync-official       从本机客户端重新提取官方中文译文（只读客户端，仅写入用户目录）
  report              对照本机客户端的官方英文清单，生成漏译报告
  prune-backups       清理多余的历史原版备份文件（自动保护当前在用原版）
  check-update        检查补丁是否失效或过期（返回码 2 表示需重新 patch，4 表示需先退出客户端）

选项：
  --install-dir <dir>     指定 Antigravity 安装目录
  --data-dir <dir>        指定词典与备份目录（默认 ~/.antigravity-zh）
  --all-sources           （仅 update-dicts）额外合并个人本地补充词库（仅写入用户目录）
  --local-only            （仅 update-dicts）仅写入用户目录，不修改仓库 dicts/
  --or-unpatched          （仅 check-update）未打补丁时同样返回退出码 2（供启动脚本使用）
  --notify                （仅 check-update）因客户端仍在运行而无法打补丁时弹窗提示
  --force                 （仅 sync-release-dicts）忽略 24 小时冷却与同版本跳过，强制重下
  --quiet                 （仅 sync-release-dicts）静默执行，不输出控制台文本
  --background            （仅 sync-release-dicts）按冷却检查后在隐藏后台进程异步执行
  --cooldown-hours <h>    （仅 sync-release-dicts）自定义检查冷却小时数（默认 24）
  --keep <n>              （仅 prune-backups）保留最近 n 份原版备份（默认 4，不含受保护在用原版额外保留）
  -h, --help              显示帮助信息

界面快捷键（生效后）：
  Ctrl+Alt+L            实时切换「中文界面 / 原版英文界面」
`);
}

function formatStateLabel(state) {
  switch (state) {
    case 'patched':
      return '已汉化（生效中）';
    case 'unpatched':
      return '官方原版（未打补丁）';
    case 'needs-repatch':
      return '检测到官方已更新（原补丁被覆盖，需重新执行 patch）';
    case 'fuse-blocked':
      return '已启用 Electron ASAR 完整性校验（安全中止，禁止修改）';
    case 'not-found':
      return '未找到 Antigravity 2.0 安装目录';
    default:
      return state;
  }
}

function formatFuseLabel(fuse) {
  switch (fuse && fuse.reason) {
    case 'no-fuse-wire':
      return '未检测到 Electron Fuse 表（安全中止，禁止修改）';
    case 'skipped':
      return '已跳过（补丁已是最新）';
    case 'fuse-disabled':
      return 'Electron Fuse 校验已关闭（可加载）';
    case 'fuse-enabled':
      return '已开启 ASAR 完整性校验（已拒绝修改）';
    case 'exe-not-found':
      return '未找到 Antigravity.exe（安全中止，禁止修改）';
    case 'fuse-header-invalid':
    case 'fuse-unknown-state':
      return 'Fuse 标志位结构异常或状态未知（安全中止，禁止修改）';
    default:
      return fuse && fuse.safe ? '可安全加载' : '校验未通过（已拒绝修改）';
  }
}

function describeOfficial(official) {
  switch (official.action) {
    case 'updated':
    case 'cached':
      return `${official.stats.exact} 条固定译文、${official.stats.templates} 条带变量译文（客户端 ${official.version}）`;
    case 'disabled':
      return '已在 config.json 中关闭';
    case 'unavailable':
      return '当前客户端未内置，使用社区词典';
    case 'missing':
      return '尚未提取，运行 patch.bat 后生成';
    default:
      return `提取失败，已保留现有词典（${official.error}）`;
  }
}

/** 以独立后台进程重新运行本工具，启动脚本退出后仍会继续。 */
function spawnSelf(args, env = {}) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, ...env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
  });
  child.unref();
}

/**
 * 弹窗提示，60 秒后自动关闭。文字经环境变量传递，避免编码和转义问题。
 * PowerShell 直接以 detached 方式启动会因没有控制台而退出，因此由后台的本工具进程同步调用。
 */
function showNotice() {
  if (process.platform !== 'win32' || !process.env.AGY_ZH_NOTICE) return;
  const command = "$null = (New-Object -ComObject WScript.Shell).Popup($env:AGY_ZH_NOTICE, 60, 'Antigravity', 0x1040)";
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { stdio: 'ignore', windowsHide: true });
}

const describeToolUpdate = (tag) => `发现新版 ${tag}，下载：https://github.com/${DEFAULT_RELEASE_REPO}/releases/latest`;

function describePatch(st) {
  const current = `v${st.toolVersion || '未知'}`;
  if (!st.patch) return `未安装（当前文件夹为 ${current}）`;
  const { installedToolVersion, newerInstalled, outdated, loaderUpgradeBlocked } = st.patch;
  const installed = installedToolVersion ? `v${installedToolVersion}` : 'v1.1.0 或更早';
  if (newerInstalled) return `${installed}（比当前文件夹的 ${current} 新，不会自动降级）`;
  if (outdated) return `未升级，当前 ${installed}，新版 ${current} 尚未生效`;
  if (loaderUpgradeBlocked) return `${installed}，加载器无法升级到 ${current}（找不到对应的原版备份，请重新安装客户端后再打补丁）`;
  return `${installed}（已是当前文件夹的版本）`;
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    printHelp();
    return;
  }

  // 内部命令，由 check-update --notify 在后台调用
  if (opts.command === 'show-notice') {
    showNotice();
    return;
  }

  const commonOpts = {
    installDir: opts.installDir,
    dataDir: opts.dataDir,
  };

  if (opts.command === 'status' || opts.command === 'check-update') {
    const isCheckUpdate = opts.command === 'check-update';
    const st = getStatus(isCheckUpdate ? { ...commonOpts, skipProcessCheck: true, skipFuseCheck: true } : commonOpts);
    if (!st.asarExists) {
      console.log('=== Antigravity 2.0 汉化补丁状态 ===');
      console.log(`状态       : ${formatStateLabel(st.state)}`);
      console.log(`安装目录   : ${st.installDir}`);
      process.exitCode = 1;
      return;
    }

    const unpatched = isCheckUpdate && (st.state === 'needs-repatch' || (opts.orUnpatched && st.state === 'unpatched'));
    const outdated = isCheckUpdate && st.state === 'patched' && Boolean(st.patch && st.patch.outdated);
    if (isCheckUpdate && (st.state !== 'patched' || outdated)) {
      st.fuse = checkElectronFuses(st.exePath);
      if (!st.fuse.safe) {
        st.state = 'fuse-blocked';
      } else if (unpatched || outdated) {
        st.running = isAntigravityRunning(st.installDir);
      }
    }

    console.log('=== Antigravity 2.0 汉化补丁状态 ===');
    console.log(`状态       : ${formatStateLabel(st.state)}`);
    console.log(`补丁版本   : ${describePatch(st)}`);
    if (st.toolUpdate) console.log(`工具更新   : ${describeToolUpdate(st.toolUpdate)}`);
    console.log(`官方译文   : ${describeOfficial(st.official)}`);
    console.log(`客户端版本 : ${st.version}`);
    console.log(`安装目录   : ${st.installDir}`);
    console.log(`词典目录   : ${st.dataDir}`);
    console.log(`主入口     : ${st.mainEntry}`);
    console.log(`ASAR 校验  : ${formatFuseLabel(st.fuse)}`);
    const processLabel = st.running.skipped
      ? '已跳过（补丁已是最新）'
      : st.running.running
        ? `桌面端运行中 (PID: ${st.running.pids.join(', ')})`
        : '桌面端未运行';
    console.log(`进程状态   : ${processLabel}`);
    if (st.running.sidecarPids && st.running.sidecarPids.length > 0) {
      console.log(`后台Sidecar: 运行中 (PID: ${st.running.sidecarPids.join(', ')}，不占用 app.asar，不影响打补丁)`);
    }
    console.log(`历史备份数 : ${st.backupsCount}`);
    console.log(`当前 SHA256: ${st.asarSha256}`);

    if (isCheckUpdate) {
      if (st.state === 'fuse-blocked') {
        process.exitCode = 3;
      } else if (unpatched || outdated) {
        const reason = unpatched ? '中文补丁尚未应用' : '新版中文补丁尚未生效';
        if (st.running.running) {
          // 客户端运行时无法替换文件
          const notice = `${reason}，因为 Antigravity 仍在运行。\n\n请先关闭所有 Antigravity 窗口；如果右下角托盘有图标，再右键退出，然后从中文快捷方式启动。`;
          console.log(`\n[提示] ${notice}`);
          if (opts.notify && !st.running.uncertain) spawnSelf(['show-notice'], { AGY_ZH_NOTICE: notice });
          process.exitCode = 4;
        } else {
          console.log(`\n[提示] ${reason}，请运行 patch。`);
          process.exitCode = 2;
        }
      }
    } else if (st.state === 'fuse-blocked') {
      process.exitCode = 3;
    }
    return;
  }

  if (opts.command === 'sync-dicts') {
    const res = syncRuntimeAndDicts(commonOpts);
    console.log('[成功] 已同步外置词典与运行时翻译引擎（custom.json 与 config.json 已保留）。');
    console.log(`词典目录: ${res.dictsDir}`);
    console.log(`同步文件: ${res.copiedDicts.join(', ')}`);
    return;
  }

  if (opts.command === 'sync-official' || opts.command === 'report') {
    const res = syncRuntimeAndDicts({ ...commonOpts, forceOfficial: opts.command === 'sync-official' });
    console.log(`官方译文  : ${describeOfficial(res.official)}`);
    if (res.official.action === 'failed') process.exitCode = 1;
    if (opts.command === 'sync-official') return;

    const report = writeCoverageReport(res.dataDir);
    if (!report) {
      console.log('[提示] 没有可用的官方英文清单，无法生成漏译报告。');
      process.exitCode = 1;
      return;
    }
    const ratio = (n) => `${n} / ${report.checked}（${((n / report.checked) * 100).toFixed(1)}%）`;
    console.log(`仅项目词典: ${ratio(report.coveredWithoutOfficial)}`);
    console.log(`当前可匹配: ${ratio(report.covered)}`);
    if (report.previousVersion !== null) {
      console.log(`较上一版  : 新增 ${report.addedCount} 条，其中 ${report.added.length} 条未覆盖`);
    }
    console.log(`报告位置  : ${report.reportPath}`);
    return;
  }

  if (opts.command === 'sync-release-dicts') {
    if (opts.background) {
      const check = shouldCheckReleaseSync({
        dataDir: commonOpts.dataDir,
        cooldownHours: opts.cooldownHours,
        force: opts.force,
      });
      if (!check.shouldCheck) {
        return;
      }
      const childArgs = ['sync-release-dicts', '--quiet'];
      if (commonOpts.dataDir) childArgs.push('--data-dir', commonOpts.dataDir);
      if (opts.force) childArgs.push('--force');
      if (opts.cooldownHours !== undefined) childArgs.push('--cooldown-hours', String(opts.cooldownHours));
      spawnSelf(childArgs);
      return;
    }

    const res = await syncDictsFromRelease({
      dataDir: commonOpts.dataDir,
      cooldownHours: opts.cooldownHours,
      force: opts.force,
    });
    if (opts.quiet) return;

    if (res.action === 'disabled') {
      console.log('[跳过] config.json 已设置 autoUpdateDicts=false，跳过从 Release 自动同步词库。');
      return;
    }
    if (res.action === 'cooldown') {
      console.log(`[跳过] 距离上次检查未超过冷却时间（当前已应用版本：${res.tag || '未知'}），传入 --force 可立即检查。`);
      return;
    }
    if (res.action === 'older-release') {
      console.log(`[跳过] Release (${res.tag}) 早于本地版本，已保留本地词典。`);
      return;
    }
    if (res.action === 'up-to-date') {
      console.log(`[最新] 本机词典已与最新 Release (${res.tag}) 保持一致。`);
      return;
    }

    console.log(`[成功] 已从 GitHub Release (${res.tag}) 同步最新词典到 ${res.dataDir}！`);
    console.log(`更新文件  : ${res.updatedFiles.join(', ')}`);
    if (res.toolUpdate) console.log(`工具更新  : ${describeToolUpdate(res.toolUpdate)}`);
    console.log(`完整性校验: ${res.verified ? 'SHA-256 一致' : '未取得官方校验值，仅完成格式检查'}`);
    if (res.backupPath) {
      console.log(`旧版备份  : ${res.backupPath}`);
    }
    if (res.allSourcesResult) {
      console.log(
        `个人扩展  : 已保留合并 --all-sources 补充词库（共 ${res.allSourcesResult.totalEntries} 条静态词条 / ${res.allSourcesResult.totalRegexRules} 条动态正则）`
      );
    }
    console.log('提示: 无需重打 app.asar，在 Antigravity 中按 Ctrl+R 刷新或重启窗口即可生效。');
    return;
  }

  if (opts.command === 'update-dicts') {
    const resolvedDataDir = resolveDataDir(commonOpts.dataDir);
    const effectiveLocalOnly = Boolean(opts.allSources || opts.localOnly);
    const modeLabel = opts.allSources
      ? '扩展模式（MIT 主词库 + 个人本地补充词库，仅写入本机目录）'
      : effectiveLocalOnly
        ? '纯净 MIT 模式（仅写入本机目录）'
        : '纯净 MIT 模式（更新仓库与本机目录）';

    console.log('正在从开源社区拉取纯 JSON 中文词典（只读 JSON 解析，不执行任何远程代码）...');
    console.log(`更新模式  : ${modeLabel}`);

    let syncRes;
    let comm;
    if (effectiveLocalOnly) {
      syncRes = syncRuntimeAndDicts(commonOpts);
      comm = await updateCommunityDicts({
        dataDir: resolvedDataDir,
        includeAllSources: opts.allSources,
        localOnly: true,
      });
    } else {
      comm = await updateCommunityDicts({
        dataDir: resolvedDataDir,
        includeAllSources: false,
        localOnly: false,
      });
      syncRes = syncRuntimeAndDicts({ ...commonOpts, refreshCommunity: true });
    }
    rememberCommunityUpdate(resolvedDataDir);

    console.log(`[成功] 社区词典已合并写入并同步到 ${syncRes.dictsDir}！`);
    console.log(`模式标签  : ${comm.mode}${comm.localOnly ? ' (local-only)' : ''}`);
    console.log(`合并词条  : ${comm.totalEntries} 条（已成功拉取 ${comm.sourcesSucceeded.length} 个词库文件）`);
    console.log(`动态正则  : ${comm.totalRegexRules} 条（含内置基础规则与社区严格锚定规则）`);
    console.log(`词条变化  : 新增 ${comm.delta.added} / 更新 ${comm.delta.updated} / 移除 ${comm.delta.removed}`);
    if (comm.backupPath) {
      console.log(`旧版备份  : ${comm.backupPath}`);
    }
    if (comm.sourcesFailed.length > 0) {
      console.log(`跳过失败源: ${comm.sourcesFailed.map((f) => `${f.url} (${f.error})`).join('; ')}`);
    }
    console.log('提示: 无需重打 app.asar，在 Antigravity 中按 Ctrl+R 刷新或重启窗口即可生效。');
    return;
  }

  if (opts.command === 'prune-backups') {
    const res = pruneOldBackups({
      ...commonOpts,
      keep: opts.keep ?? DEFAULT_MAX_BACKUPS,
    });
    console.log(`[成功] 备份清理完成：保留 ${res.kept} 份，清理 ${res.removed} 份。`);
    if (res.removedFiles.length > 0) {
      console.log(`已移除文件: ${res.removedFiles.join(', ')}`);
    }
    return;
  }

  if (opts.command === 'patch') {
    const res = patchAntigravity(commonOpts);
    if (res.action === 'already-patched') {
      console.log(`[完成] 当前版本 (${res.version}) 已包含汉化入口，已顺便刷新外置词典与运行时脚本。`);
      if (res.loaderUpgradeSkipped) {
        console.log('[提示] 检测到新版主进程加载器，但未找到唯一匹配的原版备份，已安全保留现有加载器。');
      }
      console.log(`词典目录: ${res.syncRes.dictsDir}`);
      console.log(`官方译文: ${describeOfficial(res.syncRes.official)}`);
      console.log('提示: 若 Antigravity 正在运行，按 Ctrl+R / 重启窗口即可读取最新词典；Ctrl+Alt+L 可切换中英文。');
      return;
    }
    if (res.action === 'upgraded-loader') {
      console.log(`[成功] Antigravity ${res.version} 主进程加载器已无损升级为最新版本！`);
    } else {
      console.log(`[成功] Antigravity ${res.version} 中文补丁已应用！`);
    }
    console.log(`主入口文件: ${res.mainEntry}`);
    console.log(`注入加载器: ${res.loaderEntry}`);
    console.log(`原版备份  : ${res.backupPath}`);
    console.log(`词典目录  : ${res.syncRes.dictsDir}`);
    console.log(`官方译文  : ${describeOfficial(res.syncRes.official)}`);
    console.log(`完整性验证: ${res.verifyRes.verifiedHashes} 个文件 SHA-256 校验通过`);
    if (res.pruneRes && res.pruneRes.removed > 0) {
      console.log(`备份清理  : 已自动清理 ${res.pruneRes.removed} 份旧版备份（当前保留 ${res.pruneRes.kept} 份）`);
    }
    console.log('\n下一步：重新启动 Antigravity 2.0 即可生效（按 Ctrl+Alt+L 可随时切换中/英文）。');
    return;
  }

  if (opts.command === 'restore') {
    const res = restoreAntigravity(commonOpts);
    if (res.action === 'already-original') {
      console.log(`[完成] 当前版本 (${res.version}) 已是官方原版 app.asar，无需还原。`);
      return;
    }
    console.log(`[成功] 已无损还原为官方原版 app.asar（版本 ${res.version}）！`);
    console.log(`还原来源  : ${res.backupPath}`);
    console.log(`SHA-256   : ${res.restoredSha256}`);
    return;
  }

  console.error(`未知命令：${opts.command}`);
  printHelp();
  process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  console.error(`[错误] ${err && err.message ? err.message : String(err)}`);
  if (err && err.code === 'FUSE_BLOCKED') {
    process.exitCode = 3;
  } else {
    process.exitCode = 1;
  }
}
